/**
 * Unit tests for src/service/managers/factory.ts
 *
 * Verifies that getServiceManager() returns an object satisfying the
 * ServiceManager interface and that getDaemonManager() satisfies DaemonManager.
 */

import { test } from "vitest";
import { os } from "@modmux/platform";
import { makeTempDir } from "../../support/temp-dir.ts";
import { assertEquals } from "@std/assert";
import { getDaemonManager, getServiceManager } from "@modmux/gateway";

test("getServiceManager — returns an object with required methods", () => {
  const svc = getServiceManager();
  assertEquals(typeof svc.isInstalled, "function");
  assertEquals(typeof svc.isRunning, "function");
  assertEquals(typeof svc.install, "function");
  assertEquals(typeof svc.uninstall, "function");
  assertEquals(typeof svc.start, "function");
  assertEquals(typeof svc.stop, "function");
});

test("getServiceManager — accepts home override without throwing", () => {
  const svc = getServiceManager({ home: "/tmp/test-home" });
  assertEquals(typeof svc.isInstalled, "function");
});

test.skipIf(os !== "darwin" && os !== "linux")(
  "getServiceManager — isInstalled returns false for a fresh temp home",
  async () => {
    const home = await makeTempDir();
    const installed = await getServiceManager({ home }).isInstalled();
    assertEquals(installed, false);
  },
);

test("getDaemonManager — returns an object with required methods", () => {
  const dm = getDaemonManager();
  assertEquals(typeof dm.isRunning, "function");
  assertEquals(typeof dm.getPid, "function");
  assertEquals(typeof dm.getPort, "function");
  assertEquals(typeof dm.start, "function");
  assertEquals(typeof dm.stop, "function");
});
