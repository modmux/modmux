import { beforeEach, test } from "vitest";
import {
  eventStream,
  FAKE_GITHUB_TOKEN,
  stubCopilot,
} from "../support/copilot.ts";
import { useTempHome } from "../support/temp-dir.ts";
import { assertEquals } from "@std/assert";
import type { ProxyRequest, TextContentBlock } from "@modmux/gateway";
import type { OpenAIStreamChunk } from "@modmux/providers";
import { chat, type ChatOptions, chatStream } from "@modmux/providers";
import type { StreamEvent } from "@modmux/gateway";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Copilot models available in tests. */
const TEST_MODELS = [
  "claude-sonnet-4-6",
  "claude-sonnet-4-5",
  "claude-opus-4-6",
  "claude-opus-4-5",
  "claude-haiku-4-5",
  "gpt-4.1",
].map((id) => ({ id }));

beforeEach(async () => {
  await useTempHome();
});

function makeProxyRequest(overrides: Partial<ProxyRequest> = {}): ProxyRequest {
  return {
    model: "gpt-4.1",
    messages: [{ role: "user", content: "Hello!" }],
    max_tokens: 100,
    ...overrides,
  };
}

function makeChatResponse(
  content: string,
  finishReason: "stop" | "length" = "stop",
): Response {
  return Response.json({
    id: "chatcmpl-test123",
    object: "chat.completion",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: finishReason,
      },
    ],
    usage: {
      prompt_tokens: 10,
      completion_tokens: 5,
      total_tokens: 15,
    },
  });
}

