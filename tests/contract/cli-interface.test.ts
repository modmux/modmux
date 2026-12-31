import * as fs from "node:fs/promises";
import { beforeEach, test, vi } from "vitest";
import { runModmux } from "../support/run-modmux.ts";
import { useTempHome } from "../support/temp-dir.ts";
import { assertEquals, assertMatch, assertStringIncludes } from "@std/assert";

let homeDir: string;

beforeEach(async () => {
  homeDir = await useTempHome();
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

/**
 * Saves the entry of a Cline setup from a version that supported it. Its file
 * no longer holds the endpoint, which makes `configure` redo a supported agent.
 */
async function saveClineEntry() {
  const entry = {
    agentName: "cline",
    configPath: `${homeDir}/globalState.json`,
    backupPath: null,
    endpoint: "http://127.0.0.1:11435",
    appliedAt: "2026-12-01T00:00:00.000Z",
    validatedAt: null,
  };
  const modmuxConfigPath = `${homeDir}/.modmux/config.json`;
  await fs.writeFile(entry.configPath, "{}");
  await fs.mkdir(`${homeDir}/.modmux`, { recursive: true });
  await fs.writeFile(modmuxConfigPath, JSON.stringify({ agents: [entry] }));
  return { entry, modmuxConfigPath };
}

test("CLI contract: configure cline says it is no longer supported and keeps its saved entry", async () => {
  const { entry, modmuxConfigPath } = await saveClineEntry();

  const result = await runModmux("configure", "cline");

  assertEquals(result.code, 1);
  assertStringIncludes(result.stderr, "no longer configures Cline");
  assertEquals(await fs.readFile(entry.configPath, "utf8"), "{}");
  const saved = JSON.parse(await fs.readFile(modmuxConfigPath, "utf8"));
  assertEquals(saved.agents, [entry]);
});

test('CLI contract: configure codex replaces a refused "auto" in an earlier setup', async () => {
  const codexConfigPath = `${homeDir}/config.toml`;
  await fs.writeFile(
    codexConfigPath,
    [
      'model = "auto"',
      'model_provider = "modmux"',
      "[model_providers.modmux]",
      'base_url = "http://127.0.0.1:11435/v1/"',
    ].join("\n"),
  );
  const entry = {
    agentName: "codex",
    configPath: codexConfigPath,
    backupPath: null,
    endpoint: "http://127.0.0.1:11435",
    appliedAt: "2026-12-01T00:00:00.000Z",
    validatedAt: null,
  };
  await fs.mkdir(`${homeDir}/.modmux`, { recursive: true });
  await fs.writeFile(
    `${homeDir}/.modmux/config.json`,
    JSON.stringify({ agents: [entry] }),
  );

  const result = await runModmux("configure", "codex");

  assertEquals(result.code, 0);
  assertStringIncludes(result.stdout, "no longer asks for the model");
  const saved = await fs.readFile(codexConfigPath, "utf8");
  assertEquals(saved.includes("auto"), false);
});

test("CLI contract: configure lists the valid agents for an unknown one", async () => {
  const result = await runModmux("configure", "no-such-agent");
  assertEquals(result.code, 1);
  assertStringIncludes(result.stderr, 'Unknown agent "no-such-agent"');
  assertStringIncludes(result.stderr, "Valid agents: claude-code, codex");
});

test("CLI contract: doctor says how to undo a setup of an unsupported agent", async () => {
  await saveClineEntry();
  const result = await runModmux("doctor");
  assertMatch(
    result.stdout,
    /^cline .*no longer supported.*modmux unconfigure cline/m,
  );
  assertEquals(result.code, 0);
});
