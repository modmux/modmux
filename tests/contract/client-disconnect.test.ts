/**
 * Contract tests for clients that disconnect before a response ends. The
 * gateway should then stop the request to Copilot, which otherwise keeps
 * generating an answer that nobody reads.
 */

import { getUsageMetricsSnapshot } from "@modmux/gateway";
import { exists, readTextFile } from "@modmux/platform";
import { beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { getLogPath } from "../../gateway/src/log.ts";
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

const ENDPOINTS = [MESSAGES, CHAT_COMPLETIONS, RESPONSES];
const WITH_AND_WITHOUT_STREAM = [true, false].flatMap((stream) =>
  ENDPOINTS.map((endpoint) => ({ ...endpoint, stream })),
);

/** Asks a new gateway for an answer. Aborting `client` disconnects. */
async function requestAnswer(
  { path, body }: Endpoint,
  client: AbortController,
  { stream, onDisconnect }: { stream: boolean; onDisconnect?: () => void },
): Promise<Response> {
  const { port } = await startGateway({ onDisconnect });
  // Runs before the gateway stops, which waits for open responses to end.
  onTestFinished(() => client.abort());
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gpt-4o", stream, ...body }),
    signal: client.signal,
  });
}

/** Makes Copilot send one event and then leave the stream open. */
function stubOpenStream({ copilotEvent }: Endpoint, onStop: () => void): void {
  stubCopilot({
    answer: () =>
      eventStream(
        new ReadableStream({
          start: (controller) =>
            controller.enqueue(new TextEncoder().encode(copilotEvent)),
          // Under Deno, aborting the signal may not stop an open stream.
          cancel: onStop,
        }),
      ),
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
  await readUntilText(
    await requestAnswer(endpoint, client, { stream: true }),
    "Hi",
  );
  expect(stopped).not.toHaveBeenCalled();

  client.abort();
  await vi.waitFor(() => expect(stopped).toHaveBeenCalled());
}

async function stopsWhenClientLeavesBeforeAnswer(
  endpoint: Endpoint & { stream: boolean },
) {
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
  requestAnswer(endpoint, client, endpoint).catch(() => {});
  await vi.waitFor(() => expect(asked).toHaveBeenCalled());

  client.abort();
  await vi.waitFor(() => expect(stopped).toHaveBeenCalled());
}

test.each(ENDPOINTS)(
  "$path sends each event while the stream is open",
  async (endpoint) => {
    const stopped = vi.fn();
    stubOpenStream(endpoint, stopped);
    const client = new AbortController();
    await readUntilText(
      await requestAnswer(endpoint, client, { stream: true }),
      "Hi",
    );
    expect(stopped).not.toHaveBeenCalled();
  },
);

describe("stops the request to Copilot when the client disconnects", () => {
  test.each(ENDPOINTS)("$path mid-stream", stopsWhenClientLeavesMidStream);

  test.each(WITH_AND_WITHOUT_STREAM)(
    "$path before Copilot answers, stream: $stream",
    stopsWhenClientLeavesBeforeAnswer,
  );
});

const CHAT_ANSWER = {
  choices: [{ message: { content: "Hi" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
};

function pause(): { promise: Promise<void>; resume: () => void } {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { promise, resume: resolve };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

describe("keeps work that clients share", () => {
  test.each(
    ENDPOINTS.flatMap((endpoint) =>
      ["/copilot_internal/v2/token", "/models"].map((shared) => ({
        ...endpoint,
        shared,
      })),
    ),
  )("$path during a request to $shared", async (endpoint) => {
    const sharedAnswer = pause();
    const sharedRequests: Request[] = [];
    const answered = vi.fn();
    stubCopilot({
      beforeSetup: async (request) => {
        if (new URL(request.url).pathname !== endpoint.shared) return;
        sharedRequests.push(request);
        await sharedAnswer.promise;
      },
      answer: () => {
        answered();
        return Response.json(CHAT_ANSWER);
      },
    });
    const first = new AbortController();
    const noticed = vi.fn();
    requestAnswer(endpoint, first, {
      stream: false,
      onDisconnect: noticed,
    }).catch(() => {});
    await vi.waitFor(() => expect(sharedRequests).toHaveLength(1));

    first.abort();
    await vi.waitFor(() => expect(noticed).toHaveBeenCalled());
    expect(sharedRequests[0].signal.aborted).toBe(false);
    sharedAnswer.resume();
    await settle();
    expect(answered).not.toHaveBeenCalled();

    const second = await requestAnswer(endpoint, new AbortController(), {
      stream: false,
    });
    expect(second.status).toBe(200);
    expect(await second.text()).toContain("Hi");
    expect(answered).toHaveBeenCalledOnce();
    const tokenRequests = sharedRequests.filter(({ url }) =>
      url.endsWith("/token"),
    );
    expect(tokenRequests.length).toBeLessThanOrEqual(1);
  });
});

describe("stops asking Copilot when the client disconnects", () => {
  const longestRetryDelay = 500;

  test.each(WITH_AND_WITHOUT_STREAM)(
    "$path while waiting to retry, stream: $stream",
    async (endpoint) => {
      const asked = vi.fn();
      const stopped = vi.fn();
      stubCopilot({
        answer: ({ signal }) => {
          asked();
          signal.addEventListener("abort", stopped);
          return new Response("Slow down", { status: 429 });
        },
      });
      const client = new AbortController();
      requestAnswer(endpoint, client, endpoint).catch(() => {});
      await vi.waitFor(() => expect(asked).toHaveBeenCalled());

      client.abort();
      // On a slow computer, a retry can start before the gateway notices.
      await vi.waitFor(() => expect(stopped).toHaveBeenCalled());
      asked.mockClear();
      await new Promise((resolve) => setTimeout(resolve, longestRetryDelay));
      expect(asked).not.toHaveBeenCalled();
    },
  );

  test.each(WITH_AND_WITHOUT_STREAM)(
    "$path while reading an error that allows another model, stream: $stream",
    async (endpoint) => {
      const asked = vi.fn();
      const stopped = vi.fn();
      stubCopilot({
        answer: ({ signal }) => {
          asked();
          return new Response(
            new ReadableStream({
              start: (controller) =>
                signal.addEventListener("abort", () => {
                  stopped();
                  controller.error(signal.reason);
                }),
            }),
            { status: 503 },
          );
        },
      });
      const client = new AbortController();
      requestAnswer(endpoint, client, endpoint).catch(() => {});
      await vi.waitFor(() => expect(asked).toHaveBeenCalled());
      await settle();

      client.abort();
      await vi.waitFor(() => expect(stopped).toHaveBeenCalled());
      await settle();
      expect(asked).toHaveBeenCalledOnce();
    },
  );
});

test.each(WITH_AND_WITHOUT_STREAM)(
  "$path reports no error when the client disconnects, stream: $stream",
  async (endpoint) => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const before = getUsageMetricsSnapshot().totals;

    await stopsWhenClientLeavesBeforeAnswer(endpoint);

    await vi.waitFor(() =>
      expect(getUsageMetricsSnapshot().totals.requests).toBe(
        before.requests + 1,
      ),
    );
    expect(getUsageMetricsSnapshot().totals.errors).toBe(before.errors);
    expect(consoleError).not.toHaveBeenCalled();
    const logged = (await exists(getLogPath()))
      ? await readTextFile(getLogPath())
      : "";
    expect(logged).toBe("");
  },
);

test("/v1/responses logs nothing when the client leaves during an error answer", async () => {
  const reading = vi.fn();
  const stopped = vi.fn();
  stubCopilot({
    answer: ({ signal }) =>
      new Response(
        new ReadableStream({
          start(controller) {
            reading();
            signal.addEventListener("abort", () => {
              controller.error(signal.reason);
              stopped();
            });
          },
        }),
        { status: 400 },
      ),
  });
  const client = new AbortController();
  requestAnswer(RESPONSES, client, { stream: true }).catch(() => {});
  await vi.waitFor(() => expect(reading).toHaveBeenCalled());
  await settle();

  client.abort();
  await vi.waitFor(() => expect(stopped).toHaveBeenCalled());
  await settle();
  expect(await exists(getLogPath())).toBe(false);
});

test.each(ENDPOINTS)(
  "$path keeps the request while the client waits for a slow answer",
  async (endpoint) => {
    let aborted: boolean | undefined;
    stubCopilot({
      answer: async ({ signal }) => {
        await settle();
        aborted = signal.aborted;
        return Response.json(CHAT_ANSWER);
      },
    });
    const response = await requestAnswer(endpoint, new AbortController(), {
      stream: false,
    });
    expect(await response.text()).toContain("Hi");
    expect(aborted).toBe(false);
  },
);
