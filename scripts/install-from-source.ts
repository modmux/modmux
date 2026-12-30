import { parse as parseToml, stringify as stringifyToml } from "@std/toml";
import { fromFileUrl, join, resolve } from "@std/path";
import { getServiceManager } from "../gateway/src/managers/mod.ts";
import { replaceExecutable } from "../cli/src/replace-executable.ts";
import {
  checkModmux,
  describeFailedRestart,
  describeSkippedRestart,
  restartWith,
} from "../cli/src/running-modmux.ts";
import { runCompile } from "./compile.ts";

const PATH_GUARD_BEGIN = "# modmux-path-begin";
const PATH_GUARD_END = "# modmux-path-end";

function getDefaultInstallDir(): string {
  if (Deno.build.os === "windows") {
    const localAppData = Deno.env.get("LOCALAPPDATA");
    if (localAppData) {
      return join(localAppData, "modmux", "bin");
    }

    const userProfile = Deno.env.get("USERPROFILE");
    if (!userProfile) {
      throw new Error(
        "Unable to determine install directory: neither LOCALAPPDATA nor USERPROFILE is set.",
      );
    }

    return join(userProfile, "AppData", "Local", "modmux", "bin");
  }

  const home = Deno.env.get("HOME");
  if (!home) {
    throw new Error("Unable to determine install directory: HOME is not set.");
  }

  return join(home, ".local", "bin");
}

function getExecutableName(): string {
  return Deno.build.os === "windows" ? "modmux.exe" : "modmux";
}

/** Returns true if installDir is already present in the current session PATH. */
function isInSessionPath(installDir: string): boolean {
  const pathEnv = Deno.env.get("PATH") ?? "";
  const sep = Deno.build.os === "windows" ? ";" : ":";
  return pathEnv
    .split(sep)
    .some((p) => p.toLowerCase() === installDir.toLowerCase());
}

