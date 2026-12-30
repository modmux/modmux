/**
 * Contract tests for modmux install-service / uninstall-service CLI commands.
 *
 * Verifies that:
 * - install-service and uninstall-service appear in --help output
 */

import { beforeEach, test, vi } from "vitest";
import { runModmux } from "../support/run-modmux.ts";
import { useTempHome } from "../support/temp-dir.ts";
import { assertStringIncludes } from "@std/assert";

beforeEach(async () => {
  await useTempHome();
  vi.stubEnv("MODMUX_UPDATE_CHECK_ENABLED", "false");
});

// ---------------------------------------------------------------------------
// Help text contracts
// ---------------------------------------------------------------------------

test("CLI --help includes install-service command", async () => {
  const { stdout } = await runModmux("--help");
  assertStringIncludes(stdout, "install-service");
});

test("CLI --help includes uninstall-service command", async () => {
  const { stdout } = await runModmux("--help");
  assertStringIncludes(stdout, "uninstall-service");
});

test("CLI --help includes descriptions for install-service and uninstall-service", async () => {
  const { stdout } = await runModmux("--help");
  // Both commands should have brief descriptions
  assertStringIncludes(stdout, "Register daemon");
  assertStringIncludes(stdout, "Remove daemon");
});
