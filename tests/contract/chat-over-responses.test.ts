/**
 * Contract tests for chats with a model that Copilot has only on /responses.
 * Clients use it on /v1/chat/completions and /v1/messages like any other.
 */
import { beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import {
  eventStream,
  type FakeCopilot,
  stubCopilot,
} from "../support/copilot.ts";
import { type Gateway, startGateway } from "../support/gateway.ts";
import { useTempHome } from "../support/temp-dir.ts";

// oxlint-disable-next-line typescript/no-explicit-any -- JSON of many shapes
type Json = Record<string, any>;

const MODEL = "gpt-6.2-sol";
const MODELS: FakeCopilot["models"] = [
  {
    id: MODEL,
    supported_endpoints: ["/responses", "ws:/responses"],
    model_picker_category: "powerful",
  },
  {
    id: "gpt-6.1-sol",
    supported_endpoints: ["/responses", "ws:/responses"],
    model_picker_category: "powerful",
  },
  { id: "gpt-4.1" },
];

const CHAT = "/v1/chat/completions";
const MESSAGES = "/v1/messages";
const RESPONSES_URL = "https://api.githubcopilot.com/v1/responses";
const USER = { role: "user", content: "Hello" };

const message = (...content: Json[]) => ({
  type: "message",
  role: "assistant",
  status: "completed",
  content,
});
const outputText = (text: string) => ({ type: "output_text", text });
const call = (id: string, name: string, args: string) => ({
  type: "function_call",
  id: `fc_${id}`,
  status: "completed",
  call_id: id,
  name,
  arguments: args,
});
const REASONING = { type: "reasoning", id: "rs_1", summary: [] };
const USAGE = { input_tokens: 12, output_tokens: 34, total_tokens: 46 };

function answer(output: Json[], other: Json = {}): Json {
  return { status: "completed", output, usage: USAGE, ...other };
}

const sse = (...events: Json[]) =>
  events
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");

/** The events with which Copilot streams an answer, in small parts. */
function eventsOf(response: Json): Json[] {
  const events: Json[] = [
    { type: "response.created", response: { status: "in_progress" } },
  ];
  // Copilot can change an item's ID on every event.
  let ids = 0;
  const item_id = () => `item_${ids++}`;
  response.output.forEach((item: Json, output_index: number) => {
    const start: Json = { ...item, id: item_id(), status: "in_progress" };
    if (item.type === "function_call") start.arguments = "";
    if (item.type === "message") start.content = [];
    events.push({
      type: "response.output_item.added",
      output_index,
      item: start,
    });
    (item.type === "message" ? item.content : []).forEach(
      (part: Json, content_index: number) => {
        const at = { output_index, content_index };
        const isText = part.type === "output_text";
        const type = isText ? "response.output_text" : "response.refusal";
        const text: string = isText ? part.text : part.refusal;
        for (const delta of [text.slice(0, 2), text.slice(2)]) {
          const id = item_id();
          events.push({ type: `${type}.delta`, item_id: id, ...at, delta });
        }
        const whole = isText ? { text } : { refusal: text };
        events.push({
          type: `${type}.done`,
          item_id: item_id(),
          ...at,
          ...whole,
        });
      },
    );
    if (item.type === "function_call") {
      const type = "response.function_call_arguments";
      const args: string = item.arguments;
      for (const delta of [args.slice(0, 3), args.slice(3)]) {
        const id = item_id();
        events.push({
          type: `${type}.delta`,
          item_id: id,
          output_index,
          delta,
        });
      }
      events.push({
        type: `${type}.done`,
        item_id: item_id(),
        output_index,
        arguments: args,
      });
    }
    events.push({
      type: "response.output_item.done",
      output_index,
      item: { ...item, id: item_id() },
    });
  });
  events.push({ type: `response.${response.status}`, response });
  return events;
}

let requests: { url: string; body: Json; headers: Headers }[];

/** Copilot sends `response`, as a stream if it is asked for one. */
function copilotSends(response: Json | (() => Response)): void {
  requests = [];
  stubCopilot({
    models: MODELS,
    answer: async (request) => {
      const { url, headers } = request;
      const body = await request.json();
      requests.push({ url, body, headers });
      if (typeof response === "function") return response();
      return body.stream
        ? eventStream(sse(...eventsOf(response)))
        : Response.json(response);
    },
  });
}

async function post(
  path: string,
  body: Json,
  { gateway, signal }: { gateway?: Gateway; signal?: AbortSignal } = {},
): Promise<Response> {
  const { port } = gateway ?? (await startGateway());
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: MODEL,
      messages: [USER],
      ...(path === MESSAGES && { max_tokens: 100 }),
      ...body,
    }),
    signal,
  });
}

