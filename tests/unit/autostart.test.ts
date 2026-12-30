/**
 * Unit tests for service managers (platform-specific install/uninstall logic).
 *
 * Uses dryRun mode and temp directories to verify config file generation
 * without writing to the OS or running launchctl/systemctl.
 */

import * as fs from "node:fs/promises";
import { type TestContext, test } from "vitest";
import { exists, os } from "@modmux/platform";
import { makeTempDir } from "../support/temp-dir.ts";
import { assertEquals, assertStringIncludes } from "@std/assert";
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
    assertStringIncludes(result.configContent, "com.modmux.modmux");
    assertStringIncludes(result.configContent, "--daemon");
    assertStringIncludes(result.configContent, "RunAtLoad");
    assertStringIncludes(result.configContent, "KeepAlive");
    assertStringIncludes(result.configContent, "StandardOutPath");
    assertStringIncludes(result.configContent, "modmux.log");
    assertEquals(result.installed, true);
  },
);

test.skipIf(os !== "darwin")(
  "installService dryRun — macOS plist path is correct",
  async () => {
    const home = await makeTempDir();
    const result = await getServiceManager({ home }).install({ dryRun: true });
    assertStringIncludes(result.configPath, "Library/LaunchAgents");
    assertStringIncludes(result.configPath, "com.modmux.modmux.plist");
  },
);

test.skipIf(os !== "darwin")(
  "installService dryRun — does not write plist file to disk",
  async () => {
    const home = await makeTempDir();
    const { configPath } = await getServiceManager({ home }).install({
      dryRun: true,
    });
    assertEquals(await exists(configPath), false);
  },
);

// ---------------------------------------------------------------------------
// Linux systemd unit content (dryRun)
// ---------------------------------------------------------------------------

test.skipIf(os !== "linux")(
  "installService dryRun — Linux unit contains required sections",
  async (context) => {
    const result = await linuxInstallDryRun(context);
    assertStringIncludes(result.configContent, "[Unit]");
    assertStringIncludes(result.configContent, "[Service]");
    assertStringIncludes(result.configContent, "[Install]");
    assertStringIncludes(result.configContent, "--daemon");
    assertStringIncludes(result.configContent, "Restart=on-failure");
    assertStringIncludes(result.configContent, "WantedBy=default.target");
    assertStringIncludes(result.configContent, "modmux.log");
    assertEquals(result.installed, true);
  },
);

test.skipIf(os !== "linux")(
  "installService dryRun — Linux unit path is correct",
  async (context) => {
    const result = await linuxInstallDryRun(context);
    assertStringIncludes(result.configPath, ".config/systemd/user");
    assertStringIncludes(result.configPath, "modmux.service");
  },
);

// ---------------------------------------------------------------------------
// isServiceInstalled — uses temp files
// ---------------------------------------------------------------------------

test.skipIf(os !== "darwin" && os !== "linux")(
  "isServiceInstalled — returns false when no config file exists",
  async () => {
    const home = await makeTempDir();
    assertEquals(await getServiceManager({ home }).isInstalled(), false);
  },
);

test.skipIf(os !== "darwin")(
  "isServiceInstalled — returns true when plist exists (macOS legacy)",
  async () => {
    const home = await homeWithFile(MACOS_PLIST, "<plist/>");
    assertEquals(await getServiceManager({ home }).isInstalled(), true);
  },
);

test.skipIf(os !== "linux")(
  "isServiceInstalled — returns true when unit file exists (Linux legacy)",
  async () => {
    const home = await homeWithFile(LINUX_UNIT, "[Unit]");
    assertEquals(await getServiceManager({ home }).isInstalled(), true);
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
    assertEquals(result.removed, false);
  },
);

test.skipIf(os !== "darwin")(
  "isServiceInstalled — returns true when modmux plist exists (macOS)",
  async () => {
    const home = await homeWithFile(MACOS_PLIST, "<plist/>");
    assertEquals(await getServiceManager({ home }).isInstalled(), true);
  },
);

test.skipIf(os !== "linux")(
  "isServiceInstalled — returns true when modmux unit file exists (Linux)",
  async () => {
    const home = await homeWithFile(LINUX_UNIT, "[Unit]");
    assertEquals(await getServiceManager({ home }).isInstalled(), true);
  },
);

test.skipIf(os !== "darwin")(
  "uninstallService dryRun — returns removed: true when legacy file exists (macOS)",
  async () => {
    const home = await homeWithFile(MACOS_PLIST, "<plist/>");
    const result = await getServiceManager({ home }).uninstall({
      dryRun: true,
    });
    assertEquals(result.removed, true);
    assertEquals(await exists(join(home, MACOS_PLIST)), true);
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
    assertEquals(result.removed, true);
    assertEquals(await exists(join(home, MACOS_PLIST)), true);
  },
);

test.skipIf(os !== "windows")(
  "installService dryRun — Windows returns Task Scheduler metadata",
  async () => {
    const result = await getServiceManager().install({ dryRun: true });
    assertEquals(result.installed, true);
    assertStringIncludes(result.configPath, "Task Scheduler: modmux-S-1-");
    assertStringIncludes(result.configContent, "modmux");
    assertStringIncludes(result.configContent, "--daemon");
  },
);

test("UnsupportedPlatformError has correct message format", () => {
  const err = new UnsupportedPlatformError("Windows");
  assertStringIncludes(err.message, "coming soon");
  assertStringIncludes(err.message, "modmux start");
  assertEquals(err.name, "UnsupportedPlatformError");
});
