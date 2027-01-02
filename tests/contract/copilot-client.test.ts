import { beforeEach, expect, test, vi } from "vitest";
import {
  eventStream,
  FAKE_GITHUB_TOKEN,
  stubCopilot,
} from "../support/copilot.ts";
import { useTempHome } from "../support/temp-dir.ts";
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

  expect(result.content[0].type).toBe("text");
  expect((result.content[0] as TextContentBlock).text).toBe(
    "Hello! How can I help?",
  );
  expect(result.stop_reason).toBe("end_turn");
  expect(result.usage.input_tokens).toBe(10);
  expect(result.usage.output_tokens).toBe(5);
  expect(result.type).toBe("message");
  expect(result.role).toBe("assistant");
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
  expect(result.stop_reason).toBe("max_tokens");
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

  expect(capturedBody !== null).toBe(true);
  const messages = capturedBody!.messages ?? [];
  expect(messages[0].role).toBe("system");
  expect(messages[0].content).toBe("You are a helpful assistant.");
  expect(messages[1].role).toBe("user");
  expect(messages[1].content).toBe("Hi");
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

  expect(attemptedModels).toStrictEqual([
    "claude-sonnet-4-6",
    "claude-sonnet-4-5",
  ]);
  expect(result.content[0].type).toBe("text");
  expect((result.content[0] as TextContentBlock).text).toBe("fallback worked");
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

  expect(attemptedModels).toStrictEqual([
    "claude-opus-4.8",
    "claude-opus-4.7",
    "claude-sonnet-4.6",
  ]);
  expect(result.content[0].type).toBe("text");
  expect((result.content[0] as TextContentBlock).text).toBe(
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

  const events: AsyncIterable<StreamEvent> = await chatStream(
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

  expect(collectedTypes[0]).toBe("message_start");
  expect(collectedTypes[1]).toBe("content_block_start");
  const deltaIdx = collectedTypes.findIndex((t) => t === "content_block_delta");
  expect(deltaIdx >= 0).toBe(true);
  const lastThree = collectedTypes.slice(-3);
  expect(lastThree[0]).toBe("content_block_stop");
  expect(lastThree[1]).toBe("message_delta");
  expect(lastThree[2]).toBe("message_stop");
  expect(collectedTexts.includes("Hello")).toBe(true);
  expect(collectedTexts.includes(" world")).toBe(true);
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

  const events: AsyncIterable<StreamEvent> = await chatStream(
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

  expect(attemptedModels).toStrictEqual([
    "claude-sonnet-4-6",
    "claude-sonnet-4-5",
  ]);
  expect(collectedTexts.includes("hello from fallback")).toBe(true);
});

test.each([
  { id: "gpt-4.1" },
  { id: "gpt-6.2-sol", supported_endpoints: ["/responses"] },
])(
  "chatStream() - stops Copilot if the client left before the first event, $id",
  async (model) => {
    const stopped = vi.fn();
    stubCopilot({
      models: [model],
      answer: () => eventStream(new ReadableStream({ cancel: stopped })),
    });
    const client = new AbortController();
    const events = await chatStream(makeProxyRequest({ model: model.id }), {
      signal: client.signal,
    });
    client.abort();
    await expect(Array.fromAsync(events)).rejects.toThrow();
    expect(stopped).toHaveBeenCalled();
  },
);
