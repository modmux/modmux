/** What clients get when Copilot refuses a request, and how often it is asked. */
import { beforeEach, describe, expect, test } from "vitest";
import { type FakeCopilot, stubCopilot } from "../support/copilot.ts";
import { type Gateway, startGateway } from "../support/gateway.ts";
import { useTempHome } from "../support/temp-dir.ts";

const messages = [{ role: "user", content: "ping" }];
const MESSAGES = { path: "/v1/messages", body: { messages, max_tokens: 10 } };
const CHAT = { path: "/v1/chat/completions", body: { messages } };
const RESPONSES = { path: "/v1/responses", body: { input: "ping" } };
const ENDPOINTS = [MESSAGES, CHAT, RESPONSES];

type Endpoint = (typeof ENDPOINTS)[number];

const MODEL = "claude-sonnet-4-6";
const MODELS: FakeCopilot["models"] = [MODEL, "claude-sonnet-4-5"].map(
  (id) => ({ id, supported_endpoints: ["/chat/completions", "/responses"] }),
);

/** Copilot gives this answer to every message. Returns the models it was asked for. */
function refuseWith(makeAnswer: () => Response): string[] {
  const askedFor: string[] = [];
  stubCopilot({
    models: MODELS,
    answer: async (request) => {
      askedFor.push((await request.json()).model);
      return makeAnswer();
    },
  });
  return askedFor;
}

async function ask(
  { path, body }: Endpoint,
  stream = false,
  gateway?: Gateway,
) {
  const { port } = gateway ?? (await startGateway());
  return await fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, model: MODEL, stream }),
  });
}

beforeEach(async () => {
  await useTempHome();
});

const withAndWithoutStream = (endpoints: Endpoint[]) =>
  endpoints.flatMap((endpoint) => [
    { ...endpoint, stream: false },
    { ...endpoint, stream: true },
  ]);

describe.each(withAndWithoutStream([RESPONSES]))(
  "$path, stream: $stream",
  ({ stream, ...endpoint }) => {
    test.each([
      [400, "invalid_request_error"],
      [401, "authentication_error"],
      [403, "permission_error"],
      [404, null],
      [413, null],
      [422, "invalid_request_error"],
      [429, "rate_limit_error"],
      [500, "api_error"],
      [503, null],
    ])("passes on Copilot's status %i and text", async (status, type) => {
      refuseWith(() => new Response("Not like this", { status }));
      const response = await ask(endpoint, stream);
      expect(response.status).toBe(status);
      expect(response.headers.get("Content-Type")).toBe("application/json");
      const { error } = await response.json();
      expect(error.message).toBe("Not like this");
      if (type) expect(error.type).toBe(type);
    });

    test("takes the message from a JSON error", async () => {
      const error = { message: "Not like this", code: "some_code" };
      refuseWith(() => Response.json({ error }, { status: 400 }));
      const response = await ask(endpoint, stream);
      expect((await response.json()).error.message).toBe(error.message);
    });

    test("lets the client wait as long as Copilot asks", async () => {
      const headers = { "Retry-After": "7" };
      const askedFor = refuseWith(
        () => new Response("Slow down", { status: 429, headers }),
      );
      const response = await ask(endpoint, stream);
      expect(response.status).toBe(429);
      expect(response.headers.get("Retry-After")).toBe("7");
      expect(askedFor).toHaveLength(1);
    });

    test("tells clients to repeat a 503, but not a 401", async () => {
      let status = 401;
      refuseWith(() => new Response("No", { status }));
      const unauthorized = await ask(endpoint, stream);
      expect(unauthorized.headers.get("X-Should-Retry")).toBe("false");
      status = 503;
      const unavailable = await ask(endpoint, stream);
      expect(unavailable.headers.has("X-Should-Retry")).toBe(false);
    });

    test.each([
      { status: 401, reason: "GitHub did not accept" },
      { status: 403, reason: "cannot use Copilot" },
    ])(
      "tells clients not to repeat a request if GitHub answers the sign-in with $status",
      async ({ status, reason }) => {
        stubCopilot({
          models: MODELS,
          beforeSetup: ({ url }) =>
            url.endsWith("/token") ? new Response("", { status }) : undefined,
        });
        const response = await ask(endpoint, stream);
        expect(response.status).toBe(503);
        expect(response.headers.get("X-Should-Retry")).toBe("false");
        expect((await response.json()).error.message).toContain(reason);
      },
    );

    test("counts a refusal as an error", async () => {
      refuseWith(() => new Response("No", { status: 400 }));
      const gateway = await startGateway();
      const before = (await gateway.usage()).totals.errors;
      await (await ask(endpoint, stream, gateway)).text();
      expect((await gateway.usage()).totals.errors).toBe(before + 1);
    });
  },
);

describe.each(withAndWithoutStream(ENDPOINTS))(
  "$path, stream: $stream",
  ({ stream, ...endpoint }) => {
    test.each([
      { status: 400, requests: 1 },
      // The second has a new token.
      { status: 401, requests: 2 },
      { status: 403, requests: 1 },
      { status: 429, requests: 3 },
      { status: 500, requests: 1 },
      { status: 503, requests: 1 },
    ])(
      "asks Copilot $requests times if it answers $status",
      async ({ status, requests }) => {
        const askedFor = refuseWith(() => new Response("No", { status }));
        await (await ask(endpoint, stream)).text();
        expect(askedFor).toEqual(Array(requests).fill(MODEL));
      },
    );
  },
);

test.each(["3600", "Wed, 21 Oct 2099 07:28:00 GMT"])(
  "/v1/responses leaves out a Retry-After of %s, which Codex would obey",
  async (retryAfter) => {
    const headers = { "Retry-After": retryAfter, "X-Request-Id": "made-up" };
    refuseWith(() => new Response("Slow down", { status: 429, headers }));
    const response = await ask(RESPONSES);
    expect(response.headers.has("Retry-After")).toBe(false);
    expect(response.headers.get("X-Request-Id")).toBe("made-up");
  },
);
