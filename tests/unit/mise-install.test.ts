import { test, vi } from "vitest";
import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import { isExecPathInMiseInstall } from "../../cli/src/mise-install.ts";

test("isExecPathInMiseInstall — matches default Unix installs path", () => {
  vi.stubEnv("MISE_DATA_DIR", "/tmp/modmux-mise-data");

  const execPath = join(
    "/tmp/modmux-mise-data",
    "installs",
    "modmux",
    "1.2.3",
    "bin",
    "modmux",
  );

  assertEquals(isExecPathInMiseInstall(execPath), true);
});

test("isExecPathInMiseInstall — respects MISE_DATA_DIR override", () => {
  vi.stubEnv("MISE_DATA_DIR", "/opt/custom-mise");

  const execPath = join(
    "/opt/custom-mise",
    "installs",
    "modmux",
    "2.0.0",
    "bin",
    "modmux",
  );

  assertEquals(isExecPathInMiseInstall(execPath), true);
});

test("isExecPathInMiseInstall — rejects non-mise paths", () => {
  vi.stubEnv("MISE_DATA_DIR", "/opt/custom-mise");

  assertEquals(isExecPathInMiseInstall("/usr/local/bin/modmux"), false);
});
