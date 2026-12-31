/**
 * Contract tests for clients that disconnect before a response ends. The
 * gateway should then stop the request to Copilot, which otherwise keeps
 * generating an answer that nobody reads.
 */

import { beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { eventStream, stubCopilot } from "../support/copilot.ts";
import { type Gateway, startGateway } from "../support/gateway.ts";
import { useTempHome } from "../support/temp-dir.ts";
import { testedProgram } from "../support/tested-program.ts";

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

/** Allows for starting a program on a busy computer. */
const CALL_TIMEOUT_MS = 4000;

async function untilCalled(callback: () => void): Promise<void> {
  await vi.waitFor(() => expect(callback).toHaveBeenCalled(), CALL_TIMEOUT_MS);
}

beforeEach(async () => {
  await useTempHome();
});

const ENDPOINTS = [MESSAGES, CHAT_COMPLETIONS, RESPONSES];
const WITH_AND_WITHOUT_STREAM = [true, false].flatMap((stream) =>
  ENDPOINTS.map((endpoint) => ({ ...endpoint, stream })),
);

/** Asks for an answer, by default from a new gateway. Aborting `client` disconnects. */
async function requestAnswer(
  { path, body }: Endpoint,
  client: AbortController,
  { stream, gateway }: { stream: boolean; gateway?: Gateway },
): Promise<Response> {
  const { port } = gateway ?? (await startGateway());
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
  await untilCalled(stopped);
}

async function stopsWhenClientLeavesBeforeAnswer(
  endpoint: Endpoint & { stream: boolean; gateway?: Gateway },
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
  await untilCalled(asked);

  client.abort();
  await untilCalled(stopped);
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

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = () => wait(50);

/**
 * Waits until the gateway notices that a client left, which calls `noticed`. A
 * tested program cannot tell, so there it waits long enough for that.
 */
async function untilNoticed(noticed: () => void): Promise<void> {
  if (testedProgram) await wait(250);
  else await untilCalled(noticed);
}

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
    const gateway = await startGateway({ onDisconnect: noticed });
    requestAnswer(endpoint, first, { stream: false, gateway }).catch(() => {});
    await vi.waitFor(
      () => expect(sharedRequests).toHaveLength(1),
      CALL_TIMEOUT_MS,
    );

    first.abort();
    await untilNoticed(noticed);
    expect(sharedRequests[0].signal.aborted).toBe(false);
    sharedAnswer.resume();
    await settle();
    expect(answered).not.toHaveBeenCalled();

    const second = await requestAnswer(endpoint, new AbortController(), {
      stream: false,
      gateway,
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
      await untilCalled(asked);

      client.abort();
      // On a slow computer, a retry can start before the gateway notices.
      await untilNoticed(stopped);
      asked.mockClear();
      await wait(longestRetryDelay);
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
      await untilCalled(asked);
      await settle();

      client.abort();
      await untilCalled(stopped);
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
    const gateway = await startGateway();
    const callsOf = (usage: Awaited<ReturnType<Gateway["usage"]>>) =>
      usage.endpoints[endpoint.path]?.calls ?? 0;
    const before = await gateway.usage();

    await stopsWhenClientLeavesBeforeAnswer({ ...endpoint, gateway });

    await vi.waitFor(async () =>
      expect(callsOf(await gateway.usage())).toBe(callsOf(before) + 1),
    );
    expect((await gateway.usage()).totals.errors).toBe(before.totals.errors);
    expect(consoleError).not.toHaveBeenCalled();
    expect(await gateway.problems()).toBe("");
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
  const gateway = await startGateway();
  requestAnswer(RESPONSES, client, { stream: true, gateway }).catch(() => {});
  await untilCalled(reading);
  await settle();

  client.abort();
  await untilCalled(stopped);
  await settle();
  expect(await gateway.problems()).toBe("");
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
