import { CopilotError } from "../../providers/src/copilot-error.ts";
import { SubscriptionRequiredError, TokenInvalidError } from "./errors.ts";
import { openAIError } from "./openai-translate.ts";
import type { ErrorResponse } from "./types.ts";

export const EVENT_STREAM_HEADERS: HeadersInit = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache, no-store, must-revalidate",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no", // Disable nginx buffering
  "X-Content-Type-Options": "nosniff",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  // Additional anti-buffering headers for various proxies
  "Proxy-Buffering": "off",
  "Fastcgi-Buffering": "off",
};

export function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

export function errorResponse(
  status: number,
  type: string,
  message: string,
  param: string | null,
): Response {
  const body: ErrorResponse = {
    type: "error",
    error: { type, message, param },
  };
  return jsonResponse(body, status);
}

/** Older versions send this too, which tells them apart from other programs. */
export function unknownPathResponse(): Response {
  return errorResponse(404, "invalid_request_error", "Not found", null);
}

export function openAIErrorBody(
  message: string,
  type: string,
  code: string,
): Record<string, unknown> {
  return openAIError(message, type, code);
}

export function openAIErrorResponse(
  status: number,
  message: string,
  type: string,
  code: string,
): Response {
  return jsonResponse(openAIErrorBody(message, type, code), status);
}

/** Stops clients, such as Claude Code, that repeat a 401 or 503 for minutes. */
export const DO_NOT_RETRY = ["X-Should-Retry", "false"] as const;

/** Whether requests keep failing until the user signs in, or changes accounts. */
export function needsSignIn(err: unknown): boolean {
  return (
    err instanceof TokenInvalidError ||
    err instanceof SubscriptionRequiredError ||
    (err instanceof CopilotError && err.status === 401)
  );
}

/** The headers that tell a client whether and when to repeat a failed request. */
export function retryHeaders(err: unknown): Record<string, string> {
  if (needsSignIn(err)) return Object.fromEntries([DO_NOT_RETRY]);
  return err instanceof CopilotError && err.retryAfter !== null
    ? { "Retry-After": err.retryAfter }
    : {};
}