async function compileProgram(repoRoot: string): Promise<Uint8Array> {
  const dir = await Deno.makeTempDir({ prefix: "modmux-install-" });
  try {
    const output = join(dir, getExecutableName());
    await runCompile({ cwd: repoRoot, output });
    return await Deno.readFile(output);
  } finally {
    // A virus scanner can still be reading the program on Windows.
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

/**
 * Creates or updates mise.local.toml in the repo root with an [env] _.path
 * entry pointing to installDir. mise.local.toml is the per-project local
 * override file (not committed to source control). When mise activate is
 * running, the shell hook picks this up on the next prompt — updating the
 * current session PATH without requiring a new terminal or global config changes.
 * Returns true if the file was modified, false if already present.
 */
async function addToMiseLocalToml(
  repoRoot: string,
  installDir: string,
): Promise<boolean> {
  const configPath = join(repoRoot, "mise.local.toml");

  let raw = "";
  try {
    raw = await Deno.readTextFile(configPath);
  } catch {
    // File does not exist yet — will be created
  }

  // oxlint-disable-next-line typescript/no-explicit-any
  let config: Record<string, any> = {};
  try {
    config = raw ? parseToml(raw) : {};
  } catch {
    // Unparseable config — bail out rather than corrupt it
    return false;
  }

  // Ensure [env] table and _.path array exist
  if (!config["env"] || typeof config["env"] !== "object") {
    config["env"] = {};
  }
  const env = config["env"] as Record<string, unknown>;
  if (!env["_"] || typeof env["_"] !== "object") {
    env["_"] = {};
  }
  const underscore = env["_"] as Record<string, unknown>;
  if (!Array.isArray(underscore["path"])) {
    underscore["path"] = [];
  }
  const pathArr = underscore["path"] as string[];

  if (pathArr.some((p) => p.toLowerCase() === installDir.toLowerCase())) {
    return false; // Already present
  }

  pathArr.push(installDir);
  await Deno.writeTextFile(configPath, stringifyToml(config));
  return true;
}

/**
 * Unix: appends an export block to ~/.profile so that installDir is in PATH
 * for all future login shells, regardless of which shell the user runs.
 * ~/.profile is the POSIX-standard file read by login shells (bash, zsh, dash,
 * fish via login shells, nushell login shells, etc.).
 * The block is guarded so repeated runs are idempotent.
 * Returns true if the file was modified, false if already present.
 */
async function addToUnixProfile(installDir: string): Promise<boolean> {
  const home = Deno.env.get("HOME");
  if (!home) return false;

  const profilePath = join(home, ".profile");

  let existing = "";
  try {
    existing = await Deno.readTextFile(profilePath);
  } catch {
    // File does not exist yet — will be created
  }

  if (existing.includes(PATH_GUARD_BEGIN)) {
    return false; // Already patched
  }

  const block = `\n${PATH_GUARD_BEGIN}\nexport PATH="${installDir}:$PATH"\n${PATH_GUARD_END}\n`;
  await Deno.writeTextFile(profilePath, existing + block);
  return true;
}

/**
 * Windows: reads the User-level PATH environment variable and appends
 * installDir if absent. Uses PowerShell to read/write the registry-backed
 * User PATH — no elevation required.
 * Returns true if PATH was modified, false if already present.
 */
async function addToWindowsUserPath(installDir: string): Promise<boolean> {
  const getCmd = new Deno.Command("powershell", {
    args: [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "[Environment]::GetEnvironmentVariable('PATH','User')",
    ],
    stdout: "piped",
    stderr: "piped",
  });
  const { success, stdout } = await getCmd.output();
  if (!success) return false;

  const currentPath = new TextDecoder().decode(stdout).trim();
  const entries = currentPath
    .split(";")
    .map((e) => e.trim())
    .filter(Boolean);

  if (entries.some((e) => e.toLowerCase() === installDir.toLowerCase())) {
    return false; // Already present
  }

  const newPath = [...entries, installDir].join(";");
  const setCmd = new Deno.Command("powershell", {
    args: [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `[Environment]::SetEnvironmentVariable('PATH','${newPath}','User')`,
    ],
    stdout: "inherit",
    stderr: "inherit",
  });
  const { success: setSuccess } = await setCmd.output();
  return setSuccess;
}

async function main(): Promise<void> {
  const installDir =
    Deno.env.get("MODMUX_INSTALL_DIR") ?? getDefaultInstallDir();
  const outputPath = join(installDir, getExecutableName());

  // Resolve repository root from this script location so invocation cwd does not matter.
  const repoRoot = resolve(fromFileUrl(new URL("..", import.meta.url)));

  const program = await compileProgram(repoRoot);
  const before = await checkModmux();
  await Deno.mkdir(installDir, { recursive: true });
  await replaceExecutable(outputPath, program);
  console.log(`\nInstalled modmux to ${outputPath}`);

  const alreadyInPath = isInSessionPath(installDir);

  // Current session: update mise.local.toml so the shell hook picks it up
  // on the next prompt (requires mise activate in the user's shell RC).
  const miseModified = await addToMiseLocalToml(repoRoot, installDir);
  if (miseModified) {
    console.log(
      "✓ Updated mise.local.toml — available on your next shell prompt (requires mise activate).",
    );
  } else if (!alreadyInPath) {
    console.log(
      "  mise.local.toml already includes this path (or could not be updated).",
    );
  }

  if (alreadyInPath) {
    console.log("✓ modmux is available in your current session.");
  }

  // Persist PATH for future sessions (machine-wide, no mise required)
  if (Deno.build.os === "windows") {
    const modified = await addToWindowsUserPath(installDir);
    if (modified) {
      console.log("✓ Added to User PATH (future sessions, no mise required).");
    } else {
      console.log(
        "✓ Already present in User PATH (future sessions, no mise required).",
      );
    }
    if (!alreadyInPath && !miseModified) {
      console.log(
        "\nTo use modmux in this session, open a new terminal window.",
      );
    }
  } else {
    const modified = await addToUnixProfile(installDir);
    if (modified) {
      console.log(
        "✓ Added to ~/.profile (future login shells, no mise required).",
      );
    } else {
      console.log(
        "✓ Already present in ~/.profile (future login shells, no mise required).",
      );
    }
    if (!alreadyInPath && !miseModified) {
      console.log("\nTo use modmux in this session, run:");
      console.log("  source ~/.profile");
      console.log("Or open a new terminal.");
    }
  }

  console.log(
    "\nOverride install directory with MODMUX_INSTALL_DIR environment variable.",
  );

  // Last, because it can wait for the user to sign in to GitHub.
  if (before.state === "running") await restartModmux(outputPath);
  if (before.state === "unknown") {
    console.error(`\n${describeSkippedRestart(before.reason)}`);
  }
}

async function restartModmux(program: string): Promise<void> {
  console.log("\nRestarting modmux...");
  if (!(await restartWith(program))) {
    console.error(await describeFailedRestart());
  } else if (await getServiceManager().isInstalled()) {
    console.log(
      `The login service starts the program it was set up with. If that is not ${program}, run 'modmux install-service' again.`,
    );
  }
}

if (import.meta.main) {
  await main();
}
