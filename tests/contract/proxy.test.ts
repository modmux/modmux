import { beforeEach, test } from "vitest";
import { eventStream, stubCopilot } from "../support/copilot.ts";
import {
  canSignOut,
  startGateway,
  startSignedOutGateway,
} from "../support/gateway.ts";
import { useTempHome } from "../support/temp-dir.ts";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";

let baseUrl: string;

beforeEach(async () => {
  await useTempHome();
  stubCopilot();
  const { port } = await startGateway();
  baseUrl = `http://127.0.0.1:${port}`;
});

function postJSON(path: string, body: unknown): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const VALID_MESSAGE_BODY = {
  model: "claude-3-5-sonnet-20241022",
  messages: [{ role: "user", content: "Hello" }],
  max_tokens: 10,
};

// /v1/messages/count_tokens — pure calculation, no Copilot usage backend needed

test("POST /v1/messages/count_tokens - returns 200 with usage", async () => {
  const res = await postJSON("/v1/messages/count_tokens", {
    model: "claude-3-5-sonnet-20241022",
    messages: [{ role: "user", content: "Hello, world!" }],
  });
  assertEquals(res.status, 200);
  assertEquals(res.headers.get("Content-Type"), "application/json");
  const body = await res.json();
  assertEquals(body.type, "message");
  assertEquals(body.role, "assistant");
  assert(Array.isArray(body.content));
  assertEquals(typeof body.usage.input_tokens, "number");
  assert(body.usage.input_tokens > 0);
  assertEquals(body.usage.output_tokens, 0);
  assertEquals(body.stop_reason, null);
  assertEquals(body.stop_sequence, null);
});

test("POST /v1/messages/count_tokens - model echoed in response", async () => {
  const model = "claude-3-5-sonnet-20241022";
  const res = await postJSON("/v1/messages/count_tokens", {
    model,
    messages: [{ role: "user", content: "Test" }],
  });
  assertEquals(res.status, 200);
  const body = await res.json();
  assertEquals(body.model, model);
});

// /v1/messages — non-streaming

test("POST /v1/messages - non-streaming returns 200", async () => {
  stubCopilot({
    answer: () =>
      Response.json({
        choices: [
          {
            message: { role: "assistant", content: "Hi" },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
  });
  const res = await postJSON("/v1/messages", VALID_MESSAGE_BODY);
  assertEquals(res.status, 200);
  assertEquals(res.headers.get("Content-Type"), "application/json");

  const body = await res.json();
  assertEquals(body.type, "message");
  assertEquals(body.role, "assistant");
  assert(Array.isArray(body.content));
  assert(typeof body.id === "string" && body.id.startsWith("msg_"));
  assertEquals(typeof body.usage.input_tokens, "number");
  assertEquals(typeof body.usage.output_tokens, "number");
});

test("POST /v1/messages - model:auto disabled returns 400", async () => {
  const res = await postJSON("/v1/messages", {
    model: "auto",
    messages: [{ role: "user", content: "Hello" }],
    max_tokens: 10,
  });
  assertEquals(res.status, 400);
  const body = await res.json();
  assertEquals(body.type, "error");
  assertEquals(body.error.type, "invalid_request_error");
  assert(typeof body.error.message === "string");
});

// /v1/messages — streaming: always returns SSE headers (errors sent in stream body)

test("POST /v1/messages - streaming returns SSE headers", async () => {
  stubCopilot({ answer: () => eventStream("data: [DONE]\n\n") });
  const res = await postJSON("/v1/messages", {
    ...VALID_MESSAGE_BODY,
    stream: true,
  });
  assertEquals(res.status, 200);
  assertEquals(res.headers.get("Content-Type"), "text/event-stream");
  assertEquals(
    res.headers.get("Cache-Control"),
    "no-cache, no-store, must-revalidate",
  );
  assertEquals(res.headers.get("Connection"), "keep-alive");
  // The gateway keeps using Copilot until the stream ends.
  await res.text();
});

// /v1/messages — signed out

test.runIf(canSignOut)(
  "POST /v1/messages - non-streaming returns 503 when signed out",
  async () => {
    const { port } = await startSignedOutGateway();
    baseUrl = `http://127.0.0.1:${port}`;
    const res = await postJSON("/v1/messages", VALID_MESSAGE_BODY);
    assertEquals(res.status, 503);
    assertEquals(res.headers.get("Content-Type"), "application/json");
    const body = await res.json();
    assertEquals(body.type, "error");
    assertEquals(body.error.type, "service_error");
  },
);

test.runIf(canSignOut)(
  "POST /v1/messages - streaming sends an error event when signed out",
  async () => {
    const { port } = await startSignedOutGateway();
    baseUrl = `http://127.0.0.1:${port}`;
    const res = await postJSON("/v1/messages", {
      ...VALID_MESSAGE_BODY,
      stream: true,
    });
    assertEquals(res.status, 200);
    const text = await res.text();
    assertStringIncludes(text, "event: error");
    assertStringIncludes(text, '"type":"service_error"');
  },
);

// Routing

test("GET /v1/messages - wrong method returns 404", async () => {
  const res = await fetch(`${baseUrl}/v1/messages`, { method: "GET" });
  assertEquals(res.status, 404);
  await res.body?.cancel();
});

test("POST /v1/unknown - unknown path returns 404 with error format", async () => {
  const res = await postJSON("/v1/unknown", {});
  assertEquals(res.status, 404);
  assertEquals(res.headers.get("Content-Type"), "application/json");
  const body = await res.json();
  assertEquals(body.type, "error");
  assertEquals(body.error.type, "invalid_request_error");
  assertEquals(typeof body.error.message, "string");
});
