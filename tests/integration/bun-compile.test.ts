import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { arch, os, runProcess } from "@modmux/platform";
import { assertEquals } from "@std/assert";
import { beforeAll, describe, test, vi } from "vitest";
import {
  winCredRead,
  winCredWrite,
} from "../../gateway/src/windows-credential.ts";
import { VERSION } from "../../cli/src/version.ts";
import { hideSavedSignIn } from "../support/copilot.ts";
import { makeTempDir, useTempHome } from "../support/temp-dir.ts";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const PROGRAM = join(
  REPO_ROOT,
  "bin",
  `modmux-${os}-${arch === "x86_64" ? "x64" : "arm64"}${os === "windows" ? ".exe" : ""}`,
);

async function runCompiled(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await promisify(execFile)(PROGRAM, args, { cwd });
  return stdout.trim();
}

// Only Bun can compile, so `pnpm test:bun` runs these.
describe.skipIf(!process.versions.bun)("modmux compiled with Bun", () => {
  beforeAll(async () => {
    // Not `execPath`: on Windows, Vitest runs Bun as "node.exe", which cannot compile.
    const { success, stderr } = await runProcess("bun", [
      join(REPO_ROOT, "scripts", "compile-bun.ts"),
    ]);
    if (!success) throw new Error(stderr);
  }, 120_000);

  test("reports its version", async () => {
    await useTempHome();
    assertEquals(
      await runCompiled(await makeTempDir(), "--version"),
      `Modmux v${VERSION}`,
    );
  });

  test("ignores .env and bunfig.toml in the current folder", async () => {
    await useTempHome();
    vi.stubEnv("MODMUX_UPDATE_CHECK_ENABLED", "false");
    const project = await makeTempDir();
    const otherConfig = join(project, "config");
    await mkdir(otherConfig);
    await writeFile(
      join(otherConfig, "config.json"),
      JSON.stringify({ modelMappingPolicy: "strict" }),
    );
    await writeFile(join(project, ".env"), `MODMUX_CONFIG_DIR=${otherConfig}`);
    await writeFile(join(project, "bunfig.toml"), 'preload = ["./preload.ts"]');
    await writeFile(join(project, "preload.ts"), 'console.log("preloaded");');

    assertEquals(
      await runCompiled(project, "model-policy"),
      "Model mapping policy: compatible",
    );
  });

  test.runIf(os === "windows")(
    "deletes a Windows credential without starting another program",
    async () => {
      const target = `modmux-test-${crypto.randomUUID()}`;
      await winCredWrite(target, "copilot", "made-up");
      await useTempHome();
      vi.stubEnv("MODMUX_UPDATE_CHECK_ENABLED", "false");
      vi.stubEnv("MODMUX_CREDENTIAL_TARGET", target);
      const path = process.env.PATH;
      hideSavedSignIn();
      await runCompiled(await makeTempDir(), "auth", "logout");
      vi.stubEnv("PATH", path);
      assertEquals(await winCredRead(target), null);
    },
    60_000,
  );
});
