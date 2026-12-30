import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { WindowsServiceManager } from "../../gateway/src/managers/windows.ts";
import { type Program, runProcessFrom } from "../support/programs.ts";
import { makeTempDir } from "../support/temp-dir.ts";

const runProcess = vi.hoisted(() => vi.fn());
vi.mock("@modmux/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@modmux/platform")>()),
  runProcess,
}));

const TASK_RUNNING = "267009";
const TASK_ENDED = "267014";
const TASK_NOT_FOUND = 0x80070002;
const SERVICE_NOT_FOUND = 36;

let dir: string;
let pidFile: string;
let manager: WindowsServiceManager;
/** The programs that exist, by the command that starts them. */
let programs: Record<string, Program>;
/** The last result of the task, or null if there is no task. */
let taskResult: string | null;
let createdTask: string;
/** The process that the task started last. It really runs. */
let daemon: ChildProcess | undefined;
let daemonStartDelayMs: number;
let daemonStart: NodeJS.Timeout | undefined;

function startDaemon(): void {
  daemon = spawn("sleep", ["30"], { stdio: "ignore" });
  writeFileSync(pidFile, `${daemon.pid}\n`);
}

const daemonIsRunning = () => daemon?.kill(0) ?? false;

const schtasks: Program = ([action, , , , xmlFile]) => {
  switch (action) {
    case "/create":
      createdTask = readFileSync(xmlFile, "utf8");
      taskResult = "0";
      return {};
    case "/run":
      taskResult = TASK_RUNNING;
      if (daemonStartDelayMs === 0) startDaemon();
      else daemonStart = setTimeout(startDaemon, daemonStartDelayMs);
      return {};
    case "/end":
      taskResult = TASK_ENDED;
      return {};
    case "/delete":
      taskResult = null;
      return {};
    case "/query":
      if (taskResult === null) return { code: TASK_NOT_FOUND };
      return { stdout: `"pc","${taskResult}"\n` };
    default:
      throw new Error(`Unexpected schtasks ${action}`);
  }
};

/** Only the process that the task started is modmux. */
const tasklist: Program = ([, filter]) =>
  daemonIsRunning() && filter === `PID eq ${daemon?.pid}`
    ? { stdout: '"modmux.exe","1"\n' }
    : {};

beforeEach(async () => {
  dir = join(await makeTempDir(), "é&");
  pidFile = join(dir, ".modmux", "service.pid");
  await mkdir(dir);
  await writeFile(join(dir, "modmux"), "");
  vi.stubEnv("PATH", `${dir}${delimiter}${process.env.PATH}`);
  vi.stubEnv("SystemRoot", dir);

  taskResult = null;
  createdTask = "";
  daemon = undefined;
  daemonStartDelayMs = 0;
  programs = {
    [join(dir, "System32", "whoami.exe")]: () => ({
      stdout: '"pc\\zoë","S-1-5-21-7"\n',
    }),
    "sc.exe": () => ({ code: SERVICE_NOT_FOUND }),
    "schtasks.exe": schtasks,
    "tasklist.exe": tasklist,
  };
  runProcess.mockImplementation(runProcessFrom(programs));
  manager = new WindowsServiceManager(dir);
});

afterEach(() => {
  vi.useRealTimers();
  clearTimeout(daemonStart);
  daemon?.kill("SIGKILL");
});

