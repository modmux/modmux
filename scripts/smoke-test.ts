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
import { spawn } from "node:child_process";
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
import { setTimeout as sleep } from "node:timers/promises";
import {
  ANSWER,
  GITHUB_TOKEN,
  sha256Of,
  startFakeGitHub,
} from "./fake-github.ts";

const COMMAND_TIMEOUT_MS = 60_000;
const START_TIMEOUT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 30_000;
const isWindows = process.platform === "win32";

/** Exit codes that mean "nothing there" from programs that reach outside HOME. */
const STAND_INS = {
  security: 44,
  launchctl: 113,
  systemctl: 1,
  busctl: 1,
  "secret-tool": 1,
};

interface CommandResult {
  code: number | null;
  output: string;
}

interface Health {
  status: string;
  pid: number;
  version: string;
}

const builtProgram = process.argv[2];
if (!builtProgram) throw new Error("Name the program to test");

const { version } = JSON.parse(
  await readFile(new URL("../deno.json", import.meta.url), "utf8"),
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

/** Only what Windows and PowerShell need, so no setting of the user applies. */
function windowsEnv(): Record<string, string> {
  const names = [
    "SystemRoot",
    "SystemDrive",
    "ComSpec",
    "PATHEXT",
    "TEMP",
    "TMP",
  ];
  const system32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  return {
    ...Object.fromEntries(names.map((name) => [name, process.env[name] ?? ""])),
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

async function modmux(
  args: string[],
  extraEnv: Record<string, string> = {},
): Promise<CommandResult> {
  const child = spawn(program, args, {
    env: { ...env, ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: COMMAND_TIMEOUT_MS,
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (text: string) => (output += text));
  }
  // "exit", because "close" would also wait for the daemon it may leave running.
  const [code] = (await once(child, "exit")) as [number | null];
  await sleep(50); // For the last output
  console.log(`  $ modmux ${args.join(" ")} (exit ${code})`);
  console.log(output.trim().replace(/^/gm, "    "));
  return { code, output };
}

async function expectModmux(
  args: string[],
  { code, says }: { code: number; says: string },
  extraEnv?: Record<string, string>,
): Promise<void> {
  const result = await modmux(args, extraEnv);
  assert.equal(result.code, code, `Exit code of modmux ${args.join(" ")}`);
  assert.ok(result.output.includes(says), `The output does not say "${says}"`);
}

/** Waits until modmux answers: it says that it runs once its process exists. */
async function waitForHealth(onPort = port): Promise<Health> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    try {
      const response = await fetch(`http://127.0.0.1:${onPort}/health`);
      return (await response.json()) as Health;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await sleep(100);
    }
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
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

const tests: Record<string, () => Promise<void>> = {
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
    const health = await waitForHealth();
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
    const { pid } = await waitForHealth();
    await expectModmux(["start"], {
      code: 0,
      says: "Modmux is already running",
    });
    assert.equal((await waitForHealth()).pid, pid);
  },

  async restarts() {
    const before = await waitForHealth();
    await expectModmux(["restart"], { code: 0, says: "Modmux is running on" });
    assert.notEqual((await waitForHealth()).pid, before.pid);
    assert.ok(!isRunning(before.pid), "The old process still runs");
  },

  async "refuses a damaged upgrade"() {
    const { pid } = await waitForHealth();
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
    assert.equal((await waitForHealth()).pid, pid);
  },

  // The new program is the same one, because no newer one exists yet.
  async "upgrades itself while it runs"() {
    const before = await waitForHealth();
    const contents = await readFile(program);
    github.release!.program = contents;
    await expectModmux(["upgrade"], {
      code: 0,
      says: "Modmux upgraded to v999.0.0",
    });
    github.release = null;
    assert.notEqual((await waitForHealth()).pid, before.pid);
    assert.ok(!isRunning(before.pid), "The old process still runs");
  },

  async "stops, and leaves nothing behind"() {
    await expectStopped((await waitForHealth()).pid);
    await expectModmux(["stop"], { code: 0, says: "Modmux is not running." });
    assert.deepEqual(await readdir(programDir), [basename(program)]);
  },

  async "says so without internet access"() {
    github.online = false;
    await expectModmux(["start"], { code: 0, says: "Modmux is running on" });
    const { pid } = await waitForHealth();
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

async function showLog(): Promise<void> {
  const log = join(home, ".modmux", "modmux.log");
  console.error(`modmux.log:\n${await readFile(log, "utf8").catch(String)}`);
}

let failed = false;
const startedAt = Date.now();
try {
  for (const [name, test] of Object.entries(tests)) {
    console.log(`\n${name}`);
    await test();
  }
  const seconds = ((Date.now() - startedAt) / 1000).toFixed(0);
  console.log(
    `\nAll ${Object.keys(tests).length} tests passed in ${seconds} s.`,
  );
} catch (error) {
  failed = true;
  console.error("\nFAILED:", error);
  await showLog();
} finally {
  if (failed) await modmux(["stop"]);
  // Windows can keep a program locked for a moment after it ended.
  await rm(dir, { recursive: true, force: true, maxRetries: 20 });
}
process.exit(failed ? 1 : 0);
