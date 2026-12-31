/**
 * Per-agent configuration writers.
 *
 * Writes the endpoint configuration for each supported agent so it routes
 * API traffic through Modmux's local proxy. Backs up original files and
 * supports reversible unconfigure.
 */

import {
  copyFile,
  createDirectory,
  exists,
  getEnv,
  readTextFile,
  remove,
  rename,
  writeFile,
} from "@modmux/platform";
import { parse as parseToml, stringify as stringifyToml } from "@std/toml";
import { dirname, join } from "@std/path";
import { type ConfigEntry, type ModmuxConfig, saveConfig } from "./store.ts";
import { getAgent } from "./registry.ts";
import { log } from "./log.ts";

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface ConfigureOptions {
  /** Override home directory (primarily for testing). */
  homeDir?: string;
  /** Override current working directory for project-relative configs (Kilo). */
  cwd?: string;
  /** Skip the post-write validation test call. */
  skipValidation?: boolean;
  /** Skip creating a fresh backup before rewriting an existing config. */
  backupExisting?: boolean;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function resolveHome(options?: ConfigureOptions): string {
  return options?.homeDir ?? getEnv("HOME") ?? getEnv("USERPROFILE") ?? ".";
}

/** Backup a file to `<path>.modmux-backup`. Returns the backup path. */
async function backupFile(path: string): Promise<string> {
  const backupPath = `${path}.modmux-backup`;
  await copyFile(path, backupPath);
  return backupPath;
}

/** Ensure all parent directories of `path` exist. */
async function ensureDir(path: string): Promise<void> {
  await createDirectory(dirname(path));
}

// ---------------------------------------------------------------------------
// Per-agent config path resolvers
// ---------------------------------------------------------------------------

function claudeCodeConfigPath(homeDir: string): string {
  return join(homeDir, ".claude", "settings.json");
}

function codexConfigPath(homeDir: string): string {
  return join(homeDir, ".codex", "config.toml");
}

// ---------------------------------------------------------------------------
// Per-agent write logic (T032)
// ---------------------------------------------------------------------------

interface WriteResult {
  configPath: string;
  backupPath: string | null;
}

async function writeClaudeCode(
  port: number,
  options?: ConfigureOptions,
): Promise<WriteResult> {
  const configPath = claudeCodeConfigPath(resolveHome(options));
  let backupPath: string | null = null;
  const backupExisting = options?.backupExisting ?? true;

  let existing: Record<string, unknown> = {};
  if (await exists(configPath)) {
    if (backupExisting) {
      backupPath = await backupFile(configPath);
    }
    const raw = await readTextFile(configPath);
    existing = JSON.parse(raw) as Record<string, unknown>;
  }

  const existingEnv = (existing.env as Record<string, unknown>) ?? {};
  const updated = {
    ...existing,
    env: {
      ...existingEnv,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
      ANTHROPIC_AUTH_TOKEN: "modmux",
    },
  };

  await ensureDir(configPath);
  await writeFile(configPath, JSON.stringify(updated, null, 2) + "\n");
  return { configPath, backupPath };
}

async function writeCodex(
  port: number,
  options?: ConfigureOptions,
): Promise<WriteResult> {
  const configPath = codexConfigPath(resolveHome(options));
  let backupPath: string | null = null;
  const backupExisting = options?.backupExisting ?? true;

  let existing: Record<string, unknown> = {};
  if (await exists(configPath)) {
    if (backupExisting) {
      backupPath = await backupFile(configPath);
    }
    const raw = await readTextFile(configPath);
    existing = parseToml(raw) as Record<string, unknown>;
  }

  const existingProviders =
    (existing.model_providers as Record<string, unknown>) ?? {};
  const { model: _, ...otherSettings } = existing;
  const updated = {
    ...reusableModel(existing),
    ...otherSettings,
    model_provider: "modmux",
    model_providers: {
      ...existingProviders,
      modmux: {
        name: "Modmux",
        base_url: `http://127.0.0.1:${port}/v1/`,
      },
    },
  };

  await ensureDir(configPath);
  await writeCodexToml(configPath, updated);
  return { configPath, backupPath };
}

async function writeCodexToml(
  path: string,
  settings: Record<string, unknown>,
): Promise<void> {
  await writeFile(
    path,
    "# Written by modmux configure codex\n" + stringifyToml(settings),
  );
}

/**
 * If Codex asks Modmux for the model "auto" while that is off, gives it back the
 * model it had before `modmux configure`, or else its own default. Returns
 * whether it changed Codex's config.
 */
export async function replaceRefusedAuto(
  modmuxConfig: ModmuxConfig,
): Promise<boolean> {
  const { enabled, endpoints } = modmuxConfig.autoRouting;
  if (enabled && endpoints.responses) return false;

  const entry = modmuxConfig.agents.find((a) => a.agentName === "codex");
  if (!entry || !(await exists(entry.configPath))) return false;

  const settings = parseToml(await readTextFile(entry.configPath));
  if (settings.model !== "auto" || settings.model_provider !== "modmux") {
    return false;
  }

  const { model: _, ...otherSettings } = settings;
  const earlierModel = await readReusableModel(entry.backupPath);
  const model = earlierModel.model === "auto" ? {} : earlierModel;
  await writeCodexToml(entry.configPath, { ...model, ...otherSettings });
  await log(
    "info",
    'Codex no longer asks for the model "auto", because it is off',
    model,
  );
  return true;
}

/** The model in Codex's `settings`, unless it belongs to a provider with other models. */
function reusableModel(settings: Record<string, unknown>): { model?: string } {
  const { model, model_provider: provider = "openai" } = settings;
  const hasSameModels = provider === "openai" || provider === "modmux";
  return hasSameModels && typeof model === "string" ? { model } : {};
}

/** Like `reusableModel`, and empty if the config at `path` cannot be read. */
async function readReusableModel(
  path: string | null,
): Promise<{ model?: string }> {
  if (path === null) return {};
  try {
    return reusableModel(parseToml(await readTextFile(path)));
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------
// Dispatch table
// ---------------------------------------------------------------------------

type AgentWriter = (
  port: number,
  options?: ConfigureOptions,
) => Promise<WriteResult>;

const AGENT_WRITERS: Record<string, AgentWriter> = {
  "claude-code": writeClaudeCode,
  codex: writeCodex,
};

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/**
 * Perform a 1-token probe against the running Modmux proxy to verify
 * that an agent's config would work. Returns true if the probe succeeds.
 */
export async function validateConfig(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer modmux",
      },
      body: JSON.stringify({
        // Without this model, Modmux uses the newest small one.
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 1,
      }),
    });
    await res.body?.cancel();
    return res.status === 200;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

/**
 * Verify that an agent's config file still exists and contains the Modmux
 * endpoint. Returns false if the file is missing or was overwritten by
 * the agent (i.e., modmux settings are no longer present).
 */
export async function verifyAgentConfig(entry: ConfigEntry): Promise<boolean> {
  try {
    const content = await readTextFile(entry.configPath);

    // Codex uses the Responses API for OpenAI-compatible providers. The
    // explicit wire_api key is optional, so accept both omitted and legacy
    // wire_api = "responses" configs.
    if (entry.agentName === "codex") {
      const parsed = parseToml(content) as Record<string, unknown>;
      if (parsed.model_provider !== "modmux") return false;

      const providers = parsed.model_providers as Record<string, unknown>;
      if (!providers || typeof providers !== "object") return false;

      const providerConfig = providers.modmux as Record<string, unknown>;
      if (!providerConfig || typeof providerConfig !== "object") return false;

      const baseUrl = providerConfig.base_url;
      const wireApi = providerConfig.wire_api;
      if (typeof baseUrl !== "string" || !baseUrl.includes(entry.endpoint)) {
        return false;
      }
      return wireApi === undefined || wireApi === "responses";
    }

    return content.includes(entry.endpoint);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Public API (T031)
// ---------------------------------------------------------------------------

/**
 * Configure an agent to route through Modmux's proxy.
 * Backs up any existing config, writes the agent-specific format, runs a
 * validation probe, and persists the ConfigEntry to ModmuxConfig.
 */
export async function configureAgent(
  agentName: string,
  port: number,
  modmuxConfig: ModmuxConfig,
  options?: ConfigureOptions,
): Promise<ConfigEntry> {
  const agent = getAgent(agentName);
  if (!agent) {
    throw new Error(`Unknown agent: "${agentName}"`);
  }

  const writer = AGENT_WRITERS[agentName];
  if (!writer) {
    throw new Error(`No config writer for agent: "${agentName}"`);
  }

  const { configPath, backupPath } = await writer(port, options);

  const skipValidation = options?.skipValidation ?? false;
  let validatedAt: string | null = null;
  if (!skipValidation) {
    const valid = await validateConfig(port);
    validatedAt = valid ? new Date().toISOString() : null;
  }

  const entry: ConfigEntry = {
    agentName,
    configPath,
    backupPath,
    endpoint: `http://127.0.0.1:${port}`,
    appliedAt: new Date().toISOString(),
    validatedAt,
  };

  // Replace any existing entry for this agent
  const agents = modmuxConfig.agents.filter((a) => a.agentName !== agentName);
  agents.push(entry);
  const updatedConfig = { ...modmuxConfig, agents };
  await saveConfig(updatedConfig);
  await replaceRefusedAuto(updatedConfig);

  return entry;
}

/**
 * Save `port` as the Modmux port, and point the configured agents at it.
 * Preserves the original backup paths so unconfigure restores the true pre-Modmux files.
 */
export async function syncConfiguredAgentsToPort(
  port: number,
  modmuxConfig: ModmuxConfig,
  options?: ConfigureOptions,
): Promise<ModmuxConfig> {
  const endpoint = `http://127.0.0.1:${port}`;
  const staleEntries = modmuxConfig.agents.filter(
    (entry) => entry.endpoint !== endpoint,
  );

  if (staleEntries.length === 0 && modmuxConfig.port === port) {
    return modmuxConfig;
  }

  const updatedAgents: ConfigEntry[] = [];
  for (const entry of modmuxConfig.agents) {
    if (entry.endpoint === endpoint) {
      updatedAgents.push(entry);
      continue;
    }

    const writer = AGENT_WRITERS[entry.agentName];
    if (!writer) {
      updatedAgents.push(entry);
      continue;
    }

    const result = await writer(port, {
      ...options,
      backupExisting: false,
    });

    updatedAgents.push({
      ...entry,
      configPath: result.configPath,
      endpoint,
      appliedAt: new Date().toISOString(),
      validatedAt: null,
    });
  }

  const nextConfig = {
    ...modmuxConfig,
    port,
    agents: updatedAgents,
  };
  await saveConfig(nextConfig);
  return nextConfig;
}

/**
 * Revert an agent's configuration to its pre-Modmux state.
 * Restores backup if one exists, or deletes the written file.
 * Removes the ConfigEntry from ModmuxConfig.
 */
export async function unconfigureAgent(
  agentName: string,
  modmuxConfig: ModmuxConfig,
): Promise<void> {
  const entry = modmuxConfig.agents.find((a) => a.agentName === agentName);
  if (!entry) {
    return; // not configured — nothing to undo
  }

  if (entry.backupPath !== null) {
    // Restore backup
    await rename(entry.backupPath, entry.configPath);
  } else {
    // No prior file -- delete the one Modmux created
    try {
      await remove(entry.configPath);
    } catch {
      // already gone — fine
    }
  }

  const agents = modmuxConfig.agents.filter((a) => a.agentName !== agentName);
  await saveConfig({ ...modmuxConfig, agents });
}

/**
 * Check whether an agent is currently configured in ModmuxConfig.
 */
export function isAgentConfigured(
  agentName: string,
  modmuxConfig: ModmuxConfig,
): boolean {
  return modmuxConfig.agents.some((a) => a.agentName === agentName);
}
