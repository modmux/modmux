/** Maps an HTTP error status from Copilot to an Anthropic error type. */
export function statusToAnthropicError(status: number): string {
  if (status === 400) return "invalid_request_error";
  if (status === 401) return "authentication_error";
  if (status === 403) return "permission_error";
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

  constructor(status: number, message: string, code: string | null = null) {
    super(message);
    this.name = "CopilotError";
    this.status = status;
    this.code = code;
  }

  /** Reads the message from a JSON error, or takes the whole body. */
  static fromBody(status: number, body: string): CopilotError {
    const fallback = body.trim() || `GitHub Copilot answered HTTP ${status}.`;
    try {
      const { error } = JSON.parse(body) as {
        error?: { message?: unknown; code?: unknown } | null;
      };
      return new CopilotError(
        status,
        typeof error?.message === "string" ? error.message : fallback,
        typeof error?.code === "string" ? error.code : null,
      );
    } catch {
      return new CopilotError(status, fallback);
    }
  }
}
