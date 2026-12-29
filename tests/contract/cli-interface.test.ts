import { beforeEach, test, vi } from "vitest";
import { runModmux } from "../support/run-modmux.ts";
import { useTempHome } from "../support/temp-dir.ts";
import { assertEquals, assertMatch, assertStringIncludes } from "@std/assert";

beforeEach(async () => {
  await useTempHome();
  vi.stubEnv("MODMUX_UPDATE_CHECK_ENABLED", "false");
});

test("CLI contract: --version prints version string and exits 0", async () => {
  const result = await runModmux("--version");
  assertMatch(result.stdout, /^Modmux v\d+\.\d+\.\d+/);
  assertEquals(result.code, 0);
});

test("CLI contract: -v alias prints version string and exits 0", async () => {
  const result = await runModmux("-v");
  assertMatch(result.stdout, /^Modmux v\d+\.\d+\.\d+/);
  assertEquals(result.code, 0);
});

test("CLI contract: --help prints usage and exits 0", async () => {
  const result = await runModmux("--help");
  assertStringIncludes(result.stdout, "Modmux");
  assertStringIncludes(result.stdout, "Usage: modmux");
  assertStringIncludes(result.stdout, "start");
  assertStringIncludes(result.stdout, "--version");
  assertEquals(result.code, 0);
});

test("CLI contract: -h alias prints usage and exits 0", async () => {
  const result = await runModmux("-h");
  assertStringIncludes(result.stdout, "Modmux");
  assertStringIncludes(result.stdout, "--version");
  assertEquals(result.code, 0);
});

test("CLI contract: --help includes model-policy command", async () => {
  const result = await runModmux("--help");
  assertStringIncludes(result.stdout, "model-policy");
  assertEquals(result.code, 0);
});

test("CLI contract: model-policy prints current default", async () => {
  const result = await runModmux("model-policy");
  assertStringIncludes(result.stdout, "Model mapping policy: compatible");
  assertEquals(result.code, 0);
});

test("CLI contract: model-policy strict persists setting", async () => {
  const setResult = await runModmux("model-policy", "strict");
  assertStringIncludes(setResult.stdout, "Model mapping policy set to: strict");
  assertEquals(setResult.code, 0);

  const getResult = await runModmux("model-policy");
  assertStringIncludes(getResult.stdout, "Model mapping policy: strict");
  assertEquals(getResult.code, 0);
});

test("CLI contract: model-policy rejects invalid value", async () => {
  const result = await runModmux("model-policy", "auto");
  assertStringIncludes(result.stderr, "Invalid model policy");
  assertEquals(result.code, 1);
});
