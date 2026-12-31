export interface TextContentBlock {
  type: "text";
  text: string;
}

export interface ImageContentBlock {
  type: "image";
  source:
    | { type: "base64"; media_type: string; data: string }
    | { type: "url"; url: string }
    | { type: "file" };
}

export interface ToolUseContentBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ToolResultContentBlock {
  type: "tool_result";
  tool_use_id: string;
  content: string | (TextContentBlock | ImageContentBlock)[];
  is_error?: boolean;
}

export type ContentBlock =
  | TextContentBlock
  | ImageContentBlock
  | ToolUseContentBlock
  | ToolResultContentBlock;

export interface Message {
  role: "user" | "assistant";
  content: string | ContentBlock[];
}

export interface ToolInputSchema {
  type: "object";
  properties?: Record<string, unknown>;
  required?: string[];
  [key: string]: unknown;
}

export interface Tool {
  name: string;
  description?: string;
  input_schema: ToolInputSchema;
}

export type ToolChoice =
  | { type: "auto" }
  | { type: "any" }
  | { type: "none" }
  | { type: "tool"; name: string };

export interface ProxyRequest {
  model: string;
  messages: Message[];
  /** Without it, chat models get a limit of 4096. */
  max_tokens?: number;
  /** Counts reasoning too. Only for models that Copilot has on /responses alone. */
  max_completion_tokens?: number;
  /** Only for models that Copilot has on /responses alone. */
  reasoning_effort?: string;
  system?: string;
  stream?: boolean;
  temperature?: number;
  top_p?: number;
  tools?: Tool[];
  tool_choice?: ToolChoice;
}

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

export interface ProxyResponse {
  id: string;
  type: "message";
  role: "assistant";
  content: ContentBlock[];
  model: string;
  stop_reason: "end_turn" | "max_tokens" | "tool_use" | "refusal" | null;
  stop_sequence: string | null;
  usage: Usage;
}

export interface ErrorDetail {
  type: string;
  message: string;
  param: string | null;
}

export interface ErrorResponse {
  type: "error";
  error: ErrorDetail;
}

export type StreamEventType =
  | "message_start"
  | "content_block_start"
  | "content_block_delta"
  | "content_block_stop"
  | "message_delta"
  | "message_stop";

export interface StreamEvent {
  type: StreamEventType;
  index?: number;
  content_block?:
    | {
        type: "text";
      }
    | {
        type: "tool_use";
        id: string;
        name: string;
        input: Record<string, unknown>;
      };
  delta?:
    | {
        type: "text_delta";
        text: string;
      }
    | {
        type: "input_json_delta";
        partial_json: string;
      }
    | {
        type: "stop_reason";
        stop_reason: string;
      };
  usage?: Usage;
  message?: {
    id: string;
    type: "message";
    role: "assistant";
    model: string;
    usage: Usage;
  };
}

export interface CountTokensResponse {
  id: string;
  type: "message";
  role: "assistant";
  content: ContentBlock[];
  model: string;
  stop_reason: null;
  stop_sequence: null;
  usage: Usage;
}

export function validateRequest(req: unknown): {
  valid: boolean;
  error?: ErrorResponse;
} {
  if (!req || typeof req !== "object") {
    return {
      valid: false,
      error: {
        type: "error",
        error: {
          type: "invalid_request_error",
          message: "Request body is required",
          param: null,
        },
      },
    };
  }

  const r = req as Record<string, unknown>;

  if (typeof r.model !== "string" || r.model === "") {
    return {
      valid: false,
      error: {
        type: "error",
        error: {
          type: "invalid_request_error",
          message: "model is required",
          param: "model",
        },
      },
    };
  }

  if (!Array.isArray(r.messages) || r.messages.length === 0) {
    return {
      valid: false,
      error: {
        type: "error",
        error: {
          type: "invalid_request_error",
          message: "messages is required and must be non-empty",
          param: "messages",
        },
      },
    };
  }

  if (typeof r.max_tokens !== "number" || r.max_tokens <= 0) {
    return {
      valid: false,
      error: {
        type: "error",
        error: {
          type: "invalid_request_error",
          message: "max_tokens must be a positive integer",
          param: "max_tokens",
        },
      },
    };
  }

  return { valid: true };
}

