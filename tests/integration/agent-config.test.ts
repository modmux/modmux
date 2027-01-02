/** Integration tests for per-agent configuration (gateway/src/config.ts). */

import * as fs from "node:fs/promises";
import { serveHttp } from "@modmux/platform";
import { parse as parseToml } from "@std/toml";
import { beforeEach, expect, onTestFinished, test } from "vitest";
import { useTempHome } from "../support/temp-dir.ts";
import {
  configureAgent,
  isAgentConfigured,
  type ModmuxConfig,
  replaceRefusedAuto,
  syncConfiguredAgentsToPort,
  unconfigureAgent,
  validateConfig,
  verifyAgentConfig,
} from "@modmux/gateway";
import { DEFAULT_CONFIG, handleRequest } from "@modmux/gateway";
import { stubCopilot } from "../support/copilot.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let homeDir: string;

beforeEach(async () => {
  homeDir = await useTempHome();
});

// ---------------------------------------------------------------------------
// Codex — TOML write with model_providers section
// ---------------------------------------------------------------------------

test("configureAgent(codex) — creates config file when none exists", async () => {
  const config = { ...DEFAULT_CONFIG };
  const entry = await configureAgent("codex", 11434, config, {
    homeDir,
    skipValidation: true,
  });

  expect(entry.agentName).toBe("codex");
  expect(entry.backupPath).toBe(null); // no prior file
  expect(entry.endpoint).toBe("http://127.0.0.1:11434");

  const content = await fs.readFile(entry.configPath, "utf8");
  expect(content).toContain("model_provider");
  expect(content).toContain("base_url");
  expect(content).toContain("http://127.0.0.1:11434");
  expect(content).toContain("modmux");
  expect(/^model\s*=/m.test(content)).toBe(false);
  expect(content.includes('wire_api = "responses"')).toBe(false);
  expect(content.includes("auth_method")).toBe(false);
  expect(content.includes("api_key")).toBe(false);
});

test("configureAgent(codex) — backs up existing file before overwriting", async () => {
  const existingPath = `${homeDir}/.codex/config.toml`;
  await fs.mkdir(`${homeDir}/.codex`, { recursive: true });
  await fs.writeFile(existingPath, 'model = "gpt-4o"\n');

  const config = { ...DEFAULT_CONFIG };
  const entry = await configureAgent("codex", 11434, config, {
    homeDir,
    skipValidation: true,
  });

  expect(entry.backupPath).toBe(`${entry.configPath}.modmux-backup`);
  const backup = await fs.readFile(entry.backupPath!, "utf8");
  expect(backup).toContain("gpt-4o");

  const content = await fs.readFile(entry.configPath, "utf8");
  expect(content).toContain("http://127.0.0.1:11434");
});

test("configureAgent(codex) — preserves existing TOML keys on merge", async () => {
  const existingPath = `${homeDir}/.codex/config.toml`;
  await fs.mkdir(`${homeDir}/.codex`, { recursive: true });
  await fs.writeFile(existingPath, 'approval_policy = "on-request"\n');

  const config = { ...DEFAULT_CONFIG };
  await configureAgent("codex", 11434, config, {
    homeDir,
    skipValidation: true,
  });

  const content = await fs.readFile(existingPath, "utf8");
  expect(content).toContain("approval_policy");
  expect(content).toContain("model_provider");
});

test("unconfigureAgent(codex) — removes file when backupPath is null", async () => {
  const config = { ...DEFAULT_CONFIG };
  const entry = await configureAgent("codex", 11434, config, {
    homeDir,
    skipValidation: true,
  });
  expect(entry.backupPath).toBe(null);

  const updatedConfig: ModmuxConfig = { ...config, agents: [entry] };
  await unconfigureAgent("codex", updatedConfig);

  let fileGone = false;
  try {
    await fs.stat(entry.configPath);
  } catch {
    fileGone = true;
  }
  expect(fileGone).toBe(true);
});

