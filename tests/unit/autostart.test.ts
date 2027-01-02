/**
 * Unit tests for service managers (platform-specific install/uninstall logic).
 *
 * Uses dryRun mode and temp directories to verify config file generation
 * without writing to the OS or running launchctl/systemctl.
 */

import * as fs from "node:fs/promises";
import { expect, test, type TestContext } from "vitest";
import { exists, os } from "@modmux/platform";
import { makeTempDir } from "../support/temp-dir.ts";
import { dirname, join } from "@std/path";
import { getServiceManager, UnsupportedPlatformError } from "@modmux/gateway";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const MACOS_PLIST = "Library/LaunchAgents/com.modmux.modmux.plist";
const LINUX_UNIT = ".config/systemd/user/modmux.service";

async function homeWithFile(path: string, content: string): Promise<string> {
  const home = await makeTempDir();
  await fs.mkdir(join(home, dirname(path)), { recursive: true });
  await fs.writeFile(join(home, path), content);
  return home;
}

/** Skips the test on Linux without systemd, where modmux has no service. */
async function linuxInstallDryRun({ skip }: TestContext) {
  const home = await makeTempDir();
  try {
    return await getServiceManager({ home }).install({ dryRun: true });
  } catch (err) {
    if (err instanceof UnsupportedPlatformError) skip(err.message);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// macOS plist content (dryRun)
// ---------------------------------------------------------------------------

test.skipIf(os !== "darwin")(
  "installService dryRun — macOS plist contains required keys",
  async () => {
    const home = await makeTempDir();
    const result = await getServiceManager({ home }).install({ dryRun: true });
    expect(result.configContent).toContain("com.modmux.modmux");
    expect(result.configContent).toContain("--daemon");
    expect(result.configContent).toContain("RunAtLoad");
    expect(result.configContent).toContain("KeepAlive");
    expect(result.configContent).toContain("StandardOutPath");
    expect(result.configContent).toContain("modmux.log");
    expect(result.installed).toBe(true);
  },
);

test.skipIf(os !== "darwin")(
  "installService dryRun — macOS plist path is correct",
  async () => {
    const home = await makeTempDir();
    const result = await getServiceManager({ home }).install({ dryRun: true });
    expect(result.configPath).toContain("Library/LaunchAgents");
    expect(result.configPath).toContain("com.modmux.modmux.plist");
  },
);

test.skipIf(os !== "darwin")(
  "installService dryRun — does not write plist file to disk",
  async () => {
    const home = await makeTempDir();
    const { configPath } = await getServiceManager({ home }).install({
      dryRun: true,
    });
    expect(await exists(configPath)).toBe(false);
  },
);

// ---------------------------------------------------------------------------
// Linux systemd unit content (dryRun)
// ---------------------------------------------------------------------------

test.skipIf(os !== "linux")(
  "installService dryRun — Linux unit contains required sections",
  async (context) => {
    const result = await linuxInstallDryRun(context);
    expect(result.configContent).toContain("[Unit]");
    expect(result.configContent).toContain("[Service]");
    expect(result.configContent).toContain("[Install]");
    expect(result.configContent).toContain("--daemon");
    expect(result.configContent).toContain("Restart=on-failure");
    expect(result.configContent).toContain("WantedBy=default.target");
    expect(result.configContent).toContain("modmux.log");
    expect(result.installed).toBe(true);
  },
);

test.skipIf(os !== "linux")(
  "installService dryRun — Linux unit path is correct",
  async (context) => {
    const result = await linuxInstallDryRun(context);
    expect(result.configPath).toContain(".config/systemd/user");
    expect(result.configPath).toContain("modmux.service");
  },
);

// ---------------------------------------------------------------------------
// isServiceInstalled — uses temp files
// ---------------------------------------------------------------------------

test.skipIf(os !== "darwin" && os !== "linux")(
  "isServiceInstalled — returns false when no config file exists",
  async () => {
    const home = await makeTempDir();
    expect(await getServiceManager({ home }).isInstalled()).toBe(false);
  },
);

test.skipIf(os !== "darwin")(
  "isServiceInstalled — returns true when plist exists (macOS legacy)",
  async () => {
    const home = await homeWithFile(MACOS_PLIST, "<plist/>");
    expect(await getServiceManager({ home }).isInstalled()).toBe(true);
  },
);

test.skipIf(os !== "linux")(
  "isServiceInstalled — returns true when unit file exists (Linux legacy)",
  async () => {
    const home = await homeWithFile(LINUX_UNIT, "[Unit]");
    expect(await getServiceManager({ home }).isInstalled()).toBe(true);
  },
);

// ---------------------------------------------------------------------------
// Idempotency — uninstall when not installed
// ---------------------------------------------------------------------------

test.skipIf(os !== "darwin" && os !== "linux")(
  "uninstallService dryRun — idempotent when not installed",
  async () => {
    const home = await makeTempDir();
    const result = await getServiceManager({ home }).uninstall({
      dryRun: true,
    });
    expect(result.removed).toBe(false);
  },
);

test.skipIf(os !== "darwin")(
  "isServiceInstalled — returns true when modmux plist exists (macOS)",
  async () => {
    const home = await homeWithFile(MACOS_PLIST, "<plist/>");
    expect(await getServiceManager({ home }).isInstalled()).toBe(true);
  },
);

test.skipIf(os !== "linux")(
  "isServiceInstalled — returns true when modmux unit file exists (Linux)",
  async () => {
    const home = await homeWithFile(LINUX_UNIT, "[Unit]");
    expect(await getServiceManager({ home }).isInstalled()).toBe(true);
  },
);

test.skipIf(os !== "darwin")(
  "uninstallService dryRun — returns removed: true when legacy file exists (macOS)",
  async () => {
    const home = await homeWithFile(MACOS_PLIST, "<plist/>");
    const result = await getServiceManager({ home }).uninstall({
      dryRun: true,
    });
    expect(result.removed).toBe(true);
    expect(await exists(join(home, MACOS_PLIST))).toBe(true);
  },
);

// ---------------------------------------------------------------------------
// UnsupportedPlatformError
// ---------------------------------------------------------------------------

test.skipIf(os !== "darwin")(
  "uninstallService dryRun — returns removed: true when modmux file exists (macOS)",
  async () => {
    const home = await homeWithFile(MACOS_PLIST, "<plist/>");
    const result = await getServiceManager({ home }).uninstall({
      dryRun: true,
    });
    expect(result.removed).toBe(true);
    expect(await exists(join(home, MACOS_PLIST))).toBe(true);
  },
);

test.skipIf(os !== "windows")(
  "installService dryRun — Windows returns Task Scheduler metadata",
  async () => {
    const result = await getServiceManager().install({ dryRun: true });
    expect(result.installed).toBe(true);
    expect(result.configPath).toContain("Task Scheduler: modmux-S-1-");
    expect(result.configContent).toContain("modmux");
    expect(result.configContent).toContain("--daemon");
  },
);

test("UnsupportedPlatformError has correct message format", () => {
  const err = new UnsupportedPlatformError("Windows");
  expect(err.message).toContain("coming soon");
  expect(err.message).toContain("modmux start");
  expect(err.name).toBe("UnsupportedPlatformError");
});
