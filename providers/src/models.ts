import {
  SignInUnreadableError,
  TokenInvalidError,
} from "../../gateway/src/errors.ts";
import { getToken } from "./token.ts";
import {
  COPILOT_API_VERSION,
  COPILOT_PLUGIN_VERSION,
  DEFAULT_COPILOT_MODEL,
  VSCODE_VERSION,
} from "./types.ts";
import { modelFamily } from "./model-family.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface CopilotModel {
  id: string;
  name: string;
  vendor: string;
  supported_endpoints?: string[];
  model_picker_category?: string;
}

interface CopilotModelsResponse {
  data: CopilotModel[];
}

/**
 * Per-endpoint model capability sets derived from Copilot's /models API.
 * - `chat`: models that support /chat/completions (absent supported_endpoints → chat-only by default)
 * - `responses`: models that support /responses
 * - `all`: full model list with metadata (for capability-based sorting)
 */
export interface ModelEndpointSets {
  chat: Set<string>;
  responses: Set<string>;
  all: CopilotModel[];
}

// ---------------------------------------------------------------------------
// In-memory cache
// ---------------------------------------------------------------------------

/** The latest list that Copilot gave for this account. */
let lastModels: CopilotModel[] | null = null;
/** Requests that arrive while the list is on its way wait for the same list. */
let pendingModels: Promise<CopilotModel[]> | null = null;
let recentFailure: { error: unknown; retryAt: number } | null = null;
/** Changes whenever the cache is cleared. */
let cacheGeneration = 0;

/** Keeps an outage of the list from slowing down every message. */
const LIST_TIMEOUT_MS = 5_000;
const RETRY_LIST_AFTER_MS = 10_000;

export function clearModelIdsCache(): void {
  lastModels = null;
  pendingModels = null;
  recentFailure = null;
  cacheGeneration++;
}

function uniq(values: string[]): string[] {
  return values.filter((value, index, array) => array.indexOf(value) === index);
}

/** The ways to write the name of this model, starting with the name as given. */
function modelIdVariants(modelId: string): string[] {
  const dashed = (name: string) => name.replaceAll(".", "-");
  if (modelFamily(modelId) !== "claude") return [modelId, dashed(modelId)];

  const undated = modelId.replace(/-\d{8}(?=-|$)/, "");
  const dotted = undated.replace(/-(\d{1,2})-(\d{1,2})(?=-|$)/, "-$1.$2");
  return [modelId, inCopilotSpelling(modelId), dotted, dashed(undated)];
}

/**
 * Copilot's usual name for a model, for when its list is not available:
 * "claude-sonnet-4-5-20250929" becomes "claude-sonnet-4.5". It never names
 * another model, and returns names in any other form unchanged.
 */
export function inCopilotSpelling(modelId: string): string {
  const match = modelId.match(
    /^(claude-[a-z]+-\d{1,2})(?:[-.](\d{1,2}))?(?:-\d{8})?(-.+)?$/,
  );
  if (!match) return modelId;
  const [, major, minor, suffix = ""] = match;
  const version = minor && minor !== "0" ? `${major}.${minor}` : major;
  return version + suffix;
}

/**
 * Finds a model in Copilot's list, also if the list spells its name in another
 * way. It never finds another model.
 */
export function findListedModelId(
  requestedModel: string,
  available: Set<string>,
): string | null {
  for (const candidate of modelIdVariants(requestedModel)) {
    if (available.has(candidate)) return candidate;
  }
  return null;
}

function prefixMatchedModelIds(
  requestedModel: string,
  available: Set<string>,
): string[] {
  const matches: string[] = [];
  for (const requestedVariant of modelIdVariants(requestedModel)) {
    for (const availableModel of available) {
      if (requestedVariant.startsWith(availableModel)) {
        matches.push(availableModel);
      }
    }
  }
  return uniq(matches);
}

function sortModelIdsDescending(modelIds: string[]): string[] {
  return [...modelIds].sort((a, b) =>
    b.localeCompare(a, undefined, { numeric: true, sensitivity: "base" }),
  );
}

