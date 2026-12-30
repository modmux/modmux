import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { arch, os, runProcess } from "@modmux/platform";
import {
  assertArrayIncludes,
  assertEquals,
  assertStringIncludes,
} from "@std/assert";
import { beforeAll, describe, onTestFinished, test, vi } from "vitest";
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

const READ_INVALID_MEMORY = `
  import { read } from "bun:ffi";
  read.u8(8);
`;

const CRASH_TIMEOUT_MS = 10_000;

/**
 * Leaves the memory out of a core dump. Bun reserves over 5 GB, and Linux writes
 * all of it when it sends the dump to another program, as Ubuntu does.
 */
const WITHOUT_MEMORY_DUMP = [
  "/bin/sh",
  "-c",
  'echo 0 > /proc/self/coredump_filter; exec "$0" "$@"',
];

/** Runs a program that must crash inside Bun, and has its report sent to `reportUrl`. */
async function crash(
  program: string,
  args: string[],
  cwd: string,
  reportUrl: string,
): Promise<void> {
  // Turns reports on, also on Linux, where Bun sends none by default.
  vi.stubEnv("BUN_CRASH_REPORT_URL", reportUrl);
  // Without that address, Bun must not send a real report instead.
  vi.stubEnv("BUN_ENABLE_CRASH_REPORTING", "0");
  const [command, ...commandArgs] = [
    ...(os === "linux" ? WITHOUT_MEMORY_DUMP : []),
    program,
    ...args,
  ];
  const { stderr, killed } = await promisify(execFile)(command, commandArgs, {
    cwd,
    timeout: CRASH_TIMEOUT_MS,
    killSignal: "SIGKILL",
  }).then(
    () => ({ stderr: "", killed: false }),
    (error: { stderr?: string; killed?: boolean }) => error,
  );
  assertEquals(killed, false, `${program} did not end in time`);
  assertStringIncludes(stderr ?? "", "Bun has crashed");
}

/** Records the first part of the path of each request, until the test ends. */
async function startReportServer(): Promise<{ url: string; names: string[] }> {
  const names: string[] = [];
  const server = createServer((request, response) => {
    names.push(request.url?.split("/")[1] ?? "");
    response.end();
  });
  onTestFinished(() => {
    server.close();
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, names };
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

  test("sends no report when Bun crashes", async () => {
    await useTempHome();
    vi.stubEnv("NO_PROXY", "127.0.0.1");
    const dir = await makeTempDir();
    await writeFile(join(dir, "crash.ts"), READ_INVALID_MEMORY);
    const { url, names } = await startReportServer();

    vi.stubEnv("BUN_OPTIONS", "--preload=./crash.ts");
    await crash(PROGRAM, ["--version"], dir, `${url}/modmux`);
    vi.stubEnv("BUN_OPTIONS", undefined);
    // Bun itself does send one. Its arrival shows that the server would have
    // received an earlier one from modmux.
    // On Windows, the program that sends it keeps its current folder in use, so
    // that must not be the temporary one.
    await crash("bun", [join(dir, "crash.ts")], REPO_ROOT, `${url}/bun`);
    await vi.waitFor(() => assertArrayIncludes(names, ["bun"]), 30_000);
    assertEquals(names, ["bun"]);
  }, 60_000);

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