function getTestOptions(overrides: Partial<ChatOptions> = {}): ChatOptions {
  return {
    getGitHubToken: () => Promise.resolve(FAKE_GITHUB_TOKEN),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Test: chat() non-streaming — maps OpenAI response to Anthropic ProxyResponse
// ---------------------------------------------------------------------------

test("chat() - non-streaming maps content, stop_reason, usage correctly", async () => {
  stubCopilot({
    models: TEST_MODELS,
    answer: () => makeChatResponse("Hello! How can I help?", "stop"),
  });

  const result = await chat(makeProxyRequest(), getTestOptions());

  assertEquals(result.content[0].type, "text");
  assertEquals(
    (result.content[0] as TextContentBlock).text,
    "Hello! How can I help?",
  );
  assertEquals(result.stop_reason, "end_turn");
  assertEquals(result.usage.input_tokens, 10);
  assertEquals(result.usage.output_tokens, 5);
  assertEquals(result.type, "message");
  assertEquals(result.role, "assistant");
});

// ---------------------------------------------------------------------------
// Test: chat() with finish_reason "length" → stop_reason "max_tokens"
// ---------------------------------------------------------------------------

test('chat() - finish_reason "length" → stop_reason "max_tokens"', async () => {
  stubCopilot({
    models: TEST_MODELS,
    answer: () => makeChatResponse("truncated", "length"),
  });

  const result = await chat(makeProxyRequest(), getTestOptions());
  assertEquals(result.stop_reason, "max_tokens");
});

// ---------------------------------------------------------------------------
// Test: chat() — Anthropic→OpenAI message mapping (system prepended)
// ---------------------------------------------------------------------------

test("chat() - system field is prepended as { role: 'system' } message", async () => {
  let capturedBody: {
    messages?: Array<{ role: string; content: string }>;
  } | null = null;
  stubCopilot({
    models: TEST_MODELS,
    answer: async (request) => {
      capturedBody = await request.json();
      return makeChatResponse("ok", "stop");
    },
  });

  await chat(
    makeProxyRequest({
      system: "You are a helpful assistant.",
      messages: [{ role: "user", content: "Hi" }],
    }),
    getTestOptions(),
  );

  assertEquals(capturedBody !== null, true);
  const messages = capturedBody!.messages ?? [];
  assertEquals(messages[0].role, "system");
  assertEquals(messages[0].content, "You are a helpful assistant.");
  assertEquals(messages[1].role, "user");
  assertEquals(messages[1].content, "Hi");
});

// ---------------------------------------------------------------------------
// Test: chat() — 401 response → authentication_error in ProxyResponse
// ---------------------------------------------------------------------------

test("chat() - 401 response → authentication_error content", async () => {
  stubCopilot({
    models: TEST_MODELS,
    answer: () => new Response("Unauthorized", { status: 401 }),
  });

  const result = await chat(makeProxyRequest(), getTestOptions());
  assertEquals(result.content[0].type, "text");
  assertEquals(
    (result.content[0] as TextContentBlock).text
      .toLowerCase()
      .includes("authentication") ||
      (result.content[0] as TextContentBlock).text.includes("401"),
    true,
  );
});

// ---------------------------------------------------------------------------
// Test: chat() — 503 response → overloaded_error in ProxyResponse
// ---------------------------------------------------------------------------

test("chat() - 503 response → overloaded_error content", async () => {
  stubCopilot({
    models: TEST_MODELS,
    answer: () => new Response("Service Unavailable", { status: 503 }),
  });

  const result = await chat(makeProxyRequest(), getTestOptions());
  assertEquals(result.content[0].type, "text");
  assertEquals(
    (result.content[0] as TextContentBlock).text
      .toLowerCase()
      .includes("overloaded") ||
      (result.content[0] as TextContentBlock).text.includes("503"),
    true,
  );
});

// ---------------------------------------------------------------------------
// Test: chat() does not cross vendor families when retrying GPT models
// ---------------------------------------------------------------------------

test("chat() - gpt model 503 does not retry into Claude fallback", async () => {
  const attemptedModels: string[] = [];
  stubCopilot({
    models: TEST_MODELS,
    answer: async (request) => {
      const body = await request.json();
      attemptedModels.push(body.model);
      return new Response("We're currently experiencing high demand", {
        status: 503,
      });
    },
  });

  const result = await chat(
    makeProxyRequest({ model: "gpt-4.1" }),
    getTestOptions(),
  );

  assertEquals(attemptedModels, ["gpt-4.1"]);
  assertEquals(result.content[0].type, "text");
  assertEquals(
    (result.content[0] as TextContentBlock).text
      .toLowerCase()
      .includes("overloaded") ||
      (result.content[0] as TextContentBlock).text.includes("503"),
    true,
  );
});

// ---------------------------------------------------------------------------
// Test: chat() falls back to next model when first model returns 503
// ---------------------------------------------------------------------------

test("chat() - falls back to next model when first returns 503", async () => {
  const attemptedModels: string[] = [];
  stubCopilot({
    models: TEST_MODELS,
    answer: async (request) => {
      const body = await request.json();
      attemptedModels.push(body.model);

      if (attemptedModels.length === 1) {
        // First model overloaded — triggers fallback to next candidate
        return new Response("We're currently experiencing high demand", {
          status: 503,
        });
      }

      return makeChatResponse("fallback worked", "stop");
    },
  });

  const result = await chat(
    makeProxyRequest({ model: "claude-sonnet-4-6" }),
    getTestOptions(),
  );

  assertEquals(attemptedModels[0], "claude-sonnet-4-6");
  assertEquals(attemptedModels.length >= 2, true);
  assertEquals(result.content[0].type, "text");
  assertEquals((result.content[0] as TextContentBlock).text, "fallback worked");
});

// ---------------------------------------------------------------------------
// Test: chat() retries with lower Claude model when Copilot denies access
// ---------------------------------------------------------------------------

test("chat() - retries with fallback Claude model on model access error", async () => {
  const attemptedModels: string[] = [];
  stubCopilot({
    models: TEST_MODELS,
    answer: async (request) => {
      const body = await request.json();
      attemptedModels.push(body.model);

      if (attemptedModels.length === 1) {
        return new Response("You may not have access to claude-sonnet-4-6", {
          status: 403,
        });
      }

      return makeChatResponse("fallback worked", "stop");
    },
  });

  const result = await chat(
    makeProxyRequest({ model: "claude-sonnet-4-6" }),
    getTestOptions(),
  );

  assertEquals(attemptedModels, ["claude-sonnet-4-6", "claude-sonnet-4-5"]);
  assertEquals(result.content[0].type, "text");
  assertEquals((result.content[0] as TextContentBlock).text, "fallback worked");
});

test("chat() - retries with fallback Sonnet model on model_not_supported error", async () => {
  const attemptedModels: string[] = [];
  stubCopilot({
    models: [
      { id: "claude-opus-4.8" },
      { id: "claude-opus-4.7" },
      { id: "claude-sonnet-4.6" },
    ],
    answer: async (request) => {
      const body = await request.json();
      attemptedModels.push(body.model);

      if (attemptedModels.length < 3) {
        return new Response(
          JSON.stringify({
            error: {
              message: "The requested model is not supported.",
              code: "model_not_supported",
              param: "model",
              type: "invalid_request_error",
            },
          }),
          {
            status: 400,
            headers: { "Content-Type": "application/json" },
          },
        );
      }

      return makeChatResponse("sonnet fallback worked", "stop");
    },
  });

  const result = await chat(
    makeProxyRequest({ model: "opus" }),
    getTestOptions({ token: "tid=test-copilot-token" }),
  );

  assertEquals(attemptedModels, [
    "claude-opus-4.8",
    "claude-opus-4.7",
    "claude-sonnet-4.6",
  ]);
  assertEquals(result.content[0].type, "text");
  assertEquals(
    (result.content[0] as TextContentBlock).text,
    "sonnet fallback worked",
  );
});

// ---------------------------------------------------------------------------
// Test: chatStream() — emits Anthropic SSE events in correct order
// ---------------------------------------------------------------------------

test("chatStream() - emits message_start, content_block_start, deltas, and stop events", async () => {
  const chunks: OpenAIStreamChunk[] = [
    {
      id: "chatcmpl-stream1",
      object: "chat.completion.chunk",
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content: "" },
          finish_reason: null,
        },
      ],
    },
    {
      id: "chatcmpl-stream1",
      object: "chat.completion.chunk",
      choices: [
        {
          index: 0,
          delta: { content: "Hello" },
          finish_reason: null,
        },
      ],
    },
    {
      id: "chatcmpl-stream1",
      object: "chat.completion.chunk",
      choices: [
        {
          index: 0,
          delta: { content: " world" },
          finish_reason: null,
        },
      ],
    },
    {
      id: "chatcmpl-stream1",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    },
  ];

  const sseBody =
    chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") +
    "data: [DONE]\n\n";

  stubCopilot({
    models: TEST_MODELS,
    answer: () => eventStream(sseBody),
  });

  const collectedTypes: string[] = [];
  const collectedTexts: string[] = [];

  const events: AsyncIterable<StreamEvent> = chatStream(
    makeProxyRequest({ stream: true }),
    getTestOptions(),
  );
  for await (const event of events) {
    collectedTypes.push(event.type);
    if (
      event.type === "content_block_delta" &&
      event.delta &&
      "text" in event.delta
    ) {
      collectedTexts.push(event.delta.text);
    }
  }

  assertEquals(collectedTypes[0], "message_start");
  assertEquals(collectedTypes[1], "content_block_start");
  const deltaIdx = collectedTypes.findIndex((t) => t === "content_block_delta");
  assertEquals(deltaIdx >= 0, true);
  const lastThree = collectedTypes.slice(-3);
  assertEquals(lastThree[0], "content_block_stop");
  assertEquals(lastThree[1], "message_delta");
  assertEquals(lastThree[2], "message_stop");
  assertEquals(collectedTexts.includes("Hello"), true);
  assertEquals(collectedTexts.includes(" world"), true);
});

