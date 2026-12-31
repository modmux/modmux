import { test } from "vitest";
import { assertEquals } from "@std/assert";
import { modelFamily } from "@modmux/providers";

test("modelFamily classifies Claude models", () => {
  assertEquals(modelFamily("claude-sonnet-4-6"), "claude");
});

test("modelFamily classifies OpenAI and Codex models", () => {
  assertEquals(modelFamily("gpt-5.4"), "openai");
  assertEquals(modelFamily("gpt-5.3-codex"), "openai");
  assertEquals(modelFamily("o3"), "openai");
});

test("modelFamily classifies unknown models", () => {
  assertEquals(modelFamily("some-future-model"), "unknown");
});

test("modelFamily knows the kinds of Claude models without the word Claude", () => {
  assertEquals(modelFamily("sonnet"), "claude");
});
