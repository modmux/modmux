import { expect, test } from "vitest";
import {
  countTokens,
  estimateTokens,
  messagesToText,
  StreamEvent,
} from "@modmux/providers";
import { anthropicStreamEventToOpenAI, makeStreamState } from "@modmux/gateway";

// ---------------------------------------------------------------------------
// countTokens — system field support (Phase 2)
// ---------------------------------------------------------------------------

test("countTokens — includes system prompt in token estimate", () => {
  const withSystem = countTokens({
    model: "claude-sonnet-4-6",
    system: "You are a helpful assistant with a long system prompt.",
    messages: [{ role: "user", content: "Hi" }],
  });
  const withoutSystem = countTokens({
    model: "claude-sonnet-4-6",
    messages: [{ role: "user", content: "Hi" }],
  });
  // System prompt adds tokens
  expect(withSystem.usage.input_tokens).not.toStrictEqual(
    withoutSystem.usage.input_tokens,
  );
  // With system should always be >= without
  expect(
    withSystem.usage.input_tokens >= withoutSystem.usage.input_tokens,
  ).toBe(true);
});

test("countTokens — output_tokens is always 0", () => {
  const result = countTokens({
    model: "gpt-4o",
    messages: [{ role: "user", content: "Hello world" }],
  });
  expect(result.usage.output_tokens).toBe(0);
});

test("countTokens — non-empty message yields non-zero input_tokens", () => {
  const result = countTokens({
    model: "gpt-4o",
    messages: [{ role: "user", content: "This is a test message" }],
  });
  expect(result.usage.input_tokens).not.toBe(0);
});

test("countTokens — empty messages yields zero input_tokens", () => {
  const result = countTokens({ model: "gpt-4o", messages: [] });
  expect(result.usage.input_tokens).toBe(0);
});

// ---------------------------------------------------------------------------
// messagesToText — system field prepended
// ---------------------------------------------------------------------------

test("messagesToText — system field is prepended", () => {
  const text = messagesToText({
    system: "Be concise.",
    messages: [{ role: "user", content: "Hello" }],
  });
  expect(text.startsWith("System: Be concise.")).toBe(true);
  expect(text.includes("User: Hello")).toBe(true);
});

test("messagesToText — no system field produces no System: prefix", () => {
  const text = messagesToText({
    messages: [{ role: "user", content: "Hello" }],
  });
  expect(text.startsWith("System:")).toBe(false);
  expect(text).toBe("User: Hello");
});

// ---------------------------------------------------------------------------
// estimateTokens
// ---------------------------------------------------------------------------

test("estimateTokens — empty string yields 0", () => {
  expect(estimateTokens("")).toBe(0);
});

test("estimateTokens — 4 chars yields 1 token", () => {
  expect(estimateTokens("abcd")).toBe(1);
});

test("estimateTokens — rounds up fractional tokens", () => {
  expect(estimateTokens("abc")).toBe(1); // ceil(3/4) = 1
  expect(estimateTokens("abcde")).toBe(2); // ceil(5/4) = 2
});

// ---------------------------------------------------------------------------
// Streaming usage propagation through openai-translate (Phases 3+4)
// ---------------------------------------------------------------------------

test("anthropicStreamEventToOpenAI — message_delta with usage emits stop chunk + usage chunk", () => {
  const state = makeStreamState("gpt-4o", { includeUsage: true });
  const event: StreamEvent = {
    type: "message_delta",
    delta: { type: "stop_reason", stop_reason: "end_turn" },
    usage: { input_tokens: 42, output_tokens: 18 },
  };
  const result = anthropicStreamEventToOpenAI(event, state);
  expect(result !== null).toBe(true);

  // Should contain two SSE lines
  const lines = result!
    .split("\n\n")
    .filter((l) => l.trim().startsWith("data:"));
  expect(lines.length).toBe(2);

  // First line: stop chunk
  const stopChunk = JSON.parse(lines[0].replace("data: ", "").trim());
  expect(stopChunk.choices[0].finish_reason).toBe("stop");

  // Second line: usage chunk with empty choices
  const usageChunk = JSON.parse(lines[1].replace("data: ", "").trim());
  expect(usageChunk.choices.length).toBe(0);
  expect(usageChunk.usage.prompt_tokens).toBe(42);
  expect(usageChunk.usage.completion_tokens).toBe(18);
  expect(usageChunk.usage.total_tokens).toBe(60);
  expect(usageChunk.usage.prompt_tokens_details.cached_tokens).toBe(0);
  expect(usageChunk.usage.completion_tokens_details.reasoning_tokens).toBe(0);
});

test("anthropicStreamEventToOpenAI — message_delta without usage emits only stop chunk", () => {
  const state = makeStreamState("gpt-4o", { includeUsage: true });
  const event: StreamEvent = {
    type: "message_delta",
    delta: { type: "stop_reason", stop_reason: "end_turn" },
  };
  const result = anthropicStreamEventToOpenAI(event, state);
  expect(result !== null).toBe(true);

  const lines = result!
    .split("\n\n")
    .filter((l) => l.trim().startsWith("data:"));
  expect(lines.length).toBe(1);

  const chunk = JSON.parse(lines[0].replace("data: ", "").trim());
  expect(chunk.choices[0].finish_reason).toBe("stop");
});

test("anthropicStreamEventToOpenAI — usage state stored on StreamState after message_delta with usage", () => {
  const state = makeStreamState("gpt-4o");
  const event: StreamEvent = {
    type: "message_delta",
    delta: { type: "stop_reason", stop_reason: "end_turn" },
    usage: { input_tokens: 10, output_tokens: 5 },
  };
  anthropicStreamEventToOpenAI(event, state);
  expect(state.usage?.prompt_tokens).toBe(10);
  expect(state.usage?.completion_tokens).toBe(5);
  expect(state.usage?.total_tokens).toBe(15);
});