test("unconfigureAgent(codex) — restores backup when one exists", async () => {
  const existingPath = `${homeDir}/.codex/config.toml`;
  await fs.mkdir(`${homeDir}/.codex`, { recursive: true });
  const originalContent = 'model = "gpt-4o"\n';
  await fs.writeFile(existingPath, originalContent);

  const config = { ...DEFAULT_CONFIG };
  const entry = await configureAgent("codex", 11434, config, {
    homeDir,
    skipValidation: true,
  });
  const updatedConfig: ModmuxConfig = { ...config, agents: [entry] };

  await unconfigureAgent("codex", updatedConfig);

  const restored = await fs.readFile(existingPath, "utf8");
  expect(restored).toStrictEqual(originalContent);

  let backupGone = false;
  try {
    await fs.stat(entry.backupPath!);
  } catch {
    backupGone = true;
  }
  expect(backupGone).toBe(true);
});

// ---------------------------------------------------------------------------
// Codex — the model stays the user's choice, unless modmux would refuse it
// ---------------------------------------------------------------------------

const AUTO_ON = { ...DEFAULT_CONFIG.autoRouting, enabled: true };

/** Sets Codex up as modmux 0.8.0 did, which always saved the model "auto". */
async function configureCodexAsBefore(
  original: string | null,
): Promise<{ configPath: string; config: ModmuxConfig }> {
  const configPath = `${homeDir}/.codex/config.toml`;
  const backupPath = `${configPath}.modmux-backup`;
  await fs.mkdir(`${homeDir}/.codex`, { recursive: true });
  if (original !== null) await fs.writeFile(backupPath, original);
  await fs.writeFile(
    configPath,
    [
      'model = "auto"',
      'model_provider = "modmux"',
      'model_reasoning_effort = "high"',
      "[model_providers.modmux]",
      'name = "Modmux"',
      'base_url = "http://127.0.0.1:11435/v1/"',
    ].join("\n"),
  );
  const entry = {
    agentName: "codex",
    configPath,
    backupPath: original === null ? null : backupPath,
    endpoint: "http://127.0.0.1:11435",
    appliedAt: "2026-12-01T00:00:00.000Z",
    validatedAt: null,
  };
  return { configPath, config: { ...DEFAULT_CONFIG, agents: [entry] } };
}

async function readCodexConfig(path: string): Promise<Record<string, unknown>> {
  return parseToml(await fs.readFile(path, "utf8"));
}

test("configureAgent(codex) — keeps the model the user chose", async () => {
  const configPath = `${homeDir}/.codex/config.toml`;
  await fs.mkdir(`${homeDir}/.codex`, { recursive: true });
  await fs.writeFile(configPath, 'model = "gpt-6.2-sol"\n');

  await configureAgent("codex", 11435, DEFAULT_CONFIG, {
    homeDir,
    skipValidation: true,
  });

  const { model, model_provider } = await readCodexConfig(configPath);
  expect([model, model_provider]).toStrictEqual(["gpt-6.2-sol", "modmux"]);
});

test.each([
  { autoRouting: DEFAULT_CONFIG.autoRouting, expected: undefined },
  { autoRouting: AUTO_ON, expected: "auto" },
])(
  'configureAgent(codex) — with auto enabled: $autoRouting.enabled, "auto" becomes $expected',
  async ({ autoRouting, expected }) => {
    const configPath = `${homeDir}/.codex/config.toml`;
    await fs.mkdir(`${homeDir}/.codex`, { recursive: true });
    await fs.writeFile(configPath, 'model = "auto"\n');

    await configureAgent(
      "codex",
      11435,
      { ...DEFAULT_CONFIG, autoRouting },
      { homeDir, skipValidation: true },
    );

    expect((await readCodexConfig(configPath)).model).toStrictEqual(expected);
  },
);

