// compile-bun.ts — compiles modmux with Bun into bin/modmux-<platform>.
//
//   pnpm compile:bun                            this computer's platform
//   pnpm compile:bun linux-x64 windows-arm64    the named platforms
//   pnpm compile:bun all                        every platform
//
// Bun downloads its own program for each other platform the first time.

import { spawnSync } from "node:child_process";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { isNewerVersion } from "../cli/src/update-check.ts";

/** The names that release files and `modmux upgrade` use. */
const PLATFORMS = [
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64",
  "linux-x64",
  "windows-arm64",
  "windows-x64",
] as const;
type Platform = (typeof PLATFORMS)[number];

/** Older versions ignore options they don't know, such as those for crash reports. */
const OLDEST_BUN = "1.5.0";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

const COMPILE_OPTIONS = [
  "--compile",
  // Trust the certificates installed in the operating system, which networks
  // that inspect HTTPS traffic need.
  "--compile-exec-argv=--use-system-ca",
  // Users run modmux inside their projects, whose settings must not affect it.
  "--no-compile-autoload-dotenv",
  "--no-compile-autoload-bunfig",
  // Leaves out Bun's own command line, about half the file. Experimental in Bun.
  "--trim",
  // Bun would otherwise send a report to bun.report when it crashes, even with
  // --trim. Undocumented, but the build fails if Bun no longer knows the name.
  "--trim-without=CrashReport",
];

function isPlatform(name: string): name is Platform {
  return (PLATFORMS as readonly string[]).includes(name);
}

function currentPlatform(): Platform {
  const os = process.platform === "win32" ? "windows" : process.platform;
  return toPlatform(`${os}-${process.arch}`);
}

function toPlatform(name: string): Platform {
  if (isPlatform(name)) return name;
  throw new Error(
    `Unknown platform "${name}". Use "all" or: ${PLATFORMS.join(", ")}`,
  );
}

function toPlatforms(names: string[]): Platform[] {
  if (names.length === 0) return [currentPlatform()];
  if (names.length === 1 && names[0] === "all") return [...PLATFORMS];
  return names.map(toPlatform);
}

function requireBun(): void {
  const { bun } = process.versions;
  if (!bun) throw new Error("Run this script with Bun");
  if (isNewerVersion(OLDEST_BUN, bun)) {
    throw new Error(
      `Compiling modmux needs Bun ${OLDEST_BUN} or later, but this is Bun ${bun}. Update it, for example with "bun upgrade".`,
    );
  }
}

function run(command: string, args: string[]): void {
  const { status, error } = spawnSync(command, args, {
    cwd: REPO_ROOT,
    stdio: "inherit",
  });
  if (error) throw error;
  if (status !== 0) throw new Error(`${command} failed (exit ${status})`);
}

/** Bun signs its arm64 builds, but leaves x64 ones with a signature that no longer matches. */
function needsSigning(platform: Platform): boolean {
  return platform === "darwin-x64";
}

function compile(platform: Platform, output: string): void {
  run(process.execPath, [
    "build",
    ...COMPILE_OPTIONS,
    `--target=bun-${platform}`,
    `--outfile=${output}`,
    "cli/src/bun/main.ts",
  ]);
  if (needsSigning(platform)) {
    run("codesign", ["--force", "--sign", "-", output]);
  }
}

/** Compiles modmux for this computer into the file `output`. */
export function compileForThisComputer(output: string): void {
  requireBun();
  compile(currentPlatform(), output);
}

function compileIntoBin(platform: Platform): void {
  const extension = platform.startsWith("windows-") ? ".exe" : "";
  compile(platform, join(REPO_ROOT, "bin", `modmux-${platform}${extension}`));
}

if (import.meta.main) {
  requireBun();
  const platforms = toPlatforms(process.argv.slice(2));
  if (platforms.some(needsSigning) && process.platform !== "darwin") {
    throw new Error("darwin-x64 can only be compiled on macOS, which signs it");
  }
  platforms.forEach(compileIntoBin);
}
