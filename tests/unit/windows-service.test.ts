import { spawn } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { WindowsServiceManager } from "../../gateway/src/managers/windows.ts";

let dir: string;
let manager: WindowsServiceManager;

/** Puts a program on PATH that runs `script`. */
async function installProgram(name: string, script: string): Promise<void> {
  const path = join(dir, name);
  await writeFile(path, `#!/bin/sh\n${script}\n`);
  await chmod(path, 0o755);
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "modmux-windows-é&-"));
  vi.stubEnv("PATH", `${dir}${delimiter}${process.env.PATH}`);
  vi.stubEnv("SystemRoot", dir);
  await mkdir(join(dir, "System32"));
  await installProgram("System32/whoami.exe", `echo '"pc\\zoë","S-1-5-21-7"'`);
  await installProgram("modmux", "");
  await installProgram("sc.exe", "exit 36");
  // A task exists while the file "task" does. Its content is the last result.
  // Only the last byte of an exit code survives here, so 2 is 0x80070002.
  await installProgram(
    "schtasks.exe",
    `cd "${dir}"
    case "$1" in
      /create) cp "$5" created.xml; echo 0 > task ;;
      /run) echo 267009 > task
        (sleep \${START_DELAY:-0}; sleep 30 & echo $! | tee daemon > .modmux/service.pid) > /dev/null 2>&1 & ;;
      /end) echo 267014 > task ;;
      /delete) rm task ;;
      /query) test -f task || exit 2; echo "\\"pc\\",\\"$(cat task)\\"" ;;
    esac`,
  );
  // Only the process that the task started is modmux.
  await installProgram(
    "tasklist.exe",
    `cd "${dir}"; [ "$2" = "PID eq $(cat daemon)" ] && kill -0 $(cat daemon) && echo '"modmux.exe","1"'; exit 0`,
  );
  manager = new WindowsServiceManager(dir);
});

function daemonIsRunning(): Promise<boolean> {
  return readFile(join(dir, "daemon"), "utf8").then(
    (pid) => {
      try {
        return process.kill(Number(pid), 0);
      } catch {
        return false;
      }
    },
    () => false,
  );
}

afterEach(async () => {
  await manager.stop().catch(() => {}); // Some tests block schtasks.
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true });
});