test("configureAgent(codex) — drops the model of another provider", async () => {
  const configPath = `${homeDir}/.codex/config.toml`;
  await fs.mkdir(`${homeDir}/.codex`, { recursive: true });
  await fs.writeFile(
    configPath,
    'model = "llama3.3"\nmodel_provider = "ollama"\n',
  );

  await configureAgent("codex", 11435, DEFAULT_CONFIG, {
    homeDir,
    skipValidation: true,
  });

  const { model, model_provider } = await readCodexConfig(configPath);
  expect([model, model_provider]).toStrictEqual([undefined, "modmux"]);
});

test("syncConfiguredAgentsToPort keeps the model the user chose for Codex", async () => {
  const { configPath, config } = await configureCodexAsBefore(null);
  const content = await fs.readFile(configPath, "utf8");
  await fs.writeFile(configPath, content.replace("auto", "gpt-6.2-sol"));

  await syncConfiguredAgentsToPort(11436, config, { homeDir });

  const { model, model_providers } = await readCodexConfig(configPath);
  expect(model).toBe("gpt-6.2-sol");
  expect(model_providers).toStrictEqual({
    modmux: { name: "Modmux", base_url: "http://127.0.0.1:11436/v1/" },
  });
});

test.each([
  { original: null, expected: undefined },
  { original: 'approval_policy = "never"\n', expected: undefined },
  { original: 'model = "auto"\n', expected: undefined },
  { original: "not TOML", expected: undefined },
  {
    original: 'model = "llama3.3"\nmodel_provider = "ollama"\n',
    expected: undefined,
  },
  { original: 'model = "gpt-5.5"\n', expected: "gpt-5.5" },
  {
    original: 'model = "gpt-5.5"\nmodel_provider = "openai"\n',
    expected: "gpt-5.5",
  },
])(
  "replaceRefusedAuto sets the model to $expected if the original file was $original",
  async ({ original, expected }) => {
    const { configPath, config } = await configureCodexAsBefore(original);

    expect(await replaceRefusedAuto(config)).toBe(true);

    const saved = await readCodexConfig(configPath);
    expect(saved.model).toStrictEqual(expected);
    expect(saved.model_provider).toBe("modmux");
    expect(saved.model_reasoning_effort).toBe("high");
    expect(await replaceRefusedAuto(config)).toBe(false);
  },
);

test("replaceRefusedAuto leaves Codex alone while auto is on", async () => {
  const { configPath, config } = await configureCodexAsBefore(null);
  const before = await fs.readFile(configPath, "utf8");

  const changed = await replaceRefusedAuto({ ...config, autoRouting: AUTO_ON });

  expect(changed).toBe(false);
  expect(await fs.readFile(configPath, "utf8")).toStrictEqual(before);
});

test("replaceRefusedAuto replaces auto if it is off for the endpoint that Codex uses", async () => {
  const { configPath, config } = await configureCodexAsBefore(null);
  const endpoints = { ...AUTO_ON.endpoints, responses: false };

  await replaceRefusedAuto({
    ...config,
    autoRouting: { ...AUTO_ON, endpoints },
  });

  expect((await readCodexConfig(configPath)).model).toBe(undefined);
});

test("replaceRefusedAuto ignores a Codex that uses another provider", async () => {
  const { configPath, config } = await configureCodexAsBefore(null);
  await fs.writeFile(configPath, 'model = "auto"\n');

  expect(await replaceRefusedAuto(config)).toBe(false);
  expect(await fs.readFile(configPath, "utf8")).toBe('model = "auto"\n');
});

test("replaceRefusedAuto ignores a missing Codex config", async () => {
  const { configPath, config } = await configureCodexAsBefore(null);
  await fs.rm(configPath);
  expect(await replaceRefusedAuto(config)).toBe(false);
});

// ---------------------------------------------------------------------------
// Claude Code — JSON merge
// ---------------------------------------------------------------------------

