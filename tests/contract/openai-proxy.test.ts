/**
 * Contract tests for the OpenAI-compatible proxy endpoints.
 * POST /v1/chat/completions (non-streaming + streaming)
 * GET  /v1/models
 * GET  /health (already covered in server.test.ts, included here for completeness)
 */
import { beforeEach, test } from "vitest";
import { eventStream, stubCopilot } from "../support/copilot.ts";
import {
  canSignOut,
  startGateway,
  startSignedOutGateway,
} from "../support/gateway.ts";
import { useTempHome } from "../support/temp-dir.ts";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let port: number;

beforeEach(async () => {
  await useTempHome();
  stubCopilot();
  ({ port } = await startGateway());
});

function makeSSEChatChunk(
  content: string,
  finishReason: string | null = null,
): string {
  const chunk = {
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    choices: [
      {
        index: 0,
        delta: { content },
        finish_reason: finishReason,
      },
    ],
    created: Date.now(),
  };
  return `data: ${JSON.stringify(chunk)}\n\n`;
}

/** Build a Responses API text-streaming SSE body for use in stubFetch mocks. */
function makeResponsesTextSSE(
  textDeltas: string[],
  inputTokens: number,
  outputTokens: number,
): string {
  const respId = "resp_test";
  const itemId = "msg_test";
  const sse = (event: string, data: unknown) =>
    `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

  const fullText = textDeltas.join("");

  const events: string[] = [
    sse("response.created", {
      type: "response.created",
      response: {
        id: respId,
        object: "response",
        model: "gpt-4o",
        status: "in_progress",
      },
    }),
    sse("response.output_item.added", {
      type: "response.output_item.added",
      response_id: respId,
      output_index: 0,
      item: {
        id: itemId,
        type: "message",
        role: "assistant",
        status: "in_progress",
        content: [],
      },
    }),
    sse("response.content_part.added", {
      type: "response.content_part.added",
      response_id: respId,
      output_index: 0,
      item_id: itemId,
      content_index: 0,
      part: { type: "output_text", text: "" },
    }),
    ...textDeltas.map((delta) =>
      sse("response.output_text.delta", {
        type: "response.output_text.delta",
        response_id: respId,
        output_index: 0,
        item_id: itemId,
        content_index: 0,
        delta,
      }),
    ),
    sse("response.output_text.done", {
      type: "response.output_text.done",
      response_id: respId,
      output_index: 0,
      item_id: itemId,
      content_index: 0,
      text: fullText,
    }),
    sse("response.content_part.done", {
      type: "response.content_part.done",
      response_id: respId,
      output_index: 0,
      item_id: itemId,
      content_index: 0,
      part: { type: "output_text", text: fullText },
    }),
    sse("response.output_item.done", {
      type: "response.output_item.done",
      response_id: respId,
      output_index: 0,
      item: {
        id: itemId,
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: fullText }],
      },
    }),
    sse("response.completed", {
      type: "response.completed",
      response: {
        id: respId,
        object: "response",
        created_at: Math.floor(Date.now() / 1000),
        status: "completed",
        model: "gpt-4o",
        output: [
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: fullText }],
          },
        ],
        output_text: fullText,
        usage: {
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          total_tokens: inputTokens + outputTokens,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 0 },
        },
      },
    }),
    "data: [DONE]\n\n",
  ];

  return events.join("");
}

/** Build a Responses API function-call streaming SSE body for use in stubFetch mocks. */
function makeResponsesFunctionCallSSE(
  callId: string,
  name: string,
  args: string,
  inputTokens: number,
  outputTokens: number,
): string {
  const respId = "resp_test";
  const itemId = `fc_${callId}`;
  const sse = (event: string, data: unknown) =>
    `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

  return [
    sse("response.created", {
      type: "response.created",
      response: {
        id: respId,
        object: "response",
        model: "gpt-4o",
        status: "in_progress",
      },
    }),
    sse("response.output_item.added", {
      type: "response.output_item.added",
      response_id: respId,
      output_index: 0,
      item: {
        id: itemId,
        type: "function_call",
        call_id: callId,
        name,
        arguments: "",
        status: "in_progress",
      },
    }),
    sse("response.function_call_arguments.delta", {
      type: "response.function_call_arguments.delta",
      response_id: respId,
      item_id: itemId,
      output_index: 0,
      delta: args,
    }),
    sse("response.function_call_arguments.done", {
      type: "response.function_call_arguments.done",
      response_id: respId,
      item_id: itemId,
      output_index: 0,
      arguments: args,
    }),
    sse("response.output_item.done", {
      type: "response.output_item.done",
      response_id: respId,
      output_index: 0,
      item: {
        id: itemId,
        type: "function_call",
        call_id: callId,
        name,
        arguments: args,
        status: "completed",
      },
    }),
    sse("response.completed", {
      type: "response.completed",
      response: {
        id: respId,
        object: "response",
        created_at: Math.floor(Date.now() / 1000),
        status: "completed",
        model: "gpt-4o",
        output: [
          {
            type: "function_call",
            id: itemId,
            call_id: callId,
            name,
            arguments: args,
            status: "completed",
          },
        ],
        output_text: "",
        usage: {
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          total_tokens: inputTokens + outputTokens,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 0 },
        },
      },
    }),
    "data: [DONE]\n\n",
  ].join("");
}