describe.skipIf(process.platform === "win32")("WindowsServiceManager", () => {
  test("installs and starts a task for the current user", async () => {
    const result = await manager.install();
    expect(result.installed).toBe(true);
    expect(await manager.isRunning()).toBe(true);

    const task = await readFile(join(dir, "created.xml"), "utf8");
    expect(task).toBe(result.configContent);
    expect(task.match(/<UserId>S-1-5-21-7<\/UserId>/g)).toHaveLength(2);
    expect(task).toMatch(
      /--headless &#34;.*-&#233;&#38;-.*modmux&#34; --daemon --pid-file &#34;.*service\.pid&#34;/,
    );
    expect(await readdir(join(dir, ".modmux"))).not.toContain(
      "windows-task.xml",
    );
  });

  test("replaces and restarts the task when installed again", async () => {
    await manager.install();
    await writeFile(join(dir, "created.xml"), "outdated");
    const result = await manager.install();
    expect(result.installed).toBe(true);
    expect(await readFile(join(dir, "created.xml"), "utf8")).toBe(
      result.configContent,
    );
    expect(await manager.isRunning()).toBe(true);
  });

  test("stops and removes the task", async () => {
    await manager.install();
    expect(await manager.uninstall()).toEqual({ removed: true });
    expect(await manager.isInstalled()).toBe(false);
    expect(await manager.uninstall()).toEqual({ removed: false });
  });

  test("ends a daemon that has not written its PID yet", async () => {
    vi.stubEnv("START_DELAY", "0.5");
    await manager.install();
    await manager.stop();
    expect(await readFile(join(dir, "daemon"), "utf8")).toMatch(/^\d+/);
    expect(await daemonIsRunning()).toBe(false);
  });

  test("reports a daemon it cannot find", async () => {
    await manager.install();
    await vi.waitFor(async () => expect(await daemonIsRunning()).toBe(true));
    const pidFile = join(dir, ".modmux", "service.pid");
    const pid = await readFile(pidFile, "utf8");
    await rm(pidFile);
    vi.useFakeTimers({ toFake: ["Date"] });
    const stopped = expect(manager.stop()).rejects.toThrow("Could not find");
    const advance = setInterval(() => vi.setSystemTime(Date.now() + 5_000), 50);
    await stopped;
    clearInterval(advance);
    vi.useRealTimers();
    await writeFile(pidFile, pid);
  });

  test("does not end a program that reused an old daemon's PID", async () => {
    const other = spawn("sleep", ["30"]);
    await mkdir(join(dir, ".modmux"));
    await writeFile(join(dir, ".modmux", "service.pid"), `${other.pid}\n`);
    vi.stubEnv("START_DELAY", "0.5");
    await manager.install();
    await manager.stop();
    expect(await daemonIsRunning()).toBe(false);
    expect(other.kill()).toBe(true);
  });

  test("is not installed where schtasks is blocked", async () => {
    await rm(join(dir, "schtasks.exe"));
    expect(await manager.isInstalled()).toBe(false);
    expect(await manager.isRunning()).toBe(false);
  });

  test("stops a daemon whose task no longer reports that it runs", async () => {
    await manager.install();
    await vi.waitFor(async () => expect(await daemonIsRunning()).toBe(true));
    await writeFile(join(dir, "task"), "-2147020576");
    expect(await manager.isRunning()).toBe(true);
    await manager.stop();
    expect(await daemonIsRunning()).toBe(false);
  });

  test("does not guess when it cannot identify the daemon", async () => {
    await manager.install();
    await vi.waitFor(async () => expect(await daemonIsRunning()).toBe(true));
    await writeFile(join(dir, "task"), "-2147020576");
    const tasklist = join(dir, "tasklist.exe");
    await rename(tasklist, `${tasklist}.working`);
    await installProgram("tasklist.exe", "exit 1");
    await installProgram("powershell", "exit 1");
    expect(await manager.isInstalled()).toBe(true);
    await expect(manager.stop()).rejects.toThrow("Could not check whether");
    await expect(manager.checkRunning()).rejects.toThrow("Could not check");
    await expect(manager.uninstall()).rejects.toThrow("Could not check");
    expect(await manager.isInstalled()).toBe(true);
    await rename(`${tasklist}.working`, tasklist);
  });

  test("ignores the PID of a daemon that has ended", async () => {
    const pidFile = join(dir, ".modmux", "service.pid");
    await manager.install();
    await manager.stop();
    await expect(readFile(pidFile)).rejects.toThrow("ENOENT");

    // Windows can give the PID of a daemon that crashed to this very command.
    await writeFile(pidFile, `${process.pid}\n`);
    await installProgram("tasklist.exe", `echo '"modmux.exe","1"'`);
    expect(await manager.isRunning()).toBe(false);
  });

  describe("when schtasks fails", () => {
    const block = () =>
      installProgram("schtasks.exe", "echo 'Access denied' >&2; exit 5");

    test("does not report a running service as stopped or removed", async () => {
      await manager.install();
      await vi.waitFor(async () => expect(await daemonIsRunning()).toBe(true));
      const schtasks = join(dir, "schtasks.exe");
      await rename(schtasks, `${schtasks}.working`);
      await block();
      expect(await manager.isInstalled()).toBe(true);
      expect(await manager.isRunning()).toBe(true);
      await manager.start(); // It already runs, so there is nothing to do.
      await expect(manager.stop()).rejects.toThrow("Access denied");
      await expect(manager.uninstall()).rejects.toThrow("Access denied");
      expect(await daemonIsRunning()).toBe(true);
      await rename(`${schtasks}.working`, schtasks);
    });

    test("does not claim that the service is not installed", async () => {
      await block();
      expect(await manager.isInstalled()).toBe(false);
      expect(await manager.isRunning()).toBe(false);
      expect(await manager.checkRunning()).toBe(false);
      await expect(manager.start()).rejects.toThrow("Access denied");
      await expect(manager.uninstall()).rejects.toThrow("Access denied");
      await rm(join(dir, "schtasks.exe"));
      await expect(manager.uninstall()).rejects.toThrow("Could not check");
    });

    test("still removes the service of an older version", async () => {
      await block();
      await installProgram(
        "sc.exe",
        `cd "${dir}"
        case "$1" in
          query) test -f removed && exit 36; echo STOPPED ;;
          delete) echo > removed ;;
        esac`,
      );
      expect(await manager.uninstall()).toEqual({ removed: true });
    });
  });

  test("reports why a task could not be created", async () => {
    await installProgram("schtasks.exe", "echo 'Access denied' >&2; exit 1");
    await expect(manager.install()).rejects.toThrow("Access denied");
  });

  test("stops the service of an older version before removing it", async () => {
    await installProgram(
      "sc.exe",
      `cd "${dir}"
      case "$1" in
        stop) (sleep 0.5; echo STOPPED > service) > /dev/null 2>&1 & ;;
        query) cat service 2> /dev/null || echo RUNNING ;;
        delete) cat service > state-when-deleted ;;
      esac`,
    );
    expect(await manager.uninstall()).toEqual({ removed: true });
    expect(await readFile(join(dir, "state-when-deleted"), "utf8")).toBe(
      "STOPPED\n",
    );
  });

  test("explains how to remove an older service without rights to", async () => {
    await installProgram("sc.exe", `[ "$1" = query ]`);
    await expect(manager.install()).rejects.toThrow("sc.exe delete modmux");
    expect(await manager.isInstalled()).toBe(false);
  });
});
