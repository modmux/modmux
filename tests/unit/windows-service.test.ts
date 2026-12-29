import { spawn } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { WindowsServiceManager } from "../../gateway/src/managers/windows.ts";

let dir: string;
let manager: WindowsServiceManager;

/** Puts a program on PATH that records its arguments, then runs `script`. */
async function installProgram(name: string, script: string): Promise<void> {
  const path = join(dir, name);
  await writeFile(
    path,
    `#!/bin/sh\necho "${name} $*" >> "${dir}/calls"\n${script}\n`,
  );
  await chmod(path, 0o755);
}

async function calls(): Promise<string[]> {
  return (await readFile(join(dir, "calls"), "utf8")).trim().split("\n");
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
  await installProgram(
    "schtasks.exe",
    `cd "${dir}"
    case "$1" in
      /create) cp "$5" created.xml; echo 0 > task ;;
      /run) echo 267009 > task ;;
      /end) echo 267014 > task ;;
      /delete) rm task ;;
      /query) test -f task && echo "\\"pc\\",\\"$(cat task)\\"" ;;
    esac`,
  );
  manager = new WindowsServiceManager(dir);
});

afterEach(async () => {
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
    expect(await readdir(join(dir, ".modmux"))).toEqual([]);
  });

  test("does not install twice", async () => {
    await manager.install();
    expect((await manager.install()).installed).toBe(false);
  });

  test("stops and removes the task", async () => {
    await manager.install();
    expect(await manager.uninstall()).toEqual({ removed: true });
    expect(await manager.isInstalled()).toBe(false);
    expect(await manager.uninstall()).toEqual({ removed: false });
  });

  test("ends the daemon inside the task", async () => {
    await manager.install();
    const daemon = spawn("sleep", ["30"]);
    const ended = new Promise((resolve) => daemon.on("exit", resolve));
    await writeFile(join(dir, ".modmux", "service.pid"), `${daemon.pid}\n`);
    await manager.stop();
    await ended;
    expect(daemon.signalCode).toBe("SIGTERM");
  });

  test("does not end a process with an old daemon's PID", async () => {
    await manager.install();
    await manager.stop();
    const other = spawn("sleep", ["30"]);
    await writeFile(join(dir, ".modmux", "service.pid"), `${other.pid}\n`);
    await manager.stop();
    expect(other.kill(0)).toBe(true);
    other.kill();
  });

  test("reports why a task could not be created", async () => {
    await installProgram("schtasks.exe", "echo 'Access denied' >&2; exit 1");
    await expect(manager.install()).rejects.toThrow("Access denied");
  });

  test("removes the service of an older version", async () => {
    await installProgram("sc.exe", "");
    expect(await manager.uninstall()).toEqual({ removed: true });
    expect(await calls()).toContain("sc.exe delete modmux");
  });

  test("explains how to remove an older service without rights to", async () => {
    await installProgram("sc.exe", `[ "$1" != delete ]`);
    await expect(manager.install()).rejects.toThrow("sc.exe delete modmux");
    expect(await manager.isInstalled()).toBe(false);
  });
});
