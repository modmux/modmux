/**
 * Translation between Modmux's own form of a chat, which is Anthropic's, and
 * OpenAI's Responses API. It is for models that Copilot offers only there.
 */
import { CopilotError } from "./copilot-error.ts";
import {
  type ContentBlock,
  generateMessageId,
  type ImageContentBlock,
  type Message,
  type ProxyRequest,
  type ProxyResponse,
  type StreamEvent,
  type TextContentBlock,
  type ToolChoice,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------

type InputPart =
  | { type: "input_text"; text: string }
  | { type: "input_image"; image_url: string; detail: "auto" };

type InputItem =
  | {
      type: "message";
      role: "user" | "assistant" | "developer";
      content: string;
    }
  | { type: "message"; role: "user"; content: InputPart[] }
  | { type: "function_call"; call_id: string; name: string; arguments: string }
  | {
      type: "function_call_output";
      call_id: string;
      output: string | InputPart[];
    };

export interface ResponsesRequest {
  instructions?: string;
  input: InputItem[];
  stream: boolean;
  store: false;
  max_output_tokens?: number;
  reasoning?: { effort: string };
  tools?: {
    type: "function";
    name: string;
    description?: string;
    parameters: Record<string, unknown>;
    strict: false;
  }[];
  tool_choice?:
    | "auto"
    | "none"
    | "required"
    | { type: "function"; name: string };
}

/** The Responses API refuses a lower limit. */
const MIN_OUTPUT_TOKENS = 16;

/**
 * Leaves out `temperature` and `top_p`, which OpenAI refuses while a model
 * reasons, and the model's name.
 */
export function toResponsesRequest(
  request: ProxyRequest,
  stream: boolean,
): ResponsesRequest {
  const { reasoning_effort, tool_choice } = request;
  const instructions = systemText(request.system);
  const limit = request.max_completion_tokens ?? request.max_tokens;
  const tools = (request.tools ?? []).filter(({ name }) => name);
  const hasTools = tools.length > 0;
  const input = request.messages.flatMap(toInputItems);
  // The API needs an input, so a chat with only system text sends it as that.
  const isOnlyInstructions = input.length === 0 && instructions;

  return {
    ...(isOnlyInstructions
      ? {
          input: [
            { type: "message", role: "developer", content: instructions },
          ],
        }
      : { ...(instructions && { instructions }), input }),
    stream,
    store: false,
    ...(typeof limit === "number" && {
      max_output_tokens: Math.max(limit, MIN_OUTPUT_TOKENS),
    }),
    ...(reasoning_effort && { reasoning: { effort: reasoning_effort } }),
    ...(hasTools && {
      tools: tools.map(({ name, description, input_schema }) => ({
        type: "function",
        name,
        ...(description && { description }),
        parameters: input_schema ?? { type: "object", properties: {} },
        // Without it, the API can make optional parameters required.
        strict: false,
      })),
    }),
    ...(tool_choice &&
      (hasTools || tool_choice.type !== "none") && {
        tool_choice: toResponsesToolChoice(tool_choice),
      }),
  };
}

/** Anthropic clients can also send a list of text blocks. */
function systemText(
  system: string | TextContentBlock[] | undefined,
): string | undefined {
  if (!Array.isArray(system)) return system;
  return joinText(toInputParts(system));
}

function toResponsesToolChoice(
  choice: ToolChoice,
): ResponsesRequest["tool_choice"] {
  if (choice.type === "any") return "required";
  if (choice.type === "tool") return { type: "function", name: choice.name };
  return choice.type;
}

/** Keeps the order of text, tool calls and tool results. */
function toInputItems({ role, content }: Message): InputItem[] {
  if (typeof content === "string") {
    return content ? [{ type: "message", role, content }] : [];
  }

  const items: InputItem[] = [];
  let unsent: (TextContentBlock | ImageContentBlock)[] = [];
  const sendMessage = () => {
    const parts = toInputParts(unsent);
    unsent = [];
    if (parts.length === 0) return;
    if (role === "user" && parts.some(({ type }) => type === "input_image")) {
      items.push({ type: "message", role, content: parts });
    } else {
      items.push({ type: "message", role, content: joinText(parts) });
    }
  };

  for (const block of content) {
    if (block.type === "text" || block.type === "image") {
      unsent.push(block);
    } else if (block.type === "tool_use") {
      sendMessage();
      items.push({
        type: "function_call",
        call_id: block.id,
        name: block.name,
        arguments: JSON.stringify(block.input ?? {}),
      });
    } else if (block.type === "tool_result") {
      sendMessage();
      items.push({
        type: "function_call_output",
        call_id: block.tool_use_id,
        output: toToolOutput(block.content),
      });
    }
  }
  sendMessage();
  return items;
}

function toToolOutput(
  content: string | (TextContentBlock | ImageContentBlock)[] | undefined,
): string | InputPart[] {
  if (!Array.isArray(content)) return content ?? "";
  const parts = toInputParts(content);
  const hasImage = parts.some(({ type }) => type === "input_image");
  return hasImage ? parts : joinText(parts);
}

function toInputParts(
  blocks: (TextContentBlock | ImageContentBlock)[],
): InputPart[] {
  return blocks.flatMap((block): InputPart[] => {
    if (block.type === "text") {
      return block.text ? [{ type: "input_text", text: block.text }] : [];
    }
    const url = block.type === "image" ? imageUrl(block) : null;
    return url ? [{ type: "input_image", image_url: url, detail: "auto" }] : [];
  });
}

function imageUrl({ source }: ImageContentBlock): string | null {
  if (source.type === "url") return source.url;
  if (source.type === "base64") {
    return `data:${source.media_type};base64,${source.data}`;
  }
  return null;
}

function joinText(parts: InputPart[]): string {
  return parts
    .flatMap((part) => (part.type === "input_text" ? [part.text] : []))
    .join("\n");
}

export function hasImages({ input }: ResponsesRequest): boolean {
  return input.some((item) => {
    const content =
      item.type === "message"
        ? item.content
        : item.type === "function_call_output" && item.output;
    return (
      Array.isArray(content) &&
      content.some(({ type }) => type === "input_image")
    );
  });
}

// ---------------------------------------------------------------------------
// Answer
// ---------------------------------------------------------------------------

interface OutputItem {
  type: string;
  status?: string;
  content?: { type: string; text?: string; refusal?: string }[];
  call_id?: string;
  name?: string;
  arguments?: string;
}

interface ResponsesFailure {
  code?: string | null;
  message?: string;
}

interface ResponsesAnswer {
  status?: string;
  output?: OutputItem[];
  usage?: { input_tokens: number; output_tokens: number } | null;
  error?: ResponsesFailure | null;
  incomplete_details?: { reason?: string } | null;
}

type StopReason = NonNullable<ProxyResponse["stop_reason"]>;

/** @throws {CopilotError} if the answer failed. */
export function fromResponsesAnswer(
  data: unknown,
  model: string,
): ProxyResponse {
  const answer = data as ResponsesAnswer;
  if (answer.status !== "completed" && answer.status !== "incomplete") {
    throw toCopilotError(answer.error);
  }
  const content = (answer.output ?? []).flatMap(toContentBlocks);
  return {
    id: generateMessageId(),
    type: "message",
    role: "assistant",
    content,
    model,
    stop_reason: stopReason(
      answer,
      content.some(({ type }) => type === "tool_use"),
    ),
    stop_sequence: null,
    usage: toUsage(answer.usage),
  };
}

function toContentBlocks(item: OutputItem): ContentBlock[] {
  if (item.type === "message") {
    return (item.content ?? []).flatMap((part) => {
      const text = part.text ?? part.refusal;
      return text ? [{ type: "text", text }] : [];
    });
  }
  // The arguments of a call that was cut off cannot be used.
  if (item.type !== "function_call" || item.status === "incomplete") return [];
  return [
    {
      type: "tool_use",
      id: item.call_id ?? "",
      name: item.name ?? "",
      input: parseArguments(item.arguments),
    },
  ];
}

function parseArguments(text = ""): Record<string, unknown> {
  if (!text.trim()) return {};
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { _raw: text };
  }
}