function resolveClaudeTierAliasCandidates(
  requestedModel: string,
  available: Set<string>,
): string[] {
  const normalized = requestedModel.toLowerCase();
  const requestedTier =
    normalized === "opus" || normalized === "claude-opus"
      ? "opus"
      : normalized === "sonnet" || normalized === "claude-sonnet"
        ? "sonnet"
        : normalized === "haiku" || normalized === "claude-haiku"
          ? "haiku"
          : null;

  if (requestedTier === null) return [];

  const availableClaudeIds = Array.from(available).filter((id) =>
    id.startsWith("claude-"),
  );
  const sameTier = sortModelIdsDescending(
    availableClaudeIds.filter((id) => id.includes(`-${requestedTier}-`)),
  );
  const sonnetFallback = sortModelIdsDescending(
    availableClaudeIds.filter((id) => id.includes("-sonnet-")),
  );

  if (sameTier.length > 0) {
    return requestedTier === "opus"
      ? uniq([...sameTier, ...sonnetFallback])
      : sameTier;
  }
  if (requestedTier === "opus") {
    return sonnetFallback;
  }

  return [];
}

// ---------------------------------------------------------------------------
// Fetch
// ---------------------------------------------------------------------------

async function requestModels(token: string): Promise<CopilotModel[]> {
  const response = await fetch("https://api.githubcopilot.com/models", {
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "editor-version": `vscode/${VSCODE_VERSION}`,
      "editor-plugin-version": `copilot-chat/${COPILOT_PLUGIN_VERSION}`,
      "user-agent": `GitHubCopilotChat/${COPILOT_PLUGIN_VERSION}`,
      "x-github-api-version": COPILOT_API_VERSION,
    },
    signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
  });

  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(
      `Could not fetch model list from GitHub Copilot (HTTP ${response.status}).`,
    );
  }

  const { data } = (await response.json()) as CopilotModelsResponse;
  if (!data?.length) {
    throw new Error("GitHub Copilot sent an empty model list.");
  }
  return data;
}

/** Rejects at once for a short time after a failure. */
async function fetchModels(opts?: { token?: string }): Promise<CopilotModel[]> {
  if (opts?.token) return requestModels(opts.token);
  if (recentFailure && Date.now() < recentFailure.retryAt) {
    throw recentFailure.error;
  }

  const generation = cacheGeneration;
  const isCurrent = () => generation === cacheGeneration;
  try {
    // Not shared: it has no time limit, so one that stalls would block retries.
    const { token } = await getToken();
    if (!isCurrent()) return await requestModels(token);
    pendingModels ??= requestModels(token).finally(() => {
      if (isCurrent()) pendingModels = null;
    });
    const models = await pendingModels;
    if (isCurrent()) lastModels = models;
    return models;
  } catch (error) {
    // Signing in, or unlocking the credential store, must work at once.
    const waitsForUser =
      error instanceof TokenInvalidError ||
      error instanceof SignInUnreadableError;
    if (isCurrent() && !waitsForUser) {
      recentFailure = { error, retryAt: Date.now() + RETRY_LIST_AFTER_MS };
    }
    throw error;
  }
}

/**
 * Fetch the full ordered list of Copilot model IDs. Rejects if Copilot does not
 * give its list.
 *
 * @param opts.token - Optional token string. When provided, uses this token directly
 *                    instead of calling getToken(). Useful for tests that mock fetch.
 */
export async function fetchModelList(opts?: {
  token?: string;
}): Promise<string[]> {
  return (await fetchModels(opts)).map(({ id }) => id);
}

/**
 * Fetch per-endpoint capability sets from the Copilot /models API. Rejects if
 * Copilot does not give its list.
 *
 * Models with no `supported_endpoints` field are treated as chat-only (historical default).
 * Models with `supported_endpoints` containing "/responses" are responses-capable.
 *
 * @param opts.token - Optional token. When provided, uses it directly (useful for tests).
 */
export async function fetchModelEndpointSets(opts?: {
  token?: string;
}): Promise<ModelEndpointSets> {
  return toEndpointSets(await fetchModels(opts));
}

/** The latest list that any request got, or null if there is none yet. */
export function lastModelEndpointSets(): ModelEndpointSets | null {
  return lastModels && toEndpointSets(lastModels);
}

function toEndpointSets(all: CopilotModel[]): ModelEndpointSets {
  const chat = new Set<string>();
  const responses = new Set<string>();

  for (const model of all) {
    const ep = model.supported_endpoints;
    if (!ep || ep.includes("/chat/completions")) {
      chat.add(model.id);
    }
    if (ep?.includes("/responses")) {
      responses.add(model.id);
    }
  }

  return { chat, responses, all };
}

/** Returns the latest known Copilot model IDs, fetching once if needed, or null
 *  if Copilot does not give its list.
 *  When a token is provided, bypasses the cache and fetches directly.
 */
