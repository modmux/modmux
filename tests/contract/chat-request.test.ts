/** What Copilot receives for the requests that clients send. */
import { beforeEach, describe, expect, test } from "vitest";
import { eventStream, stubCopilot } from "../support/copilot.ts";
import { startGateway } from "../support/gateway.ts";
import { useTempHome } from "../support/temp-dir.ts";

interface CopilotRequest {
  messages: unknown[];
  tools?: unknown[];
  tool_choice?: unknown;
}

const text = (value: string) => ({ type: "text", text: value });
const IMAGE = {
  type: "image_url",
  image_url: { url: "data:image/png;base64,AAAA" },
};
const USER = { role: "user", content: "x" };

let port: number;
let copilotRequest: CopilotRequest;

beforeEach(async () => {
  await useTempHome();
  stubCopilot({
    answer: async (request) => {
      const body = await request.json();
      copilotRequest = body;
      return body.stream
        ? eventStream("data: [DONE]\n\n")
        : Response.json({
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "ok" },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          });
    },
  });
  ({ port } = await startGateway());
});

async function requestToCopilot(
  path: string,
  body: Record<string, unknown>,
): Promise<CopilotRequest> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gpt-4o", ...body }),
  });
  await response.text();
  expect(response.status).toBe(200);
  return copilotRequest;
}

describe.each([{ stream: false }, { stream: true }])(
  "/v1/chat/completions with stream: $stream",
  ({ stream }) => {
    const chat = (body: Record<string, unknown>) =>
      requestToCopilot("/v1/chat/completions", { stream, ...body });

    test("sends developer messages as system text, in order", async () => {
      const { messages } = await chat({
        messages: [
          { role: "system", content: "SYS" },
          { role: "developer", content: "DEV" },
          USER,
          { role: "developer", content: [text("LATER")] },
        ],
      });
      expect(messages).toEqual([
        { role: "system", content: "SYS\nDEV\nLATER" },
        USER,
      ]);
    });

    test("sends text parts of every role", async () => {
      const toolCall = {
        id: "call_1",
        type: "function",
        function: { name: "look", arguments: "{}" },
      };
      const { messages } = await chat({
        messages: [
          { role: "system", content: [text("S1"), text("S2")] },
          { role: "user", content: [text("U1"), text("U2")] },
          { role: "assistant", content: [text("A1"), text("A2")] },
          {
            role: "assistant",
            content: [text("CALL")],
            tool_calls: [toolCall],
          },
          {
            role: "tool",
            tool_call_id: "call_1",
            content: [text("T1"), text("T2")],
          },
        ],
      });
      expect(messages).toEqual([
        { role: "system", content: "S1\nS2" },
        { role: "user", content: "U1\nU2" },
        { role: "assistant", content: "A1\nA2" },
        { role: "assistant", content: "CALL", tool_calls: [toolCall] },
        { role: "tool", tool_call_id: "call_1", content: "T1\nT2" },
      ]);
    });

    test("sends the text of a refusal part", async () => {
      const { messages } = await chat({
        messages: [
          { role: "assistant", content: [{ type: "refusal", refusal: "No." }] },
          USER,
        ],
      });
      expect(messages).toEqual([{ role: "assistant", content: "No." }, USER]);
    });

    test("sends the text of a message that also has an image", async () => {
      const { messages } = await chat({
        messages: [{ role: "user", content: [text("LOOK"), IMAGE] }],
      });
      expect(messages).toEqual([{ role: "user", content: "LOOK" }]);
    });

    test("sends a user message whose text is empty", async () => {
      const { messages } = await chat({
        messages: [{ role: "user", content: [text("")] }],
      });
      expect(messages).toEqual([{ role: "user", content: "" }]);
    });

    test("sends tool_choice none together with the tools", async () => {
      const tool = {
        type: "function",
        function: { name: "look", parameters: { type: "object" } },
      };
      const { tools, tool_choice } = await chat({
        messages: [USER],
        tools: [tool],
        tool_choice: "none",
      });
      expect(tools).toEqual([tool]);
      expect(tool_choice).toBe("none");
    });

    // OpenAI's API refuses a tool_choice in a request without tools.
    test("leaves out tool_choice none when there are no tools", async () => {
      const request = await chat({ messages: [USER], tool_choice: "none" });
      expect(request).not.toHaveProperty("tool_choice");
    });
  },
);

test.each([{ stream: false }, { stream: true }])(
  "/v1/messages sends tool_choice none with stream: $stream",
  async ({ stream }) => {
    const { tools, tool_choice } = await requestToCopilot("/v1/messages", {
      stream,
      max_tokens: 10,
      messages: [USER],
      tools: [{ name: "look", input_schema: { type: "object" } }],
      tool_choice: { type: "none" },
    });
    expect(tools).toHaveLength(1);
    expect(tool_choice).toBe("none");
  },
);

test("/v1/messages accepts tools: null", async () => {
  const request = await requestToCopilot("/v1/messages", {
    max_tokens: 10,
    messages: [USER],
    tools: null,
  });
  expect(request).not.toHaveProperty("tools");
});