function stopReason(answer: ResponsesAnswer, hasToolCall: boolean): StopReason {
  if (answer.status === "incomplete") {
    // Every other reason also means that the answer was cut off.
    return answer.incomplete_details?.reason === "content_filter"
      ? "refusal"
      : "max_tokens";
  }
  return hasToolCall ? "tool_use" : "end_turn";
}

function toUsage(usage: ResponsesAnswer["usage"]): ProxyResponse["usage"] {
  return {
    input_tokens: usage?.input_tokens ?? 0,
    output_tokens: usage?.output_tokens ?? 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };
}

/** The error for a failure that Copilot reports with HTTP status 200. */
export function toCopilotError(
  error: ResponsesFailure | null | undefined,
): CopilotError {
  const code = error?.code ?? null;
  return new CopilotError(
    failureStatus(code),
    error?.message || "GitHub Copilot could not finish the answer.",
    code,
  );
}

/** OpenAI's codes for a problem with the request itself. */
const REFUSED_REQUEST_CODE =
  /^invalid_|image|policy|^context_length_exceeded$|^data_residency_mismatch$/;

function failureStatus(code: string | null): number {
  if (code === "rate_limit_exceeded") return 429;
  // A client should not repeat these requests, as it would after a 5xx status.
  if (code && REFUSED_REQUEST_CODE.test(code)) return 400;
  return 502;
}

