import { expect, test } from "vitest";
import { StreamEvent } from "@modmux/providers";
import {
  anthropicStreamEventToOpenAI,
  anthropicToOpenAI,
  makeStreamState,
  openAIToAnthropic,
} from "@modmux/gateway";

// ---------------------------------------------------------------------------
// openAIToAnthropic
// ---------------------------------------------------------------------------

test("openAIToAnthropic — basic message conversion", () => {
  const req = openAIToAnthropic({
    model: "gpt-4o",
    messages: [
      { role: "user", content: "Hello" },
      { role: "assistant", content: "Hi!" },
      { role: "user", content: "How are you?" },
    ],
  });
  expect(req.model).toBe("gpt-4o");
  expect(req.messages.length).toBe(3);
  expect(req.system).toBe(undefined);
});

test("openAIToAnthropic — system message extracted to system field", () => {
  const req = openAIToAnthropic({
    model: "gpt-4o",
    messages: [
      { role: "system", content: "You are helpful." },
      { role: "user", content: "Hello" },
    ],
  });
  expect(req.system).toBe("You are helpful.");
  expect(req.messages.length).toBe(1);
  expect(req.messages[0].role).toBe("user");
});

test("openAIToAnthropic — multiple system messages joined", () => {
  const req = openAIToAnthropic({
    model: "gpt-4o",
    messages: [
      { role: "system", content: "Line 1" },
      { role: "system", content: "Line 2" },
      { role: "user", content: "Hi" },
    ],
  });
  expect(req.system).toBe("Line 1\nLine 2");
  expect(req.messages.length).toBe(1);
});

test("openAIToAnthropic — has no max_tokens when the client sets none", () => {
  const req = openAIToAnthropic({
    model: "gpt-4o",
    messages: [{ role: "user", content: "Hi" }],
  });
  expect(req.max_tokens).toBe(undefined);
});

test("openAIToAnthropic — max_tokens passed through when provided", () => {
  const req = openAIToAnthropic({
    model: "gpt-4o",
    messages: [{ role: "user", content: "Hi" }],
    max_tokens: 512,
  });
  expect(req.max_tokens).toBe(512);
});

test("openAIToAnthropic — tools and tool_choice are mapped", () => {
  const req = openAIToAnthropic({
    model: "gpt-4o",
    messages: [{ role: "user", content: "Hi" }],
    tools: [
      {
        type: "function",
        function: {
          name: "apply_patch",
          description: "Apply a patch",
          parameters: {
            type: "object",
            properties: { input: { type: "string" } },
            required: ["input"],
          },
        },
      },
    ],
    tool_choice: { type: "function", function: { name: "apply_patch" } },
  });

  expect(req.tools?.length).toBe(1);
  expect(req.tools?.[0].name).toBe("apply_patch");
  expect(req.tools?.[0].description).toBe("Apply a patch");
  expect(req.tool_choice).toStrictEqual({ type: "tool", name: "apply_patch" });
});

test("openAIToAnthropic — assistant tool_calls and role=tool map to tool blocks", () => {
  const req = openAIToAnthropic({
    model: "gpt-4o",
    messages: [
      {
        role: "assistant",
        content: "I will call a tool",
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: {
              name: "apply_patch",
              arguments: '{"input":"*** Begin Patch"}',
            },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "call_1",
        content: "ok",
      },
    ],
  });

  expect(Array.isArray(req.messages[0].content)).toBe(true);
  const assistantBlocks = req.messages[0].content as unknown as Array<
    Record<string, unknown>
  >;
  expect(assistantBlocks[0].type).toBe("text");
  expect(assistantBlocks[1].type).toBe("tool_use");
  expect(assistantBlocks[1].id).toBe("call_1");
  expect(assistantBlocks[1].name).toBe("apply_patch");

  expect(Array.isArray(req.messages[1].content)).toBe(true);
  const toolResultBlocks = req.messages[1].content as unknown as Array<
    Record<string, unknown>
  >;
  expect(toolResultBlocks[0].type).toBe("tool_result");
  expect(toolResultBlocks[0].tool_use_id).toBe("call_1");
});

// ---------------------------------------------------------------------------
// anthropicToOpenAI
// ---------------------------------------------------------------------------

test("anthropicToOpenAI — basic response shape", () => {
  const resp = anthropicToOpenAI(
    {
      id: "msg_abc123",
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "Hello!" }],
      model: "gpt-4o",
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 5 },
    },
    "gpt-4o",
  );
  expect(resp.object).toBe("chat.completion");
  expect(resp.model).toBe("gpt-4o");
  expect(resp.choices[0].message.content).toBe("Hello!");
  expect(resp.choices[0].finish_reason).toBe("stop");
  expect(resp.usage.prompt_tokens).toBe(10);
  expect(resp.usage.completion_tokens).toBe(5);
  expect(resp.usage.total_tokens).toBe(15);
});

test("anthropicToOpenAI — stop_reason max_tokens → finish_reason length", () => {
  const resp = anthropicToOpenAI(
    {
      id: "msg_xyz",
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "..." }],
      model: "gpt-4o",
      stop_reason: "max_tokens",
      stop_sequence: null,
      usage: { input_tokens: 5, output_tokens: 10 },
    },
    "gpt-4o",
  );
  expect(resp.choices[0].finish_reason).toBe("length");
});

test("anthropicToOpenAI — tool_use blocks become tool_calls", () => {
  const resp = anthropicToOpenAI(
    {
      id: "msg_tool",
      type: "message",
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "call_123",
          name: "apply_patch",
          input: { input: "*** Begin Patch" },
        },
      ],
      model: "gpt-4o",
      stop_reason: "tool_use",
      stop_sequence: null,
      usage: { input_tokens: 12, output_tokens: 3 },
    },
    "gpt-4o",
  );

  expect(resp.choices[0].finish_reason).toBe("tool_calls");
  expect(resp.choices[0].message.tool_calls?.length).toBe(1);
  expect(resp.choices[0].message.tool_calls?.[0].id).toBe("call_123");
  expect(resp.choices[0].message.tool_calls?.[0].function.name).toBe(
    "apply_patch",
  );
});

