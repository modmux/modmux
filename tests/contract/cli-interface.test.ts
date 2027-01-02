import * as fs from "node:fs/promises";
import { beforeEach, expect, test, vi } from "vitest";
import { runModmux } from "../support/run-modmux.ts";
import { useTempHome } from "../support/temp-dir.ts";

let homeDir: string;

beforeEach(async () => {
  homeDir = await useTempHome();
  vi.stubEnv("MODMUX_UPDATE_CHECK_ENABLED", "false");
});

test("CLI contract: --version prints version string and exits 0", async () => {
  const result = await runModmux("--version");
  expect(result.stdout).toMatch(/^Modmux v\d+\.\d+\.\d+/);
  expect(result.code).toBe(0);
});

test("CLI contract: -v alias prints version string and exits 0", async () => {
  const result = await runModmux("-v");
  expect(result.stdout).toMatch(/^Modmux v\d+\.\d+\.\d+/);
  expect(result.code).toBe(0);
});

test("CLI contract: --help prints usage and exits 0", async () => {
  const result = await runModmux("--help");
  expect(result.stdout).toContain("Modmux");
  expect(result.stdout).toContain("Usage: modmux");
  expect(result.stdout).toContain("start");
  expect(result.stdout).toContain("--version");
  expect(result.code).toBe(0);
});

test("CLI contract: -h alias prints usage and exits 0", async () => {
  const result = await runModmux("-h");
  expect(result.stdout).toContain("Modmux");
  expect(result.stdout).toContain("--version");
  expect(result.code).toBe(0);
});

test("CLI contract: --help includes model-policy command", async () => {
  const result = await runModmux("--help");
  expect(result.stdout).toContain("model-policy");
  expect(result.code).toBe(0);
});

test("CLI contract: model-policy prints current default", async () => {
  const result = await runModmux("model-policy");
  expect(result.stdout).toContain("Model mapping policy: compatible");
  expect(result.code).toBe(0);
});

test("CLI contract: model-policy strict persists setting", async () => {
  const setResult = await runModmux("model-policy", "strict");
  expect(setResult.stdout).toContain("Model mapping policy set to: strict");
  expect(setResult.code).toBe(0);

  const getResult = await runModmux("model-policy");
  expect(getResult.stdout).toContain("Model mapping policy: strict");
  expect(getResult.code).toBe(0);
});

test("CLI contract: model-policy rejects invalid value", async () => {
  const result = await runModmux("model-policy", "auto");
  expect(result.stderr).toContain("Invalid model policy");
  expect(result.code).toBe(1);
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

  expect(result.code).toBe(1);
  expect(result.stderr).toContain("no longer configures Cline");
  expect(await fs.readFile(entry.configPath, "utf8")).toBe("{}");
  const saved = JSON.parse(await fs.readFile(modmuxConfigPath, "utf8"));
  expect(saved.agents).toStrictEqual([entry]);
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

  expect(result.code).toBe(0);
  expect(result.stdout).toContain("no longer asks for the model");
  const saved = await fs.readFile(codexConfigPath, "utf8");
  expect(saved.includes("auto")).toBe(false);
});

test("CLI contract: configure lists the valid agents for an unknown one", async () => {
  const result = await runModmux("configure", "no-such-agent");
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('Unknown agent "no-such-agent"');
  expect(result.stderr).toContain("Valid agents: claude-code, codex");
});

test("CLI contract: doctor says how to undo a setup of an unsupported agent", async () => {
  await saveClineEntry();
  const result = await runModmux("doctor");
  expect(result.stdout).toMatch(
    /^cline .*no longer supported.*modmux unconfigure cline/m,
  );
  expect(result.code).toBe(0);
});
