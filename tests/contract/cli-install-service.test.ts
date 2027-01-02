/**
 * Contract tests for modmux install-service / uninstall-service CLI commands.
 *
 * Verifies that:
 * - install-service and uninstall-service appear in --help output
 */

import { beforeEach, expect, test, vi } from "vitest";
import { runModmux } from "../support/run-modmux.ts";
import { useTempHome } from "../support/temp-dir.ts";

beforeEach(async () => {
  await useTempHome();
  vi.stubEnv("MODMUX_UPDATE_CHECK_ENABLED", "false");
});

// ---------------------------------------------------------------------------
// Help text contracts
// ---------------------------------------------------------------------------

test("CLI --help includes install-service command", async () => {
  const { stdout } = await runModmux("--help");
  expect(stdout).toContain("install-service");
});

test("CLI --help includes uninstall-service command", async () => {
  const { stdout } = await runModmux("--help");
  expect(stdout).toContain("uninstall-service");
});

test("CLI --help includes descriptions for install-service and uninstall-service", async () => {
  const { stdout } = await runModmux("--help");
  // Both commands should have brief descriptions
  expect(stdout).toContain("Register daemon");
  expect(stdout).toContain("Remove daemon");
});
