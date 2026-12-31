/**
 * Contract tests for clients that read a streamed answer more slowly than
 * Copilot sends it. The gateway should read from Copilot at the client's speed
 * instead of keeping the unread part in memory.
 */

import { once } from "node:events";
import { connect, type Socket } from "node:net";
import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { eventStream, stubCopilot } from "../support/copilot.ts";
import { startGateway } from "../support/gateway.ts";
import { useTempHome } from "../support/temp-dir.ts";
import { testedProgram } from "../support/tested-program.ts";

const MIB = 2 ** 20;
const TEXT = "x".repeat(64 * 1024);
/**
 * Operating systems keep several MiB for a connection, which modmux can't change.
 * Requests of a tested program pass through more connections, and on a busy
 * computer Linux can keep over 30 MiB for one.
 */
const { EVENTS, MOST_READ_AHEAD } = testedProgram
  ? { EVENTS: 2048, MOST_READ_AHEAD: 64 * MIB }
  : { EVENTS: 1024, MOST_READ_AHEAD: 24 * MIB };

/** The empty chunk that ends a response in HTTP/1.1. */
const END_OF_RESPONSE = "\r\n0\r\n\r\n";

const messages = [{ role: "user", content: "Hello" }];
const chatEvent = toEvent({
  choices: [{ index: 0, delta: { content: TEXT }, finish_reason: null }],
});
const ENDPOINTS = [
  {
    path: "/v1/messages",
    body: { messages, max_tokens: 10 },
    copilotEvent: chatEvent,
    lastEvent: "event: message_stop",
  },
  {
    path: "/v1/chat/completions",
    body: { messages },
    copilotEvent: chatEvent,
    lastEvent: "data: [DONE]",
  },
  {
    path: "/v1/responses",
    body: { input: "Hello" },
    copilotEvent: toEvent({ type: "response.output_text.delta", delta: TEXT }),
    lastEvent: "data: [DONE]",
  },
];
type Endpoint = (typeof ENDPOINTS)[number];

beforeEach(async () => {
  await useTempHome();
});

function toEvent(body: unknown): string {
  return `data: ${JSON.stringify(body)}\n\n`;
}

/** Makes Copilot send a long answer as fast as the gateway reads it. */
function stubLongAnswer({ copilotEvent }: Endpoint, onStop = () => {}) {
  const encoder = new TextEncoder();
  const event = encoder.encode(copilotEvent);
  const copilot = { bytesRead: 0 };
  let sent = 0;
  stubCopilot({
    answer: () =>
      eventStream(
        new ReadableStream({
          pull(controller) {
            if (sent++ < EVENTS) {
              copilot.bytesRead += event.length;
              controller.enqueue(event);
            } else {
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
            }
          },
          cancel: onStop,
        }),
      ),
  });
  return copilot;
}

/** Asks for a stream over a plain socket, which reads nothing until it resumes. */
async function requestWithoutReading({
  path,
  body,
}: Endpoint): Promise<Socket> {
  const { port } = await startGateway();
  const socket = connect(port, "127.0.0.1");
  // Runs before the gateway stops, which waits for open responses to end.
  onTestFinished(() => void socket.destroy());
  socket.pause();
  await once(socket, "connect");
  const json = JSON.stringify({ model: "gpt-4o", stream: true, ...body });
  socket.write(
    `POST ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n` +
      `Content-Length: ${json.length}\r\n\r\n${json}`,
  );
  return socket;
}

async function untilReadingStops(copilot: {
  bytesRead: number;
}): Promise<void> {
  let before = -1;
  while (copilot.bytesRead === 0 || copilot.bytesRead !== before) {
    before = copilot.bytesRead;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

test.each(ENDPOINTS)(
  "$path waits for a client that stops reading, then sends the whole answer",
  { timeout: 15_000 },
  async (endpoint) => {
    const copilot = stubLongAnswer(endpoint);
    const client = await requestWithoutReading(endpoint);

    await untilReadingStops(copilot);
    expect(copilot.bytesRead).toBeLessThan(MOST_READ_AHEAD);

    let texts = 0;
    let end = "";
    client.setEncoding("utf8");
    client.on("data", (data: string) => {
      const received = end + data;
      const parts = received.split(TEXT);
      texts += parts.length - 1;
      end = parts.at(-1)!;
    });
    client.resume();
    await vi.waitFor(() => expect(end).toContain(END_OF_RESPONSE), 10_000);
    expect(texts).toBe(EVENTS);
    expect(end).toContain(endpoint.lastEvent);
  },
);

test.each(ENDPOINTS)(
  "$path stops the request to Copilot when a client that stopped reading leaves",
  async (endpoint) => {
    const stopped = vi.fn();
    const copilot = stubLongAnswer(endpoint, stopped);
    const client = await requestWithoutReading(endpoint);
    await untilReadingStops(copilot);
    expect(stopped).not.toHaveBeenCalled();

    client.destroy();
    await vi.waitFor(() => expect(stopped).toHaveBeenCalled());
  },
);
