import {
  clearModelCatalogCache,
  clearModelResolverCache,
} from "@modmux/gateway";
import { clearTokenCache, type CopilotModel } from "@modmux/providers";
import { onTestFinished, vi } from "vitest";
import { clearModelIdsCache } from "../../providers/src/models.ts";

export const FAKE_GITHUB_TOKEN = "ghp_fake_test_token";

const TOKEN_URL = "https://api.github.com/copilot_internal/v2/token";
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
}

/**
 * Signs in with a made-up token and answers requests to Copilot, for the rest of
 * the current test. `fetch` still reaches servers on this computer, and rejects
 * for any other address.
 */
export function stubCopilot({
  models = [{ id: "gpt-4o" }, { id: "gpt-4o-mini" }],
  answer,
}: FakeCopilot = {}): void {
  hideSavedSignIn();
  vi.stubEnv("MODMUX_GITHUB_TOKEN", FAKE_GITHUB_TOKEN);
  vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (new URL(url).hostname === "127.0.0.1") return realFetch(input, init);
    if (url === TOKEN_URL) return Promise.resolve(tokenResponse());
    if (url === MODELS_URL) {
      return Promise.resolve(Response.json({ data: models }));
    }
    if (answer && COMPLETION_URLS.includes(url)) {
      return Promise.resolve(answer(new Request(url, init)));
    }
    return Promise.reject(new Error(`Unexpected request in a test: ${url}`));
  });
}

/** Copilot's answer to a valid GitHub token. */
export function tokenResponse(): Response {
  return Response.json({
    token: "tid=mock-copilot-token",
    expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    refresh_in: 1500,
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
