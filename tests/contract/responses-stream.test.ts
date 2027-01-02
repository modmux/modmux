import { constants, createGzip } from "node:zlib";
import { beforeEach, expect, test } from "vitest";
import { stubCopilot } from "../support/copilot.ts";
import { startGateway } from "../support/gateway.ts";
import { useTempHome } from "../support/temp-dir.ts";
import { testedProgram } from "../support/tested-program.ts";
import { handleResponses } from "../../gateway/src/responses-handler.ts";

beforeEach(async () => {
  await useTempHome();
});

type Event = Record<string, unknown>;

function sse(event: Event): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

async function sendToGateway(body: string): Promise<Response> {
  const { port } = await startGateway();
  return fetch(`http://127.0.0.1:${port}/v1/responses`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
}

/** Shows more than a client sees, such as why the answer was cancelled. */
function callHandler(body: string): Promise<Response> {
  return handleResponses(
    new Request("http://localhost/v1/responses", { method: "POST", body }),
  );
}

async function withUpstream(
  upstream: Response,
  check: (response: Response) => Promise<void>,
  send = sendToGateway,
) {
  let requests = 0;
  stubCopilot({
    models: [{ id: "gpt-5.3-codex", supported_endpoints: ["/responses"] }],
    answer: ({ url }) => {
      expect(url).toBe("https://api.githubcopilot.com/v1/responses");
      requests++;
      return upstream;
    },
  });
  const response = await send(
    JSON.stringify({
      model: "gpt-5.3-codex",
      input: "Say hello",
      stream: true,
    }),
  );
  expect(response.status).toBe(200);
  await check(response);
  expect(requests).toBe(1);
}

function fixture(drift: boolean): Event[] {
  let serial = 0;
  const id = (index: number) =>
    drift ? `changing_${serial++}` : `item_${index}`;
  const message = (itemId: string, text: string) => ({
    id: itemId,
    type: "message",
    role: "assistant",
    phase: "final_answer",
    content: [{ type: "output_text", text }],
  });
  const tool = (itemId: string, args: string) => ({
    id: itemId,
    type: "function_call",
    call_id: "call_original",
    name: "example",
    arguments: args,
  });
  return [
    { type: "response.created", response: { id: "resp_1", output: [] } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: message(id(0), ""),
    },
    {
      type: "response.content_part.added",
      output_index: 0,
      item_id: id(0),
      content_index: 0,
      part: { type: "output_text", text: "" },
    },
    ...["Hello ", "🌍", "!"].map((delta) => ({
      type: "response.output_text.delta",
      output_index: 0,
      item_id: id(0),
      content_index: 0,
      delta,
    })),
    {
      type: "response.output_text.done",
      output_index: 0,
      item_id: id(0),
      content_index: 0,
      text: "Hello 🌍!",
    },
    {
      type: "response.content_part.done",
      output_index: 0,
      item_id: id(0),
      content_index: 0,
      part: { type: "output_text", text: "Hello 🌍!" },
    },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: message(id(0), "Hello 🌍!"),
    },
    {
      type: "response.output_item.added",
      output_index: 1,
      item: tool(id(1), ""),
    },
    {
      type: "response.function_call_arguments.delta",
      output_index: 1,
      item_id: id(1),
      delta: "{}",
    },
    {
      type: "response.function_call_arguments.done",
      output_index: 1,
      item_id: id(1),
      arguments: "{}",
    },
    {
      type: "response.output_item.done",
      output_index: 1,
      item: tool(id(1), "{}"),
    },
    {
      type: "response.completed",
      response: {
        id: "resp_1",
        output: [message(id(0), "Hello 🌍!"), tool(id(1), "{}")],
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    },
  ];
}

for (const newline of ["\n", "\r\n"]) {
  test(`REGRESSION: Responses item IDs remain stable across chunked ${JSON.stringify(newline)} events`, async () => {
    const events = fixture(true);
    const firstMessageId = (events[1].item as Event).id;
    const firstToolId = (events[9].item as Event).id;
    const canonical = [firstMessageId, firstToolId];
    const expected = events.map((event) => {
      const copy = structuredClone(event);
      const index = copy.output_index as number;
      if (copy.item) (copy.item as Event).id = canonical[index];
      if (copy.item_id) copy.item_id = canonical[index];
      if (copy.type === "response.completed") {
        ((copy.response as Event).output as Event[]).forEach(
          (item, i) => (item.id = canonical[i]),
        );
      }
      return copy;
    });
    const wire = events.map(sse).join("") + "data: [DONE]\n\n";
    const bytes = new TextEncoder().encode(wire.replaceAll("\n", newline));
    let offset = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset === bytes.length) controller.close();
        else controller.enqueue(bytes.slice(offset, ++offset));
      },
    });
    await withUpstream(
      new Response(stream, {
        headers: { "Content-Type": "text/event-stream" },
      }),
      async (response) => {
        const text = await response.text();
        const actual = text
          .split(/\r?\n/)
          .filter(
            (line) => line.startsWith("data: ") && line !== "data: [DONE]",
          )
          .map((line) => JSON.parse(line.slice(6)));
        expect(actual).toStrictEqual(expected);
        expect(text.match(/data: \[DONE\]/g)?.length).toBe(1);
      },
    );
  });
}

