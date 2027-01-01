/** Maps an HTTP error status from Copilot to an Anthropic error type. */
export function statusToAnthropicError(status: number): string {
  if (status === 400) return "invalid_request_error";
  if (status === 401) return "authentication_error";
  if (status === 402) return "billing_error";
  if (status === 403) return "permission_error";
  if (status === 404) return "not_found_error";
  if (status === 413) return "request_too_large";
  if (status === 422) return "invalid_request_error";
  if (status === 429) return "rate_limit_error";
  if (status === 503) return "overloaded_error";
  return "api_error";
}

/** Copilot refused a request, or its answer failed. */
export class CopilotError extends Error {
  /** The HTTP status for the client. */
  readonly status: number;
  /** Copilot's own code for the problem, such as "model_not_supported". */
  readonly code: string | null;
  /** Copilot's Retry-After header: when the client may ask again. */
  readonly retryAfter: string | null;

  constructor(
    status: number,
    message: string,
    code: string | null = null,
    retryAfter: string | null = null,
  ) {
    super(message);
    this.name = "CopilotError";
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }

  /** Reads the message from a JSON error, or takes the whole `body`. */
  static fromResponse(
    { status, headers }: Response,
    body: string,
  ): CopilotError {
    const retryAfter = headers.get("Retry-After");
    const fallback = body.trim() || `GitHub Copilot answered HTTP ${status}.`;
    try {
      const { error } = JSON.parse(body) as {
        error?: { message?: unknown; code?: unknown } | null;
      };
      return new CopilotError(
        status,
        typeof error?.message === "string" ? error.message : fallback,
        typeof error?.code === "string" ? error.code : null,
        retryAfter,
      );
    } catch {
      return new CopilotError(status, fallback, null, retryAfter);
    }
  }
}
