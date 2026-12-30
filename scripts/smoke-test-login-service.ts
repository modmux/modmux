// smoke-test-login-service.ts — checks the real login service of a compiled modmux.
//
//   node scripts/smoke-test-login-service.ts bin/modmux-linux-x64
//
// Only for build.yml. It replaces the sign-in and the login service of the user
// who runs it, so it refuses to run anywhere but on GitHub's own runners, which
// are deleted afterwards.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  isRunning,
  prepareCommands,
  runTests,
  waitForHealth,
} from "./compiled-modmux.ts";
import { startFakeGitHub } from "./fake-github.ts";

const DEFAULT_PORT = 11435;
const HOUR_MS = 3_600_000;

const modmuxDir = join(homedir(), ".modmux");

function refuseUnlessDisposable(): void {
  const { GITHUB_ACTIONS, RUNNER_ENVIRONMENT } = process.env;
  if (GITHUB_ACTIONS !== "true" || RUNNER_ENVIRONMENT !== "github-hosted") {
    throw new Error("This test only runs on GitHub's own runners.");
  }
  if (existsSync(modmuxDir)) {
    throw new Error(`Modmux is already in use here: ${modmuxDir} exists.`);
  }
}

refuseUnlessDisposable();

const builtProgram = process.argv[2];
if (!builtProgram) throw new Error("Name the program to test");

const dir = await mkdtemp(join(tmpdir(), "modmux-login-service-"));
const programDir = join(dir, "bin");
const program = join(
  programDir,
  process.platform === "win32" ? "modmux.exe" : "modmux",
);
await mkdir(programDir);
await copyFile(builtProgram, program);
await saveMadeUpSignIn();

// Keeps the made-up token away from GitHub. The service itself does not get
// these variables, and sends nothing until an agent asks for something.
const github = await startFakeGitHub(dir);
const { modmux, expectModmux } = prepareCommands(program, {
  ...(process.env as Record<string, string>),
  ...github.env,
  PATH: [programDir, process.env.PATH].join(delimiter),
});

async function saveMadeUpSignIn(): Promise<void> {
  const token = {
    accessToken: "ghp_made_up",
    createdAt: Date.now(),
    expiresAt: Date.now() + HOUR_MS,
  };
  await mkdir(modmuxDir);
  if (process.platform === "darwin") {
    const entry = [
      "-s",
      "modmux",
      "-a",
      "copilot",
      "-w",
      JSON.stringify(token),
    ];
    execFileSync("security", ["add-generic-password", ...entry]);
  } else {
    await writeFile(
      join(modmuxDir, "tokens.json"),
      JSON.stringify({ copilot: token }),
      { mode: 0o600 },
    );
  }
}

const RUNNING = `Modmux is running on http://localhost:${DEFAULT_PORT}`;

const tests = {
  async "installs and starts the service"() {
    await expectModmux(["install-service"], { code: 0, says: RUNNING });
    const { code, output } = await modmux(["status"]);
    assert.equal(code, 0);
    assert.match(output, /Service: +Installed/);
    assert.match(output, /State: +Running/);
  },

  async "starts only once"() {
    const { pid } = await waitForHealth(DEFAULT_PORT);
    await expectModmux(["start"], { code: 0, says: "already running" });
    assert.equal((await waitForHealth(DEFAULT_PORT)).pid, pid);
  },

  async restarts() {
    const { pid } = await waitForHealth(DEFAULT_PORT);
    await expectModmux(["restart"], { code: 0, says: RUNNING });
    assert.ok(!isRunning(pid), "The old process still runs");
  },

  async "stops, and starts again"() {
    const { pid } = await waitForHealth(DEFAULT_PORT);
    await expectModmux(["stop"], { code: 0, says: "Modmux stopped." });
    assert.ok(!isRunning(pid), "The process still runs");
    await expectModmux(["status"], { code: 1, says: "Stopped" });
    await expectModmux(["start"], { code: 0, says: RUNNING });
  },

  // On Linux, this keeps the running process.
  async "can be installed again while it runs"() {
    await expectModmux(["install-service"], { code: 0, says: RUNNING });
  },

  async "uninstalls the service while it runs"() {
    const { pid } = await waitForHealth(DEFAULT_PORT);
    await expectModmux(["uninstall-service"], { code: 0, says: "removed" });
    assert.ok(!isRunning(pid), "The process still runs");
    await expectModmux(["status"], { code: 1, says: "Not installed" });
    await expectModmux(["uninstall-service"], {
      code: 0,
      says: "is not installed",
    });
  },
};

const passed = await runTests(tests, join(modmuxDir, "modmux.log"));
process.exit(passed ? 0 : 1);
