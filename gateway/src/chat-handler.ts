import { chat, type ChatOptions, chatStream } from "../../providers/src/mod.ts";
import {
  anthropicStreamEventToOpenAI,
  anthropicToOpenAI,
  makeStreamState,
  openAIToAnthropic,
} from "./openai-translate.ts";
import {
  parseOpenAIRequestBody,
  resolveOpenAIModelCandidates,
  toOpenAIFailure,
  validateOpenAIModelField,
} from "./openai-handler-utils.ts";
import { isNonEmptyArray } from "./request-utils.ts";
import { jsonResponse, openAIErrorResponse } from "./response-utils.ts";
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
  const resolutionOrResponse = await resolveOpenAIModelCandidates(
    openAIReq.model,
    "chat_completions",
    "/v1/chat/completions",
    {
      requestBody: body,
      agentHint: detectAgentHint(req.headers.get("user-agent")),
    },
  );
  if (resolutionOrResponse instanceof Response) {
    return resolutionOrResponse;
  }
  const { resolvedModel, isStrict, strategy } = resolutionOrResponse;
  const options: ChatOptions = {
    signal: req.signal,
    passUnknownNames: true,
    keepResponsesModel: isStrict,
  };

  const anthropicReq: ProxyRequest = {
    ...openAIToAnthropic(openAIReq),
    model: resolvedModel,
    // Each model has its own values for the effort.
    ...(strategy === "family-fallback" && { reasoning_effort: undefined }),
  };

  if (anthropicReq.stream) {
    const includeUsage = openAIReq.stream_options?.include_usage === true;
    return eventStreamResponse(
      streamChunks(anthropicReq, includeUsage, options),
    );
  }

  try {
    const anthropicResp = await chat(anthropicReq, options);
    const openAIResp = anthropicToOpenAI(anthropicResp, resolvedModel);
    return jsonResponse(openAIResp);
  } catch (err) {
    const { status, body } = toOpenAIFailure(err);
    return jsonResponse(body, status);
  }
}

async function* streamChunks(
  request: ProxyRequest,
  includeUsage: boolean,
  options: ChatOptions,
): AsyncGenerator<string, void> {
  const state = makeStreamState(request.model, { includeUsage });
  try {
    for await (const event of chatStream(request, options)) {
      const chunk = anthropicStreamEventToOpenAI(event, state);
      if (chunk) yield chunk;
    }
  } catch (err) {
    yield `data: ${JSON.stringify(toOpenAIFailure(err).body)}\n\n`;
  }
}
