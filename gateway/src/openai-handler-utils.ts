import { CopilotError } from "@modmux/providers";
import { loadConfig } from "./store.ts";
import { DEFAULT_CONFIG } from "./store.ts";
import { log } from "./log.ts";
import {
  type ModelEndpoint,
  type ModelResolution,
  resolveModelForEndpoint,
} from "./model-resolver.ts";
import { resolveAutoModel } from "./auto-router.ts";
import type { AgentHint } from "./agent-hint.ts";
import { isNonEmptyString, isRecord, readJsonBody } from "./request-utils.ts";
import {
  jsonResponse,
  openAIErrorBody,
  openAIErrorResponse,
  retryHeaders,
} from "./response-utils.ts";

export async function parseOpenAIRequestBody(
  req: Request,
): Promise<Record<string, unknown> | Response> {
  const body = await readJsonBody(req);
  if (body === null) {
    return openAIErrorResponse(
      400,
      "Invalid JSON body",
      "invalid_request_error",
      "invalid_value",
    );
  }

  if (!isRecord(body)) {
    return openAIErrorResponse(
      400,
      "Request body is required",
      "invalid_request_error",
      "invalid_value",
    );
  }

  return body;
}

export function validateOpenAIModelField(
  body: Record<string, unknown>,
): Response | null {
  if (!isNonEmptyString(body.model)) {
    return openAIErrorResponse(
      400,
      "model is required",
      "invalid_request_error",
      "invalid_value",
    );
  }

  return null;
}

export async function resolveOpenAIModelCandidates(
  requestedModel: string,
  endpoint: ModelEndpoint,
  requestPath: string,
  options?: {
    requestBody?: Record<string, unknown>;
    agentHint?: AgentHint;
  },
): Promise<ModelResolution | Response> {
  const config = await loadConfig().catch(() => null);
  const effectiveConfig = config ?? DEFAULT_CONFIG;

  if (requestedModel === "auto") {
    const autoDecision = await resolveAutoModel({
      endpoint,
      requestBody: options?.requestBody ?? {},
      agentHint: options?.agentHint,
      autoRouting: effectiveConfig.autoRouting,
    });

    if (autoDecision.rejected) {
      return openAIErrorResponse(
        400,
        autoDecision.rejectReason ?? "Unable to resolve model:auto",
        "invalid_request_error",
        "invalid_value",
      );
    }

    if (effectiveConfig.autoRouting.logDecisions) {
      await log("debug", "Auto model resolved", {
        endpoint: requestPath,
        requestedModel: "auto",
        resolvedModel: autoDecision.resolvedModel,
        strategy: autoDecision.strategy,
        reasons: autoDecision.reasons,
        tier: autoDecision.tier,
      });
    }

    return {
      requestedModel: "auto",
      resolvedModel: autoDecision.resolvedModel,
      strategy: autoDecision.strategy,
      candidateModels: [autoDecision.resolvedModel],
    };
  }

  const modelResolution = await resolveModelForEndpoint(
    requestedModel,
    endpoint,
    effectiveConfig.modelMap,
    effectiveConfig.modelMappingPolicy,
  );

  if (modelResolution.rejected) {
    return openAIErrorResponse(
      400,
      modelResolution.rejectReason ??
        `Model "${requestedModel}" is not supported for ${requestPath} in strict mode`,
      "invalid_request_error",
      "invalid_value",
    );
  }

  if (modelResolution.resolvedModel !== requestedModel) {
    await log("debug", "Model resolved", {
      endpoint: requestPath,
      requestedModel,
      resolvedModel: modelResolution.resolvedModel,
      strategy: modelResolution.strategy,
    });
  }

  return modelResolution;
}

/** The OpenAI error type and code for an HTTP error status from Copilot. */
export function statusToOpenAIError(status: number): {
  type: string;
  code: string;
} {
  if (status === 400 || status === 404 || status === 413 || status === 422) {
    return { type: "invalid_request_error", code: "invalid_value" };
  }
  if (status === 401) {
    return { type: "authentication_error", code: "invalid_api_key" };
  }
  if (status === 403) {
    return { type: "permission_error", code: "permission_denied" };
  }
  if (status === 429) {
    return { type: "rate_limit_error", code: "rate_limit_exceeded" };
  }
  if (status === 503) {
    return { type: "api_error", code: "service_unavailable" };
  }
  return { type: "api_error", code: "upstream_error" };
}

/** The HTTP status and the body that tell a client why there is no answer. */
export function toOpenAIFailure(err: unknown): {
  status: number;
  body: Record<string, unknown>;
} {
  if (err instanceof CopilotError) {
    const { type, code } = statusToOpenAIError(err.status);
    return {
      status: err.status,
      body: openAIErrorBody(err.message, type, err.code ?? code),
    };
  }
  const message = err instanceof Error ? err.message : "Service unavailable";
  return {
    status: 503,
    body: openAIErrorBody(message, "api_error", "service_unavailable"),
  };
}

export function openAIFailureResponse(err: unknown): Response {
  const { status, body } = toOpenAIFailure(err);
  return jsonResponse(body, status, retryHeaders(err));
}
