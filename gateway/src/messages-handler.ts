import {
  chat,
  chatStream,
  CopilotError,
  countTokens,
  statusToAnthropicError,
} from "../../providers/src/mod.ts";
import {
  isNonEmptyArray,
  isNonEmptyString,
  isRecord,
  readJsonBody,
} from "./request-utils.ts";
import { errorResponse, jsonResponse, retryHeaders } from "./response-utils.ts";
import { eventStreamResponse } from "./event-stream.ts";
import { toStreamEvent } from "./transform.ts";
import type {
  ErrorResponse,
  Message,
  ProxyRequest,
  StreamEvent,
} from "./types.ts";
import { validateRequest } from "./types.ts";
import { DEFAULT_CONFIG, loadConfig } from "./store.ts";
import { resolveAutoModel } from "./auto-router.ts";
import { detectAgentHint } from "./agent-hint.ts";
import { log, summarizeLogText } from "./log.ts";

export async function handleMessages(req: Request): Promise<Response> {
  const body = await readJsonBody(req);
  if (body === null) {
    return errorResponse(
      400,
      "invalid_request_error",
      "Invalid JSON body",
      null,
    );
  }

  const validation = validateRequest(body);
  if (!validation.valid) {
    return errorResponse(
      400,
      validation.error!.error.type,
      validation.error!.error.message,
      validation.error!.error.param,
    );
  }

  const requestInput = body as ProxyRequest;
  let request = requestInput;

  if (request.model === "auto") {
    const config = await loadConfig().catch(() => DEFAULT_CONFIG);
    const decision = await resolveAutoModel({
      endpoint: "messages",
      requestBody: body as Record<string, unknown>,
      agentHint: detectAgentHint(req.headers.get("user-agent")),
      autoRouting: config.autoRouting,
    });

    if (decision.rejected) {
      return errorResponse(
        400,
        "invalid_request_error",
        decision.rejectReason ?? 'Unable to resolve model "auto"',
        "model",
      );
    }

    if (config.autoRouting.logDecisions) {
      await log("debug", "Anthropic auto model resolved", {
        endpoint: "/v1/messages",
        requestedModel: "auto",
        resolvedModel: decision.resolvedModel,
        strategy: decision.strategy,
        reasons: decision.reasons,
        tier: decision.tier,
      });
    }

    request = { ...request, model: decision.resolvedModel };
  }

  try {
    const options = { signal: req.signal };
    if (request.stream) {
      return await eventStreamResponse(
        toServerSentEvents(await chatStream(request, options)),
      );
    }
    return jsonResponse(await chat(request, options));
  } catch (err) {
    const status = err instanceof CopilotError ? err.status : 503;
    const errorBody = toErrorBody(err);
    if (!req.signal.aborted) {
      await log("warn", "messages: request failed", {
        status,
        message: summarizeLogText(errorBody.error.message),
      });
    }
    return jsonResponse(errorBody, status, retryHeaders(err));
  }
}

function toErrorBody(err: unknown): ErrorResponse {
  return {
    type: "error",
    error: {
      type: anthropicErrorType(err),
      message: err instanceof Error ? err.message : "Copilot unavailable",
      param: null,
    },
  };
}

function anthropicErrorType(err: unknown): string {
  return err instanceof CopilotError
    ? statusToAnthropicError(err.status)
    : "service_error";
}

async function* toServerSentEvents(
  events: AsyncGenerator<StreamEvent, void>,
): AsyncGenerator<string, void> {
  try {
    for await (const event of events) yield toStreamEvent(event);
  } catch (err) {
    yield `event: error\ndata: ${JSON.stringify(toErrorBody(err))}\n\n`;
  }
}

export async function handleCountTokens(req: Request): Promise<Response> {
  const body = await readJsonBody(req);
  if (body === null) {
    return errorResponse(
      400,
      "invalid_request_error",
      "Invalid JSON body",
      null,
    );
  }

  if (!isRecord(body)) {
    return errorResponse(
      400,
      "invalid_request_error",
      "Request body is required",
      null,
    );
  }

  if (!isNonEmptyString(body.model)) {
    return errorResponse(
      400,
      "invalid_request_error",
      "model is required",
      "model",
    );
  }

  if (!isNonEmptyArray<Message>(body.messages)) {
    return errorResponse(
      400,
      "invalid_request_error",
      "messages is required",
      "messages",
    );
  }

  try {
    const response = countTokens({
      model: body.model,
      messages: body.messages,
    });
    return jsonResponse(response);
  } catch (err) {
    return errorResponse(
      503,
      "service_error",
      err instanceof Error ? err.message : "Copilot unavailable",
      null,
    );
  }
}