async function requestToCopilot(path: string, body: Json): Promise<Json> {
  copilotSends(answer([message(outputText("ok"))]));
  const response = await post(path, body);
  expect(response.status).toBe(200);
  await response.text();
  expect(requests).toHaveLength(1);
  expect(requests[0].url).toBe(RESPONSES_URL);
  return requests[0].body;
}

const dataLines = (text: string): Json[] =>
  text
    .split("\n")
    .filter((line) => line.startsWith("data: {"))
    .map((line) => JSON.parse(line.slice("data: ".length)));

interface Result {
  text: string | null;
  tools: { id: string; name: string; input: string }[];
  reason: string;
  usage: number[];
}

/** What a client understands from an answer, whatever its form. */
async function readResult(
  path: string,
  stream: boolean,
  response: Response,
): Promise<Result> {
  expect(response.status).toBe(200);
  if (path === CHAT && !stream) {
    const { choices, usage, model } = await response.json();
    expect(model).toBe(MODEL);
    const [{ message, finish_reason }] = choices;
    return {
      text: message.content,
      tools: (message.tool_calls ?? []).map((tool: Json) => ({
        id: tool.id,
        name: tool.function.name,
        input: tool.function.arguments,
      })),
      reason: finish_reason,
      usage: [usage.prompt_tokens, usage.completion_tokens],
    };
  }
  if (path === MESSAGES && !stream) {
    const { content, usage, stop_reason, model } = await response.json();
    expect(model).toBe(MODEL);
    const texts = content.filter(({ type }: Json) => type === "text");
    return {
      text: texts.map(({ text }: Json) => text).join("") || null,
      tools: content
        .filter(({ type }: Json) => type === "tool_use")
        .map(({ id, name, input }: Json) => ({
          id,
          name,
          input: JSON.stringify(input),
        })),
      reason: stop_reason,
      usage: [usage.input_tokens, usage.output_tokens],
    };
  }

  const received = await response.text();
  const result: Result = { text: null, tools: [], reason: "", usage: [] };
  const addText = (text?: string) => {
    if (text) result.text = (result.text ?? "") + text;
  };
  if (path === CHAT) {
    expect(received.endsWith("data: [DONE]\n\n")).toBe(true);
    for (const { choices, usage } of dataLines(received)) {
      if (usage) result.usage = [usage.prompt_tokens, usage.completion_tokens];
      const [choice] = choices;
      if (!choice) continue;
      addText(choice.delta.content);
      result.reason = choice.finish_reason ?? result.reason;
      for (const tool of choice.delta.tool_calls ?? []) {
        const { name, arguments: input } = tool.function;
        if (tool.id) result.tools[tool.index] = { id: tool.id, name, input };
        else result.tools[tool.index].input += input;
      }
    }
    return result;
  }

  const open = new Map<number, Json>();
  const events = dataLines(received);
  expect(events[0].type).toBe("message_start");
  expect(events.at(-1)?.type).toBe("message_stop");
  for (const event of events) {
    if (event.type === "content_block_start") {
      expect(open.size).toBe(0);
      const block = event.content_block;
      open.set(event.index, block);
      if (block.type === "tool_use") {
        result.tools.push({ id: block.id, name: block.name, input: "" });
      }
    } else if (event.type === "content_block_delta") {
      expect(open.has(event.index)).toBe(true);
      addText(event.delta.text);
      if (event.delta.partial_json) {
        result.tools.at(-1)!.input += event.delta.partial_json;
      }
    } else if (event.type === "content_block_stop") {
      expect(open.delete(event.index)).toBe(true);
    } else if (event.type === "message_delta") {
      expect(open.size).toBe(0);
      result.reason = event.delta.stop_reason;
      result.usage = [event.usage.input_tokens, event.usage.output_tokens];
    }
  }
  return result;
}

