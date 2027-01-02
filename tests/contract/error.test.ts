import { beforeEach, expect, test } from "vitest";
import { stubCopilot } from "../support/copilot.ts";
import { startGateway } from "../support/gateway.ts";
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

function assertErrorFormat(
  body: Record<string, unknown>,
  expectedType?: string,
  expectedParam?: string | null,
) {
  expect(body.type).toBe("error");
  expect(body.error).not.toBeNullable();
  const err = body.error as Record<string, unknown>;
  expect(err.type).not.toBeNullable();
  expect(err.message).not.toBeNullable();
  if (expectedType !== undefined) expect(err.type).toStrictEqual(expectedType);
  if (expectedParam !== undefined)
    expect(err.param).toStrictEqual(expectedParam);
}

// /v1/messages validation errors

test("POST /v1/messages - invalid JSON returns 400", async () => {
  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "not valid json{{",
  });
  expect(res.status).toBe(400);
  expect(res.headers.get("Content-Type")).toBe("application/json");
  const body = await res.json();
  assertErrorFormat(body, "invalid_request_error");
});

test("POST /v1/messages - missing model returns 400 with param=model", async () => {
  const res = await postJSON("/v1/messages", {
    messages: [{ role: "user", content: "Hello" }],
    max_tokens: 10,
  });
  expect(res.status).toBe(400);
  assertErrorFormat(await res.json(), "invalid_request_error", "model");
});

test("POST /v1/messages - empty model returns 400 with param=model", async () => {
  const res = await postJSON("/v1/messages", {
    model: "",
    messages: [{ role: "user", content: "Hello" }],
    max_tokens: 10,
  });
  expect(res.status).toBe(400);
  assertErrorFormat(await res.json(), "invalid_request_error", "model");
});

test("POST /v1/messages - missing messages returns 400 with param=messages", async () => {
  const res = await postJSON("/v1/messages", {
    model: "claude-3-5-sonnet-20241022",
    max_tokens: 10,
  });
  expect(res.status).toBe(400);
  assertErrorFormat(await res.json(), "invalid_request_error", "messages");
});

test("POST /v1/messages - empty messages array returns 400 with param=messages", async () => {
  const res = await postJSON("/v1/messages", {
    model: "claude-3-5-sonnet-20241022",
    messages: [],
    max_tokens: 10,
  });
  expect(res.status).toBe(400);
  assertErrorFormat(await res.json(), "invalid_request_error", "messages");
});

test("POST /v1/messages - missing max_tokens returns 400 with param=max_tokens", async () => {
  const res = await postJSON("/v1/messages", {
    model: "claude-3-5-sonnet-20241022",
    messages: [{ role: "user", content: "Hello" }],
  });
  expect(res.status).toBe(400);
  assertErrorFormat(await res.json(), "invalid_request_error", "max_tokens");
});

test("POST /v1/messages - zero max_tokens returns 400 with param=max_tokens", async () => {
  const res = await postJSON("/v1/messages", {
    model: "claude-3-5-sonnet-20241022",
    messages: [{ role: "user", content: "Hello" }],
    max_tokens: 0,
  });
  expect(res.status).toBe(400);
  assertErrorFormat(await res.json(), "invalid_request_error", "max_tokens");
});

test("POST /v1/messages - negative max_tokens returns 400 with param=max_tokens", async () => {
  const res = await postJSON("/v1/messages", {
    model: "claude-3-5-sonnet-20241022",
    messages: [{ role: "user", content: "Hello" }],
    max_tokens: -5,
  });
  expect(res.status).toBe(400);
  assertErrorFormat(await res.json(), "invalid_request_error", "max_tokens");
});

// /v1/messages/count_tokens validation errors

test("POST /v1/messages/count_tokens - invalid JSON returns 400", async () => {
  const res = await fetch(`${baseUrl}/v1/messages/count_tokens`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "bad json",
  });
  expect(res.status).toBe(400);
  assertErrorFormat(await res.json(), "invalid_request_error");
});

test("POST /v1/messages/count_tokens - missing model returns 400 with param=model", async () => {
  const res = await postJSON("/v1/messages/count_tokens", {
    messages: [{ role: "user", content: "Hello" }],
  });
  expect(res.status).toBe(400);
  assertErrorFormat(await res.json(), "invalid_request_error", "model");
});

test("POST /v1/messages/count_tokens - missing messages returns 400 with param=messages", async () => {
  const res = await postJSON("/v1/messages/count_tokens", {
    model: "claude-3-5-sonnet-20241022",
  });
  expect(res.status).toBe(400);
  assertErrorFormat(await res.json(), "invalid_request_error", "messages");
});

test("POST /v1/messages/count_tokens - empty messages returns 400 with param=messages", async () => {
  const res = await postJSON("/v1/messages/count_tokens", {
    model: "claude-3-5-sonnet-20241022",
    messages: [],
  });
  expect(res.status).toBe(400);
  assertErrorFormat(await res.json(), "invalid_request_error", "messages");
});

// 404 error format

test("404 response has Anthropic error format", async () => {
  const res = await postJSON("/not/a/real/path", {});
  expect(res.status).toBe(404);
  expect(res.headers.get("Content-Type")).toBe("application/json");
  const body = await res.json();
  assertErrorFormat(body, "invalid_request_error");
});