test("Responses compliant SSE is preserved, including comments and unknown events", async () => {
  const wire =
    ": heartbeat\n\n" +
    fixture(false).map(sse).join("") +
    'event: custom\ndata: {"custom":true}\n\ndata: [DONE]\n\n';
  await withUpstream(
    new Response(wire, { headers: { "Content-Type": "text/event-stream" } }),
    async (response) => {
      expect(await response.text()).toStrictEqual(wire);
    },
  );
});

test("Responses JSON bodies are passed through unchanged", async () => {
  const body = JSON.stringify({ output: [{ id: "original" }] });
  await withUpstream(
    new Response(body, { headers: { "Content-Type": "application/json" } }),
    async (response) => {
      expect(await response.text()).toStrictEqual(body);
    },
  );
});

test("Responses preserves separate messages with identical text and repairs incomplete snapshots", async () => {
  const item = (id: string) => ({
    id,
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text: "Same text" }],
  });
  const events = [
    {
      type: "response.output_item.added",
      output_index: 0,
      item: item("first"),
    },
    {
      type: "response.output_item.added",
      output_index: 1,
      item: item("second"),
    },
    {
      type: "response.output_item.done",
      output_index: 1,
      item: item("drift2"),
    },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: item("drift1"),
    },
    {
      type: "response.incomplete",
      response: {
        output: [item("drift3"), item("drift4")],
        incomplete_details: { reason: "max_output_tokens" },
      },
    },
  ];
  // Multiline data, CR-only framing, and no final event delimiter.
  const wire = events
    .map(
      (event) =>
        `data: ${JSON.stringify(event, null, 2).replaceAll("\n", "\rdata: ")}\r\r`,
    )
    .join("")
    .trimEnd();
  await withUpstream(
    new Response(wire, { headers: { "Content-Type": "text/event-stream" } }),
    async (response) => {
      const actual = (await response.text()).split("\r\r").map((frame) =>
        JSON.parse(
          frame
            .split("\r")
            .map((line) => line.slice(6))
            .join("\n"),
        ),
      );
      expect(actual).toStrictEqual([
        events[0],
        events[1],
        { ...events[2], item: item("second") },
        { ...events[3], item: item("first") },
        {
          ...events[4],
          response: {
            ...events[4].response,
            output: [item("first"), item("second")],
          },
        },
      ]);
    },
  );
});

for (const newline of ["\n", "\r"]) {
  test.skipIf(testedProgram)(
    `Responses streams ${JSON.stringify(
      newline,
    )} frames before EOF and propagates cancellation upstream`,
    async () => {
      const wire = sse({
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "live", type: "message" },
      }).replaceAll("\n", newline);
      const cancelled = Promise.withResolvers<unknown>();
      const upstream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(wire));
        },
        cancel(reason) {
          cancelled.resolve(reason);
        },
      });
      await withUpstream(
        new Response(upstream, {
          headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Content-Length": "999",
            "Content-Encoding": "gzip",
            "X-Request-Id": "keep-me",
          },
        }),
        async (response) => {
          expect(response.headers.get("Content-Length")).toBe(null);
          expect(response.headers.get("Content-Encoding")).toBe(null);
          expect(response.headers.get("X-Request-Id")).toBe("keep-me");
          const reader = response.body!.getReader();
          let timeoutId: ReturnType<typeof setTimeout> | undefined;
          try {
            const first = await Promise.race([
              reader.read(),
              new Promise<never>((_, reject) => {
                timeoutId = setTimeout(
                  () => reject(new Error("Frame was not streamed before EOF")),
                  1000,
                );
              }),
            ]);
            expect(new TextDecoder().decode(first.value)).toStrictEqual(wire);
            await reader.cancel("client disconnected");
            expect(await cancelled.promise).toBe("client disconnected");
          } finally {
            if (timeoutId !== undefined) clearTimeout(timeoutId);
            await reader.cancel();
          }
        },
        callHandler,
      );
    },
  );
}

test.runIf(testedProgram)(
  "Responses unpacks a compressed stream before EOF and propagates cancellation upstream",
  { timeout: 5000 },
  async () => {
    const wire = sse({ type: "response.output_text.delta", delta: "live" });
    const cancelled = Promise.withResolvers<void>();
    const gzip = createGzip();
    gzip.write(wire);
    gzip.flush(constants.Z_SYNC_FLUSH);
    const upstream = new ReadableStream<Uint8Array>({
      start: (controller) =>
        void gzip.on("data", (data: Buffer) => controller.enqueue(data)),
      cancel: () => cancelled.resolve(),
    });
    await withUpstream(
      new Response(upstream, {
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Content-Encoding": "gzip",
          "X-Request-Id": "keep-me",
        },
      }),
      async (response) => {
        expect(response.headers.get("Content-Length")).toBe(null);
        expect(response.headers.get("Content-Encoding")).toBe(null);
        expect(response.headers.get("X-Request-Id")).toBe("keep-me");
        const reader = response.body!.getReader();
        const { value } = await reader.read();
        expect(new TextDecoder().decode(value)).toStrictEqual(wire);
        await reader.cancel();
        await cancelled.promise;
      },
    );
  },
);

test("Responses preserves malformed data and error events", async () => {
  const wire =
    ': keepalive\n\ndata: broken JSON\n\nevent: error\ndata: {"type":"error","message":"upstream failed"}\n\n';
  await withUpstream(
    new Response(wire, { headers: { "Content-Type": "text/event-stream" } }),
    async (response) => {
      expect(await response.text()).toStrictEqual(wire);
    },
  );
});