beforeEach(async () => {
  await useTempHome();
});

const FORMS = [CHAT, MESSAGES].flatMap((path) =>
  [false, true].map((stream) => ({ path, stream })),
);
const REASONS: Record<string, Record<string, string>> = {
  [CHAT]: {
    end: "stop",
    tool: "tool_calls",
    length: "length",
    filter: "content_filter",
  },
  [MESSAGES]: {
    end: "end_turn",
    tool: "tool_use",
    length: "max_tokens",
    filter: "refusal",
  },
};

describe.each(FORMS)("$path answers with stream: $stream", (form) => {
  const { path, stream } = form;
  const reasons = REASONS[path];
  async function resultOf(response: Json): Promise<Result> {
    copilotSends(response);
    const options = { stream, stream_options: { include_usage: true } };
    return readResult(path, stream, await post(path, options));
  }

  test("text and usage, without the reasoning", async () => {
    const output = [REASONING, message(outputText("Hello there"))];
    expect(await resultOf(answer(output))).toEqual({
      text: "Hello there",
      tools: [],
      reason: reasons.end,
      usage: [12, 34],
    });
    expect(requests[0].body.stream).toBe(stream);
  });

  test("text and several tool calls", async () => {
    const output = [
      REASONING,
      message(outputText("Looking")),
      call("call_1", "read", '{"path":"a"}'),
      call("call_2", "read", '{"path":"b"}'),
    ];
    expect(await resultOf(answer(output))).toMatchObject({
      text: "Looking",
      tools: [
        { id: "call_1", name: "read", input: '{"path":"a"}' },
        { id: "call_2", name: "read", input: '{"path":"b"}' },
      ],
      reason: reasons.tool,
    });
  });

  test("a refusal as text", async () => {
    const output = [message({ type: "refusal", refusal: "I can't help" })];
    expect(await resultOf(answer(output))).toMatchObject({
      text: "I can't help",
      reason: reasons.end,
    });
  });

  test.each([
    ["max_output_tokens", "length"],
    ["content_filter", "filter"],
  ])("an answer cut off by %s", async (reason, expected) => {
    const cutOff = answer([message(outputText("Half"))], {
      status: "incomplete",
      incomplete_details: { reason },
    });
    expect(await resultOf(cutOff)).toMatchObject({
      text: "Half",
      reason: reasons[expected],
    });
  });

  test("a limit that the reasoning used up", async () => {
    const cutOff = answer([REASONING], {
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
    });
    expect(await resultOf(cutOff)).toMatchObject({
      text: null,
      reason: reasons.length,
    });
  });
});