export function generateMessageId(): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let id = "msg_modmux_";
  for (let i = 0; i < 12; i++) {
    id += chars[Math.floor(Math.random() * chars.length)];
  }
  return id;
}

// ---------------------------------------------------------------------------
// OpenAI-compatible types
// ---------------------------------------------------------------------------

export type OpenAIContentPart =
  | { type: "text"; text: string }
  | { type: "refusal"; refusal: string }
  | { type: "image_url"; image_url?: { url?: string } }
  | { type: "input_audio" | "file" };

/** A message in a request. */
export interface OpenAIChatRequestMessage {
  role: "system" | "developer" | "user" | "assistant" | "tool";
  content?: string | OpenAIContentPart[] | null;
  name?: string;
  tool_call_id?: string;
  tool_calls?: OpenAIToolCall[];
}

/** The message in an answer. */
export interface OpenAIChatMessage {
  role: "assistant";
  content: string | null;
  tool_calls?: OpenAIToolCall[];
}

export interface OpenAIToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface OpenAIFunction {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

export interface OpenAITool {
  type: "function";
  function: OpenAIFunction;
}

export interface OpenAIChatRequest {
  model: string;
  messages: OpenAIChatRequestMessage[];
  max_tokens?: number;
  max_completion_tokens?: number;
  reasoning_effort?: string;
  temperature?: number;
  top_p?: number;
  stream?: boolean;
  tools?: OpenAITool[];
  tool_choice?:
    | "auto"
    | "none"
    | "required"
    | {
        type: "function";
        function: { name: string };
      };
  stream_options?: { include_usage?: boolean };
}

export interface OpenAIUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details?: { cached_tokens: number };
  completion_tokens_details?: { reasoning_tokens: number };
}

export interface OpenAIChoice {
  index: number;
  message: OpenAIChatMessage;
  finish_reason: "stop" | "length" | "tool_calls" | "content_filter" | null;
}

export interface OpenAIChatResponse {
  id: string;
  object: "chat.completion";
  created: number;
  model: string;
  choices: OpenAIChoice[];
  usage: OpenAIUsage;
}

export interface OpenAIStreamChoice {
  index: number;
  delta: OpenAIStreamDelta;
  finish_reason: "stop" | "length" | "tool_calls" | "content_filter" | null;
}

export interface OpenAIStreamToolCallDelta {
  index: number;
  id?: string;
  type?: "function";
  function?: {
    name?: string;
    arguments?: string;
  };
}

export interface OpenAIStreamDelta {
  role?: "assistant";
  content?: string;
  tool_calls?: OpenAIStreamToolCallDelta[];
}

export interface OpenAIStreamChunk {
  id: string;
  object: "chat.completion.chunk";
  created: number;
  model: string;
  choices: OpenAIStreamChoice[];
  usage?: OpenAIUsage;
}

export interface OpenAIModel {
  id: string;
  object: "model";
  created: number;
  owned_by: string;
}

export interface OpenAIModelList {
  object: "list";
  data: OpenAIModel[];
}

// ---------------------------------------------------------------------------
// OpenAI Responses-compatible types (minimal subset for Codex compatibility)
// ---------------------------------------------------------------------------

export interface OpenAIResponsesInputTextPart {
  type: "input_text" | "text";
  text: string;
}

export interface OpenAIResponsesInputMessage {
  role: "user" | "assistant" | "system";
  content: string | OpenAIResponsesInputTextPart[];
}

/** Tool shape used by the Responses API — flat, not nested under `function`.
 * Built-in types (web_search, code_interpreter, etc.) omit `name`. */
export interface OpenAIResponsesTool {
  type: string;
  name?: string;
  description?: string;
  parameters?: Record<string, unknown>;
  strict?: boolean;
}

/** tool_choice shape used by the Responses API. */
export type OpenAIResponsesToolChoice =
  | "auto"
  | "none"
  | "required"
  | { type: "function"; name: string };

export interface OpenAIResponsesRequest {
  model: string;
  input?: string | OpenAIResponsesInputMessage[];
  max_output_tokens?: number;
  temperature?: number;
  top_p?: number;
  stream?: boolean;
  tools?: OpenAIResponsesTool[];
  tool_choice?: OpenAIResponsesToolChoice;
}
