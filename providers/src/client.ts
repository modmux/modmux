import type {
  OpenAIChatRequest,
  OpenAIChatResponse,
  OpenAIMessage,
  OpenAIStreamChunk,
  OpenAITool,
} from "./types.ts";
import {
  type ContentBlock,
  COPILOT_API_VERSION,
  COPILOT_PLUGIN_VERSION,
  finishReasonToStopReason,
  generateMessageId,
  type ProxyRequest,
  type ProxyResponse,
  type StreamEvent,
  type TextContentBlock,
  type Tool,
  type ToolChoice,
  VSCODE_VERSION,
} from "./types.ts";
import { CopilotError, statusToAnthropicError } from "./copilot-error.ts";
import {
  type ModelCandidate,
  type ResolveModelOptions,
  resolveModelCandidates,
} from "./models.ts";
import {
  fromResponsesAnswer,
  fromResponsesStream,
  hasImages,
  toResponsesRequest,
} from "./responses-translate.ts";
import { getToken, sendWithToken } from "./token.ts";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const COPILOT_CHAT_URL = "https://api.githubcopilot.com/chat/completions";
const COPILOT_RESPONSES_URL = "https://api.githubcopilot.com/v1/responses";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function estimateInputTokens(req: ProxyRequest): number {
  const parts: string[] = [];
  if (req.system) parts.push(req.system);
  for (const msg of req.messages) {
    if (typeof msg.content === "string") {
      parts.push(msg.content);
    } else {
      for (const block of msg.content) {
        if (block.type === "text") parts.push(block.text);
      }
    }
  }
  return Math.ceil(parts.join("\n\n").length / 4);
}

function buildHeaders(
  copilotToken: string,
  isAgentCall: boolean,
): Record<string, string> {
  return {
    Authorization: `Bearer ${copilotToken}`,
    "Content-Type": "application/json",
    "editor-version": `vscode/${VSCODE_VERSION}`,
    "editor-plugin-version": `copilot-chat/${COPILOT_PLUGIN_VERSION}`,
    "user-agent": `GitHubCopilotChat/${COPILOT_PLUGIN_VERSION}`,
    "copilot-integration-id": "vscode-chat",
    "openai-intent": "conversation-panel",
    "x-github-api-version": COPILOT_API_VERSION,
    "x-request-id": crypto.randomUUID(),
    "x-vscode-user-agent-library-version": "electron-fetch",
    "X-Initiator": isAgentCall ? "agent" : "user",
  };
}

function toOpenAIMessages(req: ProxyRequest): OpenAIMessage[] {
  const messages: OpenAIMessage[] = [];
  if (req.system) {
    messages.push({ role: "system", content: req.system });
  }
  for (const msg of req.messages) {
    if (typeof msg.content === "string") {
      messages.push({ role: msg.role, content: msg.content });
      continue;
    }

    const blocks = msg.content;

    if (msg.role === "assistant") {
      const textParts: string[] = [];
      const toolCalls: NonNullable<OpenAIMessage["tool_calls"]> = [];

      for (const block of blocks) {
        if (block.type === "text") {
          textParts.push(block.text);
        } else if (block.type === "tool_use") {
          toolCalls.push({
            id: block.id,
            type: "function",
            function: {
              name: block.name,
              arguments: JSON.stringify(block.input),
            },
          });
        }
      }

      const message: OpenAIMessage = {
        role: "assistant",
        content: textParts.length > 0 ? textParts.join("\n") : null,
      };
      if (toolCalls.length > 0) {
        message.tool_calls = toolCalls;
      }
      messages.push(message);
    } else {
      // user role: separate text blocks from tool_result blocks
      const textParts: string[] = [];

      for (const block of blocks) {
        if (block.type === "text") {
          textParts.push(block.text);
        } else if (block.type === "tool_result") {
          // tool_result becomes a role:"tool" message
          let resultContent: string;
          if (typeof block.content === "string") {
            resultContent = block.content;
          } else {
            resultContent = block.content
              .filter((b): b is TextContentBlock => b.type === "text")
              .map((b) => b.text)
              .join("\n");
          }
          messages.push({
            role: "tool",
            tool_call_id: block.tool_use_id,
            content: resultContent,
          });
        }
      }

      if (textParts.length > 0) {
        messages.push({ role: "user", content: textParts.join("\n") });
      }
    }
  }
  return messages;
}