async function getAvailableModelIds(opts?: {
  token?: string;
}): Promise<Set<string> | null> {
  try {
    const models =
      (opts?.token ? null : lastModels) ?? (await fetchModels(opts));
    return new Set(models.map(({ id }) => id));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Prefix-based static fallback map
// ---------------------------------------------------------------------------

/**
 * Ordered list of Copilot model IDs to try as fallbacks, from most to least capable.
 * Used when the requested model isn't in Copilot's catalog.
 */
const CLAUDE_FALLBACK_PREFERENCE: string[] = [
  "claude-sonnet-4-6",
  "claude-sonnet-4-5",
  "claude-sonnet-4",
  "claude-opus-4-6",
  "claude-opus-4-5",
  "claude-haiku-4-5",
];

const OPENAI_FALLBACK_PREFERENCE: string[] = [
  "gpt-41-copilot",
  "gpt-4.1",
  "gpt-4o",
  "gpt-4o-mini",
];

export async function resolveModelCandidates(
  anthropicModel: string,
  opts?: { token?: string },
): Promise<string[]> {
  const available = await getAvailableModelIds({ token: opts?.token });
  if (!available) return [inCopilotSpelling(anthropicModel)];

  const candidates: string[] = [];
  const family = modelFamily(anthropicModel);

  const exactMatch = findListedModelId(anthropicModel, available);
  if (exactMatch) {
    candidates.push(exactMatch);
  }

  candidates.push(...prefixMatchedModelIds(anthropicModel, available));
  candidates.push(
    ...resolveClaudeTierAliasCandidates(anthropicModel, available),
  );

  const familyMap: Array<[RegExp, string]> = [
    [/^claude-(opus|sonnet|haiku)-4-6/, "claude-$1-4-6"],
    [/^claude-(opus|sonnet|haiku)-4-5/, "claude-$1-4-5"],
    [/^claude-(opus|sonnet)-4(-0)?$/, "claude-$1-4"],
    [/^claude-3-7-sonnet/, "claude-sonnet-4-5"],
    [/^claude-3-5-haiku/, "claude-haiku-4-5"],
    [/^claude-3-5-sonnet/, "claude-sonnet-4-5"],
    [/^claude-3-opus/, "claude-opus-4-5"],
    [/^claude-3-(sonnet|haiku)/, "claude-sonnet-4-5"],
  ];

  // A retired model with a date has no fixed successor. It gets the first
  // available model of CLAUDE_FALLBACK_PREFERENCE.
  const hasDate = /-\d{8}$/.test(anthropicModel);
  for (const [pattern, template] of familyMap) {
    if (hasDate || !pattern.test(anthropicModel)) continue;

    const candidate = anthropicModel.replace(pattern, template);
    const availableCandidate = findListedModelId(candidate, available);
    if (availableCandidate) {
      candidates.push(availableCandidate);
    }
  }

  const fallbackPreference =
    family === "openai"
      ? OPENAI_FALLBACK_PREFERENCE
      : family === "claude"
        ? CLAUDE_FALLBACK_PREFERENCE
        : [];

  for (const preferred of fallbackPreference) {
    const availableCandidate = findListedModelId(preferred, available);
    if (availableCandidate) {
      candidates.push(availableCandidate);
    }
  }

  if (candidates.length === 0) {
    const defaultCandidate = findListedModelId(
      DEFAULT_COPILOT_MODEL,
      available,
    );
    if (defaultCandidate) {
      candidates.push(defaultCandidate);
    }
  }

  if (candidates.length === 0) {
    const familyMatch = Array.from(available).find(
      (id) => modelFamily(id) === family,
    );
    candidates.push(familyMatch ?? Array.from(available)[0]);
  }

  return uniq(candidates);
}

/**
 * Maps an Anthropic model ID to a supported Copilot model ID.
 *
 * Resolution order:
 * 1. Exact match in Copilot's /models list
 * 2. Prefix match (e.g., "claude-sonnet-4-5-20250929" → "claude-sonnet-4-5")
 * 3. Family match (e.g., "claude-3-5-sonnet-*" → "claude-sonnet-*")
 * 4. DEFAULT_COPILOT_MODEL, or else another model in the list
 *
 * Without a list, it only changes the spelling of the requested model.
 *
 * @param anthropicModel - The Anthropic model ID to resolve
 * @param opts.token - Optional token. When provided, fetches model list directly
 *                    instead of using cache. Useful for tests.
 */
export async function resolveModel(
  anthropicModel: string,
  opts?: { token?: string },
): Promise<string> {
  const [candidate] = await resolveModelCandidates(anthropicModel, opts);
  return candidate;
}