describe.each([CHAT, MESSAGES])("%s reports errors", (path) => {
  test.each([
    [400, "invalid_request_error"],
    [403, "permission_error"],
    [503, null],
  ])("with Copilot's status %i", async (status, type) => {
    const error = { message: "Not like this", code: "some_code" };
    copilotSends(() => Response.json({ error }, { status }));
    const response = await post(path, {});
    expect(response.status).toBe(status);
    const body = await response.json();
    expect(body.error.message).toBe("Not like this");
    if (type) expect(body.error.type).toBe(type);
    if (path === CHAT) expect(body.error.code).toBe("some_code");
  });

  test("with status 429 after the last retry", async () => {
    copilotSends(() => new Response("Slow down", { status: 429 }));
    const response = await post(path, {});
    expect(response.status).toBe(429);
    expect((await response.json()).error.type).toBe("rate_limit_error");
  });

  test.each([
    ["image_too_large", 400],
    ["bio_policy", 400],
    ["context_length_exceeded", 400],
    ["rate_limit_exceeded", 429],
    ["vector_store_timeout", 502],
  ])("of an answer that failed with %s as %i", async (code, status) => {
    const error = { code, message: "Broken" };
    copilotSends({ status: "failed", output: [], error });
    expect((await post(path, {})).status).toBe(status);
  });

  test("with the text of an error that is not JSON", async () => {
    copilotSends(() => new Response("Bad thing", { status: 400 }));
    const body = await (await post(path, {})).json();
    expect(body.error.message).toBe("Bad thing");
  });

  test("of a failed answer", async () => {
    const error = { code: "server_error", message: "Broken" };
    copilotSends({ status: "failed", output: [], error });
    const response = await post(path, {});
    expect(response.status).toBe(502);
    expect((await response.json()).error.message).toBe("Broken");
  });

  const started = eventsOf(answer([message(outputText("Hello"))])).slice(0, 4);
  test.each([
    ["an error event", { type: "error", code: "x", message: "Broken" }],
    ["a nested error", { type: "error", error: { message: "Broken" } }],
    [
      "a failed response",
      { type: "response.failed", response: { error: { message: "Broken" } } },
    ],
  ])("in the middle of a stream: %s", async (_, event) => {
    copilotSends(() => eventStream(sse(...started, event)));
    const received = await (await post(path, { stream: true })).text();
    expect(received).toContain("llo");
    expect(dataLines(received).at(-1)?.error.message).toBe("Broken");
    expect(received).not.toMatch(/\[DONE\]|message_stop/);
  });

  test("of a stream that ends too early", async () => {
    copilotSends(() => eventStream(sse(...started)));
    const received = await (await post(path, { stream: true })).text();
    expect(received).toContain("llo");
    expect(dataLines(received).at(-1)?.error.message).toContain("ended before");
    expect(received).not.toMatch(/\[DONE\]|message_stop/);
  });

  test("before a stream starts", async () => {
    copilotSends(() => new Response("Bad thing", { status: 400 }));
    const response = await post(path, { stream: true });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { type: "invalid_request_error", message: "Bad thing" },
    });
  });
});

test.each([CHAT, MESSAGES])(
  "%s passes on each event before Copilot sends the next",
  async (path) => {
    const { readable, writable } = new TextEncoderStream();
    copilotSends(() => eventStream(readable));
    const copilot = writable.getWriter();
    const client = new AbortController();
    const response = await post(
      path,
      { stream: true },
      { signal: client.signal },
    );
    onTestFinished(() => client.abort());
    const reader = response
      .body!.pipeThrough(new TextDecoderStream())
      .getReader();
    let received = "";
    for (const delta of ["One", "Two", "Three"]) {
      const at = { output_index: 0, content_index: 0 };
      void copilot.write(
        sse({ type: "response.output_text.delta", ...at, delta }),
      );
      while (!received.includes(delta)) {
        const { done, value } = await reader.read();
        if (done) throw new Error(`The stream ended without ${delta}`);
        received += value;
      }
    }
  },
);

test.each([CHAT, MESSAGES])(
  "%s stops Copilot when the client leaves mid-stream",
  async (path) => {
    const stopped = vi.fn();
    copilotSends(() =>
      eventStream(
        new ReadableStream({
          start(controller) {
            const event = {
              type: "response.output_text.delta",
              output_index: 0,
              content_index: 0,
              delta: "Hi",
            };
            controller.enqueue(new TextEncoder().encode(sse(event)));
          },
          cancel: stopped,
        }),
      ),
    );
    const gateway = await startGateway();
    const client = new AbortController();
    const { signal } = client;
    const response = await post(path, { stream: true }, { gateway, signal });
    await response.body!.getReader().read();
    expect(stopped).not.toHaveBeenCalled();
    client.abort();
    await vi.waitFor(() => expect(stopped).toHaveBeenCalled(), 4000);
    expect(await gateway.problems()).toBe("");
  },
);

const PARAMETERS = {
  type: "object",
  properties: { path: { type: "string" } },
};