// ---------------------------------------------------------------------------
// Test: chatStream() retries with lower Claude model on access error
// ---------------------------------------------------------------------------

test("chatStream() - retries with fallback Claude model on model access error", async () => {
  const attemptedModels: string[] = [];
  const sseBody =
    [
      {
        id: "chatcmpl-stream-fallback",
        object: "chat.completion.chunk",
        choices: [
          {
            index: 0,
            delta: { role: "assistant", content: "" },
            finish_reason: null,
          },
        ],
      },
      {
        id: "chatcmpl-stream-fallback",
        object: "chat.completion.chunk",
        choices: [
          {
            index: 0,
            delta: { content: "hello from fallback" },
            finish_reason: null,
          },
        ],
      },
      {
        id: "chatcmpl-stream-fallback",
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      },
    ]
      .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
      .join("") + "data: [DONE]\n\n";

  stubCopilot({
    models: TEST_MODELS,
    answer: async (request) => {
      const body = await request.json();
      attemptedModels.push(body.model);

      if (attemptedModels.length === 1) {
        return new Response("You may not have access to claude-sonnet-4-6", {
          status: 403,
        });
      }

      return eventStream(sseBody);
    },
  });

  const collectedTexts: string[] = [];

  const events: AsyncIterable<StreamEvent> = chatStream(
    makeProxyRequest({ model: "claude-sonnet-4-6", stream: true }),
    getTestOptions(),
  );
  for await (const event of events) {
    if (
      event.type === "content_block_delta" &&
      event.delta &&
      "text" in event.delta
    ) {
      collectedTexts.push(event.delta.text);
    }
  }

  assertEquals(attemptedModels, ["claude-sonnet-4-6", "claude-sonnet-4-5"]);
  assertEquals(collectedTexts.includes("hello from fallback"), true);
});
