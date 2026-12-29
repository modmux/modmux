import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import {
  getDaemonPid,
  getDaemonPort,
  startDaemon,
  stopDaemon,
} from "../../../gateway/src/daemon.ts";
import { makeTempDir, useTempHome } from "../../support/temp-dir.ts";

const spawnDetached = vi.hoisted(() => vi.fn());
vi.mock("../../../gateway/src/background-process.ts", () => ({
  findFreePort: (port: number) => Promise.resolve(port),
  spawnDetached,
}));

const STAY_RUNNING = "setInterval(() => {}, 1000)";

let pidFile: string;

async function startProgram(
  command: string,
  args: string[],
): Promise<ChildProcess & { pid: number }> {
  const program = spawn(command, args, { stdio: "ignore" });
  onTestFinished(() => void program.kill("SIGKILL"));
  await once(program, "spawn");
  return program as ChildProcess & { pid: number };
}

/** Starts a program that looks like the daemon when run from `script`. */
async function startDaemonFrom(script: string) {
  const path = join(await makeTempDir(), script);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, STAY_RUNNING);
  return startProgram(process.execPath, [path, "--daemon"]);
}

async function endedProgramPid(): Promise<number> {
  const program = await startProgram("sleep", ["30"]);
  program.kill();
  await once(program, "exit");
  return program.pid;
}

/** Puts only `programs` on PATH, as in a minimal container. */
async function limitPathTo(programs: Record<string, string>): Promise<void> {
  const dir = await makeTempDir();
  for (const [name, target] of Object.entries(programs)) {
    await symlink(target, join(dir, name));
  }
  vi.stubEnv("PATH", dir);
}

const isRunning = (program: ChildProcess) =>
  program.exitCode === null && program.signalCode === null;

describe.skipIf(process.platform === "win32")("daemon", () => {
  beforeEach(async () => {
    const dir = join(await useTempHome(), ".modmux");
    await mkdir(dir);
    pidFile = join(dir, "modmux.pid");
    spawnDetached.mockReset();
  });

  test("is not running without a PID file", async () => {
    expect(await getDaemonPid()).toBe(null);
    expect(await getDaemonPort()).toBe(null);
    expect(await stopDaemon()).toBe(false);
  });

  test("is not running when the recorded process has ended", async () => {
    const pid = await endedProgramPid();
    await writeFile(pidFile, `${pid}\n11436\n`);
    expect(await getDaemonPort()).toBe(null);
    expect(await stopDaemon()).toBe(false);
    await expect(readFile(pidFile)).rejects.toThrow("ENOENT");
  });

  test.each([
    ["sleep", ["30"]],
    [process.execPath, ["-e", STAY_RUNNING, "modmux"]],
    [process.execPath, ["-e", STAY_RUNNING, "--", "other", "--daemon"]],
    [process.execPath, ["-e", STAY_RUNNING, "--", "/tmp/modmux", "--daemon"]],
  ])("does not stop another program with the PID: %s %j", async (cmd, args) => {
    const other = await startProgram(cmd, args);
    await writeFile(pidFile, `${other.pid}\n11436\n`);
    expect(await getDaemonPort()).toBe(null);
    expect(await stopDaemon()).toBe(false);
    expect(await getDaemonPid()).toBe(null);
    expect(isRunning(other)).toBe(true);
  });

  test("starts when another program has the recorded PID", async () => {
    const other = await startProgram("sleep", ["30"]);
    await writeFile(pidFile, `${other.pid}\n11436\n`);
    const daemon = await startDaemonFrom("modmux.mjs");
    spawnDetached.mockResolvedValue(daemon.pid);
    expect((await startDaemon()).already).toBe(false);
    expect(await getDaemonPid()).toBe(daemon.pid);
    expect(isRunning(other)).toBe(true);
  });

  test.each(["modmux.mjs", "modmux-linux-x64.mjs", "cli/src/main.ts"])(
    "finds and stops a daemon run from %s",
    async (script) => {
      const daemon = await startDaemonFrom(script);
      await writeFile(pidFile, `${daemon.pid}\n11436\n`);
      expect(await startDaemon()).toEqual({ already: true, port: 11436 });
      expect(await getDaemonPid()).toBe(daemon.pid);
      const ended = once(daemon, "exit");
      expect(await stopDaemon()).toBe(true);
      expect(await ended).toEqual([null, "SIGTERM"]);
    },
  );

  test("stops a daemon whose PID file has no port", async () => {
    const daemon = await startDaemonFrom("modmux.mjs");
    await writeFile(pidFile, `${daemon.pid}`);
    expect(await getDaemonPort()).toBe(null);
    expect(await stopDaemon()).toBe(true);
  });

  test("finds a daemon without the kill program", async () => {
    const daemon = await startDaemonFrom("modmux.mjs");
    await writeFile(pidFile, `${daemon.pid}\n11436\n`);
    await limitPathTo({ cat: "/bin/cat", ps: "/bin/ps" });
    expect(await getDaemonPid()).toBe(daemon.pid);
  });

  test("keeps the PID file when it cannot tell which program has the PID", async () => {
    const other = await startProgram("sleep", ["30"]);
    await writeFile(pidFile, `${other.pid}\n11436\n`);
    await limitPathTo({});
    await expect(stopDaemon()).rejects.toThrow(`process ${other.pid}`);
    expect(isRunning(other)).toBe(true);
    expect(await readFile(pidFile, "utf8")).toBe(`${other.pid}\n11436\n`);
  });

  test("reports and starts a daemon it cannot identify", async () => {
    const daemon = await startDaemonFrom("modmux.mjs");
    spawnDetached.mockResolvedValue(daemon.pid);
    await limitPathTo({});
    const { already, port } = await startDaemon();
    expect(already).toBe(false);
    expect(await getDaemonPid()).toBe(daemon.pid);
    expect(await getDaemonPort()).toBe(port);
  });
});