test("configureAgent(claude-code) — merges only ANTHROPIC keys, preserves others", async () => {
  // Pre-existing settings with other fields
  const settingsPath = `${homeDir}/.claude/settings.json`;
  await fs.mkdir(`${homeDir}/.claude`, { recursive: true });
  await fs.writeFile(
    settingsPath,
    JSON.stringify({ theme: "dark", env: { OTHER_KEY: "preserve-me" } }),
  );

  const config = { ...DEFAULT_CONFIG };
  const entry = await configureAgent("claude-code", 11434, config, {
    homeDir,
    skipValidation: true,
  });

  const content = JSON.parse(await fs.readFile(entry.configPath, "utf8"));
  expect(content.theme).toBe("dark");
  expect(content.env.OTHER_KEY).toBe("preserve-me");
  expect(content.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:11434");
  expect(content.env.ANTHROPIC_AUTH_TOKEN).toBe("modmux");
});

// ---------------------------------------------------------------------------
// Cline — no longer supported, but earlier versions saved entries for it
// ---------------------------------------------------------------------------

test("unconfigureAgent(cline) — restores the file an earlier version changed", async () => {
  const configPath = `${homeDir}/.cline/data/globalState.json`;
  const backupPath = `${configPath}.modmux-backup`;
  await fs.mkdir(`${homeDir}/.cline/data`, { recursive: true });
  await fs.writeFile(configPath, '{"openAiBaseUrl":"http://127.0.0.1:11435"}');
  await fs.writeFile(backupPath, '{"theme":"dark"}');

  await unconfigureAgent("cline", {
    ...DEFAULT_CONFIG,
    agents: [
      {
        agentName: "cline",
        configPath,
        backupPath,
        endpoint: "http://127.0.0.1:11435",
        appliedAt: "2026-12-01T00:00:00.000Z",
        validatedAt: null,
      },
    ],
  });

  expect(await fs.readFile(configPath, "utf8")).toBe('{"theme":"dark"}');
  const saved = JSON.parse(
    await fs.readFile(`${homeDir}/.modmux/config.json`, "utf8"),
  );
  expect(saved.agents).toStrictEqual([]);
});

// ---------------------------------------------------------------------------
// isAgentConfigured + verifyAgentConfig
// ---------------------------------------------------------------------------

test("isAgentConfigured returns false when agent not in config", () => {
  const config = { ...DEFAULT_CONFIG, agents: [] };
  expect(isAgentConfigured("codex", config)).toBe(false);
});

test("isAgentConfigured returns true after configureAgent is called", async () => {
  const config = { ...DEFAULT_CONFIG };
  const entry = await configureAgent("codex", 11434, config, {
    homeDir,
    skipValidation: true,
  });
  const updatedConfig: ModmuxConfig = { ...config, agents: [entry] };
  expect(isAgentConfigured("codex", updatedConfig)).toBe(true);
});

test("verifyAgentConfig returns true when config file contains endpoint", async () => {
  const config = { ...DEFAULT_CONFIG };
  const entry = await configureAgent("codex", 11434, config, {
    homeDir,
    skipValidation: true,
  });
  expect(await verifyAgentConfig(entry)).toBe(true);
});

test("verifyAgentConfig accepts legacy wire_api = responses", async () => {
  const config = { ...DEFAULT_CONFIG };
  const entry = await configureAgent("codex", 11434, config, {
    homeDir,
    skipValidation: true,
  });

  await fs.writeFile(
    entry.configPath,
    [
      'model = "auto"',
      'model_provider = "modmux"',
      "",
      "[model_providers.modmux]",
      'name = "Modmux"',
      'base_url = "http://127.0.0.1:11434/v1/"',
      'wire_api = "responses"',
      "",
    ].join("\n"),
  );

  expect(await verifyAgentConfig(entry)).toBe(true);
});

test("verifyAgentConfig returns false when config file is missing", async () => {
  const config = { ...DEFAULT_CONFIG };
  const entry = await configureAgent("codex", 11434, config, {
    homeDir,
    skipValidation: true,
  });
  // Delete the config file to simulate external removal
  await fs.rm(entry.configPath);
  expect(await verifyAgentConfig(entry)).toBe(false);
});

test("verifyAgentConfig returns false when config file no longer contains endpoint", async () => {
  const config = { ...DEFAULT_CONFIG };
  const entry = await configureAgent("codex", 11434, config, {
    homeDir,
    skipValidation: true,
  });
  // Overwrite with content that doesn't include the modmux endpoint
  await fs.writeFile(entry.configPath, 'model = "gpt-4o"\n');
  expect(await verifyAgentConfig(entry)).toBe(false);
});

test("syncConfiguredAgentsToPort rewrites Claude endpoint without replacing original backup", async () => {
  const settingsPath = `${homeDir}/.claude/settings.json`;
  await fs.mkdir(`${homeDir}/.claude`, { recursive: true });
  await fs.writeFile(
    settingsPath,
    JSON.stringify({ env: { ORIGINAL: "keep" } }),
  );

  const config = { ...DEFAULT_CONFIG };
  const entry = await configureAgent("claude-code", 11434, config, {
    homeDir,
    skipValidation: true,
  });
  const synced = await syncConfiguredAgentsToPort(
    11435,
    { ...config, agents: [entry] },
    { homeDir },
  );

  expect(synced.port).toBe(11435);
  expect(synced.agents[0].backupPath).toStrictEqual(entry.backupPath);
  expect(synced.agents[0].endpoint).toBe("http://127.0.0.1:11435");

  const content = JSON.parse(await fs.readFile(settingsPath, "utf8"));
  expect(content.env.ORIGINAL).toBe("keep");
  expect(content.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:11435");

  const backup = JSON.parse(await fs.readFile(entry.backupPath!, "utf8"));
  expect(backup.env.ORIGINAL).toBe("keep");
  expect(backup.env.ANTHROPIC_BASE_URL).toBe(undefined);
});

test("syncConfiguredAgentsToPort saves the port when no agent is configured", async () => {
  await syncConfiguredAgentsToPort(11436, { ...DEFAULT_CONFIG });
  const saved = JSON.parse(
    await fs.readFile(`${homeDir}/.modmux/config.json`, "utf8"),
  );
  expect(saved.port).toBe(11436);
});

// ---------------------------------------------------------------------------
// Unknown agent
// ---------------------------------------------------------------------------

test("configureAgent throws on unknown agent name", async () => {
  const config = { ...DEFAULT_CONFIG };
  let threw = false;
  try {
    await configureAgent("no-such-agent", 11434, config, {
      skipValidation: true,
    });
  } catch (e) {
    threw = true;
    expect((e as Error).message).toContain("Unknown agent");
  }
  expect(threw).toBe(true);
});

// ---------------------------------------------------------------------------
// Validation probe
// ---------------------------------------------------------------------------

/** Serves in place of the daemon, and returns the port. */
async function startProxy(
  handler: (request: Request) => Response | Promise<Response>,
): Promise<number> {
  const { port, stop } = await serveHttp({
    hostname: "127.0.0.1",
    port: 0,
    handler,
  });
  onTestFinished(stop);
  return port;
}

test.each([
  { copilot: "answers", refusal: null, valid: true },
  { copilot: "refuses", refusal: { status: 403 }, valid: false },
])(
  "validateConfig returns $valid if Copilot $copilot",
  async ({ refusal, valid }) => {
    stubCopilot({
      answer: () =>
        refusal
          ? new Response("No", refusal)
          : Response.json({
              choices: [{ message: { content: "pong" } }],
              usage: { prompt_tokens: 1, completion_tokens: 1 },
            }),
    });
    const port = await startProxy(handleRequest);
    expect(await validateConfig(port)).toStrictEqual(valid);
  },
);

test("validateConfig returns true against running daemon", async () => {
  const requests: string[] = [];
  const port = await startProxy(({ method, url }) => {
    requests.push(`${method} ${new URL(url).pathname}`);
    return Response.json({});
  });
  expect(await validateConfig(port)).toBe(true);
  expect(requests).toStrictEqual(["POST /v1/chat/completions"]);
});

test("validateConfig returns false when the daemon answers with an error", async () => {
  const port = await startProxy(() => new Response(null, { status: 401 }));
  expect(await validateConfig(port)).toBe(false);
});