// ---------------------------------------------------------------------------
// Stream
// ---------------------------------------------------------------------------

interface ResponsesEvent {
  type?: string;
  output_index?: number;
  content_index?: number;
  delta?: string;
  text?: string;
  refusal?: string;
  arguments?: string;
  item?: OutputItem;
  response?: ResponsesAnswer;
  /** Of an `error` event, which can also nest them in `error`. */
  code?: string | null;
  message?: string;
  error?: ResponsesFailure | null;
}

interface OpenBlock {
  index: number;
  hasContent: boolean;
  isClosed: boolean;
}

/**
 * Translates a streamed answer event by event. It reads on only when the caller
 * asks for the next event, and stops Copilot's answer when the caller stops.
 *
 * @throws {CopilotError} if the answer fails or ends before it is complete.
 */
export async function* fromResponsesStream(
  body: ReadableStream<Uint8Array<ArrayBuffer>>,
  {
    model,
    estimatedInputTokens,
    signal,
  }: { model: string; estimatedInputTokens: number; signal?: AbortSignal },
): AsyncGenerator<StreamEvent, void> {
  // By position, because Copilot can change an item's ID on every event.
  const blocks = new Map<string, OpenBlock>();
  let hasToolCall = false;

  yield {
    type: "message_start",
    message: {
      id: generateMessageId(),
      type: "message",
      role: "assistant",
      model,
      usage: toUsage({ input_tokens: estimatedInputTokens, output_tokens: 0 }),
    },
  };

  function* open(
    key: string,
    contentBlock: Record<string, unknown>,
  ): Generator<StreamEvent, OpenBlock> {
    const known = blocks.get(key);
    if (known) return known;
    const block = { index: blocks.size, hasContent: false, isClosed: false };
    blocks.set(key, block);
    yield {
      type: "content_block_start",
      index: block.index,
      content_block: contentBlock,
    };
    return block;
  }

  function* add(
    block: OpenBlock,
    delta: Record<string, unknown>,
  ): Generator<StreamEvent, void> {
    block.hasContent = true;
    yield { type: "content_block_delta", index: block.index, delta };
  }

  function* close(block: OpenBlock): Generator<StreamEvent, void> {
    if (block.isClosed) return;
    block.isClosed = true;
    yield { type: "content_block_stop", index: block.index };
  }

  function* addText(
    event: ResponsesEvent,
    text = "",
  ): Generator<StreamEvent, void> {
    if (!text) return;
    const key = `${event.output_index}:${event.content_index}`;
    const block = yield* open(key, { type: "text" });
    yield* add(block, { type: "text_delta", text });
  }

  function* finishText(
    event: ResponsesEvent,
    text = "",
  ): Generator<StreamEvent, void> {
    const key = `${event.output_index}:${event.content_index}`;
    if (!blocks.has(key)) yield* addText(event, text);
    const block = blocks.get(key);
    if (block) yield* close(block);
  }

  function* openToolCall({
    output_index,
    item,
  }: ResponsesEvent): Generator<StreamEvent, OpenBlock> {
    hasToolCall = true;
    return yield* open(`${output_index}`, {
      type: "tool_use",
      id: item?.call_id ?? "",
      name: item?.name ?? "",
      input: {},
    });
  }

  function* addArguments(
    block: OpenBlock | undefined,
    json = "",
  ): Generator<StreamEvent, void> {
    if (block && json) {
      yield* add(block, { type: "input_json_delta", partial_json: json });
    }
  }

  for await (const event of readEvents(body, signal)) {
    const toolCall = blocks.get(`${event.output_index}`);
    switch (event.type) {
      case "response.output_text.delta":
      case "response.refusal.delta":
        yield* addText(event, event.delta);
        break;
      case "response.output_text.done":
      case "response.refusal.done":
        yield* finishText(event, event.text ?? event.refusal);
        break;
      case "response.output_item.added":
        if (event.item?.type === "function_call") yield* openToolCall(event);
        break;
      case "response.function_call_arguments.delta":
        yield* addArguments(toolCall, event.delta);
        break;
      case "response.output_item.done":
        if (event.item?.type === "function_call") {
          const block = yield* openToolCall(event);
          if (!block.hasContent) {
            yield* addArguments(block, event.item.arguments);
          }
          yield* close(block);
        }
        break;
      case "response.completed":
      case "response.incomplete": {
        const answer = {
          ...event.response,
          status: event.type.slice("response.".length),
        };
        for (const block of blocks.values()) yield* close(block);
        yield {
          type: "message_delta",
          usage: toUsage(answer.usage),
          delta: {
            type: "stop_reason",
            stop_reason: stopReason(answer, hasToolCall),
          },
        };
        yield { type: "message_stop" };
        return;
      }
      case "response.failed":
      case "response.cancelled":
        throw toCopilotError(event.response?.error);
      case "error":
        throw toCopilotError(event.error ?? event);
    }
  }
  signal?.throwIfAborted();
  throw new CopilotError(
    502,
    "GitHub Copilot's answer ended before it was complete.",
  );
}

async function* readEvents(
  body: ReadableStream<Uint8Array<ArrayBuffer>>,
  signal?: AbortSignal,
): AsyncGenerator<ResponsesEvent, void> {
  const reader = body.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  // Stops Copilot's answer even if fetch no longer watches the signal.
  signal?.addEventListener("abort", cancel);
  if (signal?.aborted) cancel();

  const decoder = new TextDecoder();
  let unfinishedLine = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const lines = (
        unfinishedLine + decoder.decode(value, { stream: true })
      ).split("\n");
      unfinishedLine = lines.pop() ?? "";
      for (const line of lines) yield* parseLine(line);
    }
    // The last line may not end with a newline.
    yield* parseLine(unfinishedLine);
  } catch (error) {
    // The connection can break between the last line and its newline.
    yield* parseLine(unfinishedLine);
    throw error;
  } finally {
    signal?.removeEventListener("abort", cancel);
    cancel();
  }
}

function* parseLine(line: string): Generator<ResponsesEvent, void> {
  if (!line.startsWith("data:")) return;
  let event: ResponsesEvent | null;
  try {
    event = JSON.parse(line.slice("data:".length)) as ResponsesEvent | null;
  } catch {
    return;
  }
  if (event) yield event;
}
