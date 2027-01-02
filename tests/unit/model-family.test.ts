import { expect, test } from "vitest";
import { modelFamily } from "@modmux/providers";

test("modelFamily classifies Claude models", () => {
  expect(modelFamily("claude-sonnet-4-6")).toBe("claude");
});

test("modelFamily classifies OpenAI and Codex models", () => {
  expect(modelFamily("gpt-5.4")).toBe("openai");
  expect(modelFamily("gpt-5.3-codex")).toBe("openai");
  expect(modelFamily("o3")).toBe("openai");
});

test("modelFamily classifies unknown models", () => {
  expect(modelFamily("some-future-model")).toBe("unknown");
});

test("modelFamily knows the kinds of Claude models without the word Claude", () => {
  expect(modelFamily("sonnet")).toBe("claude");
});