// The daemon is `sleep`, which Windows does not have.
describe.skipIf(process.platform === "win32")("WindowsServiceManager", () => {
  test("installs and starts a task for the current user", async () => {
    const result = await manager.install();
    expect(result.installed).toBe(true);
    expect(await manager.isRunning()).toBe(true);

    expect(createdTask).toBe(result.configContent);
    expect(createdTask.match(/<UserId>S-1-5-21-7<\/UserId>/g)).toHaveLength(2);
    expect(createdTask).toMatch(
      /--headless &#34;.*&#233;&#38;.*modmux&#34; --daemon --pid-file &#34;.*service\.pid&#34;/,
    );
    expect(await readdir(join(dir, ".modmux"))).not.toContain(
      "windows-task.xml",
    );
  });

  test("replaces and restarts the task when installed again", async () => {
    await manager.install();
    createdTask = "outdated";
    const result = await manager.install();
    expect(result.installed).toBe(true);
    expect(createdTask).toBe(result.configContent);
    expect(await manager.isRunning()).toBe(true);
  });

  test("stops and removes the task", async () => {
    await manager.install();
    expect(await manager.uninstall()).toEqual({ removed: true });
    expect(await manager.isInstalled()).toBe(false);
    expect(await manager.uninstall()).toEqual({ removed: false });
  });

  test("ends a daemon that has not written its PID yet", async () => {
    daemonStartDelayMs = 100;
    await manager.install();
    await manager.stop();
    expect(daemon?.pid).toBeDefined();
    expect(daemonIsRunning()).toBe(false);
  });

  test("reports a daemon it cannot find", async () => {
    await manager.install();
    await rm(pidFile);
    vi.useFakeTimers({ toFake: ["Date"] });
    const stopped = expect(manager.stop()).rejects.toThrow("Could not find");
    const advance = setInterval(() => vi.setSystemTime(Date.now() + 5_000), 50);
    await stopped;
    clearInterval(advance);
  });

  test("does not end a program that reused an old daemon's PID", async () => {
    const other = spawn("sleep", ["30"]);
    const otherEnded = once(other, "exit");
    await mkdir(join(dir, ".modmux"));
    await writeFile(pidFile, `${other.pid}\n`);
    daemonStartDelayMs = 100;
    await manager.install();
    await manager.stop();
    expect(daemon?.pid).toBeDefined();
    expect(daemonIsRunning()).toBe(false);

    other.kill("SIGKILL");
    expect(await otherEnded).toEqual([null, "SIGKILL"]); // Not modmux's SIGTERM
  });

  test("readProcess tells which process the task started", async () => {
    await manager.install();
    expect(await manager.readProcess()).toEqual({
      state: "running",
      pid: daemon?.pid,
    });
    await manager.stop();
    expect(await manager.readProcess()).toEqual({ state: "stopped" });
  });

  test("readProcess ignores the PID that an ended daemon left", async () => {
    await manager.install();
    const ended = spawn("true");
    await once(ended, "exit");
    await writeFile(pidFile, `${ended.pid}\n`);
    expect(await manager.readProcess()).toEqual({
      state: "running",
      pid: null,
    });
  });

  test("is not installed where schtasks is blocked", async () => {
    delete programs["schtasks.exe"];
    expect(await manager.isInstalled()).toBe(false);
    expect(await manager.isRunning()).toBe(false);
  });

  test("stops a daemon whose task no longer reports that it runs", async () => {
    await manager.install();
    taskResult = "-2147020576";
    expect(await manager.isRunning()).toBe(true);
    await manager.stop();
    expect(daemonIsRunning()).toBe(false);
  });

  test("does not guess when it cannot identify the daemon", async () => {
    await manager.install();
    taskResult = "-2147020576";
    programs["tasklist.exe"] = () => ({ code: 1 });
    programs.powershell = () => ({ code: 1 });
    expect(await manager.isInstalled()).toBe(true);
    await expect(manager.stop()).rejects.toThrow("Could not check whether");
    await expect(manager.checkRunning()).rejects.toThrow("Could not check");
    await expect(manager.uninstall()).rejects.toThrow("Could not check");
    expect(await manager.isInstalled()).toBe(true);
  });

  test("ignores the PID of a daemon that has ended", async () => {
    await manager.install();
    await manager.stop();
    await expect(readFile(pidFile)).rejects.toThrow("ENOENT");

    // Windows can give the PID of a daemon that crashed to this very command.
    await writeFile(pidFile, `${process.pid}\n`);
    programs["tasklist.exe"] = () => ({ stdout: '"modmux.exe","1"\n' });
    expect(await manager.isRunning()).toBe(false);
  });

  describe("when schtasks fails", () => {
    const block = () => {
      programs["schtasks.exe"] = () => ({ code: 5, stderr: "Access denied\n" });
    };

    test("does not report a running service as stopped or removed", async () => {
      await manager.install();
      block();
      expect(await manager.isInstalled()).toBe(true);
      expect(await manager.isRunning()).toBe(true);
      await manager.start(); // It already runs, so there is nothing to do.
      await expect(manager.stop()).rejects.toThrow("Access denied");
      await expect(manager.uninstall()).rejects.toThrow("Access denied");
      expect(daemonIsRunning()).toBe(true);
    });

    test("does not claim that the service is not installed", async () => {
      block();
      expect(await manager.isInstalled()).toBe(false);
      expect(await manager.isRunning()).toBe(false);
      expect(await manager.checkRunning()).toBe(false);
      await expect(manager.start()).rejects.toThrow("Access denied");
      await expect(manager.uninstall()).rejects.toThrow("Access denied");
      delete programs["schtasks.exe"];
      await expect(manager.uninstall()).rejects.toThrow("Could not check");
    });

    test("still removes the service of an older version", async () => {
      block();
      let removed = false;
      programs["sc.exe"] = ([action]) => {
        if (action === "delete") removed = true;
        else if (removed) return { code: SERVICE_NOT_FOUND };
        return { stdout: "STOPPED\n" };
      };
      expect(await manager.uninstall()).toEqual({ removed: true });
    });
  });

  test("reports why a task could not be created", async () => {
    programs["schtasks.exe"] = () => ({ code: 1, stderr: "Access denied\n" });
    await expect(manager.install()).rejects.toThrow("Access denied");
  });

  test("stops the service of an older version before removing it", async () => {
    let state = "RUNNING";
    let stateWhenDeleted: string | undefined;
    programs["sc.exe"] = ([action]) => {
      if (action === "stop") setTimeout(() => (state = "STOPPED"), 50);
      if (action === "delete") stateWhenDeleted = state;
      return { stdout: `${state}\n` };
    };
    expect(await manager.uninstall()).toEqual({ removed: true });
    expect(stateWhenDeleted).toBe("STOPPED");
  });

  test("explains how to remove an older service without rights to", async () => {
    programs["sc.exe"] = ([action]) => ({ code: action === "query" ? 0 : 5 });
    await expect(manager.install()).rejects.toThrow("sc.exe delete modmux");
    expect(await manager.isInstalled()).toBe(false);
  });
});