function toOpenAITools(tools: Tool[]): OpenAITool[] {
  return tools
    .filter((tool) => typeof tool.name === "string" && tool.name.length > 0)
    .map((tool) => ({
      type: "function" as const,
      function: {
        name: tool.name,
        ...(tool.description && { description: tool.description }),
        parameters: tool.input_schema,
      },
    }));
}

function toOpenAIToolChoice(
  choice: ToolChoice,
): OpenAIChatRequest["tool_choice"] {
  if (choice.type === "auto") return "auto";
  if (choice.type === "any") return "required";
  if (choice.type === "none") return "none";
  return { type: "function", function: { name: choice.name } };
}

function toOpenAIToolFields({
  tools,
  tool_choice,
}: ProxyRequest): Pick<OpenAIChatRequest, "tools" | "tool_choice"> {
  const hasTools = tools && tools.length > 0;
  // OpenAI's API refuses a tool_choice in a request without tools.
  const isRedundantNone = tool_choice?.type === "none" && !hasTools;
  return {
    ...(hasTools && { tools: toOpenAITools(tools) }),
    ...(tool_choice &&
      !isRedundantNone && { tool_choice: toOpenAIToolChoice(tool_choice) }),
  };
}

function isAgentCall(req: ProxyRequest): boolean {
  return req.messages.some((m) => m.role === "assistant");
}

// ---------------------------------------------------------------------------
// 429 Retry with exponential backoff
// ---------------------------------------------------------------------------

const RETRY_DELAYS_MS = [100, 200];

/**
 * Sends the request again if Copilot answers 429 without a Retry-After. With
 * one, a retry this soon is refused too, so the client must wait.
 */
async function fetchWithRetry(
  url: string,
  init: RequestInit,
): Promise<Response> {
  for (const delay of RETRY_DELAYS_MS) {
    const response = await fetch(url, init);
    if (response.status !== 429 || response.headers.has("Retry-After")) {
      return response;
    }
    await response.body?.cancel();
    await new Promise((r) => setTimeout(r, delay));
  }
  return await fetch(url, init);
}

function isModelAccessDenied(status: number, errorBody: string): boolean {
  if (status !== 400 && status !== 403) return false;

  const normalized = errorBody.toLowerCase();
  return [
    "may not have access",
    "do not have access",
    "does not have access",
    "not allowed to use this model",
    "model is not available to you",
    "no access to model",
  ].some((needle) => normalized.includes(needle));
}

function isModelNotSupported(status: number, errorBody: string): boolean {
  if (status !== 400) return false;

  const normalized = errorBody.toLowerCase();
  return (
    normalized.includes("model_not_supported") ||
    normalized.includes("requested model is not supported")
  );
}

interface ModelAttemptResult {
  ok: boolean;
  /** Where the last request went, which decides the form of the answer. */
  endpoint: ModelCandidate["endpoint"];
  response?: Response;
  status: number;
  errorBody: string;
}

/**
 * Whether another model can help. After a 503 it seldom does, because an outage
 * usually affects them all.
 */
function shouldTryAnotherModel(status: number, errorBody: string): boolean {
  return (
    isModelAccessDenied(status, errorBody) ||
    isModelNotSupported(status, errorBody)
  );
}

function toChatRequest(
  request: ProxyRequest,
  stream: boolean,
): OpenAIChatRequest {
  return {
    model: request.model,
    messages: toOpenAIMessages(request),
    max_tokens: request.max_tokens ?? 4096,
    stream,
    ...(stream && { stream_options: { include_usage: true } }),
    ...(request.temperature !== undefined && {
      temperature: request.temperature,
    }),
    ...(request.top_p !== undefined && { top_p: request.top_p }),
    ...toOpenAIToolFields(request),
  };
}