describe("Copilot receives", () => {
  test("a conversation from /v1/chat/completions", async () => {
    const tool = (id: string, args: string) => ({
      id,
      type: "function",
      function: { name: "read", arguments: args },
    });
    const body = await requestToCopilot(CHAT, {
      messages: [
        { role: "system", content: "SYS" },
        { role: "developer", content: "DEV" },
        USER,
        {
          role: "assistant",
          content: "Looking",
          tool_calls: [tool("c1", '{"path":"a"}'), tool("c2", "{}")],
        },
        { role: "tool", tool_call_id: "c1", content: "A" },
        { role: "tool", tool_call_id: "c2", content: "B" },
        { role: "user", content: [{ type: "text", text: "Go on" }] },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "read",
            description: "Reads",
            parameters: PARAMETERS,
          },
        },
      ],
      tool_choice: { type: "function", function: { name: "read" } },
      max_completion_tokens: 500,
      reasoning_effort: "low",
      temperature: 0.5,
      top_p: 0.5,
      stop: ["x"],
    });
    expect(body).toEqual({
      model: MODEL,
      instructions: "SYS\nDEV",
      input: [
        { type: "message", role: "user", content: "Hello" },
        { type: "message", role: "assistant", content: "Looking" },
        {
          type: "function_call",
          call_id: "c1",
          name: "read",
          arguments: '{"path":"a"}',
        },
        { type: "function_call", call_id: "c2", name: "read", arguments: "{}" },
        { type: "function_call_output", call_id: "c1", output: "A" },
        { type: "function_call_output", call_id: "c2", output: "B" },
        { type: "message", role: "user", content: "Go on" },
      ],
      stream: false,
      store: false,
      max_output_tokens: 500,
      reasoning: { effort: "low" },
      tools: [
        {
          type: "function",
          name: "read",
          description: "Reads",
          parameters: PARAMETERS,
          strict: false,
        },
      ],
      tool_choice: { type: "function", name: "read" },
    });
  });

  test("a conversation from /v1/messages", async () => {
    const body = await requestToCopilot(MESSAGES, {
      system: "SYS",
      messages: [
        USER,
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Hm", signature: "s" },
            { type: "text", text: "Looking" },
            {
              type: "tool_use",
              id: "t1",
              name: "read",
              input: { path: "a" },
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "t1",
              content: [{ type: "text", text: "A" }],
            },
            { type: "text", text: "Go on" },
          ],
        },
      ],
      tools: [{ name: "read", input_schema: PARAMETERS }],
      tool_choice: { type: "any" },
    });
    expect(body).toEqual({
      model: MODEL,
      instructions: "SYS",
      input: [
        { type: "message", role: "user", content: "Hello" },
        { type: "message", role: "assistant", content: "Looking" },
        {
          type: "function_call",
          call_id: "t1",
          name: "read",
          arguments: '{"path":"a"}',
        },
        { type: "function_call_output", call_id: "t1", output: "A" },
        { type: "message", role: "user", content: "Go on" },
      ],
      stream: false,
      store: false,
      max_output_tokens: 100,
      tools: [
        {
          type: "function",
          name: "read",
          parameters: PARAMETERS,
          strict: false,
        },
      ],
      tool_choice: "required",
    });
  });

  test("images", async () => {
    const url = "data:image/png;base64,AAAA";
    const chat = await requestToCopilot(CHAT, {
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "What is this?" },
            { type: "image_url", image_url: { url } },
          ],
        },
      ],
    });
    const image = { type: "input_image", image_url: url, detail: "auto" };
    expect(chat.input).toEqual([
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "What is this?" }, image],
      },
    ]);
    expect(requests[0].headers.get("Copilot-Vision-Request")).toBe("true");

    const source = { type: "base64", media_type: "image/png", data: "AAAA" };
    const messages = await requestToCopilot(MESSAGES, {
      messages: [
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "t1",
              content: [{ type: "image", source }],
            },
          ],
        },
      ],
    });
    expect(messages.input).toEqual([
      { type: "function_call_output", call_id: "t1", output: [image] },
    ]);
  });

  test("only system messages as input", async () => {
    const messages = [{ role: "system", content: "Write a haiku" }];
    const body = await requestToCopilot(CHAT, { messages });
    expect(body.input).toEqual([
      { type: "message", role: "developer", content: "Write a haiku" },
    ]);
    expect(body).not.toHaveProperty("instructions");
  });

  test("system text that is a list of blocks", async () => {
    const system = [
      { type: "text", text: "A", cache_control: { type: "ephemeral" } },
      { type: "text", text: "B" },
    ];
    const body = await requestToCopilot(MESSAGES, { system });
    expect(body.instructions).toBe("A\nB");
  });

  test.each([
    [CHAT, {}, undefined],
    [CHAT, { max_tokens: 1 }, 16],
    [CHAT, { max_tokens: 300 }, 300],
    [CHAT, { max_tokens: 300, max_completion_tokens: 200 }, 200],
    [MESSAGES, { max_tokens: 1 }, 16],
  ])("from %s with %j the limit %s", async (path, limits, expected) => {
    const body = await requestToCopilot(path, limits);
    expect(body.max_output_tokens).toBe(expected);
  });
});

