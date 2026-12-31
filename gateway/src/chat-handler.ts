import { chat, chatStream } from "../../providers/src/mod.ts";
import {
  anthropicStreamEventToOpenAI,
  anthropicToOpenAI,
  makeStreamState,
  openAIToAnthropic,
} from "./openai-translate.ts";
import {
  openAIServiceUnavailable,
  parseOpenAIRequestBody,
  resolveOpenAIModel,
  validateOpenAIModelField,
} from "./openai-handler-utils.ts";
import { isNonEmptyArray } from "./request-utils.ts";
import {
  jsonResponse,
  openAIErrorBody,
  openAIErrorResponse,
} from "./response-utils.ts";
import type { OpenAIChatRequest, ProxyRequest } from "./types.ts";
import { eventStreamResponse } from "./event-stream.ts";
import { detectAgentHint } from "./agent-hint.ts";

export async function handleChatCompletions(req: Request): Promise<Response> {
  const bodyOrResponse = await parseOpenAIRequestBody(req);
  if (bodyOrResponse instanceof Response) return bodyOrResponse;
  const body = bodyOrResponse;

  const modelError = validateOpenAIModelField(body);
  if (modelError) return modelError;

  if (!isNonEmptyArray(body.messages)) {
    return openAIErrorResponse(
      400,
      "messages is required and must be non-empty",
      "invalid_request_error",
      "invalid_value",
    );
  }

  const openAIReq = body as unknown as OpenAIChatRequest;
  const resolvedModelOrResponse = await resolveOpenAIModel(
    openAIReq.model,
    "chat_completions",
    "/v1/chat/completions",
    {
      requestBody: body,
      agentHint: detectAgentHint(req.headers.get("user-agent")),
    },
  );
  if (resolvedModelOrResponse instanceof Response) {
    return resolvedModelOrResponse;
  }
  const resolvedModel = resolvedModelOrResponse;

  const anthropicReq: ProxyRequest = {
    ...openAIToAnthropic(openAIReq),
    model: resolvedModel,
  };

  if (anthropicReq.stream) {
    const includeUsage = openAIReq.stream_options?.include_usage === true;
    return eventStreamResponse(
      streamChunks(anthropicReq, includeUsage, req.signal),
    );
  }

  try {
    const anthropicResp = await chat(anthropicReq, {
      signal: req.signal,
      passUnknownNames: true,
    });
    const openAIResp = anthropicToOpenAI(anthropicResp, resolvedModel);
    return jsonResponse(openAIResp);
  } catch (err) {
    return openAIServiceUnavailable(err);
  }
}

async function* streamChunks(
  request: ProxyRequest,
  includeUsage: boolean,
  signal: AbortSignal,
): AsyncGenerator<string, void> {
  const state = makeStreamState(request.model, { includeUsage });
  try {
    for await (const event of chatStream(request, {
      signal,
      passUnknownNames: true,
    })) {
      const chunk = anthropicStreamEventToOpenAI(event, state);
      if (chunk) yield chunk;
    }
  } catch (err) {
    const errorBody = openAIErrorBody(
      err instanceof Error ? err.message : "Service unavailable",
      "api_error",
      "service_unavailable",
    );
    yield `data: ${JSON.stringify(errorBody)}\n\n`;
  }
}
