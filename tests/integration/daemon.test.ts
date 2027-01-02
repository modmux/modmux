/** Integration tests for the daemon's lifecycle, run through the modmux CLI. */

import { chmod, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isPortFree, serveHttp } from "@modmux/platform";
import {
  assert,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from "vitest";
import { getDaemonPid, getDaemonPort } from "../../gateway/src/daemon.ts";
import { isDaemon } from "../../gateway/src/daemon-process.ts";
import { runModmux } from "../support/run-modmux.ts";
import { saveMadeUpSignIn } from "../support/sign-in.ts";
import { makeTempDir, useTempHome } from "../support/temp-dir.ts";
import { testedProgram } from "../support/tested-program.ts";

const HOST = "127.0.0.1";
const START_TIMEOUT_MS = 30_000;

let configDir: string;

beforeEach(async () => {
  configDir = join(await useTempHome(), ".modmux");
  vi.stubEnv("MODMUX_UPDATE_CHECK_ENABLED", "false");
});

/** Without `secret-tool` on PATH, modmux reads the sign-in from a file. */
async function hideCredentialStore(): Promise<void> {
  const programs = await makeTempDir();
  await symlink("/bin/cat", join(programs, "cat")); // Identifies the daemon
  vi.stubEnv("PATH", programs);
}

/** Runs `modmux start`, and ends the daemon with the test if it still runs. */
async function startModmux(): Promise<{ stdout: string; port: number }> {
  const { stdout, stderr, code } = await runModmux("start");
  const pid = await getDaemonPid();
  onTestFinished(async () => {
    if (pid !== null && (await isDaemon(pid))) process.kill(pid, "SIGKILL");
  });
  expect({ stderr, code }).toStrictEqual({ stderr: "", code: 0 });
  const port = await getDaemonPort();
  assert(port !== null, "modmux start did not leave a daemon running");
  return { stdout: stdout.trim(), port };
}

/**
 * Installs a login service that a stand-in for systemctl controls. The stand-in
 * runs `script` and logs its arguments to the file at the returned path.
 */
async function installFakeService(script = ""): Promise<string> {
  const home = dirname(configDir);
  const unitDir = join(home, ".config", "systemd", "user");
  await mkdir(unitDir, { recursive: true });
  await writeFile(join(unitDir, "modmux.service"), "");
  const calls = join(home, "systemctl-calls");
  const systemctl = join(await makeTempDir(), "systemctl");
  await writeFile(systemctl, `#!/bin/sh\necho "$@" >> "${calls}"\n${script}\n`);
  await chmod(systemctl, 0o755);
  vi.stubEnv("PATH", `${dirname(systemctl)}:${process.env.PATH}`);
  return calls;
}

/** Listens on a free port until the test ends or `stop` is called. */
async function occupyPort() {
  const handler = () => new Response("not modmux");
  const server = await serveHttp({ hostname: HOST, port: 0, handler });
  onTestFinished(server.stop);
  return server;
}

async function waitUntilHealthy(port: number): Promise<void> {
  await vi.waitFor(
    async () => {
      const response = await fetch(`http://${HOST}:${port}/health`);
      expect(response.status).toBe(200);
      expect((await response.json()).status).toBe("ok");
    },
    { timeout: 10_000, interval: 100 },
  );
}

// `modmux start` reads the saved sign-in, and only Linux can be kept away from
// the real one: macOS and Windows always use the system credential store.
describe.runIf(process.platform === "linux")("modmux start", () => {
  beforeEach(async () => {
    await hideCredentialStore();
    await saveMadeUpSignIn();
  });

  test(
    "serves on the configured port until modmux stop",
    { timeout: START_TIMEOUT_MS },
    async () => {
      const { port: freePort, stop } = await occupyPort();
      await stop();
      vi.stubEnv("MODMUX_PORT", String(freePort));

      const { stdout, port } = await startModmux();
      expect(port).toStrictEqual(freePort);
      expect(stdout).toBe(`Modmux is running on http://localhost:${port}`);
      await waitUntilHealthy(port);

      const stopped = await runModmux("stop");
      expect(stopped.stdout.trim()).toBe("Modmux stopped.");
      const assertPortIsFree = async () =>
        expect(await isPortFree(HOST, port)).toBe(true);
      // On a busy computer, Linux can close the port just after the process ended.
      if (testedProgram) await vi.waitFor(assertPortIsFree);
      else await assertPortIsFree();
    },
  );

  test(
    'replaces a refused "auto" in an earlier Codex setup',
    { timeout: START_TIMEOUT_MS },
    async () => {
      const { port: takenPort } = await occupyPort();
      vi.stubEnv("MODMUX_PORT", String(takenPort));
      const codexConfigPath = join(configDir, "codex.toml");
      await writeFile(
        codexConfigPath,
        'model = "auto"\nmodel_provider = "modmux"\n',
      );
      // An up-to-date endpoint, so that only the model needs a change.
      const entry = {
        agentName: "codex",
        configPath: codexConfigPath,
        backupPath: null,
        endpoint: `http://${HOST}:${takenPort + 1}`,
        appliedAt: "2026-12-01T00:00:00.000Z",
        validatedAt: null,
      };
      await writeFile(
        join(configDir, "config.json"),
        JSON.stringify({ agents: [entry] }),
      );

      const { port } = await startModmux();
      await waitUntilHealthy(port);

      const saved = await readFile(codexConfigPath, "utf8");
      expect(saved.includes("auto")).toBe(false);
    },
  );

  test(
    "does not start a second daemon",
    { timeout: START_TIMEOUT_MS },
    async () => {
      const { port: takenPort } = await occupyPort();
      vi.stubEnv("MODMUX_PORT", String(takenPort));
      const first = await startModmux();
      const second = await startModmux();
      expect(second.stdout).toBe(
        `Modmux is already running on http://localhost:${first.port}`,
      );
    },
  );

  test(
    "stop and restart fail while the daemon does not end",
    { timeout: START_TIMEOUT_MS },
    async () => {
      const { port: takenPort } = await occupyPort();
      vi.stubEnv("MODMUX_PORT", String(takenPort));
      const { port } = await startModmux();
      await waitUntilHealthy(port);
      const pid = await getDaemonPid();
      assert(pid !== null);
      process.kill(pid, "SIGSTOP");

      const results = await Promise.all([
        runModmux("stop"),
        runModmux("restart"),
      ]);
      for (const { stdout, stderr, code } of results) {
        expect({ stdout, code }).toStrictEqual({ stdout: "", code: 1 });
        expect(stderr).toMatch(/^Error: Modmux is still running/);
      }
      expect(await getDaemonPid()).toStrictEqual(pid);
    },
  );

  test("fails and starts nothing when the login service does not stop", async () => {
    const calls = await installFakeService("echo 'No bus' >&2; exit 1");
    for (const command of ["stop", "restart"]) {
      const { stdout, stderr, code } = await runModmux(command);
      expect({ stdout, code }).toStrictEqual({ stdout: "", code: 1 });
      expect(stderr).toMatch(/^Error: Could not reach systemd .*: No bus/);
    }
    const ran = await readFile(calls, "utf8");
    expect(ran.includes("--user start")).toBe(false);
  });

  test("does not start the login service when the config is not valid", async () => {
    const calls = await installFakeService();
    vi.stubEnv("MODMUX_PORT", "not-a-port");

    const { stderr, code } = await runModmux("restart");
    expect(code).toBe(1);
    expect(stderr).toMatch(/Invalid MODMUX_PORT/);
    const ran = await readFile(calls, "utf8");
    expect(ran).toMatch(/--user stop/);
    expect(ran.includes("--user start")).toBe(false);
  });

  test(
    "uses the next free port when the configured one is taken",
    { timeout: START_TIMEOUT_MS },
    async () => {
      const { port: takenPort } = await occupyPort();
      vi.stubEnv("MODMUX_PORT", String(takenPort));
      const { stdout, port } = await startModmux();
      assert(port > takenPort, `${port} is not above ${takenPort}`);
      expect(stdout).toMatch(new RegExp(`localhost:${port}$`));
      await waitUntilHealthy(port);
    },
  );
});

// On Windows, `modmux stop` would stop the service of the user running the tests.
test.skipIf(process.platform === "win32")(
  "modmux stop says when modmux is not running",
  async () => {
    const { stdout, code } = await runModmux("stop");
    expect(stdout.trim()).toBe("Modmux is not running.");
    expect(code).toBe(0);
  },
);
