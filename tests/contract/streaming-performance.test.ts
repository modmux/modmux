/**
 * Contract tests for passing on Copilot's answer as it arrives. They check order
 * rather than time, so a slow computer cannot make them fail. The timings are in
 * specs/032-deno-migration/baseline.md.
 */

import {
  DEFAULT_CONFIG,
  getGlobalDiagnostics,
  resetGlobalDiagnostics,
  saveConfig,
} from "@modmux/gateway";
import { beforeEach, expect, onTestFinished, test } from "vitest";
import { eventStream, stubCopilot } from "../support/copilot.ts";
import { startGateway } from "../support/gateway.ts";
import { useTempHome } from "../support/temp-dir.ts";

const WORDS = ["One", "Two", "Three"];
const DONE = "data: [DONE]\n\n";

const messages = [{ role: "user", content: "Count to three." }];
const MESSAGES = {
  path: "/v1/messages",
  body: { messages, max_tokens: 50 },
  lastEvent: "event: message_stop",
};
const CHAT_COMPLETIONS = {
  path: "/v1/chat/completions",
  body: { messages },
  lastEvent: "data: [DONE]",
};
type Endpoint = typeof MESSAGES | typeof CHAT_COMPLETIONS;

beforeEach(async () => {
  await useTempHome();
});

function copilotEvent(content: string): string {
  const choice = { index: 0, delta: { content }, finish_reason: null };
  return `data: ${JSON.stringify({ choices: [choice] })}\n\n`;
}

/** Makes Copilot send only what the test writes, when the test writes it. */
function stubCopilotWriter(): WritableStreamDefaultWriter<string> {
  const { readable, writable } = new TextEncoderStream();
  stubCopilot({ answer: () => eventStream(readable) });
  return writable.getWriter();
}

async function requestStream({ path, body }: Endpoint): Promise<Response> {
  const { port } = await startGateway();
  const client = new AbortController();
  // Runs before the gateway stops, which waits for open responses to end.
  onTestFinished(() => client.abort());
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gpt-4o", stream: true, ...body }),
    signal: client.signal,
  });
  expect(response.status).toBe(200);
  return response;
}

/** Returns a function that reads on until `text` arrives, or fails at the end. */
function untilText(response: Response): (text: string) => Promise<void> {
  const reader = response
    .body!.pipeThrough(new TextDecoderStream())
    .getReader();
  let received = "";
  return async (text) => {
    while (!received.includes(text)) {
      const { done, value } = await reader.read();
      if (done) throw new Error(`The stream ended without "${text}"`);
      received += value;
    }
  };
}

test.each([MESSAGES, CHAT_COMPLETIONS])(
  "$path passes on each event before Copilot sends the next",
  async (endpoint) => {
    const copilot = stubCopilotWriter();
    // The headers arrive although Copilot has sent nothing yet.
    const receive = untilText(await requestStream(endpoint));
    onTestFinished(() => copilot.abort());

    for (const word of WORDS) {
      void copilot.write(copilotEvent(word));
      await receive(word);
    }
    void copilot.write(DONE);
    await receive(endpoint.lastEvent);
    await copilot.close();
  },
);

test.each([MESSAGES, CHAT_COMPLETIONS])(
  "$path asks proxies not to buffer or cache the stream",
  async (endpoint) => {
    stubCopilot({ answer: () => eventStream(DONE) });
    const response = await requestStream(endpoint);
    await response.text();

    expect(Object.fromEntries(response.headers)).toMatchObject({
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-store, must-revalidate",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      "x-content-type-options": "nosniff",
      "access-control-allow-origin": "*",
    });
  },
);

// Known bug (#96): nothing passes the streaming settings or the diagnostics to the
// code that reads Copilot's answer, so no chunk is ever recorded.
test.fails("records chunks when diagnostics are enabled", async () => {
  await saveConfig({
    ...DEFAULT_CONFIG,
    streaming: { ...DEFAULT_CONFIG.streaming, enableDiagnostics: true },
  });
  resetGlobalDiagnostics();
  stubCopilot({ answer: () => eventStream(copilotEvent("One") + DONE) });

  const response = await requestStream(MESSAGES);
  await response.text();

  expect(getGlobalDiagnostics().getMetrics().totalChunks).toBeGreaterThan(0);
});

test("the default streaming settings favor low latency", () => {
  const { streaming } = DEFAULT_CONFIG;
  expect(streaming.flushTimeoutMs).toBeGreaterThan(0);
  expect(streaming.flushTimeoutMs).toBeLessThanOrEqual(1000);
  expect(streaming.maxBufferBytes).toBeGreaterThanOrEqual(512);
  expect(streaming.maxBufferBytes).toBeLessThanOrEqual(2048);
  expect(streaming.highWaterMark).toBeGreaterThanOrEqual(1024);
  expect(streaming.enableAggressiveFlushing).toBe(true);
  expect(streaming.enableDiagnostics).toBe(false);
});
