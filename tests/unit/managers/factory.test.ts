/**
 * Unit tests for src/service/managers/factory.ts
 *
 * Verifies that getServiceManager() returns an object satisfying the
 * ServiceManager interface and that getDaemonManager() satisfies DaemonManager.
 */

import { expect, test } from "vitest";
import { os } from "@modmux/platform";
import { makeTempDir } from "../../support/temp-dir.ts";
import { getDaemonManager, getServiceManager } from "@modmux/gateway";

test("getServiceManager — returns an object with required methods", () => {
  const svc = getServiceManager();
  expect(typeof svc.isInstalled).toBe("function");
  expect(typeof svc.isRunning).toBe("function");
  expect(typeof svc.install).toBe("function");
  expect(typeof svc.uninstall).toBe("function");
  expect(typeof svc.start).toBe("function");
  expect(typeof svc.stop).toBe("function");
});

test("getServiceManager — accepts home override without throwing", () => {
  const svc = getServiceManager({ home: "/tmp/test-home" });
  expect(typeof svc.isInstalled).toBe("function");
});

test.skipIf(os !== "darwin" && os !== "linux")(
  "getServiceManager — isInstalled returns false for a fresh temp home",
  async () => {
    const home = await makeTempDir();
    const installed = await getServiceManager({ home }).isInstalled();
    expect(installed).toBe(false);
  },
);

test("getDaemonManager — returns an object with required methods", () => {
  const dm = getDaemonManager();
  expect(typeof dm.isRunning).toBe("function");
  expect(typeof dm.getPid).toBe("function");
  expect(typeof dm.getPort).toBe("function");
  expect(typeof dm.start).toBe("function");
  expect(typeof dm.stop).toBe("function");
});
