import type {
  CopilotModel,
  ModelEndpointSets,
} from "../../providers/src/models.ts";
import {
  fetchModelEndpointSets,
  lastModelEndpointSets,
} from "../../providers/src/models.ts";
import type { AutoRoutingConfig } from "./store.ts";

export type ModelCatalogSource = "live" | "stale" | "empty";

export interface ModelCatalogSnapshot {
  sets: ModelEndpointSets;
  modelIds: string[];
  source: ModelCatalogSource;
  stale: boolean;
}

interface CachedCatalog {
  sets: ModelEndpointSets;
  fetchedAt: number;
}

const DEFAULT_CATALOG_TTL_MS = 60_000;

let cachedLiveCatalog: CachedCatalog | null = null;
/** Changes whenever the cache is cleared. */
let cacheGeneration = 0;

function emptySets(): ModelEndpointSets {
  return { chat: new Set(), responses: new Set(), all: [] };
}

function toModelIds(all: CopilotModel[]): string[] {
  return all.map((model) => model.id);
}

export function clearModelCatalogCache(): void {
  cachedLiveCatalog = null;
  cacheGeneration++;
}

export async function getModelCatalog(
  autoRouting?: AutoRoutingConfig,
): Promise<ModelCatalogSnapshot> {
  const now = Date.now();
  const ttl = autoRouting?.catalogTtlMs ?? DEFAULT_CATALOG_TTL_MS;
  if (cachedLiveCatalog && now - cachedLiveCatalog.fetchedAt <= ttl) {
    return {
      sets: cachedLiveCatalog.sets,
      modelIds: toModelIds(cachedLiveCatalog.sets.all),
      source: "live",
      stale: false,
    };
  }

  const generation = cacheGeneration;
  try {
    const sets = await fetchModelEndpointSets();
    if (generation === cacheGeneration) {
      cachedLiveCatalog = { sets, fetchedAt: now };
    }
    return {
      sets,
      modelIds: toModelIds(sets.all),
      source: "live",
      stale: false,
    };
  } catch {
    const lastSets = lastModelEndpointSets();
    if ((autoRouting?.allowStaleCatalog ?? true) && lastSets) {
      return {
        sets: lastSets,
        modelIds: toModelIds(lastSets.all),
        source: "stale",
        stale: true,
      };
    }
    return {
      sets: emptySets(),
      modelIds: [],
      source: "empty",
      stale: true,
    };
  }
}