function toCopilotRequest(
  request: ProxyRequest,
  { id, endpoint, isReplacement }: ModelCandidate,
  stream: boolean,
  copilotToken: string,
): { url: string; headers: Record<string, string>; body: string } {
  const headers = buildHeaders(copilotToken, isAgentCall(request));
  if (endpoint === "/chat/completions") {
    const body = { ...toChatRequest(request, stream), model: id };
    return { url: COPILOT_CHAT_URL, headers, body: JSON.stringify(body) };
  }
  // Each model has its own values for the effort.
  const body = toResponsesRequest(
    isReplacement ? { ...request, reasoning_effort: undefined } : request,
    stream,
  );
  return {
    url: COPILOT_RESPONSES_URL,
    headers: hasImages(body)
      ? { ...headers, "Copilot-Vision-Request": "true" }
      : headers,
    body: JSON.stringify({ model: id, ...body }),
  };
}

/**
 * @throws {CopilotError} if Copilot refuses every model and has the first one
 * only on /responses.
 */
async function postWithModelFallback(
  request: ProxyRequest,
  stream: boolean,
  copilotToken: string,
  opts?: ChatOptions,
): Promise<ModelAttemptResult> {
  const resolved = await resolveModelCandidates(request.model, {
    token: opts?.token,
    passUnknownNames: opts?.passUnknownNames,
  });
  const mustKeepModel =
    opts?.keepResponsesModel && resolved[0].endpoint === "/responses";
  const candidates = mustKeepModel ? [resolved[0]] : resolved;

  for (let index = 0; index < candidates.length; index++) {
    const candidate = candidates[index];
    const { endpoint } = candidate;
    const send = (token: string) => {
      const { url, headers, body } = toCopilotRequest(
        request,
        candidate,
        stream,
        token,
      );
      return fetchWithRetry(url, {
        method: "POST",
        headers,
        body,
        signal: opts?.signal,
      });
    };
    const response = await sendWithToken(copilotToken, send, opts);

    if (response.ok) {
      return {
        ok: true,
        endpoint,
        response,
        status: response.status,
        errorBody: "",
      };
    }

    const errorBody = await response.text().catch(() => "");
    const canRetry =
      index < candidates.length - 1 &&
      shouldTryAnotherModel(response.status, errorBody);
    if (canRetry) {
      continue;
    }

    if (candidates[0].endpoint === "/responses") {
      throw CopilotError.fromResponse(response, errorBody);
    }
    return {
      ok: false,
      endpoint,
      status: response.status,
      errorBody,
    };
  }

  return {
    ok: false,
    endpoint: "/chat/completions",
    status: 503,
    errorBody: "No compatible Copilot model available",
  };
}

// ---------------------------------------------------------------------------
// Token counting (for /v1/messages/count_tokens endpoint)
// ---------------------------------------------------------------------------

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function messagesToText(request: {
  system?: string;
  messages: { role: string; content: unknown }[];
}): string {
  const parts: string[] = [];
  if (request.system) {
    parts.push(`System: ${request.system}`);
  }
  for (const msg of request.messages) {
    const label = msg.role === "user" ? "User" : "Assistant";
    if (typeof msg.content === "string") {
      parts.push(`${label}: ${msg.content}`);
    } else if (Array.isArray(msg.content)) {
      const text = msg.content
        .filter(
          (b): b is { type: "text"; text: string } =>
            typeof b === "object" &&
            b !== null &&
            "type" in b &&
            b.type === "text",
        )
        .map((b) => b.text)
        .join(" ");
      if (text) parts.push(`${label}: ${text}`);
    }
  }
  return parts.join("\n\n");
}

