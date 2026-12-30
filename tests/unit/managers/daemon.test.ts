import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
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
vi.mock("../../../gateway/src/background-process.ts", async (original) => ({
  ...(await original<object>()),
  findFreePort: (port: number) => Promise.resolve(port),
  spawnDetached,
}));

/** How the tests' own runtime starts modmux from source. */
const sourceArgs = vi.hoisted((): string[] => []);
const isPortListening = vi.hoisted(() => vi.fn());
vi.mock("@modmux/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@modmux/platform")>()),
  isPortListening,
  sourceArgs,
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

/** Writes a program that keeps running to `script`, in a new folder. */
async function writeDaemonScript(script: string): Promise<string> {
  const path = join(await makeTempDir(), script);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, STAY_RUNNING);
  return path;
}

/** Starts a program that looks like the daemon when run from `script`. */
async function startDaemonFrom(script: string) {
  return startProgram(process.execPath, [
    await writeDaemonScript(script),
    "--daemon",
  ]);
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

/** Starts a daemon that runs `onSigterm`, in shell code, instead of ending. */
async function startStubbornDaemon(onSigterm: string, name = "modmux") {
  const dir = await makeTempDir();
  const path = join(dir, name);
  const ready = join(dir, "ready");
  await writeFile(
    path,
    `trap '${onSigterm}' TERM\n: > "${ready}"\nwhile :; do sleep 0.05; done\n`,
  );
  const daemon = await startProgram("/bin/sh", [path, "--daemon"]);
  await vi.waitFor(() => access(ready));
  return daemon;
}

const isRunning = (program: ChildProcess) =>
  program.exitCode === null && program.signalCode === null;

describe.skipIf(process.platform === "win32")("daemon", () => {
  beforeEach(async () => {
    const dir = join(await useTempHome(), ".modmux");
    await mkdir(dir);
    pidFile = join(dir, "modmux.pid");
    spawnDetached.mockReset();
    isPortListening.mockReset().mockResolvedValue(false);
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

  test.each(["mm.mjs", "a -b/modmux.mjs", "José/mm.mjs"])(
    "keeps track of a daemon that it started from %s",
    async (script) => {
      const path = await writeDaemonScript(script);
      sourceArgs.splice(0, Infinity, path);
      onTestFinished(() => void sourceArgs.splice(0));
      const started = Promise.withResolvers<ChildProcess>();
      spawnDetached.mockImplementation(async (command, args) => {
        const program = await startProgram(command, args);
        started.resolve(program);
        return program.pid;
      });
      const { port } = await startDaemon();
      const daemon = await started.promise;

      // Another copy of modmux can run from elsewhere, and without a locale.
      sourceArgs.splice(0);
      vi.stubEnv("LANG", undefined);
      vi.stubEnv("LC_ALL", "C");
      expect(await getDaemonPid()).toBe(daemon.pid);
      expect(await startDaemon()).toEqual({ already: true, port });
      const ended = once(daemon, "exit");
      expect(await stopDaemon()).toBe(true);
      expect(await ended).toEqual([null, "SIGTERM"]);
    },
  );

  test("does not stop another program whose name was recorded", async () => {
    const other = await startDaemonFrom("mm.mjs");
    const recorded = `${process.execPath} /elsewhere/mm.mjs --daemon`;
    await writeFile(pidFile, `${other.pid}\n11436\n${recorded}\n`);
    expect(await stopDaemon()).toBe(false);
    expect(isRunning(other)).toBe(true);
    await expect(readFile(pidFile)).rejects.toThrow("ENOENT");
  });

  test("keeps an older PID file whose process might be modmux", async () => {
    isPortListening.mockResolvedValue(true);
    const daemon = await startStubbornDaemon("exit", "mm");
    await writeFile(pidFile, `${daemon.pid}\n`);
    expect(await getDaemonPid()).toBe(daemon.pid);
    await expect(startDaemon()).rejects.toThrow(`process ${daemon.pid}`);
    await expect(stopDaemon()).rejects.toThrow(`process ${daemon.pid}`);
    expect(isRunning(daemon)).toBe(true);
    expect(await readFile(pidFile, "utf8")).toBe(`${daemon.pid}\n`);
  });

  test("checks an older PID file even if the config is not valid", async () => {
    const other = await startStubbornDaemon("exit", "other");
    await writeFile(pidFile, `${other.pid}\n`);
    vi.stubEnv("MODMUX_PORT", "not-a-port");
    expect(await stopDaemon()).toBe(false);
    expect(isRunning(other)).toBe(true);
  });

  test.each([
    ["status", getDaemonPid, null],
    ["stop", stopDaemon, false],
  ])("%s keeps the PID file of a daemon that just started", async (...args) => {
    const [, command, notRunning] = args;
    const other = await startStubbornDaemon("exit", "other");
    const daemon = await startDaemonFrom("modmux.mjs");
    await writeFile(pidFile, `${other.pid}\n`);
    isPortListening.mockImplementationOnce(async () => {
      await writeFile(pidFile, `${daemon.pid}\n11435\n`);
      return false;
    });
    expect(await command()).toBe(notRunning);
    expect(await getDaemonPid()).toBe(daemon.pid);
  });

  test("starts when an older PID file names a program without the port", async () => {
    const other = await startStubbornDaemon("exit", "other");
    await writeFile(pidFile, `${other.pid}\n`);
    const daemon = await startDaemonFrom("modmux.mjs");
    spawnDetached.mockResolvedValue(daemon.pid);
    expect((await startDaemon()).already).toBe(false);
    expect(isRunning(other)).toBe(true);
  });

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

  test("reports a daemon that does not stop, and can stop it later", async () => {
    const daemon = await startStubbornDaemon(":");
    await writeFile(pidFile, `${daemon.pid}\n11436\n`);
    await expect(stopDaemon(300)).rejects.toThrow(
      `still running (process ${daemon.pid})`,
    );
    expect(await readFile(pidFile, "utf8")).toBe(`${daemon.pid}\n11436\n`);
    expect((await startDaemon()).already).toBe(true);

    daemon.kill("SIGKILL");
    await once(daemon, "exit");
    expect(await stopDaemon()).toBe(false);
    await expect(readFile(pidFile)).rejects.toThrow("ENOENT");
  });

  test("has stopped once another program has the PID", async () => {
    const daemon = await startStubbornDaemon("exec sleep 30");
    await writeFile(pidFile, `${daemon.pid}\n11436\n`);
    expect(await stopDaemon()).toBe(true);
    expect(isRunning(daemon)).toBe(true);
    await expect(readFile(pidFile)).rejects.toThrow("ENOENT");
  });

  test("reports a daemon it may not signal, and keeps the PID file", async () => {
    const daemon = await startDaemonFrom("modmux.mjs");
    await writeFile(pidFile, `${daemon.pid}\n11436\n`);
    // As for a daemon that another user started.
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    });
    onTestFinished(() => kill.mockRestore());
    await expect(stopDaemon()).rejects.toThrow("kill EPERM");
    expect(await getDaemonPid()).toBe(daemon.pid);
  });

  test("has stopped if the daemon ends just before the signal", async () => {
    const daemon = await startDaemonFrom("modmux.mjs");
    await writeFile(pidFile, `${daemon.pid}\n11436\n`);
    const realKill = process.kill.bind(process);
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (signal !== "SIGTERM") return realKill(pid, signal);
      realKill(pid, "SIGKILL");
      execFileSync("sleep", ["0.3"]);
      throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    });
    onTestFinished(() => kill.mockRestore());
    expect(await stopDaemon()).toBe(true);
    await expect(readFile(pidFile)).rejects.toThrow("ENOENT");
  });
});
