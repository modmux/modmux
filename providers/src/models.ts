import {
  SignInUnreadableError,
  TokenInvalidError,
} from "../../gateway/src/errors.ts";
import { discardRefusedToken, getToken } from "./token.ts";
import {
  COPILOT_API_VERSION,
  COPILOT_PLUGIN_VERSION,
  VSCODE_VERSION,
} from "./types.ts";
import {
  defaultModels,
  similarModels,
  withoutRelease,
} from "./model-choice.ts";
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
  /** False for models that Copilot doesn't show in its own menus. */
  model_picker_enabled?: boolean;
  preview?: boolean;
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

/** The ways to write the name of this model, starting with the name as given. */
function modelIdVariants(modelId: string): string[] {
  const dashed = (name: string) => name.replaceAll(".", "-");
  const undated = withoutRelease(modelId.replace(/-\d{8}(?=-)/, ""));
  if (modelFamily(modelId) !== "claude") {
    return [modelId, undated, dashed(undated)];
  }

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

// ---------------------------------------------------------------------------
// Fetch
// ---------------------------------------------------------------------------

/** Copilot did not accept the token of a request for its models. */
class TokenRefusedError extends Error {}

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
    const message = `Could not fetch model list from GitHub Copilot (HTTP ${response.status}).`;
    if (response.status !== 401) throw new Error(message);
    discardRefusedToken(token);
    throw new TokenRefusedError(message);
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
  const shareRequest = async () => {
    // Not shared: it can wait for the user to unlock the credential store.
    const { token } = await getToken();
    if (!isCurrent()) return await requestModels(token);
    pendingModels ??= requestModels(token).finally(() => {
      if (isCurrent()) pendingModels = null;
    });
    return await pendingModels;
  };
  try {
    const models = await shareRequest().catch((error: unknown) => {
      if (error instanceof TokenRefusedError) return shareRequest();
      throw error;
    });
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

/** Returns the latest known models, fetching once if needed, or null if Copilot
 *  does not give its list.
 *  When a token is provided, bypasses the cache and fetches directly.
 */
async function getAvailableModels(opts?: {
  token?: string;
}): Promise<CopilotModel[] | null> {
  try {
    return (opts?.token ? null : lastModels) ?? (await fetchModels(opts));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Model resolution
// ---------------------------------------------------------------------------

export interface ResolveModelOptions {
  /** Fetches the list with this token instead of using the cache, for tests. */
  token?: string;
  /**
   * Sends a name that Modmux cannot replace with a similar model to Copilot,
   * instead of choosing a Claude model. "default" then means an OpenAI model.
   */
  passUnknownNames?: boolean;
}

/** A model to try, and where Copilot offers it. */
export interface ModelCandidate {
  id: string;
  endpoint: "/chat/completions" | "/responses";
  /** Whether it is another model than the requested one. */
  isReplacement: boolean;
}

/**
 * The Copilot models to try for a chat, best first: the requested model if
 * Copilot has it, and then similar ones. Without a list, it is only the
 * requested model, in Copilot's spelling.
 */
export async function resolveModelCandidates(
  requestedModel: string,
  { token, passUnknownNames = false }: ResolveModelOptions = {},
): Promise<ModelCandidate[]> {
  const models = await getAvailableModels({ token });
  if (!models) {
    const id = inCopilotSpelling(requestedModel);
    return [{ id, endpoint: "/chat/completions", isReplacement: false }];
  }

  const { chat, responses } = toEndpointSets(models);
  const isResponsesOnly = (id: string) => responses.has(id) && !chat.has(id);
  const listedModel = findListedModelId(
    requestedModel,
    new Set(models.map(({ id }) => id)),
  );
  const usable = models.filter(({ id }) => chat.has(id) || responses.has(id));
  const offered = usable.length > 0 ? usable : models;
  return chooseModels(
    requestedModel,
    listedModel,
    offered,
    passUnknownNames,
  ).map((id) => ({
    id,
    endpoint: isResponsesOnly(id) ? "/responses" : "/chat/completions",
    isReplacement: id !== (listedModel ?? requestedModel),
  }));
}

function chooseModels(
  requestedModel: string,
  listedModel: string | null,
  offered: CopilotModel[],
  passUnknownNames: boolean,
): string[] {
  const similar = similarModels(requestedModel, offered, listedModel);
  if (listedModel) return [listedModel, ...similar];
  if (similar.length > 0) return similar;
  if (passUnknownNames && requestedModel !== "default") return [requestedModel];

  const defaults = defaultModels(
    passUnknownNames ? ["openai", "claude"] : ["claude", "openai"],
    offered,
  );
  return defaults.length > 0 ? defaults : [offered[0].id];
}

/** The first of the models that {@link resolveModelCandidates} finds. */
export async function resolveModel(
  requestedModel: string,
  opts?: ResolveModelOptions,
): Promise<string> {
  const [candidate] = await resolveModelCandidates(requestedModel, opts);
  return candidate.id;
}