export function countTokens(request: {
  model: string;
  messages: { role: string; content: unknown }[];
  system?: string;
}): {
  id: string;
  type: string;
  role: string;
  content: never[];
  model: string;
  stop_reason: null;
  stop_sequence: null;
  usage: { input_tokens: number; output_tokens: number };
} {
  const tokens = estimateTokens(messagesToText(request));

  return {
    id: generateMessageId(),
    type: "message",
    role: "assistant",
    content: [],
    model: request.model,
    stop_reason: null,
    stop_sequence: null,
    usage: {
      input_tokens: tokens,
      output_tokens: 0,
    },
  };
}

// ---------------------------------------------------------------------------
// Non-streaming chat
// ---------------------------------------------------------------------------

export interface ChatOptions extends ResolveModelOptions {
  getGitHubToken?: () => Promise<string>;
  /**
   * Stops the request to Copilot, such as when the client disconnects. Requests
   * for a token or model list continue, because their results are cached for
   * other clients.
   */
  signal?: AbortSignal;
  /**
   * Tries no other model if Copilot has the requested one only on /responses.
   */
  keepResponsesModel?: boolean;
}

/**
 * Asks Copilot for an answer. If it refuses a chat model, that is the text of
 * the answer.
 *
 * @throws {CopilotError} if it refuses a model that it has only on /responses,
 * or if the answer of such a model fails.
 */
