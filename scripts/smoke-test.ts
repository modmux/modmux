// smoke-test.ts — checks that a compiled modmux works on this system.
//
//   node scripts/smoke-test.ts bin/modmux-linux-x64
//
// It runs the program as users do, with a made-up GitHub and Copilot instead of
// the real ones. It uses its own home folder and ports, so it does not change an
// installed modmux. On Windows, all home folders share one login service, so it
// refuses to run where modmux has one. In a container, use `docker run --init`,
// or ended processes seem to keep running.

import assert from "node:assert/strict";
import { once } from "node:events";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { type AddressInfo, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import {
  isRunning,
  prepareCommands,
  runTests,
  waitForHealth,
} from "./compiled-modmux.ts";
import {
  ANSWER,
  GITHUB_TOKEN,
  sha256Of,
  startFakeGitHub,
} from "./fake-github.ts";

const REQUEST_TIMEOUT_MS = 30_000;
const isWindows = process.platform === "win32";

/** Settings of modmux and Bun, folders outside HOME, and proxies. */
const CHANGES_MODMUX = /^(MODMUX|BUN|NODE|XDG)_|_PROXY$/i;

/** Exit codes that mean "nothing there" from programs that reach outside HOME. */
const STAND_INS = {
  security: 44,
  launchctl: 113,
  systemctl: 1,
  busctl: 1,
  "secret-tool": 1,
};

const builtProgram = process.argv[2];
if (!builtProgram) throw new Error("Name the program to test");

const { version } = JSON.parse(
  await readFile(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };

const dir = await mkdtemp(join(tmpdir(), "modmux-smoke-test-"));
const home = join(dir, "home");
const programDir = join(dir, "bin");
const program = join(programDir, isWindows ? "modmux.exe" : "modmux");
await mkdir(join(home, ".modmux"), { recursive: true });
await mkdir(programDir);
await copyFile(builtProgram, program);

const github = await startFakeGitHub(dir);
const port = await findFreePort();
await writeFile(join(home, ".modmux", "config.json"), JSON.stringify({ port }));

const env: Record<string, string> = {
  ...(isWindows ? windowsEnv() : await posixEnv()),
  ...github.env,
  HOME: home,
  USERPROFILE: home,
  MODMUX_CREDENTIAL_TARGET: "modmux-smoke-test",
  MODMUX_GITHUB_TOKEN: GITHUB_TOKEN,
};

const { modmux, expectModmux } = prepareCommands(program, env);

/**
 * Keeps the other variables of the user: without some of them, PowerShell takes
 * over 20 seconds to start a program on GitHub's runners.
 */
function windowsEnv(): Record<string, string> {
  const others = Object.entries(process.env).filter(
    ([name]) => !CHANGES_MODMUX.test(name) && name.toUpperCase() !== "PATH",
  );
  const system32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  return {
    ...(Object.fromEntries(others) as Record<string, string>),
    PATH: [system32, join(system32, "WindowsPowerShell", "v1.0")].join(
      delimiter,
    ),
  };
}

async function posixEnv(): Promise<Record<string, string>> {
  const standInDir = join(dir, "stand-ins");
  await mkdir(standInDir);
  for (const [name, code] of Object.entries(STAND_INS)) {
    await writeFile(join(standInDir, name), `#!/bin/sh\nexit ${code}\n`, {
      mode: 0o755,
    });
  }
  return { PATH: [standInDir, "/usr/bin", "/bin"].join(delimiter) };
}

async function listen(onPort: number): Promise<Server> {
  const server = createServer();
  server.listen(onPort, "127.0.0.1");
  await once(server, "listening");
  return server;
}

async function findFreePort(): Promise<number> {
  const server = await listen(0);
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, "close");
  return port;
}

/** Asks for an answer as an agent does. */
function ask(path: string, options: object = {}): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "gpt-4o",
      max_tokens: 50,
      messages: [{ role: "user", content: "Say hello" }],
      ...options,
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

async function expectStopped(pid: number): Promise<void> {
  await expectModmux(["stop"], { code: 0, says: "Modmux stopped." });
  assert.ok(!isRunning(pid), `Process ${pid} still runs after "stop"`);
  await expectModmux(["status"], { code: 1, says: "Not running" });
}

const tests = {
  async "shows its version and help"() {
    await expectModmux(["--version"], { code: 0, says: `Modmux v${version}` });
    await expectModmux(["--help"], { code: 0, says: "Usage: modmux" });
  },

  // First of the tests that could change an installed modmux.
  async "does not find an installed modmux"() {
    await expectModmux(["status"], { code: 1, says: "Not installed" });
  },

  async "starts, and says so"() {
    await expectModmux(["start"], {
      code: 0,
      says: `Modmux is running on http://localhost:${port}`,
    });
    const health = await waitForHealth(port);
    assert.equal(health.status, "ok");
    assert.equal(health.version, version);
    await expectModmux(["status"], {
      code: 0,
      says: `Running at http://localhost:${port}`,
    });
  },

  async "answers a request"() {
    const response = await ask("/v1/chat/completions");
    assert.equal(response.status, 200);
    const { choices } = await response.json();
    assert.equal(choices[0].message.content, ANSWER.join(""));
  },

  async "streams an answer as it arrives"() {
    const { promise, resolve } = Promise.withResolvers<void>();
    github.secondPartAllowed = promise;
    const response = await ask("/v1/messages", { stream: true });
    assert.equal(response.status, 200);
    let text = "";
    for await (const part of response.body!.pipeThrough(
      new TextDecoderStream(),
    )) {
      text += part;
      if (text.includes(ANSWER[0])) resolve();
    }
    assert.ok(text.includes(ANSWER[1]), text);
    assert.ok(text.includes("message_stop"), text);
  },

  async "starts only once"() {
    const { pid } = await waitForHealth(port);
    await expectModmux(["start"], {
      code: 0,
      says: "Modmux is already running",
    });
    assert.equal((await waitForHealth(port)).pid, pid);
  },

  async restarts() {
    const before = await waitForHealth(port);
    await expectModmux(["restart"], { code: 0, says: "Modmux is running on" });
    assert.notEqual((await waitForHealth(port)).pid, before.pid);
    assert.ok(!isRunning(before.pid), "The old process still runs");
  },

  async "refuses a damaged upgrade"() {
    const { pid } = await waitForHealth(port);
    const contents = await readFile(program);
    github.release = {
      tag: "v999.0.0",
      assetName: basename(builtProgram),
      program: contents.subarray(0, 1000),
      sha256: sha256Of(contents),
    };
    await expectModmux(["upgrade"], {
      code: 1,
      says: "Your installed version was not changed",
    });
    assert.equal(sha256Of(await readFile(program)), sha256Of(contents));
    assert.equal((await waitForHealth(port)).pid, pid);
  },

  // The new program is the same one, because no newer one exists yet.
  async "upgrades itself while it runs"() {
    const before = await waitForHealth(port);
    const contents = await readFile(program);
    github.release!.program = contents;
    await expectModmux(["upgrade"], {
      code: 0,
      says: "Modmux upgraded to v999.0.0",
    });
    github.release = null;
    assert.notEqual((await waitForHealth(port)).pid, before.pid);
    assert.ok(!isRunning(before.pid), "The old process still runs");
  },

  async "stops, and leaves nothing behind"() {
    await expectStopped((await waitForHealth(port)).pid);
    await expectModmux(["stop"], { code: 0, says: "Modmux is not running." });
    assert.deepEqual(await readdir(programDir), [basename(program)]);
  },

  async "says so without internet access"() {
    github.online = false;
    await expectModmux(["start"], { code: 0, says: "Modmux is running on" });
    const { pid } = await waitForHealth(port);
    const response = await ask("/v1/chat/completions");
    assert.equal(response.status, 503);
    await expectStopped(pid);
  },

  async "uses the next port if its own is taken"() {
    const otherProgram = await listen(port);
    try {
      const { code, output } = await modmux(["start"]);
      assert.equal(code, 0);
      const usedPort = Number(/http:\/\/localhost:(\d+)/.exec(output)?.[1]);
      assert.ok(usedPort > port, `It uses port ${usedPort}`);
      await expectStopped((await waitForHealth(usedPort)).pid);
    } finally {
      otherProgram.close();
    }
  },

  // Runs last and offline, so that it can never start a real sign-in.
  async "does not start without a sign-in"() {
    assert.ok(!github.online);
    await expectModmux(
      ["start"],
      { code: 1, says: "Authentication failed" },
      { MODMUX_GITHUB_TOKEN: "" },
    );
    await expectModmux(["status"], { code: 1, says: "Not running" });
  },
};

const passed = await runTests(tests, join(home, ".modmux", "modmux.log"));
if (!passed) await modmux(["stop"]);
// Windows can keep a program locked for a moment after it ended.
await rm(dir, { recursive: true, force: true, maxRetries: 20 });
process.exit(passed ? 0 : 1);
