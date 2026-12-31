import { expect, test, vi } from "vitest";
import { getDaemonEnv } from "../../gateway/src/daemon.ts";

test("getDaemonEnv makes a daemon run from source trust the system's certificates", () => {
  expect(getDaemonEnv(11436).NODE_USE_SYSTEM_CA).toBe("1");
});

test("getDaemonEnv replaces a MODMUX_PORT that is in use", () => {
  vi.stubEnv("MODMUX_PORT", "11435");
  expect(getDaemonEnv(11436).MODMUX_PORT).toBe("11436");
});