export async function chat(
  request: ProxyRequest,
  opts?: ChatOptions,
): Promise<ProxyResponse> {
  const copilotToken = await getToken({ getGitHubToken: opts?.getGitHubToken });

  const result = await postWithModelFallback(
    request,
    false,
    copilotToken.token,
    opts,
  );

  if (!result.ok) {
    const errorType = statusToAnthropicError(result.status);
    return {
      id: generateMessageId(),
      type: "message",
      role: "assistant",
      content: [
        {
          type: "text",
          text: `Error: ${errorType} (HTTP ${result.status})${
            result.errorBody ? ` — ${result.errorBody}` : ""
          }`,
        },
      ],
      model: request.model,
      stop_reason: null,
      stop_sequence: null,
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    };
  }

  if (result.endpoint === "/responses") {
    return fromResponsesAnswer(await result.response!.json(), request.model);
  }

  const data = (await result.response!.json()) as OpenAIChatResponse;
  const choice = data.choices[0];

  const contentBlocks: ContentBlock[] = [];

  if (choice.message.content) {
    contentBlocks.push({ type: "text", text: choice.message.content });
  }

  if (choice.message.tool_calls) {
    for (const toolCall of choice.message.tool_calls) {
      let input: Record<string, unknown>;
      try {
        input = JSON.parse(toolCall.function.arguments) as Record<
          string,
          unknown
        >;
      } catch {
        input = { _raw: toolCall.function.arguments };
      }
      contentBlocks.push({
        type: "tool_use",
        id: toolCall.id,
        name: toolCall.function.name,
        input,
      });
    }
  }

  return {
    id: generateMessageId(),
    type: "message",
    role: "assistant",
    content: contentBlocks,
    model: request.model,
    stop_reason: finishReasonToStopReason(choice.finish_reason),
    stop_sequence: null,
    usage: {
      input_tokens: data.usage.prompt_tokens,
      output_tokens: data.usage.completion_tokens,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
  };
}

// ---------------------------------------------------------------------------
// Streaming chat
// ---------------------------------------------------------------------------

/**
 * Streams Copilot's answer. It reads from Copilot only when the caller asks for
 * the next event. A caller that stops early must call `return()`, as `for await`
 * does, which stops the request to Copilot. Errors are as for {@link chat}.
 */
export async function* chatStream(
  request: ProxyRequest,
  opts?: ChatOptions,
): AsyncGenerator<StreamEvent, void> {
  const copilotToken = await getToken({ getGitHubToken: opts?.getGitHubToken });

  const result = await postWithModelFallback(
    request,
    true,
    copilotToken.token,
    opts,
  );

  if (!result.ok) {
    // Emit a minimal stream with the error, then close
    const errorType = statusToAnthropicError(result.status);
    const messageId = generateMessageId();

    yield {
      type: "message_start",
      message: {
        id: messageId,
        type: "message",
        role: "assistant",
        model: request.model,
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    };
    yield {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text" },
    };
    yield {
      type: "content_block_delta",
      index: 0,
      delta: {
        type: "text_delta",
        text: `Error: ${errorType} (HTTP ${result.status})${
          result.errorBody ? ` — ${result.errorBody}` : ""
        }`,
      },
    };
    yield { type: "content_block_stop", index: 0 };
    yield {
      type: "message_delta",
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
      delta: { type: "stop_reason", stop_reason: "end_turn" },
    };
    yield { type: "message_stop" };
    return;
  }

  if (result.endpoint === "/responses") {
    yield* fromResponsesStream(result.response!.body!, {
      model: request.model,
      estimatedInputTokens: estimateInputTokens(request),
      signal: opts?.signal,
    });
    return;
  }

  const reader = result.response!.body!.getReader();
  // Stops Copilot's answer even if fetch no longer watches the signal.
  opts?.signal?.addEventListener("abort", () => {
    reader.cancel().catch(() => {});
  });

  let headerEmitted = false;
  let doneEmitted = false;
  const messageId = generateMessageId();
  const estimatedInputTokens = estimateInputTokens(request);
  let pendingStopReason: "end_turn" | "max_tokens" | "tool_use" | null = null;
  let actualInputTokens = estimatedInputTokens;
  let actualOutputTokens = 0;

  // Content block tracking
  let nextBlockIndex = 0;
  let textBlockIndex = -1;
  // Maps OpenAI tool_call index → { anthropic block index, id, name }
  const toolCallBlocks = new Map<
    number,
    { index: number; id: string; name: string }
  >();

  function* emitHeader(): Generator<StreamEvent, void> {
    if (headerEmitted) return;
    headerEmitted = true;
    yield {
      type: "message_start",
      message: {
        id: messageId,
        type: "message",
        role: "assistant",
        model: request.model,
        usage: {
          input_tokens: estimatedInputTokens,
          output_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    };
  }

  function* emitDone(
    stopReason: "end_turn" | "max_tokens" | "tool_use" | null,
  ): Generator<StreamEvent, void> {
    if (doneEmitted) return;
    doneEmitted = true;

    // Close all open content blocks in index order
    const openIndices: number[] = [];
    if (textBlockIndex >= 0) openIndices.push(textBlockIndex);
    for (const info of toolCallBlocks.values()) openIndices.push(info.index);
    openIndices.sort((a, b) => a - b);
    for (const idx of openIndices) {
      yield { type: "content_block_stop", index: idx };
    }

    yield {
      type: "message_delta",
      usage: {
        input_tokens: actualInputTokens,
        output_tokens: actualOutputTokens,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
      delta: { type: "stop_reason", stop_reason: stopReason ?? "end_turn" },
    };
    yield { type: "message_stop" };
  }

  function* processLine(line: string): Generator<StreamEvent, void> {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return;

    const data = trimmed.slice("data:".length).trim();

    if (data === "[DONE]") {
      yield* emitHeader();
      yield* emitDone(pendingStopReason ?? "end_turn");
      return;
    }

    let chunk: OpenAIStreamChunk;
    try {
      chunk = JSON.parse(data) as OpenAIStreamChunk;
    } catch {
      return;
    }

    const choice = chunk.choices[0];
    // Usage-only chunk (choices is empty, usage is present) — capture actual counts
    if (!choice) {
      if (chunk.usage) {
        actualInputTokens = chunk.usage.prompt_tokens;
        actualOutputTokens = chunk.usage.completion_tokens;
      }
      return;
    }

    const { delta, finish_reason } = choice;

    // Handle text content
    if (delta.content) {
      yield* emitHeader();
      if (textBlockIndex < 0) {
        textBlockIndex = nextBlockIndex++;
        yield {
          type: "content_block_start",
          index: textBlockIndex,
          content_block: { type: "text" },
        };
      }
      yield {
        type: "content_block_delta",
        index: textBlockIndex,
        delta: { type: "text_delta", text: delta.content },
      };
    }

    // Handle tool call deltas
    if (delta.tool_calls) {
      yield* emitHeader();
      for (const tcDelta of delta.tool_calls) {
        const tcIndex = tcDelta.index;

        if (!toolCallBlocks.has(tcIndex)) {
          // First chunk for this tool call — start the block
          const blockIndex = nextBlockIndex++;
          const id = tcDelta.id ?? `tool_${blockIndex}`;
          const name = tcDelta.function?.name ?? "";
          toolCallBlocks.set(tcIndex, { index: blockIndex, id, name });
          yield {
            type: "content_block_start",
            index: blockIndex,
            content_block: { type: "tool_use", id, name, input: {} },
          };
        }

        if (tcDelta.function?.arguments) {
          const blockInfo = toolCallBlocks.get(tcIndex)!;
          yield {
            type: "content_block_delta",
            index: blockInfo.index,
            delta: {
              type: "input_json_delta",
              partial_json: tcDelta.function.arguments,
            },
          };
        }
      }
    }

    if (finish_reason) {
      yield* emitHeader();
      // Defer emitDone — wait for the usage chunk that follows finish_reason
      pendingStopReason = finishReasonToStopReason(finish_reason);
    }
  }

  const decoder = new TextDecoder();
  let unfinishedLine = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      const text = unfinishedLine + decoder.decode(value, { stream: true });
      const lines = text.split("\n");
      unfinishedLine = lines.pop() ?? "";
      for (const line of lines) yield* processLine(line);
    }
    // The last line may not end with a newline.
    yield* processLine(unfinishedLine);
  } catch (err) {
    // The connection can break between the last line and its newline.
    yield* processLine(unfinishedLine);
    throw err;
  } finally {
    reader.cancel().catch(() => {});
  }
  opts?.signal?.throwIfAborted();

  // Flush if [DONE] was never received
  yield* emitHeader();
  yield* emitDone("end_turn");
}

// ---------------------------------------------------------------------------
// Direct Responses API proxy
// ---------------------------------------------------------------------------

/**
 * Proxy a request directly to Copilot's /v1/responses endpoint, injecting
 * auth headers. Returns the raw Response so the caller can stream it back
 * to the client without any translation overhead.
 *
 * Use this from the gateway /v1/responses handler instead of the
 * openAIToAnthropic → chatStream path, which double-converts and loses
 * fidelity (especially for tools and responses-only models).
 */
export async function proxyResponses(
  body: Record<string, unknown>,
  opts?: ChatOptions & { candidateModels?: string[]; isAgentCall?: boolean },
): Promise<Response> {
  const tokenData = await getToken({ getGitHubToken: opts?.getGitHubToken });
  const requestedModel = typeof body.model === "string" ? body.model : "";
  const candidates = opts?.candidateModels?.length
    ? opts.candidateModels
    : [requestedModel];

  for (let index = 0; index < candidates.length; index++) {
    const candidate = candidates[index];
    const send = (token: string) =>
      fetchWithRetry(COPILOT_RESPONSES_URL, {
        method: "POST",
        headers: {
          ...buildHeaders(token, opts?.isAgentCall ?? false),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          ...body,
          model: candidate,
        }),
        signal: opts?.signal,
      });
    const response = await sendWithToken(tokenData.token, send, opts);

    if (response.ok) {
      return response;
    }

    const errorBody = await response
      .clone()
      .text()
      .catch(() => "");
    opts?.signal?.throwIfAborted();
    const canRetry =
      index < candidates.length - 1 &&
      shouldTryAnotherModel(response.status, errorBody);
    if (canRetry) {
      await response.body?.cancel();
      continue;
    }

    return response;
  }

  return new Response("No compatible Copilot model available", {
    status: 503,
    headers: { "Content-Type": "text/plain" },
  });
}
