import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { exists } from "@modmux/platform";
import { describe, expect, test, vi } from "vitest";
import { LinuxServiceManager } from "../../gateway/src/managers/linux.ts";
import { type Program, runProcessFrom } from "../support/programs.ts";
import { makeTempDir } from "../support/temp-dir.ts";

const runProcess = vi.hoisted(() => vi.fn());
vi.mock("@modmux/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@modmux/platform")>()),
  runProcess,
}));

const NO_BUS = "Failed to connect to bus: No medium found";
const NOT_LOADED =
  "Failed to stop modmux.service: Unit modmux.service not loaded.";
const CANCELED = "Job for modmux.service canceled.";

/**
 * Installs a stand-in for systemctl whose `stop` fails with `stopError`.
 * Without a `state`, it cannot reach the user's systemd at all. Returns the
 * list of commands that it runs.
 */
function stubFailingStop(stopError: string, state?: string): string[] {
  const calls: string[] = [];
  const systemctl: Program = (args) => {
    calls.push(args.join(" "));
    if (args.includes("stop")) return { code: 1, stderr: stopError };
    if (args.includes("is-active")) return { code: 1 };
    if (!args.includes("show")) return {};
    return state === undefined
      ? { code: 1, stderr: NO_BUS }
      : { stdout: `ActiveState=${state}\n` };
  };
  runProcess.mockImplementation(runProcessFrom({ systemctl }));
  return calls;
}

async function homeWithUnit() {
  const home = await makeTempDir();
  const unit = join(home, ".config", "systemd", "user", "modmux.service");
  await mkdir(dirname(unit), { recursive: true });
  await writeFile(unit, "[Unit]");
  return { home, unit };
}

describe.skipIf(process.platform === "win32")("LinuxServiceManager", () => {
  test.each(["active", "activating", "deactivating"])(
    "stop throws when systemctl fails and the service is %s",
    async (state) => {
      stubFailingStop(CANCELED, state);
      await expect(new LinuxServiceManager().stop()).rejects.toThrow(CANCELED);
    },
  );

  test("stop throws when systemd cannot be reached", async () => {
    stubFailingStop(NO_BUS);
    await expect(new LinuxServiceManager().stop()).rejects.toThrow(NO_BUS);
  });

  test.each(["inactive", "failed"])(
    "stop accepts a failure when the service is %s",
    async (state) => {
      stubFailingStop(NOT_LOADED, state);
      await new LinuxServiceManager().stop();
    },
  );

  test.each([
    ["active", true],
    ["activating", true],
    ["deactivating", true],
    ["inactive", false],
    ["failed", false],
  ])("checkRunning when the service is %s: %s", async (state, running) => {
    stubFailingStop(NOT_LOADED, state);
    expect(await new LinuxServiceManager().checkRunning()).toBe(running);
  });

  test.each([
    ["ActiveState=active\nSubState=running\nMainPID=42", "running", 42],
    ["ActiveState=activating\nSubState=start\nMainPID=0", "running", null],
    ["ActiveState=activating\nSubState=auto-restart\nMainPID=0", "retrying"],
    ["ActiveState=inactive\nSubState=dead\nMainPID=0", "stopped"],
    ["ActiveState=failed\nSubState=failed\nMainPID=0", "stopped"],
  ])("readProcess understands %j", async (stdout, state, pid?) => {
    const systemctl = () => ({ stdout: `${stdout}\n` });
    runProcess.mockImplementation(runProcessFrom({ systemctl }));
    expect(await new LinuxServiceManager().readProcess()).toEqual(
      pid === undefined ? { state } : { state, pid },
    );
  });

  test("readProcess throws when systemd cannot be reached", async () => {
    stubFailingStop(NO_BUS);
    await expect(new LinuxServiceManager().readProcess()).rejects.toThrow(
      NO_BUS,
    );
  });

  test("checkRunning throws when an installed service cannot be checked", async () => {
    const { home } = await homeWithUnit();
    stubFailingStop(NO_BUS);
    const manager = new LinuxServiceManager(home);
    await expect(manager.checkRunning()).rejects.toThrow(NO_BUS);
    expect(await manager.isRunning()).toBe(false);
  });

  test("checkRunning needs no systemd when no service is installed", async () => {
    stubFailingStop(NO_BUS);
    const manager = new LinuxServiceManager(await makeTempDir());
    expect(await manager.checkRunning()).toBe(false);
  });

  test("says where to run modmux when there is no systemctl", async () => {
    const { home } = await homeWithUnit();
    runProcess.mockImplementation(runProcessFrom({}));
    const manager = new LinuxServiceManager(home);
    await expect(manager.checkRunning()).rejects.toThrow("outside it");
    await expect(manager.stop()).rejects.toThrow("outside it");
  });

  test("install writes no unit file when systemd cannot be reached", async () => {
    const home = await makeTempDir();
    stubFailingStop(NO_BUS);
    const bin = await makeTempDir();
    await writeFile(join(bin, "modmux"), "");
    vi.stubEnv("PATH", bin);
    const manager = new LinuxServiceManager(home);
    await expect(manager.install()).rejects.toThrow(NO_BUS);
    expect(await manager.isInstalled()).toBe(false);
  });

  test("uninstall keeps the unit file when the service does not stop", async () => {
    const { home, unit } = await homeWithUnit();
    const calls = stubFailingStop(NO_BUS);
    await expect(new LinuxServiceManager(home).uninstall()).rejects.toThrow(
      NO_BUS,
    );
    expect(await exists(unit)).toBe(true);
    expect(calls).not.toContainEqual(expect.stringContaining("disable"));
  });

  test("uninstall removes a service that is not loaded", async () => {
    const { home, unit } = await homeWithUnit();
    const calls = stubFailingStop(NOT_LOADED, "inactive");
    expect(await new LinuxServiceManager(home).uninstall()).toEqual({
      removed: true,
    });
    expect(await exists(unit)).toBe(false);
    expect(calls).toContainEqual(expect.stringContaining("--user disable"));
  });
});