test("a chat model still gets a chat request without the new settings", async () => {
  const choice = { message: { content: "ok" }, finish_reason: "stop" };
  const usage = { prompt_tokens: 1, completion_tokens: 1 };
  copilotSends(() => Response.json({ choices: [choice], usage }));
  const response = await post(CHAT, {
    model: "gpt-4.1",
    max_completion_tokens: 500,
    reasoning_effort: "low",
    temperature: 0.5,
  });
  expect((await response.json()).choices[0].message.content).toBe("ok");
  expect(requests).toMatchObject([
    { url: "https://api.githubcopilot.com/chat/completions" },
  ]);
  expect(requests[0].body).toEqual({
    model: "gpt-4.1",
    messages: [USER],
    max_tokens: 4096,
    stream: false,
    temperature: 0.5,
  });
});

describe("the policy strict", () => {
  beforeEach(() => vi.stubEnv("MODMUX_MODEL_MAPPING_POLICY", "strict"));

  test("allows the model", async () => {
    copilotSends(answer([message(outputText("Hello"))]));
    const response = await post(CHAT, {});
    const { text } = await readResult(CHAT, false, response);
    expect(text).toBe("Hello");
  });

  test("tries no other model after a refusal", async () => {
    copilotSends(() => new Response("model_not_supported", { status: 400 }));
    expect((await post(CHAT, {})).status).toBe(400);
    expect(requests.map(({ body }) => body.model)).toEqual([MODEL]);
  });
});

test("arguments that come only at the end are not lost", async () => {
  const tool = call("c1", "read", '{"path":"a"}');
  copilotSends(() =>
    eventStream(
      sse(
        { type: "response.output_item.done", output_index: 0, item: tool },
        { type: "response.completed", response: answer([tool]) },
      ),
    ),
  );
  const response = await post(CHAT, { stream: true });
  const { tools } = await readResult(CHAT, true, response);
  expect(tools).toEqual([{ id: "c1", name: "read", input: '{"path":"a"}' }]);
});

test.each([CHAT, MESSAGES])(
  "%s answers for a missing model with one that is only on /responses",
  async (path) => {
    copilotSends(answer([message(outputText("Hello"))]));
    const response = await post(path, { model: "gpt-6-sol" });
    expect(await response.text()).toContain("Hello");
    expect(requests).toMatchObject([
      { url: RESPONSES_URL, body: { model: MODEL } },
    ]);
  },
);

test("a replacement does not get the effort for the missing model", async () => {
  copilotSends(answer([message(outputText("Hello"))]));
  const effort = { reasoning_effort: "minimal" };
  await (await post(CHAT, { model: "gpt-6-sol", ...effort })).text();
  expect(requests[0].body).toMatchObject({ model: MODEL });
  expect(requests[0].body).not.toHaveProperty("reasoning");
});

test("a refused model's replacement does not get its effort", async () => {
  copilotSends(() => new Response("model_not_supported", { status: 400 }));
  await (await post(CHAT, { reasoning_effort: "low" })).text();
  const efforts = requests.map(({ body }) => [body.model, body.reasoning]);
  expect(efforts.slice(0, 2)).toEqual([
    [MODEL, { effort: "low" }],
    ["gpt-6.1-sol", undefined],
  ]);
});
