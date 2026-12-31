import {
  clearModelCatalogCache,
  clearModelResolverCache,
} from "@modmux/gateway";
import { clearTokenCache, type CopilotModel } from "@modmux/providers";
import { onTestFinished, vi } from "vitest";
import { clearModelIdsCache } from "../../providers/src/models.ts";
import { answerPrograms } from "./copilot-server.ts";
import { testedProgram } from "./tested-program.ts";

export const FAKE_GITHUB_TOKEN = "ghp_fake_test_token";

const TOKEN_URL = "https://api.github.com/copilot_internal/v2/token";
const QUOTA_URL = "https://api.github.com/copilot_internal/user";
const MODELS_URL = "https://api.githubcopilot.com/models";
const COMPLETION_URLS = [
  "https://api.githubcopilot.com/chat/completions",
  "https://api.githubcopilot.com/v1/responses",
];

const realFetch = globalThis.fetch;

/**
 * Keeps the user's saved sign-in out of reach for the rest of the current test:
 * no GitHub token is set, and `gh` and the programs that read the system
 * credential store cannot be found. Call `useTempHome` as well, because modmux
 * can also keep a token in a file.
 */
export function hideSavedSignIn(): void {
  for (const name of ["MODMUX_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"]) {
    vi.stubEnv(name, undefined);
  }
  // Without PATH, the system searches its default folders.
  vi.stubEnv("PATH", "/modmux-test-no-programs");
  clearCopilotCaches();
  onTestFinished(clearCopilotCaches);
}

export interface FakeCopilot {
  /** The models it offers. Defaults to gpt-4o and gpt-4o-mini. */
  models?: Partial<CopilotModel>[];
  /** Answers each chat or Responses request. Without it, they fail. */
  answer?: (request: Request) => Response | Promise<Response>;
  /**
   * Runs before it answers a request for a token or the list of models. A
   * response that it returns is sent instead of the usual answer.
   */
  beforeSetup?: (
    request: Request,
  ) => void | Response | Promise<void | Response>;
}

/**
 * Signs in with a made-up token and answers requests to Copilot, for the rest of
 * the current test. `fetch` still reaches servers on this computer, and rejects
 * for any other address. A tested program gets the same answers.
 */
export function stubCopilot({
  models = [{ id: "gpt-4o" }, { id: "gpt-4o-mini" }],
  answer,
  beforeSetup,
}: FakeCopilot = {}): void {
  hideSavedSignIn();
  vi.stubEnv("MODMUX_GITHUB_TOKEN", FAKE_GITHUB_TOKEN);

  const answerCopilot = async (request: Request): Promise<Response> => {
    const { url } = request;
    if (url === TOKEN_URL || url === MODELS_URL) {
      const otherAnswer = await beforeSetup?.(request);
      if (otherAnswer) return otherAnswer;
      return url === TOKEN_URL
        ? tokenResponse()
        : Response.json({ data: models });
    }
    if (answer && COMPLETION_URLS.includes(url)) return answer(request);
    throw new Error(`Unexpected request in a test: ${url}`);
  };
  if (testedProgram) {
    answerPrograms((request) =>
      request.url === QUOTA_URL ? quotaResponse() : answerCopilot(request),
    );
    return;
  }

  // Under Node, the signal of a garbage-collected Request never aborts.
  const requests: Request[] = [];
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (new URL(url).hostname === "127.0.0.1") return realFetch(input, init);
    init?.signal?.throwIfAborted();
    const request = new Request(url, init);
    requests.push(request);
    return await Promise.race([
      answerCopilot(request),
      rejectOnAbort(request.signal),
    ]);
  });
}

function rejectOnAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason));
  });
}

/** Copilot's answer to a valid GitHub token, with other `fields` if given. */
export function tokenResponse(fields: Record<string, unknown> = {}): Response {
  return Response.json({
    token: "tid=mock-copilot-token",
    expires_at: Math.floor(Date.now() / 1000) + 24 * 60 * 60,
    refresh_in: 86_340,
    ...fields,
  });
}

/** What GitHub says when a program asks how much of Copilot is used. */
function quotaResponse(): Response {
  return Response.json({
    quota_snapshots: {
      premium_interactions: {
        entitlement: 300,
        remaining: 200,
        unlimited: false,
        overage_count: 0,
        overage_permitted: false,
        percent_remaining: 66.7,
      },
    },
  });
}

/** A response that streams `body` as server-sent events. */
export function eventStream(body: BodyInit): Response {
  return new Response(body, {
    headers: { "Content-Type": "text/event-stream" },
  });
}

function clearCopilotCaches(): void {
  clearTokenCache();
  clearModelIdsCache();
  clearModelCatalogCache();
  clearModelResolverCache();
}