test("anthropicToOpenAI — ignores malformed text block without string text", () => {
  const resp = anthropicToOpenAI(
    {
      id: "msg_bad_text",
      type: "message",
      role: "assistant",
      content: [
        { type: "text", text: "Hello" },
        { type: "text" } as unknown as { type: "text"; text: string },
      ],
      model: "gpt-4o",
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 3, output_tokens: 1 },
    },
    "gpt-4o",
  );
  expect(resp.choices[0].message.content).toBe("Hello");
});

// ---------------------------------------------------------------------------
// anthropicStreamEventToOpenAI
// ---------------------------------------------------------------------------

test("anthropicStreamEventToOpenAI — message_start emits role chunk", () => {
  const state = makeStreamState("gpt-4o");
  const event: StreamEvent = {
    type: "message_start",
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "gpt-4o",
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  };
  const line = anthropicStreamEventToOpenAI(event, state);
  expect(line !== null).toBe(true);
  const data = JSON.parse(line!.replace("data: ", "").trim());
  expect(data.object).toBe("chat.completion.chunk");
  expect(data.choices[0].delta.role).toBe("assistant");
});

test("anthropicStreamEventToOpenAI — content_block_delta emits content", () => {
  const state = makeStreamState("gpt-4o");
  const event: StreamEvent = {
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text: "Hello" },
  };
  const line = anthropicStreamEventToOpenAI(event, state);
  expect(line !== null).toBe(true);
  const data = JSON.parse(line!.replace("data: ", "").trim());
  expect(data.choices[0].delta.content).toBe("Hello");
});

test("anthropicStreamEventToOpenAI — message_stop emits [DONE]", () => {
  const state = makeStreamState("gpt-4o");
  const event: StreamEvent = { type: "message_stop" };
  const line = anthropicStreamEventToOpenAI(event, state);
  expect(line).toBe("data: [DONE]\n\n");
});

test("anthropicStreamEventToOpenAI — tool_use start emits tool_calls delta", () => {
  const state = makeStreamState("gpt-4o");
  const event: StreamEvent = {
    type: "content_block_start",
    index: 1,
    content_block: {
      type: "tool_use",
      id: "call_123",
      name: "apply_patch",
      input: {},
    },
  };
  const line = anthropicStreamEventToOpenAI(event, state);
  expect(line !== null).toBe(true);
  const data = JSON.parse(line!.replace("data: ", "").trim());
  expect(data.choices[0].delta.tool_calls[0].id).toBe("call_123");
  expect(data.choices[0].delta.tool_calls[0].function.name).toBe("apply_patch");
});

test("anthropicStreamEventToOpenAI — input_json_delta emits tool argument delta", () => {
  const state = makeStreamState("gpt-4o");
  anthropicStreamEventToOpenAI(
    {
      type: "content_block_start",
      index: 1,
      content_block: {
        type: "tool_use",
        id: "call_456",
        name: "apply_patch",
        input: {},
      },
    },
    state,
  );

  const line = anthropicStreamEventToOpenAI(
    {
      type: "content_block_delta",
      index: 1,
      delta: { type: "input_json_delta", partial_json: '{"input":"abc"}' },
    },
    state,
  );

  expect(line !== null).toBe(true);
  const data = JSON.parse(line!.replace("data: ", "").trim());
  expect(data.choices[0].delta.tool_calls[0].function.arguments).toBe(
    '{"input":"abc"}',
  );
});

test("anthropicStreamEventToOpenAI — content_block_start returns null", () => {
  const state = makeStreamState("gpt-4o");
  const event: StreamEvent = {
    type: "content_block_start",
    index: 0,
    content_block: { type: "text" },
  };
  const line = anthropicStreamEventToOpenAI(event, state);
  expect(line).toBe(null);
});

// ---------------------------------------------------------------------------
// Extended usage fields
// ---------------------------------------------------------------------------

test("anthropicToOpenAI — usage includes prompt_tokens_details and completion_tokens_details", () => {
  const resp = anthropicToOpenAI(
    {
      id: "msg_ext",
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "Hi" }],
      model: "gpt-4o",
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 5 },
    },
    "gpt-4o",
  );
  expect(resp.usage.prompt_tokens_details?.cached_tokens).toBe(0);
  expect(resp.usage.completion_tokens_details?.reasoning_tokens).toBe(0);
});

test("anthropicStreamEventToOpenAI — message_delta with usage emits stop + usage chunks", () => {
  const state = makeStreamState("gpt-4o", { includeUsage: true });
  const event: StreamEvent = {
    type: "message_delta",
    delta: { type: "stop_reason", stop_reason: "max_tokens" },
    usage: { input_tokens: 100, output_tokens: 50 },
  };
  const result = anthropicStreamEventToOpenAI(event, state);
  expect(result !== null).toBe(true);

  const parts = result!.split("\n\n").filter((p) => p.startsWith("data:"));
  expect(parts.length).toBe(2);

  const stopChunk = JSON.parse(parts[0].slice("data: ".length));
  expect(stopChunk.choices[0].finish_reason).toBe("length");

  const usageChunk = JSON.parse(parts[1].slice("data: ".length));
  expect(usageChunk.choices.length).toBe(0);
  expect(usageChunk.usage.prompt_tokens).toBe(100);
  expect(usageChunk.usage.completion_tokens).toBe(50);
  expect(usageChunk.usage.total_tokens).toBe(150);
});
