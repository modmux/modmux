import { expect, test } from "vitest";
import { buildTUIState } from "../../gateway/src/render.ts";
import type { ServiceState } from "../../gateway/src/status.ts";

function baseServiceState(): ServiceState {
  return {
    running: false,
    serviceInstalled: false,
    pid: null,
    port: 11434,
    authStatus: "unknown",
  };
}

test("buildTUIState includes installed version", () => {
  const state = buildTUIState(
    baseServiceState(),
    [],
    new Set<string>(),
    new Set<string>(),
    "0.7.1",
  );

  expect(state.installedVersion).toBe("0.7.1");
  expect(state.updateVersion).toBe(null);
});

test("buildTUIState keeps installed and update versions distinct", () => {
  const state = buildTUIState(
    baseServiceState(),
    [],
    new Set<string>(),
    new Set<string>(),
    "0.5.0",
    "0.6.0",
  );

  expect(state.installedVersion).toBe("0.5.0");
  expect(state.updateVersion).toBe("0.6.0");
});
