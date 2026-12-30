import { getEnv } from "@modmux/platform";
import {
  isTlsCertError,
  NetworkError,
  RateLimitError,
  SignInUnreadableError,
  SubscriptionRequiredError,
  TlsCertificateError,
  TokenInvalidError,
} from "../../gateway/src/errors.ts";
import {
  createTokenStore,
  tokenFromVariable,
} from "../../gateway/src/token.ts";
import {
  COPILOT_API_VERSION,
  COPILOT_PLUGIN_VERSION,
  VSCODE_VERSION,
} from "./types.ts";
import type { CopilotToken } from "./types.ts";

// ---------------------------------------------------------------------------
// Module-level in-memory cache
// ---------------------------------------------------------------------------

let cachedToken: CopilotToken | null = null;
/** Changes whenever the cache is cleared. */
let cacheGeneration = 0;

/** Returns true if the token is still fresh (more than 60s until expiry). */
function isTokenFresh(t: CopilotToken): boolean {
  return t.expiresAt - Date.now() > 60_000;
}

// ---------------------------------------------------------------------------
// Token exchange
// ---------------------------------------------------------------------------

const TOKEN_ENDPOINT_V2 = "https://api.github.com/copilot_internal/v2/token";
const TOKEN_ENDPOINT_V1 = "https://api.github.com/copilot_internal/token";

function debugEnabled(): boolean {
  try {
    const value = getEnv("DEBUG_MODMUX");
    return value === "1";
  } catch {
    return false;
  }
}

async function fetchTokenEndpoint(
  endpoint: string,
  githubToken: string,
): Promise<Response> {
  if (debugEnabled()) {
    console.error(`[modmux] Token exchange attempt: ${endpoint}`);
  }

  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: "GET",
      headers: {
        Authorization: `token ${githubToken}`,
        Accept: "application/json",
        "Content-Type": "application/json",
        "editor-version": `vscode/${VSCODE_VERSION}`,
        "editor-plugin-version": `copilot-chat/${COPILOT_PLUGIN_VERSION}`,
        "user-agent": `GitHubCopilotChat/${COPILOT_PLUGIN_VERSION}`,
        "x-github-api-version": COPILOT_API_VERSION,
        "x-vscode-user-agent-library-version": "electron-fetch",
      },
    });
  } catch (err) {
    if (isTlsCertError(err)) {
      console.error("[modmux] TLS certificate error during token exchange.");
      throw new TlsCertificateError();
    }
    throw err;
  }

  if (debugEnabled()) {
    console.error(
      `[modmux] Token exchange response: ${endpoint} -> HTTP ${response.status}`,
    );
  }

  return response;
}

/**
 * Exchange a GitHub OAuth token for a short-lived Copilot API bearer token.
 * Maps HTTP errors to the appropriate error types from src/lib/errors.ts.
 */
export async function exchangeToken(
  githubToken: string,
): Promise<CopilotToken> {
  let response = await fetchTokenEndpoint(TOKEN_ENDPOINT_V2, githubToken);

  // Compatibility fallback: retry v1 if v2 is not available.
  if (response.status === 404) {
    await response.body?.cancel();
    if (debugEnabled()) {
      console.error("[modmux] Falling back to v1 Copilot token endpoint");
    }
    response = await fetchTokenEndpoint(TOKEN_ENDPOINT_V1, githubToken);
  }

  if (!response.ok) {
    // Consume body to avoid resource leaks
    await response.body?.cancel();

    if (response.status === 401) throw new TokenInvalidError();
    if (response.status === 403) throw new SubscriptionRequiredError();
    if (response.status === 429) throw new RateLimitError();
    if (response.status === 404) {
      throw new NetworkError(
        "Copilot token endpoint returned HTTP 404 after trying v2 and v1. Verify Copilot access/subscription and proxy/network routing to api.github.com.",
      );
    }
    if (response.status >= 500) {
      throw new NetworkError("GitHub API unavailable");
    }
    throw new NetworkError(`Token exchange failed: HTTP ${response.status}`);
  }

  const data = (await response.json()) as {
    token: string;
    expires_at: string;
    refresh_in?: number;
  };

  return {
    token: data.token,
    expiresAt: new Date(data.expires_at).getTime(),
    refreshIn: data.refresh_in ?? 0,
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Exchanges the one GitHub token chosen for modmux. If GitHub refuses it, the
 * error says how to fix that.
 */
async function exchangeTokenInUse(): Promise<CopilotToken> {
  const variableToken = tokenFromVariable();
  if (variableToken) {
    return await exchangeOrExplain(variableToken, {
      invalid: "GitHub did not accept the token in MODMUX_GITHUB_TOKEN.",
      noCopilot:
        "The GitHub account of the token in MODMUX_GITHUB_TOKEN cannot use Copilot.",
    });
  }

  const signIn = await createTokenStore()
    .load()
    .catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      throw new SignInUnreadableError(reason);
    });
  if (!signIn?.accessToken) {
    throw new TokenInvalidError(
      "Nobody is signed in to modmux. Run 'modmux auth login'.",
    );
  }
  return await exchangeOrExplain(signIn.accessToken, {
    invalid:
      "GitHub did not accept your modmux sign-in. Run 'modmux auth login' to sign in again.",
    noCopilot:
      "The GitHub account that is signed in to modmux cannot use Copilot. Run 'modmux auth login' to sign in with another account.",
  });
}

async function exchangeOrExplain(
  githubToken: string,
  messages: { invalid: string; noCopilot: string },
): Promise<CopilotToken> {
  try {
    return await exchangeToken(githubToken);
  } catch (error) {
    if (error instanceof TokenInvalidError) {
      throw new TokenInvalidError(messages.invalid);
    }
    if (error instanceof SubscriptionRequiredError) {
      throw new SubscriptionRequiredError(messages.noCopilot);
    }
    throw error;
  }
}

/**
 * Returns a fresh Copilot API token, using the in-memory cache when possible.
 * Uses the GitHub token in `MODMUX_GITHUB_TOKEN`, or else the saved modmux
 * sign-in, even if that is past its date. Throws if GitHub refuses that token or
 * the sign-in cannot be read; it never tries another account.
 *
 * @param opts.getGitHubToken - Optional function that returns a GitHub OAuth token.
 *                             When provided, replaces both sources.
 *                             This allows tests to inject mock tokens without globals.
 */
export async function getToken(opts?: {
  getGitHubToken?: () => Promise<string>;
}): Promise<CopilotToken> {
  if (cachedToken && isTokenFresh(cachedToken)) {
    return cachedToken;
  }

  const generation = cacheGeneration;
  let token: CopilotToken;
  if (opts?.getGitHubToken) {
    const githubToken = await opts.getGitHubToken();
    if (!githubToken) throw new TokenInvalidError();
    token = await exchangeToken(githubToken);
  } else {
    token = await exchangeTokenInUse();
  }
  // It can belong to a sign-in that was deleted while GitHub answered.
  if (generation === cacheGeneration) cachedToken = token;
  return token;
}

/**
 * Resets the in-memory cache. A token that is being requested meanwhile is not
 * kept either.
 */
export function clearTokenCache(): void {
  cachedToken = null;
  cacheGeneration++;
}
