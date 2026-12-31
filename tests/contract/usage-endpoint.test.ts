import { beforeEach, test } from "vitest";
import { hideSavedSignIn } from "../support/copilot.ts";
import { startGateway } from "../support/gateway.ts";
import { useTempHome } from "../support/temp-dir.ts";
import { assert, assertEquals } from "@std/assert";
import {
  DEFAULT_CONFIG,
  getUsageMetricsSnapshot,
  handleRequest,
  saveConfig,
} from "@modmux/gateway";

const BASE = "http://localhost";

beforeEach(async () => {
  await useTempHome();
  hideSavedSignIn();
});

function postJSON(path: string, body: unknown): Request {
  return new Request(`${BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("GET /v1/usage returns expected top-level contract", async () => {
  await saveConfig(DEFAULT_CONFIG);
  const response = await handleRequest(new Request(`${BASE}/v1/usage`));
  assertEquals(response.status, 200);
  assertEquals(response.headers.get("Content-Type"), "application/json");

  const body = (await response.json()) as Record<string, unknown>;
  assertEquals(typeof body.process, "object");
  assertEquals(typeof body.totals, "object");
  assertEquals(typeof body.endpoints, "object");
  assertEquals(typeof body.models, "object");
  assertEquals(typeof body.agents, "object");

  const process = body.process as Record<string, unknown>;
  assertEquals(typeof process.started_at, "string");
  assertEquals(typeof process.updated_at, "string");

  const totals = body.totals as Record<string, unknown>;
  assertEquals(typeof totals.requests, "number");
  assertEquals(typeof totals.success, "number");
  assertEquals(typeof totals.errors, "number");
});

test("usage metrics counters track endpoint calls, status buckets, and latency", async () => {
  const initial = getUsageMetricsSnapshot();
  const initialRequests = initial.totals.requests;

  const okRequest = postJSON("/v1/messages/count_tokens", {
    model: "claude-3-5-sonnet-20241022",
    messages: [{ role: "user", content: "hello" }],
  });
  const okResponse = await handleRequest(okRequest);
  assertEquals(okResponse.status, 200);

  const badRequest = postJSON("/v1/messages", {
    model: "claude-3-5-sonnet-20241022",
    messages: [{ role: "user", content: "hello" }],
    max_tokens: 0,
  });
  const badResponse = await handleRequest(badRequest);
  assertEquals(badResponse.status, 400);

  const snapshot = getUsageMetricsSnapshot();
  assert(snapshot.totals.requests > initialRequests);

  const tokenEndpoint = snapshot.endpoints["/v1/messages/count_tokens"];
  assert(tokenEndpoint !== undefined);
  assert(tokenEndpoint.calls >= 1);
  assert(tokenEndpoint.status["2xx"] >= 1);
  assert(tokenEndpoint.latency_ms.count >= 1);
  assert(tokenEndpoint.latency_ms.avg >= 0);

  const messagesEndpoint = snapshot.endpoints["/v1/messages"];
  assert(messagesEndpoint !== undefined);
  assert(messagesEndpoint.calls >= 1);
  assert(messagesEndpoint.status["4xx"] >= 1);
  assert(messagesEndpoint.latency_ms.count >= 1);
  assert(messagesEndpoint.latency_ms.min >= 0);
  assert(messagesEndpoint.latency_ms.max >= messagesEndpoint.latency_ms.min);
});

test("usage endpoint reflects live updates on a real server", async () => {
  await saveConfig(DEFAULT_CONFIG);
  const initial = getUsageMetricsSnapshot();
  const initialCountTokensCalls =
    initial.endpoints["/v1/messages/count_tokens"]?.calls ?? 0;

  const { port } = await startGateway();

  const firstUsage = await fetch(`http://127.0.0.1:${port}/v1/usage`);
  assertEquals(firstUsage.status, 200);
  await firstUsage.body?.cancel();

  const tokenRes = await fetch(
    `http://127.0.0.1:${port}/v1/messages/count_tokens`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "claude-3-5-sonnet-20241022",
        messages: [{ role: "user", content: "usage check" }],
      }),
    },
  );
  assertEquals(tokenRes.status, 200);
  await tokenRes.body?.cancel();

  const secondUsage = await fetch(`http://127.0.0.1:${port}/v1/usage`);
  assertEquals(secondUsage.status, 200);
  const payload = (await secondUsage.json()) as {
    endpoints: Record<string, { calls: number }>;
  };

  const countTokensMetrics = payload.endpoints["/v1/messages/count_tokens"];
  assert(countTokensMetrics !== undefined);
  assert(countTokensMetrics.calls > initialCountTokensCalls);
});

test.each([
  ["claude-cli/2.1.358 (external, cli)", "claude-code"],
  ["claude-cli/2.1.358 (external, claude-vscode)", "claude-code"],
  ["claude-cli/2.1.358 (external, sdk-ts, agent-sdk/0.3.1)", "claude-code"],
  ["claude-code/1.0", "claude-code"],
  ["Anthropic/JS 0.70.0", "claude-code"],
  ["codex_cli_rs/0.150.0 (Mac OS 27.3.0; arm64)", "codex"],
])("GET /v1/usage counts %s as %s", async (userAgent, agent) => {
  const requestsBefore = getUsageMetricsSnapshot().agents[agent] ?? 0;

  const request = postJSON("/v1/messages/count_tokens", {
    model: "claude-3-5-sonnet-20241022",
    messages: [{ role: "user", content: "hello" }],
  });
  request.headers.set("User-Agent", userAgent);
  await handleRequest(request);

  const response = await handleRequest(new Request(`${BASE}/v1/usage`));
  const { agents } = (await response.json()) as {
    agents: Record<string, number>;
  };
  assertEquals(agents[agent], requestsBefore + 1);
});

test("GET /v1/usage leaves out agents that it does not recognize", async () => {
  const agentsBefore = getUsageMetricsSnapshot().agents;

  await handleRequest(
    new Request(`${BASE}/v1/models`, { headers: { "User-Agent": "curl/8" } }),
  );

  assertEquals(getUsageMetricsSnapshot().agents, agentsBefore);
});
