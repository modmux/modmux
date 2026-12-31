/** What clients and Copilot get while Copilot does not give its list of models. */
import { beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { eventStream, stubCopilot } from "../support/copilot.ts";
import { type Gateway, startGateway } from "../support/gateway.ts";
import { useTempHome } from "../support/temp-dir.ts";
import { testedProgram } from "../support/tested-program.ts";
import { shortenTimeouts } from "../support/time-limits.ts";

const MODELS = [
  { id: "gpt-4.1" },
  { id: "gpt-4o" },
  { id: "claude-sonnet-4.5" },
  { id: "claude-sonnet-4.6" },
].map((model) => ({
  ...model,
  supported_endpoints: ["/chat/completions", "/responses"],
}));

const MESSAGES = { messages: [{ role: "user", content: "ping" }] };
const REQUESTS = [
  { path: "/v1/messages", body: { ...MESSAGES, max_tokens: 10 } },
  { path: "/v1/chat/completions", body: MESSAGES },
  { path: "/v1/responses", body: { input: "ping" } },
].flatMap(({ path, body }) =>
  [false, true].map((stream) => ({ path, stream, body: { ...body, stream } })),
);

let gateway: Gateway;
/** The models that Copilot was asked to use, in order. */
let usedModels: string[];
let listRequests: number;
let failures: number;

const serverError = (): Response | Promise<Response> =>
  new Response(null, { status: 500 });

/** Fails the first `count` requests for the list. */
function failModelList(count: number, failure = serverError): void {
  failures = count;
  usedModels = [];
  listRequests = 0;
  stubCopilot({
    models: MODELS,
    beforeSetup: ({ url }) => {
      if (!url.endsWith("/models")) return;
      listRequests++;
      if (listRequests <= failures) return failure();
    },
    answer: async (request) => {
      const { model, stream } = await request.json();
      usedModels.push(model);
      if (stream) return eventStream("data: [DONE]\n\n");
      return Response.json({
        choices: [{ message: { content: "pong" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
        output: [],
      });
    },
  });
}

async function ask(
  { path, body }: (typeof REQUESTS)[number],
  model: string,
): Promise<Response> {
  const answer = await fetch(`http://127.0.0.1:${gateway.port}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, model }),
  });
  await answer.clone().text();
  return answer;
}

beforeEach(async () => {
  await useTempHome();
});

describe.each(REQUESTS)("$path, stream: $stream", (request) => {
  test("one failed list does not change the model", async () => {
    failModelList(1);
    gateway = await startGateway();
    await ask(request, "gpt-4o");
    await ask(request, "gpt-4o");
    expect(usedModels).toEqual(["gpt-4o", "gpt-4o"]);
  });

  test("a longer outage does not change the model", async () => {
    failModelList(Infinity);
    gateway = await startGateway();
    await ask(request, "gpt-4o");
    await ask(request, "claude-sonnet-4-5-20250929");
    expect(usedModels).toEqual(["gpt-4o", "claude-sonnet-4.5"]);
  });

  test("strict lets Copilot decide during an outage", async () => {
    vi.stubEnv("MODMUX_MODEL_MAPPING_POLICY", "strict");
    failModelList(Infinity);
    gateway = await startGateway();
    expect((await ask(request, "gpt-4o")).status).toBe(200);
    expect(usedModels).toEqual(["gpt-4o"]);
  });

  test("an outage does not add a request to every message", async () => {
    failModelList(Infinity);
    gateway = await startGateway();
    await Promise.all([ask(request, "gpt-4o"), ask(request, "gpt-4o")]);
    await ask(request, "gpt-4o");
    expect(listRequests).toBe(1);
  });
});

describe.each([
  ["an HTTP error", serverError],
  ["an empty list", () => Response.json({ data: [] })],
  ["an answer without a list", () => Response.json({})],
  ["a page that is not JSON", () => new Response("<html>")],
])("after %s", (_, failure) => {
  test("the model stays the same", async () => {
    failModelList(Infinity, failure);
    gateway = await startGateway();
    for (const request of REQUESTS) await ask(request, "gpt-4o");
    expect(new Set(usedModels)).toEqual(new Set(["gpt-4o"]));
  });
});

test.skipIf(testedProgram)("a list that never comes is given up", async () => {
  shortenTimeouts();
  failModelList(Infinity, () => new Promise<Response>(() => {}));
  gateway = await startGateway();
  await ask(REQUESTS[0], "gpt-4o");
  expect(usedModels).toEqual(["gpt-4o"]);
});

// These need to change the clock of the gateway.
describe.skipIf(testedProgram)("later", () => {
  const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);
  const listedModels = async () => {
    const answer = await fetch(`http://127.0.0.1:${gateway.port}/v1/models`);
    const { data } = await answer.json();
    return data.map(({ id }: { id: string }) => id);
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => void vi.useRealTimers());
  });

  test.each(REQUESTS)(
    "$path, stream: $stream, uses the list once it is back",
    async (request) => {
      failModelList(1);
      gateway = await startGateway();
      await ask(request, "gpt-4o-2099-01-01");
      pass(11_000);
      await ask(request, "gpt-4o-2099-01-01");
      expect(listRequests).toBe(2);
      expect(usedModels[0]).toBe("gpt-4o-2099-01-01");
      expect(usedModels[1]).toBe("gpt-4o");
    },
  );

  test("an outage keeps the last good list", async () => {
    vi.stubEnv("MODMUX_MODEL_MAPPING_POLICY", "strict");
    failModelList(0);
    gateway = await startGateway();
    const models = MODELS.map(({ id }) => id);
    expect(await listedModels()).toEqual(models);
    await ask(REQUESTS[4], "gpt-4o");

    pass(61_000);
    failures = Infinity;
    listRequests = 0;
    expect(await listedModels()).toEqual(models);
    expect((await ask(REQUESTS[4], "gpt-4o")).status).toBe(200);
    expect((await ask(REQUESTS[4], "gpt-99")).status).toBe(400);
    expect(listRequests).toBe(1);
  });

  test.each([
    ["/v1/messages", () => ask(REQUESTS[0], "gpt-4o")],
    ["/v1/models", listedModels],
    ["/v1/responses", () => ask(REQUESTS[4], "gpt-4o")],
  ])("every endpoint uses the list that %s got", async (_, getList) => {
    vi.stubEnv("MODMUX_MODEL_MAPPING_POLICY", "strict");
    failModelList(0);
    gateway = await startGateway();
    await getList();
    pass(61_000);
    failures = Infinity;
    usedModels = [];

    expect((await ask(REQUESTS[2], "gpt-99")).status).toBe(400);
    expect((await ask(REQUESTS[4], "gpt-99")).status).toBe(400);
    expect(usedModels).toEqual([]);
    expect(await listedModels()).toEqual(MODELS.map(({ id }) => id));
  });
});

test.skipIf(testedProgram)(
  "a token request that stalls fails one message, but not the next",
  async () => {
    shortenTimeouts();
    let tokenRequests = 0;
    stubCopilot({
      models: MODELS,
      beforeSetup: ({ url }) => {
        if (url.endsWith("/token") && ++tokenRequests === 1) {
          return new Promise<Response>(() => {});
        }
      },
      answer: () =>
        Response.json({
          choices: [{ message: { content: "pong" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
    });
    gateway = await startGateway();
    const stalled = await ask(REQUESTS[0], "gpt-4o");
    expect(stalled.status).toBe(503);
    expect(await stalled.text()).toContain("GitHub did not answer in time");
    const next = await ask(REQUESTS[0], "gpt-4o");
    expect(await next.text()).toContain("pong");
    expect(tokenRequests).toBe(2);
  },
);
