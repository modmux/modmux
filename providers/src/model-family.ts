export type ModelFamily = "claude" | "openai" | "unknown";

export function modelFamily(model: string): ModelFamily {
  const lower = model.toLowerCase();
  if (/claude|^(fable|opus|sonnet|haiku)\b/.test(lower)) return "claude";
  if (
    lower.includes("codex") ||
    lower.startsWith("gpt") ||
    /^o[134]\b/.test(lower)
  ) {
    return "openai";
  }
  return "unknown";
}
