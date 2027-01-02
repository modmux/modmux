import { assert, beforeEach, expect, test } from "vitest";
import { eventStream, stubCopilot } from "../support/copilot.ts";
import {
  canSignOut,
  startGateway,
  startSignedOutGateway,
} from "../support/gateway.ts";
import { useTempHome } from "../support/temp-dir.ts";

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
  expect(res.status).toBe(200);
  expect(res.headers.get("Content-Type")).toBe("application/json");
  const body = await res.json();
  expect(body.type).toBe("message");
  expect(body.role).toBe("assistant");
  assert(Array.isArray(body.content));
  expect(typeof body.usage.input_tokens).toBe("number");
  assert(body.usage.input_tokens > 0);
  expect(body.usage.output_tokens).toBe(0);
  expect(body.stop_reason).toBe(null);
  expect(body.stop_sequence).toBe(null);
});

test("POST /v1/messages/count_tokens - model echoed in response", async () => {
  const model = "claude-3-5-sonnet-20241022";
  const res = await postJSON("/v1/messages/count_tokens", {
    model,
    messages: [{ role: "user", content: "Test" }],
  });
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.model).toStrictEqual(model);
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
  expect(res.status).toBe(200);
  expect(res.headers.get("Content-Type")).toBe("application/json");

  const body = await res.json();
  expect(body.type).toBe("message");
  expect(body.role).toBe("assistant");
  assert(Array.isArray(body.content));
  assert(typeof body.id === "string" && body.id.startsWith("msg_"));
  expect(typeof body.usage.input_tokens).toBe("number");
  expect(typeof body.usage.output_tokens).toBe("number");
});

test("POST /v1/messages - model:auto disabled returns 400", async () => {
  const res = await postJSON("/v1/messages", {
    model: "auto",
    messages: [{ role: "user", content: "Hello" }],
    max_tokens: 10,
  });
  expect(res.status).toBe(400);
  const body = await res.json();
  expect(body.type).toBe("error");
  expect(body.error.type).toBe("invalid_request_error");
  assert(typeof body.error.message === "string");
});

// /v1/messages — streaming

test("POST /v1/messages - streaming returns SSE headers", async () => {
  stubCopilot({ answer: () => eventStream("data: [DONE]\n\n") });
  const res = await postJSON("/v1/messages", {
    ...VALID_MESSAGE_BODY,
    stream: true,
  });
  expect(res.status).toBe(200);
  expect(res.headers.get("Content-Type")).toBe("text/event-stream");
  expect(res.headers.get("Cache-Control")).toBe(
    "no-cache, no-store, must-revalidate",
  );
  expect(res.headers.get("Connection")).toBe("keep-alive");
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
    expect(res.status).toBe(503);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    const body = await res.json();
    expect(body.type).toBe("error");
    expect(body.error.type).toBe("service_error");
  },
);

test.runIf(canSignOut)(
  "POST /v1/messages - streaming returns 503 when signed out",
  async () => {
    const { port } = await startSignedOutGateway();
    baseUrl = `http://127.0.0.1:${port}`;
    const res = await postJSON("/v1/messages", {
      ...VALID_MESSAGE_BODY,
      stream: true,
    });
    expect(res.status).toBe(503);
    expect(await res.text()).toContain('"type":"service_error"');
  },
);

// Routing

test("GET /v1/messages - wrong method returns 404", async () => {
  const res = await fetch(`${baseUrl}/v1/messages`, { method: "GET" });
  expect(res.status).toBe(404);
  await res.body?.cancel();
});

test("POST /v1/unknown - unknown path returns 404 with error format", async () => {
  const res = await postJSON("/v1/unknown", {});
  expect(res.status).toBe(404);
  expect(res.headers.get("Content-Type")).toBe("application/json");
  const body = await res.json();
  expect(body.type).toBe("error");
  expect(body.error.type).toBe("invalid_request_error");
  expect(typeof body.error.message).toBe("string");
});
