/**
 * Chooses a model when Copilot doesn't have the requested one, or refuses it.
 * The choice comes from Copilot's list, so new versions need no code change.
 */
import { modelFamily } from "./model-family.ts";
import type { CopilotModel } from "./models.ts";

/** What a model's name says about it. */
interface ParsedName {
  /**
   * Models of one kind replace each other: "haiku", "sol", or "small" for every
   * small OpenAI model. Names such as "gpt-5.2" and "gpt-5.3-codex" have none.
   */
  kind: string | null;
  major: number;
  minor: number;
  /** Whether it is a special form of another model, such as "-fast". */
  isVariant: boolean;
}

const SMALL_OPENAI_NAME = /\b(mini|nano|luna)\b/;

/** Words in OpenAI names that say how a model is released or used, not which kind it is. */
const NOT_A_KIND = /codex|\b(turbo|preview|chat|copilot|audio|fast)\b/;

/** Removes a date, "-latest" or "[1m]" from the end of a name. */
export function withoutRelease(modelId: string): string {
  return modelId.replace(
    /(?:-\d{8}|-\d{4}-\d{2}-\d{2}|-latest|\[\d+m\])+$/i,
    "",
  );
}

function parseName(modelId: string): ParsedName {
  const name = withoutRelease(modelId.toLowerCase());
  const isClaude = modelFamily(name) === "claude";
  const details = isClaude
    ? name.replace(/^.*claude-?/, "").replace(/(\d)-(\d)/, "$1.$2")
    : name.replace(/^gpt-41\b/, "gpt-4.1").replace(/^(?:gpt-?|o(?=\d))/, "");

  // Elsewhere in an OpenAI name, a number can be a size, as in "gpt-oss-120b".
  const version =
    details.match(
      isClaude ? /(\d{1,2})(?:\.(\d{1,2}))?/ : /^(\d{1,2})(?:\.(\d{1,2}))?o?/,
    ) ?? [];
  const word = details.match(/[a-z]{3,}/)?.[0] ?? null;

  let kind = word;
  if (!isClaude) {
    if (SMALL_OPENAI_NAME.test(name)) kind = "small";
    else if (NOT_A_KIND.test(name)) kind = null;
  }
  const rest = details
    .replace(version[0] ?? "", "")
    .replace((kind && word) ?? "", "");

  return {
    kind,
    major: Number(version[1] ?? 0),
    minor: Number(version[2] ?? 0),
    isVariant: /[^-]/.test(rest),
  };
}

function kindOf(model: CopilotModel): string | null {
  if (
    modelFamily(model.id) === "openai" &&
    model.model_picker_category === "lightweight"
  ) {
    return "small";
  }
  return parseName(model.id).kind;
}

/** Low numbers come first. */
type Ranks = number[];

function compareRanks(a: Ranks, b: Ranks): number {
  const index = a.findIndex((rank, i) => rank !== b[i]);
  return index < 0 ? 0 : a[index] - b[index];
}

/** Finished models before previews, and then new versions before old ones. */
function releaseRanks(model: CopilotModel): Ranks {
  const { major, minor, isVariant } = parseName(model.id);
  const isPreview = model.preview || model.id.includes("preview");
  const isHidden = model.model_picker_enabled === false;
  return [
    Number(isPreview),
    Number(isHidden),
    Number(isVariant),
    -major,
    -minor,
  ];
}

/** How well a model serves someone who didn't name a kind. */
function defaultRank(model: CopilotModel, listHasCategories: boolean): number {
  const kind = kindOf(model);
  if (modelFamily(model.id) === "claude") {
    const rank = ["sonnet", "haiku", "opus"].indexOf(kind ?? "");
    return rank < 0 ? 3 : rank;
  }
  if (model.model_picker_category === "versatile") return 0;
  if (kind === "small") return 2;
  if (model.model_picker_category === "powerful") return 4;
  // Often an old model, if Copilot gives the others a category.
  return listHasCategories ? 3 : 1;
}

function isExpensive(model: CopilotModel): boolean {
  if (modelFamily(model.id) === "claude") {
    return !["sonnet", "haiku"].includes(kindOf(model) ?? "");
  }
  return model.model_picker_category === "powerful";
}

function sortedBy(
  models: CopilotModel[],
  ranks: (model: CopilotModel) => Ranks,
): CopilotModel[] {
  return models
    .map((model) => ({ model, ranks: ranks(model) }))
    .sort((a, b) => compareRanks(a.ranks, b.ranks))
    .map(({ model }) => model);
}

/**
 * The models to try when there is no `requestedModel`, or after Copilot refused
 * it, best first. All are of the same family:
 * 1. the same kind, such as Haiku for Haiku, newest first
 * 2. the newest Sonnet, or the newest OpenAI model that Copilot calls versatile
 *
 * Without a kind to go by, every Sonnet or versatile model comes first, and then
 * a cheaper one.
 *
 * An Opus, a Fable or an OpenAI model that Copilot calls powerful only replaces
 * another kind if the list has nothing else of the family.
 *
 * @param offered - The models to choose from.
 * @param listedModel - The requested model's ID in Copilot's list, if it is
 * there.
 */
export function similarModels(
  requestedModel: string,
  offered: CopilotModel[],
  listedModel: string | null = null,
): string[] {
  const family = modelFamily(requestedModel);
  if (family === "unknown") return [];

  const others = offered.filter(
    ({ id }) => modelFamily(id) === family && id !== listedModel,
  );
  const listed = offered.find(({ id }) => id === listedModel);
  const kind = listed ? kindOf(listed) : parseName(requestedModel).kind;
  const hasCategories = others.some((model) => model.model_picker_category);
  const rank = (model: CopilotModel) => defaultRank(model, hasCategories);
  const defaults = sortedBy(others, (model) => [
    rank(model),
    Number(model.id.includes("codex")),
    ...releaseRanks(model),
  ]);

  const chosen = sortedBy(
    others.filter((model) => kind !== null && kindOf(model) === kind),
    releaseRanks,
  );
  const [best] = defaults;
  const needsDefaults = listed
    ? kind === null && best && !isExpensive(best)
    : chosen.length === 0;
  if (needsDefaults) {
    chosen.push(...defaults.filter((model) => rank(model) === rank(best)));
  }
  const next = defaults.find(
    (model) => !chosen.includes(model) && !isExpensive(model),
  );
  if (next) chosen.push(next);
  return chosen.map(({ id }) => id);
}

/**
 * The models to try for someone who didn't name one, best first. They come from
 * the first of the families that Copilot offers.
 */
export function defaultModels(
  families: ("claude" | "openai")[],
  offered: CopilotModel[],
): string[] {
  for (const family of families) {
    const models = similarModels(
      family === "claude" ? "claude" : "gpt",
      offered,
    );
    if (models.length > 0) return models;
  }
  return [];
}
