// install-from-source.ts — compiles modmux and installs it for this user.
//
//   pnpm install-from-source
//
// MODMUX_INSTALL_DIR names another folder to install it in.

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parse as parseToml, stringify as stringifyToml } from "@std/toml";
import { replaceExecutable } from "../cli/src/replace-executable.ts";
import {
  checkModmux,
  describeFailedRestart,
  describeSkippedRestart,
  restartWith,
} from "../cli/src/running-modmux.ts";
import { getServiceManager } from "../gateway/src/managers/mod.ts";
import {
  addToUnixProfile,
  addToWindowsUserPath,
  type PathChange,
} from "./add-to-path.ts";
import { compileForThisComputer } from "./compile-bun.ts";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const isWindows = process.platform === "win32";
const PROGRAM_NAME = isWindows ? "modmux.exe" : "modmux";

function getDefaultInstallDir(): string {
  const { HOME, LOCALAPPDATA, USERPROFILE } = process.env;
  if (isWindows) {
    if (LOCALAPPDATA) return join(LOCALAPPDATA, "modmux", "bin");
    if (USERPROFILE) {
      return join(USERPROFILE, "AppData", "Local", "modmux", "bin");
    }
    throw new Error(
      "Unable to determine install directory: neither LOCALAPPDATA nor USERPROFILE is set.",
    );
  }

  if (!HOME) {
    throw new Error("Unable to determine install directory: HOME is not set.");
  }
  return join(HOME, ".local", "bin");
}

/** Returns true if installDir is already present in the current session PATH. */
function isInSessionPath(installDir: string): boolean {
  return (process.env.PATH ?? "")
    .split(isWindows ? ";" : ":")
    .some((entry) => entry.toLowerCase() === installDir.toLowerCase());
}

async function compileProgram(): Promise<Uint8Array> {
  const dir = await mkdtemp(join(tmpdir(), "modmux-install-"));
  try {
    const output = join(dir, PROGRAM_NAME);
    compileForThisComputer(output);
    return await readFile(output);
  } finally {
    // A virus scanner can still be reading the program on Windows.
    await rm(dir, { recursive: true }).catch(() => {});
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
async function addToMiseLocalToml(installDir: string): Promise<boolean> {
  const configPath = join(REPO_ROOT, "mise.local.toml");
  // It may not exist yet.
  const raw = await readFile(configPath, "utf8").catch(() => "");

  let config: Record<string, unknown>;
  try {
    config = parseToml(raw);
  } catch {
    // Unparseable config — bail out rather than corrupt it
    return false;
  }

  const env = tableIn(config, "env");
  const underscore = tableIn(env, "_");
  if (!Array.isArray(underscore.path)) underscore.path = [];
  const paths = underscore.path as unknown[];

  const isInstallDir = (entry: unknown) =>
    typeof entry === "string" &&
    entry.toLowerCase() === installDir.toLowerCase();
  if (paths.some(isInstallDir)) return false;

  paths.push(installDir);
  await writeFile(configPath, stringifyToml(config));
  return true;
}

/** Returns the table called `name` in `parent`, after adding it if needed. */
function tableIn(
  parent: Record<string, unknown>,
  name: string,
): Record<string, unknown> {
  if (!parent[name] || typeof parent[name] !== "object") parent[name] = {};
  return parent[name] as Record<string, unknown>;
}

/** Adds installDir to PATH for future sessions. Returns whether PATH has it. */
async function addToFuturePath(installDir: string): Promise<boolean> {
  const place = isWindows ? "User PATH" : "~/.profile";
  const sessions = isWindows ? "future sessions" : "future login shells";
  let change: PathChange;
  try {
    change = isWindows
      ? addToWindowsUserPath(installDir)
      : await addToUnixProfile(installDir);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(
      `✗ Could not add modmux to PATH for ${sessions}: ${reason}\n` +
        `  Add this folder to PATH yourself: ${installDir}`,
    );
    return false;
  }
  const result = change === "added" ? "Added to" : "Already present in";
  console.log(`✓ ${result} ${place} (${sessions}, no mise required).`);
  return true;
}

function explainCurrentSession(): void {
  if (isWindows) {
    console.log("\nTo use modmux in this session, open a new terminal window.");
    return;
  }
  console.log("\nTo use modmux in this session, run:");
  console.log("  source ~/.profile");
  console.log("Or open a new terminal.");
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

const installDir = resolve(
  process.env.MODMUX_INSTALL_DIR || getDefaultInstallDir(),
);
const outputPath = join(installDir, PROGRAM_NAME);

const program = await compileProgram();
const before = await checkModmux();
await mkdir(installDir, { recursive: true });
await replaceExecutable(outputPath, program);
console.log(`\nInstalled modmux to ${outputPath}`);

const alreadyInPath = isInSessionPath(installDir);
const miseModified = await addToMiseLocalToml(installDir);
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

const inFuturePath = await addToFuturePath(installDir);
if (inFuturePath && !alreadyInPath && !miseModified) explainCurrentSession();

console.log(
  "\nOverride install directory with MODMUX_INSTALL_DIR environment variable.",
);

// Last, because it can wait for the user to sign in to GitHub.
if (before.state === "running") await restartModmux(outputPath);
if (before.state === "unknown") {
  console.error(`\n${describeSkippedRestart(before.reason)}`);
}
