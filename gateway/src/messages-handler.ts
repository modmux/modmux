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
import { errorResponse, jsonResponse } from "./response-utils.ts";
import { eventStreamResponse } from "./event-stream.ts";
import { toStreamEvent } from "./transform.ts";
import type { Message, ProxyRequest } from "./types.ts";
import { validateRequest } from "./types.ts";
import { DEFAULT_CONFIG, loadConfig } from "./store.ts";
import { resolveAutoModel } from "./auto-router.ts";
import { detectAgentHint } from "./agent-hint.ts";
import { log } from "./log.ts";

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

  if (request.stream) {
    return eventStreamResponse(streamEvents(request, req.signal));
  }

  try {
    const response = await chat(request, { signal: req.signal });
    return jsonResponse(response);
  } catch (err) {
    if (!req.signal.aborted) {
      console.error("Request Chat Error:", "400", err);
    }
    if (err instanceof CopilotError) {
      return errorResponse(
        err.status,
        anthropicErrorType(err),
        err.message,
        null,
      );
    }
    return errorResponse(
      503,
      "service_error",
      err instanceof Error ? err.message : "Copilot unavailable",
      null,
    );
  }
}

function anthropicErrorType(err: unknown): string {
  return err instanceof CopilotError
    ? statusToAnthropicError(err.status)
    : "service_error";
}

async function* streamEvents(
  request: ProxyRequest,
  signal: AbortSignal,
): AsyncGenerator<string, void> {
  try {
    for await (const event of chatStream(request, { signal })) {
      yield toStreamEvent(event);
    }
  } catch (err) {
    const errorEvent = {
      type: "error",
      error: {
        type: anthropicErrorType(err),
        message: err instanceof Error ? err.message : "Internal server error",
        param: null,
      },
    };
    yield `event: error\ndata: ${JSON.stringify(errorEvent)}\n\n`;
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