const COMPLETED_RESPONSE = {
  id: "resp_test",
  object: "response",
  status: "completed",
  output: [],
  output_text: "pong",
};

function post(port: number, path: string, body: unknown): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function postWithHeaders(
  port: number,
  path: string,
  body: unknown,
  headers: Record<string, string>,
): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function get(port: number, path: string): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}${path}`);
}

// ---------------------------------------------------------------------------
// /v1/chat/completions — validation
// ---------------------------------------------------------------------------

test("OpenAI /v1/chat/completions — missing model returns 400", async () => {
  const res = await post(port, "/v1/chat/completions", {
    messages: [{ role: "user", content: "hi" }],
  });
  assertEquals(res.status, 400);
  const body = (await res.json()) as Record<string, unknown>;
  assertEquals(
    (body.error as Record<string, unknown>).type,
    "invalid_request_error",
  );
});

test("OpenAI /v1/chat/completions — missing messages returns 400", async () => {
  const res = await post(port, "/v1/chat/completions", { model: "gpt-4o" });
  assertEquals(res.status, 400);
  const body = (await res.json()) as Record<string, unknown>;
  assertEquals(
    (body.error as Record<string, unknown>).type,
    "invalid_request_error",
  );
});

test("OpenAI /v1/chat/completions — empty messages array returns 400", async () => {
  const res = await post(port, "/v1/chat/completions", {
    model: "gpt-4o",
    messages: [],
  });

  assertEquals(res.status, 400);
  await res.body?.cancel();
});

test("OpenAI /v1/chat/completions — model:auto disabled returns 400", async () => {
  const res = await post(port, "/v1/chat/completions", {
    model: "auto",
    messages: [{ role: "user", content: "hello" }],
    max_tokens: 8,
  });
  assertEquals(res.status, 400);
  const body = (await res.json()) as { error?: { message?: string } };
  assertStringIncludes(body.error?.message ?? "", "not enabled");
});

// ---------------------------------------------------------------------------
// /v1/chat/completions — non-streaming response shape
// ---------------------------------------------------------------------------

test("OpenAI /v1/chat/completions — non-streaming returns object:chat.completion", async () => {
  stubCopilot({
    answer: () =>
      Response.json({
        id: "chatcmpl-test",
        object: "chat.completion",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "pong" },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
  });
  const res = await post(port, "/v1/chat/completions", {
    model: "gpt-4o",
    messages: [{ role: "user", content: "ping" }],
    stream: false,
  });
  assertEquals(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assertEquals(body.object, "chat.completion");
  assertEquals(typeof body.id, "string");
  assertEquals(typeof body.created, "number");
  assertEquals(Array.isArray(body.choices), true);
  const choices = body.choices as Record<string, unknown>[];
  assertEquals(choices.length > 0, true);
});

// ---------------------------------------------------------------------------
// /v1/chat/completions — streaming response shape
// ---------------------------------------------------------------------------

test("OpenAI /v1/chat/completions — streaming returns text/event-stream", async () => {
  const chunks = [
    makeSSEChatChunk("Hello", null),
    makeSSEChatChunk(" world", "stop"),
  ];
  const body = chunks.join("") + "data: [DONE]\n\n";
  stubCopilot({ answer: () => eventStream(body) });
  const res = await post(port, "/v1/chat/completions", {
    model: "gpt-4o",
    messages: [{ role: "user", content: "ping" }],
    stream: true,
  });

  assertEquals(res.status, 200);
  assertEquals(res.headers.get("content-type"), "text/event-stream");
  const text = await res.text();

  assertStringIncludes(text, "data:");
  assertStringIncludes(text, "[DONE]");
});

const TOOL_CALL_CHUNK = `data: ${JSON.stringify({
  choices: [
    {
      index: 0,
      delta: {
        tool_calls: [
          { index: 0, id: "call_1", function: { name: "f", arguments: "{}" } },
        ],
      },
      finish_reason: "tool_calls",
    },
  ],
})}\n\n`;
const USAGE_CHUNK = `data: ${JSON.stringify({
  choices: [],
  usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
})}\n\n`;
const DONE = "data: [DONE]\n\n";

function streamChat(
  path = "/v1/chat/completions",
  options: Record<string, unknown> = {},
): Promise<Response> {
  return post(port, path, {
    model: "gpt-4o",
    max_tokens: 10,
    messages: [{ role: "user", content: "ping" }],
    stream: true,
    ...options,
  });
}

test.each([
  {
    ending: "Copilot sends [DONE]",
    answer: () => eventStream(makeSSEChatChunk("Hi", "stop") + DONE),
  },
  {
    ending: "Copilot sends no [DONE]",
    answer: () => eventStream(makeSSEChatChunk("Hi", "stop")),
  },
  {
    ending: "the answer has usage",
    answer: () =>
      eventStream(makeSSEChatChunk("Hi", "stop") + USAGE_CHUNK + DONE),
  },
  {
    ending: "the answer has a tool call",
    answer: () => eventStream(TOOL_CALL_CHUNK + DONE),
    contains: '"finish_reason":"tool_calls"',
  },
  { ending: "the answer is empty", answer: () => eventStream(DONE) },
])(
  "OpenAI /v1/chat/completions — stream ends with one [DONE] when $ending",
  async ({ answer, contains = '"finish_reason":"stop"' }) => {
    stubCopilot({ answer });
    const text = await (await streamChat()).text();

    assertStringIncludes(text, contains);
    assertEquals(text.split(DONE).length - 1, 1);
    assert(text.endsWith(DONE), "[DONE] must be last");
  },
);

test("OpenAI /v1/chat/completions — stream ends with a usage chunk when include_usage is true", async () => {
  stubCopilot({
    answer: () =>
      eventStream(makeSSEChatChunk("Hi", "stop") + USAGE_CHUNK + DONE),
  });
  const response = await streamChat("/v1/chat/completions", {
    stream_options: { include_usage: true },
  });
  const events = (await response.text()).trimEnd().split("\n\n");

  assertEquals(events.at(-1), "data: [DONE]");
  const usageChunk = JSON.parse(events.at(-2)!.slice("data: ".length));
  assertEquals(usageChunk.choices, []);
  assertEquals(usageChunk.usage.total_tokens, 9);
  assertStringIncludes(events.at(-3)!, '"finish_reason":"stop"');
});

test.each([
  { name: "there are no stream_options", options: {} },
  {
    name: "include_usage is false",
    options: { stream_options: { include_usage: false } },
  },
  { name: "stream_options is empty", options: { stream_options: {} } },
  { name: "stream_options is null", options: { stream_options: null } },
  { name: "stream_options is a string", options: { stream_options: "usage" } },
  {
    name: "include_usage is a string",
    options: { stream_options: { include_usage: "false" } },
  },
])(
  "OpenAI /v1/chat/completions — stream has no usage when $name",
  async ({ options }) => {
    let copilotRequest: { stream_options?: unknown } = {};
    stubCopilot({
      answer: async (request) => {
        copilotRequest = await request.json();
        return eventStream(makeSSEChatChunk("Hi", "stop") + USAGE_CHUNK + DONE);
      },
    });
    const response = await streamChat("/v1/chat/completions", options);
    const text = await response.text();

    assertEquals(response.status, 200);
    assertStringIncludes(text, '"finish_reason":"stop"');
    assertEquals(text.includes('"usage"'), false);
    assertEquals(text.includes('"choices":[]'), false);
    assert(text.endsWith(DONE), "[DONE] must be last");
    assertEquals(copilotRequest.stream_options, { include_usage: true });
  },
);

test("OpenAI /v1/chat/completions — stream that breaks ends with an error and no [DONE]", async () => {
  const { readable, writable } = new TextEncoderStream();
  const copilot = writable.getWriter();
  stubCopilot({ answer: () => eventStream(readable) });
  void copilot.write(makeSSEChatChunk("Hi"));

  let text = "";
  const response = await streamChat();
  for await (const part of response.body!.pipeThrough(
    new TextDecoderStream(),
  )) {
    text += part;
    if (part.includes('"content":"Hi"')) {
      void copilot.abort(new Error("Connection lost"));
    }
  }

  assertStringIncludes(text, '"content":"Hi"');
  const lastEvent = text.trimEnd().split("\n\n").at(-1)!;
  assertStringIncludes(lastEvent, '"error":{');
  assertEquals(text.includes("[DONE]"), false);
});

test.each(["/v1/chat/completions", "/v1/messages"])(
  "%s — stream ends with Copilot's message if the answer fails",
  async (path) => {
    const error = { message: "Out of capacity", code: "made_up" };
    const failure = `data: ${JSON.stringify({ error })}\n\n`;
    stubCopilot({
      answer: () => eventStream(makeSSEChatChunk("Hi") + failure + DONE.trim()),
    });
    const text = await (await streamChat(path)).text();

    assertStringIncludes(text, "Hi");
    const lastEvent = text.trimEnd().split("\n\n").at(-1)!;
    assertStringIncludes(lastEvent, '"message":"Out of capacity"');
    assertEquals(/\[DONE\]|message_stop/.test(text), false);
  },
);

test.each([
  { path: "/v1/chat/completions", reason: '"finish_reason":"length"' },
  { path: "/v1/messages", reason: '"stop_reason":"max_tokens"' },
])(
  "$path — stream says that the answer was cut off, without [DONE] from Copilot",
  async ({ path, reason }) => {
    stubCopilot({
      answer: () => eventStream(makeSSEChatChunk("Hi", "length")),
    });
    assertStringIncludes(await (await streamChat(path)).text(), reason);
  },
);

test("Anthropic /v1/messages — stream never includes [DONE]", async () => {
  stubCopilot({
    answer: () => eventStream(makeSSEChatChunk("Hi", "stop") + DONE),
  });
  const text = await (await streamChat("/v1/messages")).text();

  assertStringIncludes(text, "event: message_stop");
  assertEquals(text.includes("[DONE]"), false);
});

// ---------------------------------------------------------------------------
// /v1/responses — validation + response shape
// ---------------------------------------------------------------------------

test("OpenAI /v1/responses — missing model returns 400", async () => {
  const res = await post(port, "/v1/responses", {
    input: "ping",
  });

  assertEquals(res.status, 400);
  const body = (await res.json()) as Record<string, unknown>;
  assertEquals(
    (body.error as Record<string, unknown>).type,
    "invalid_request_error",
  );
});

test("OpenAI /v1/responses — model:auto disabled returns 400", async () => {
  const res = await post(port, "/v1/responses", {
    model: "auto",
    input: "hello",
  });
  assertEquals(res.status, 400);
  const body = (await res.json()) as { error?: { message?: string } };
  assertStringIncludes(body.error?.message ?? "", "not enabled");
  assertStringIncludes(body.error?.message ?? "", "autoRouting.enabled");
});

test("OpenAI /v1/responses — malformed text parts only returns 400", async () => {
  const res = await post(port, "/v1/responses", {
    model: "gpt-4o",
    input: [
      {
        role: "user",
        content: [{ type: "text" }, { type: "input_text", text: null }],
      },
    ],
  });
  assertEquals(res.status, 400);
  const body = (await res.json()) as Record<string, unknown>;
  assertEquals(
    (body.error as Record<string, unknown>).type,
    "invalid_request_error",
  );
});

test("OpenAI /v1/responses — mixed valid and malformed text parts does not fail validation", async () => {
  stubCopilot({ answer: () => Response.json(COMPLETED_RESPONSE) });
  const res = await post(port, "/v1/responses", {
    model: "gpt-4o",
    input: [
      {
        role: "user",
        content: [
          { type: "text", text: "ping" },
          { type: "text" },
          { type: "input_text", text: null },
        ],
      },
    ],
    stream: false,
  });

  assertEquals(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assertEquals(body.object, "response");
  assertEquals(typeof body.output_text, "string");
});

test("Claude Code /v1/responses — malformed text parts return 400 not 500", async () => {
  const res = await postWithHeaders(
    port,
    "/v1/responses",
    {
      model: "gpt-4o",
      input: [
        {
          role: "user",
          content: [{ type: "text" }, { type: "input_text", text: null }],
        },
      ],
    },
    { "User-Agent": "claude-code/1.0" },
  );

  assertEquals(res.status, 400);
  const body = (await res.json()) as Record<string, unknown>;
  assertEquals(
    (body.error as Record<string, unknown>).type,
    "invalid_request_error",
  );
});

test("OpenAI /v1/responses — non-streaming returns object:response", async () => {
  stubCopilot({ answer: () => Response.json(COMPLETED_RESPONSE) });
  const res = await post(port, "/v1/responses", {
    model: "gpt-4o",
    input: "ping",
    stream: false,
  });

  assertEquals(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assertEquals(body.object, "response");
  assertEquals(typeof body.id, "string");
  assertEquals(body.status, "completed");
  assertEquals(typeof body.output_text, "string");
});

test("OpenAI /v1/responses — streaming includes response.completed", async () => {
  const body = makeResponsesTextSSE(["Hello", " world"], 7, 2);
  stubCopilot({ answer: () => eventStream(body) });
  const res = await post(port, "/v1/responses", {
    model: "gpt-4o",
    input: "ping",
    stream: true,
  });

  assertEquals(res.status, 200);
  assertEquals(res.headers.get("content-type"), "text/event-stream");
  const text = await res.text();

  assertStringIncludes(text, "event: response.created");
  assertStringIncludes(text, "event: response.output_text.delta");
  assertStringIncludes(text, '"delta":"Hello"');
  assertStringIncludes(text, '"delta":" world"');
  assertStringIncludes(text, "event: response.completed");
  assertStringIncludes(text, '"input_tokens":7');
  assertStringIncludes(text, '"output_tokens":2');
  assertStringIncludes(text, "data: [DONE]");
  // response.completed must arrive before the stream-terminating [DONE]
  assert(
    text.indexOf("event: response.completed") < text.indexOf("data: [DONE]"),
    "response.completed must appear before data: [DONE]",
  );
});

test("OpenAI /v1/responses — streaming includes function call argument events", async () => {
  const body = makeResponsesFunctionCallSSE(
    "call_apply_patch",
    "apply_patch",
    '{"input":"*** Begin Patch"}',
    9,
    3,
  );
  stubCopilot({ answer: () => eventStream(body) });
  const res = await post(port, "/v1/responses", {
    model: "gpt-4o",
    input: "ping",
    stream: true,
  });

  assertEquals(res.status, 200);
  const text = await res.text();

  assertStringIncludes(text, "event: response.output_item.added");
  assertStringIncludes(text, '"type":"function_call"');
  assertStringIncludes(text, "event: response.function_call_arguments.delta");
  assertStringIncludes(text, "event: response.function_call_arguments.done");
  assertStringIncludes(text, '"name":"apply_patch"');
  assertStringIncludes(text, "data: [DONE]");
});

test("OpenAI /v1/responses — tries a similar model if Copilot does not support the first", async () => {
  const attemptedModels: string[] = [];
  stubCopilot({
    models: [
      {
        id: "gpt-4o",
        supported_endpoints: ["/responses"],
        model_picker_category: "versatile",
      },
      {
        id: "gpt-4o-mini",
        supported_endpoints: ["/responses"],
        model_picker_category: "lightweight",
      },
      {
        id: "claude-sonnet-4-6",
        supported_endpoints: ["/responses"],
        model_picker_category: "powerful",
      },
    ],
    answer: async (request) => {
      const body = await request.json();
      attemptedModels.push(body.model);

      if (attemptedModels.length === 1) {
        return new Response("The requested model is not supported", {
          status: 400,
          headers: { "Content-Type": "text/plain" },
        });
      }

      return new Response(
        JSON.stringify({
          id: "resp_fallback",
          object: "response",
          created_at: Math.floor(Date.now() / 1000),
          status: "completed",
          model: body.model,
          output: [],
          output_text: "fallback worked",
          usage: {
            input_tokens: 5,
            output_tokens: 2,
            total_tokens: 7,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens_details: { reasoning_tokens: 0 },
          },
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    },
  });

  const res = await post(port, "/v1/responses", {
    model: "gpt-5.1",
    input: "ping",
    stream: false,
  });

  assertEquals(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assertEquals(body.output_text, "fallback worked");
  assertEquals(attemptedModels, ["gpt-4o", "gpt-4o-mini"]);
});

test("OpenAI /v1/responses — plain-text upstream error becomes OpenAI JSON", async () => {
  stubCopilot({
    models: [
      {
        id: "gpt-4o",
        supported_endpoints: ["/responses"],
        model_picker_category: "versatile",
      },
    ],
    answer: () =>
      new Response("We're currently experiencing high demand", {
        status: 503,
        headers: { "Content-Type": "text/plain" },
      }),
  });

  const res = await post(port, "/v1/responses", {
    model: "gpt-4o",
    input: "ping",
    stream: false,
  });

  assertEquals(res.status, 503);
  assertEquals(res.headers.get("content-type"), "application/json");
  const body = (await res.json()) as Record<string, unknown>;
  const error = body.error as Record<string, unknown>;
  assertEquals(error.type, "api_error");
  assertEquals(error.code, "service_unavailable");
  assertStringIncludes(String(error.message), "high demand");
});

test("OpenAI /v1/responses — upstream JSON error is passed through", async () => {
  stubCopilot({
    models: [
      {
        id: "gpt-4o",
        supported_endpoints: ["/responses"],
        model_picker_category: "versatile",
      },
    ],
    answer: () =>
      new Response(
        JSON.stringify({
          error: {
            message: "copilot said no",
            type: "invalid_request_error",
            code: "invalid_value",
          },
        }),
        {
          status: 400,
          headers: { "Content-Type": "application/json" },
        },
      ),
  });

  const res = await post(port, "/v1/responses", {
    model: "gpt-4o",
    input: "ping",
    stream: false,
  });

  assertEquals(res.status, 400);
  assertEquals(res.headers.get("content-type"), "application/json");
  const body = (await res.json()) as Record<string, unknown>;
  const error = body.error as Record<string, unknown>;
  assertEquals(error.message, "copilot said no");
  assertEquals(error.type, "invalid_request_error");
  assertEquals(error.code, "invalid_value");
});

// ---------------------------------------------------------------------------
// /v1/responses — Responses API flat tool format
// ---------------------------------------------------------------------------

test("OpenAI /v1/responses — flat tool format does not crash (no 'Cannot read .name')", async () => {
  stubCopilot({
    answer: () => eventStream(makeResponsesTextSSE(["hello"], 5, 2)),
  });
  // Responses API sends tools flat: { type, name, description, parameters }
  // NOT nested under .function like Chat Completions API does.
  const res = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "gpt-4o",
      input: "ping",
      stream: true,
      tools: [
        {
          type: "function",
          name: "get_weather",
          description: "Get current weather",
          parameters: {
            type: "object",
            properties: { location: { type: "string" } },
            required: ["location"],
          },
        },
      ],
      tool_choice: "auto",
    }),
  });

  // Must not be 500 — handler must survive the flat-tool format
  assert(res.status !== 500, `Expected non-500, got ${res.status}`);
  await res.body?.cancel();
});

// ---------------------------------------------------------------------------
// Signed out
// ---------------------------------------------------------------------------

test.runIf(canSignOut).each([
  ["/v1/chat/completions", { messages: [{ role: "user", content: "ping" }] }],
  ["/v1/responses", { input: "ping" }],
])("OpenAI %s — returns 503 when signed out", async (path, request) => {
  const { port } = await startSignedOutGateway();
  const res = await post(port, path, { model: "gpt-4o", ...request });
  assertEquals(res.status, 503);
  assertEquals(res.headers.get("content-type"), "application/json");
  const body = (await res.json()) as { error: Record<string, unknown> };
  assertEquals(body.error.type, "api_error");
  assertEquals(body.error.code, "service_unavailable");
});

test.runIf(canSignOut)(
  "OpenAI /v1/chat/completions — streaming sends an error when signed out",
  async () => {
    const { port } = await startSignedOutGateway();
    const res = await post(port, "/v1/chat/completions", {
      model: "gpt-4o",
      messages: [{ role: "user", content: "ping" }],
      stream: true,
    });
    assertEquals(res.status, 503);
    assertStringIncludes(await res.text(), '"code":"service_unavailable"');
  },
);

// ---------------------------------------------------------------------------
// GET /v1/models
// ---------------------------------------------------------------------------

test("GET /v1/models — returns 200 with object:list", async () => {
  const res = await get(port, "/v1/models");
  assertEquals(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assertEquals(body.object, "list");
  assertEquals(Array.isArray(body.data), true);
  const models = body.data as Record<string, unknown>[];
  assertEquals(models.length > 0, true);
  assertEquals(models[0].object, "model");
  assertEquals(typeof models[0].id, "string");
});

test("GET /v1/models — each model has owned_by: github-copilot", async () => {
  const res = await get(port, "/v1/models");
  const body = (await res.json()) as Record<string, unknown>;
  const models = body.data as Record<string, unknown>[];
  for (const model of models) {
    assertEquals(model.owned_by, "github-copilot");
  }
});

test("GET /v1/models — returns only live Copilot ids", async () => {
  stubCopilot({
    models: [
      {
        id: "claude-sonnet-4.6",
      },
      { id: "gpt-5.4" },
    ],
  });

  const res = await get(port, "/v1/models");
  assertEquals(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  const ids = (body.data as Array<{ id: string }>).map((model) => model.id);

  assertEquals(ids, ["claude-sonnet-4.6", "gpt-5.4"]);
});

// ---------------------------------------------------------------------------
// Method / path not found
// ---------------------------------------------------------------------------

test("POST /v1/models — wrong method returns 404 or 405", async () => {
  const res = await post(port, "/v1/models", {});
  // 404 is acceptable (no POST handler registered)
  assertEquals(res.status === 404 || res.status === 405, true);
  await res.body?.cancel();
});
