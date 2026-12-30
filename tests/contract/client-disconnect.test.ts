/**
 * Contract tests for clients that disconnect before a response ends. The
 * gateway should then stop the request to Copilot, which otherwise keeps
 * generating an answer that nobody reads.
 */

import { beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { eventStream, stubCopilot } from "../support/copilot.ts";
import { startGateway } from "../support/gateway.ts";
import { useTempHome } from "../support/temp-dir.ts";

const CHAT_EVENT = `data: ${JSON.stringify({
  choices: [{ index: 0, delta: { content: "Hi" }, finish_reason: null }],
})}\n\n`;
const RESPONSES_EVENT = `data: ${JSON.stringify({
  type: "response.output_text.delta",
  delta: "Hi",
})}\n\n`;

const messages = [{ role: "user", content: "Hello" }];
const MESSAGES = {
  path: "/v1/messages",
  body: { messages, max_tokens: 10 },
  copilotEvent: CHAT_EVENT,
};
const CHAT_COMPLETIONS = {
  path: "/v1/chat/completions",
  body: { messages },
  copilotEvent: CHAT_EVENT,
};
const RESPONSES = {
  path: "/v1/responses",
  body: { input: "Hello" },
  copilotEvent: RESPONSES_EVENT,
};
type Endpoint = typeof MESSAGES | typeof CHAT_COMPLETIONS | typeof RESPONSES;

beforeEach(async () => {
  await useTempHome();
});

/** Asks the gateway for a stream. Aborting `client` disconnects. */
async function requestStream(
  { path, body }: Endpoint,
  client: AbortController,
): Promise<Response> {
  const { port } = await startGateway();
  // Runs before the gateway stops, which waits for open responses to end.
  onTestFinished(() => client.abort());
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gpt-4o", stream: true, ...body }),
    signal: client.signal,
  });
}

/** Makes Copilot send one event and then leave the stream open. */
function stubOpenStream({ copilotEvent }: Endpoint, onStop: () => void): void {
  stubCopilot({
    answer: ({ signal }) => {
      signal.addEventListener("abort", onStop);
      return eventStream(
        new ReadableStream({
          start: (controller) =>
            controller.enqueue(new TextEncoder().encode(copilotEvent)),
          cancel: onStop,
        }),
      );
    },
  });
}

async function readUntilText(response: Response, text: string): Promise<void> {
  const reader = response
    .body!.pipeThrough(new TextDecoderStream())
    .getReader();
  let received = "";
  while (!received.includes(text)) {
    const { done, value } = await reader.read();
    if (done) throw new Error(`The stream ended without "${text}"`);
    received += value;
  }
}

async function stopsWhenClientLeavesMidStream(endpoint: Endpoint) {
  const stopped = vi.fn();
  stubOpenStream(endpoint, stopped);
  const client = new AbortController();
  await readUntilText(await requestStream(endpoint, client), "Hi");
  expect(stopped).not.toHaveBeenCalled();

  client.abort();
  await vi.waitFor(() => expect(stopped).toHaveBeenCalled());
}

async function stopsWhenClientLeavesBeforeAnswer(endpoint: Endpoint) {
  const asked = vi.fn();
  const stopped = vi.fn();
  stubCopilot({
    answer: ({ signal }) => {
      asked();
      signal.addEventListener("abort", stopped);
      return new Promise(() => {});
    },
  });
  const client = new AbortController();
  requestStream(endpoint, client).catch(() => {});
  await vi.waitFor(() => expect(asked).toHaveBeenCalled());

  client.abort();
  await vi.waitFor(() => expect(stopped).toHaveBeenCalled());
}

// The expected failures below need this to pass, or they could fail for
// another reason.
test.each([MESSAGES, CHAT_COMPLETIONS, RESPONSES])(
  "$path sends each event while the stream is open",
  async (endpoint) => {
    const stopped = vi.fn();
    stubOpenStream(endpoint, stopped);
    const client = new AbortController();
    await readUntilText(await requestStream(endpoint, client), "Hi");
    expect(stopped).not.toHaveBeenCalled();
  },
);

describe("stops the request to Copilot when the client disconnects", () => {
  test("/v1/responses mid-stream", () =>
    stopsWhenClientLeavesMidStream(RESPONSES));

  // Known bug (#93): these keep reading from Copilot until it ends the stream.
  test.fails.each([MESSAGES, CHAT_COMPLETIONS])(
    "$path mid-stream",
    stopsWhenClientLeavesMidStream,
  );

  // Known bug (#93): no endpoint passes the disconnect on to its request.
  test.fails.each([MESSAGES, CHAT_COMPLETIONS, RESPONSES])(
    "$path before Copilot answers",
    stopsWhenClientLeavesBeforeAnswer,
  );
});
