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

function currentPlatform(): string {
  const os = process.platform === "win32" ? "windows" : process.platform;
  return `${os}-${process.arch}`;
}

function toPlatforms(names: string[]): Platform[] {
  if (names.length === 0) return toPlatforms([currentPlatform()]);
  if (names.length === 1 && names[0] === "all") return [...PLATFORMS];
  return names.map((name) => {
    if (isPlatform(name)) return name;
    throw new Error(
      `Unknown platform "${name}". Use "all" or: ${PLATFORMS.join(", ")}`,
    );
  });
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

function compile(platform: Platform): void {
  const extension = platform.startsWith("windows-") ? ".exe" : "";
  const output = join(REPO_ROOT, "bin", `modmux-${platform}${extension}`);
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

if (!process.versions.bun) throw new Error("Run this script with Bun");
const platforms = toPlatforms(process.argv.slice(2));
if (platforms.some(needsSigning) && process.platform !== "darwin") {
  throw new Error("darwin-x64 can only be compiled on macOS, which signs it");
}
for (const platform of platforms) compile(platform);
