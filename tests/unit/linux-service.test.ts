import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { exists } from "@modmux/platform";
import { describe, expect, test, vi } from "vitest";
import { LinuxServiceManager } from "../../gateway/src/managers/linux.ts";
import { makeTempDir } from "../support/temp-dir.ts";

const NO_BUS = "Failed to connect to bus: No medium found";
const NOT_LOADED =
  "Failed to stop modmux.service: Unit modmux.service not loaded.";
const CANCELED = "Job for modmux.service canceled.";

/**
 * Puts a stand-in for systemctl on PATH whose `stop` fails with `stopError`.
 * Without a `state`, it cannot reach the user's systemd at all.
 */
async function stubFailingStop(stopError: string, state?: string) {
  const dir = await makeTempDir();
  const calls = join(dir, "calls");
  const showState =
    state === undefined
      ? `echo "${NO_BUS}" >&2; exit 1`
      : `echo ActiveState=${state}`;
  await writeFile(
    join(dir, "systemctl"),
    `#!/bin/sh
echo "$@" >> "${calls}"
case "$*" in
  *" stop "*) echo "${stopError}" >&2; exit 1 ;;
  *" show "*) ${showState} ;;
  *" is-active "*) exit 1 ;;
esac
`,
  );
  await chmod(join(dir, "systemctl"), 0o755);
  vi.stubEnv("PATH", `${dir}${delimiter}${process.env.PATH}`);
  return { dir, calls: () => readFile(calls, "utf8") };
}

async function homeWithUnit() {
  const home = await makeTempDir();
  const unit = join(home, ".config", "systemd", "user", "modmux.service");
  await mkdir(dirname(unit), { recursive: true });
  await writeFile(unit, "[Unit]");
  return { home, unit };
}

// The stand-in is a shell script, which Windows cannot run.
describe.skipIf(process.platform === "win32")("LinuxServiceManager", () => {
  test.each(["active", "activating", "deactivating"])(
    "stop throws when systemctl fails and the service is %s",
    async (state) => {
      await stubFailingStop(CANCELED, state);
      await expect(new LinuxServiceManager().stop()).rejects.toThrow(CANCELED);
    },
  );

  test("stop throws when systemd cannot be reached", async () => {
    await stubFailingStop(NO_BUS);
    await expect(new LinuxServiceManager().stop()).rejects.toThrow(NO_BUS);
  });

  test.each(["inactive", "failed"])(
    "stop accepts a failure when the service is %s",
    async (state) => {
      await stubFailingStop(NOT_LOADED, state);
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
    await stubFailingStop(NOT_LOADED, state);
    expect(await new LinuxServiceManager().checkRunning()).toBe(running);
  });

  test("checkRunning throws when an installed service cannot be checked", async () => {
    const { home } = await homeWithUnit();
    await stubFailingStop(NO_BUS);
    const manager = new LinuxServiceManager(home);
    await expect(manager.checkRunning()).rejects.toThrow(NO_BUS);
    expect(await manager.isRunning()).toBe(false);
  });

  test("checkRunning needs no systemd when no service is installed", async () => {
    await stubFailingStop(NO_BUS);
    const manager = new LinuxServiceManager(await makeTempDir());
    expect(await manager.checkRunning()).toBe(false);
  });

  test("says where to run modmux when there is no systemctl", async () => {
    const { home } = await homeWithUnit();
    vi.stubEnv("PATH", await makeTempDir());
    const manager = new LinuxServiceManager(home);
    await expect(manager.checkRunning()).rejects.toThrow("outside it");
    await expect(manager.stop()).rejects.toThrow("outside it");
  });

  test("install writes no unit file when systemd cannot be reached", async () => {
    const home = await makeTempDir();
    const systemctl = await stubFailingStop(NO_BUS);
    await writeFile(join(systemctl.dir, "modmux"), "", { mode: 0o755 });
    const manager = new LinuxServiceManager(home);
    await expect(manager.install()).rejects.toThrow(NO_BUS);
    expect(await manager.isInstalled()).toBe(false);
  });

  test("uninstall keeps the unit file when the service does not stop", async () => {
    const { home, unit } = await homeWithUnit();
    const systemctl = await stubFailingStop(NO_BUS);
    await expect(new LinuxServiceManager(home).uninstall()).rejects.toThrow(
      NO_BUS,
    );
    expect(await exists(unit)).toBe(true);
    expect(await systemctl.calls()).not.toContain("disable");
  });

  test("uninstall removes a service that is not loaded", async () => {
    const { home, unit } = await homeWithUnit();
    const systemctl = await stubFailingStop(NOT_LOADED, "inactive");
    expect(await new LinuxServiceManager(home).uninstall()).toEqual({
      removed: true,
    });
    expect(await exists(unit)).toBe(false);
    expect(await systemctl.calls()).toContain("--user disable");
  });
});
