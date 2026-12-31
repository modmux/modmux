import {
  fetchModelEndpointSets,
  findListedModelId,
  inCopilotSpelling,
  lastModelEndpointSets,
  type ModelEndpointSets,
} from "../../providers/src/models.ts";
import {
  defaultModels,
  similarModels,
} from "../../providers/src/model-choice.ts";

export type ModelEndpoint = "chat_completions" | "responses";
export type ModelMappingPolicy = "compatible" | "strict";

export interface ModelResolution {
  requestedModel: string;
  resolvedModel: string;
  strategy: string;
  candidateModels?: string[];
  /** Whether the user's policy allows no other model. */
  isStrict?: boolean;
  rejected?: boolean;
  rejectReason?: string;
}

const CACHE_TTL_MS = 60_000;

let cachedSets: ModelEndpointSets | null = null;
let cacheExpiresAt = 0;
/** Changes whenever the cache is cleared. */
let cacheGeneration = 0;

/** The latest list that Copilot gave, or null if there is none yet. */
async function getModelEndpointSets(): Promise<ModelEndpointSets | null> {
  if (cachedSets && Date.now() < cacheExpiresAt) return cachedSets;

  const generation = cacheGeneration;
  try {
    const sets = await fetchModelEndpointSets();
    if (generation === cacheGeneration) {
      cachedSets = sets;
      cacheExpiresAt = Date.now() + CACHE_TTL_MS;
    }
    return sets;
  } catch {
    return lastModelEndpointSets();
  }
}

export function clearModelResolverCache(): void {
  cachedSets = null;
  cacheExpiresAt = 0;
  cacheGeneration++;
}

export async function resolveModelForEndpoint(
  requestedModel: string,
  endpoint: ModelEndpoint,
  userOverrides: Record<string, string> = {},
  policy: ModelMappingPolicy = "compatible",
): Promise<ModelResolution> {
  const sets = await getModelEndpointSets();

  // 1. User override: honor unconditionally — the user knows what they want.
  const userAlias = userOverrides[requestedModel];
  if (policy !== "strict" && userAlias !== undefined) {
    return {
      requestedModel,
      resolvedModel: userAlias,
      strategy: "alias-or-normalized",
      candidateModels: [userAlias],
    };
  }

  // Without a list, only Copilot can tell whether it has the model.
  if (!sets) {
    const copilotName = inCopilotSpelling(requestedModel);
    return {
      requestedModel,
      resolvedModel: copilotName,
      strategy: "passthrough",
      candidateModels: [copilotName],
    };
  }

  const replacements = endpoint === "responses" ? sets.responses : sets.chat;
  // For a chat, Modmux translates to the Responses API if it has to.
  const usable = sets.responses.union(replacements);

  if (policy === "strict") {
    if (usable.has(requestedModel)) {
      return {
        requestedModel,
        resolvedModel: requestedModel,
        strategy: "exact",
        candidateModels: [requestedModel],
        isStrict: true,
      };
    }
    return {
      requestedModel,
      resolvedModel: requestedModel,
      strategy: "strict-reject",
      rejected: true,
      rejectReason: `Model "${requestedModel}" is not endpoint-compatible without remapping`,
    };
  }

  // 2. The requested model itself, in any spelling, and then similar ones.
  const offered = sets.all.filter(({ id }) => replacements.has(id));
  const listedModel = findListedModelId(requestedModel, usable);
  if (listedModel !== null) {
    return {
      requestedModel,
      resolvedModel: listedModel,
      strategy:
        listedModel === requestedModel ? "exact" : "alias-or-normalized",
      candidateModels: [
        listedModel,
        ...similarModels(requestedModel, offered, listedModel),
      ],
    };
  }

  // 3. Similar models, or the default for the name "default".
  const candidateModels =
    requestedModel === "default"
      ? defaultModels(["openai", "claude"], offered)
      : similarModels(requestedModel, offered);
  if (candidateModels.length > 0) {
    return {
      requestedModel,
      resolvedModel: candidateModels[0],
      strategy: "family-fallback",
      candidateModels,
    };
  }

  // 4. Passthrough — let Copilot accept or reject the model name directly.
  return {
    requestedModel,
    resolvedModel: requestedModel,
    strategy: "passthrough",
    candidateModels: [requestedModel],
  };
}
