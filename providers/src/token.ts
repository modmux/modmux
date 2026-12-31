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

/** The exchange that is running for the latest GitHub token, if any. */
let pendingExchange: {
  githubToken: string;
  result: Promise<CopilotToken>;
} | null = null;

function isTokenFresh({ receivedAt, keepForMs }: CopilotToken): boolean {
  const age = Date.now() - receivedAt;
  // The age is negative after the clock was set back.
  return age >= 0 && age < keepForMs;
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

/** For the whole exchange, so that one that stalls does not block others. */
const EXCHANGE_TIMEOUT_MS = 15_000;

async function fetchTokenEndpoint(
  endpoint: string,
  githubToken: string,
  signal: AbortSignal,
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
      signal,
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

interface TokenAnswer {
  token?: unknown;
  /** Seconds since epoch, or a date as text. */
  expires_at?: unknown;
  /** After how many seconds GitHub suggests to ask for a new token. */
  refresh_in?: unknown;
}

const EXPIRY_MARGIN_MS = 60_000;
/** Limits how often an answer without a usable time causes a request. */
const MIN_KEEP_MS = 60_000;
/** As long as GitHub's tokens last. Limits a time that cannot be right. */
const MAX_KEEP_MS = 24 * 60 * 60_000;

function keepForMs({ expires_at, refresh_in }: TokenAnswer): number {
  // Unlike expires_at, refresh_in is right even if this computer's clock isn't.
  const suggested =
    typeof refresh_in === "number" && refresh_in > 0
      ? refresh_in * 1000
      : toEpochMs(expires_at) - Date.now() - EXPIRY_MARGIN_MS;
  if (Number.isNaN(suggested)) return MIN_KEEP_MS;
  return Math.min(Math.max(suggested, MIN_KEEP_MS), MAX_KEEP_MS);
}

/** Returns NaN for a time that cannot be read. */
function toEpochMs(time: unknown): number {
  return typeof time === "number" ? time * 1000 : Date.parse(String(time));
}

/**
 * Exchange a GitHub OAuth token for a short-lived Copilot API bearer token.
 * Maps HTTP errors to the appropriate error types from src/lib/errors.ts, and
 * throws a NetworkError if GitHub takes too long.
 */
export async function exchangeToken(
  githubToken: string,
): Promise<CopilotToken> {
  const signal = AbortSignal.timeout(EXCHANGE_TIMEOUT_MS);
  try {
    return await requestCopilotToken(githubToken, signal);
  } catch (error) {
    if (!signal.aborted) throw error;
    throw new NetworkError(
      "GitHub did not answer in time when Modmux asked for a Copilot token.",
    );
  }
}

async function requestCopilotToken(
  githubToken: string,
  signal: AbortSignal,
): Promise<CopilotToken> {
  let response = await fetchTokenEndpoint(
    TOKEN_ENDPOINT_V2,
    githubToken,
    signal,
  );

  // Compatibility fallback: retry v1 if v2 is not available.
  if (response.status === 404) {
    await response.body?.cancel();
    if (debugEnabled()) {
      console.error("[modmux] Falling back to v1 Copilot token endpoint");
    }
    response = await fetchTokenEndpoint(TOKEN_ENDPOINT_V1, githubToken, signal);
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

  const answer = (await response.json()) as TokenAnswer | null;
  if (typeof answer?.token !== "string" || !answer.token) {
    throw new NetworkError("GitHub answered without a Copilot token.");
  }
  return {
    token: answer.token,
    receivedAt: Date.now(),
    keepForMs: keepForMs(answer),
  };
}

/** Joins an exchange that is already running for the same GitHub token. */
function shareExchange(githubToken: string): Promise<CopilotToken> {
  if (pendingExchange?.githubToken === githubToken) {
    return pendingExchange.result;
  }
  const exchange = {
    githubToken,
    result: exchangeToken(githubToken).finally(() => {
      if (pendingExchange === exchange) pendingExchange = null;
    }),
  };
  pendingExchange = exchange;
  return exchange.result;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** The one GitHub token chosen for modmux, and what to say if GitHub refuses it. */
interface GitHubTokenInUse {
  githubToken: string;
  refusals: { invalid: string; noCopilot: string };
}

async function loadGitHubTokenInUse(): Promise<GitHubTokenInUse> {
  const variableToken = tokenFromVariable();
  if (variableToken) {
    return {
      githubToken: variableToken,
      refusals: {
        invalid: "GitHub did not accept the token in MODMUX_GITHUB_TOKEN.",
        noCopilot:
          "The GitHub account of the token in MODMUX_GITHUB_TOKEN cannot use Copilot.",
      },
    };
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
  return {
    githubToken: signIn.accessToken,
    refusals: {
      invalid:
        "GitHub did not accept your modmux sign-in. Run 'modmux auth login' to sign in again.",
      noCopilot:
        "The GitHub account that is signed in to modmux cannot use Copilot. Run 'modmux auth login' to sign in with another account.",
    },
  };
}

async function exchangeOrExplain({
  githubToken,
  refusals,
}: GitHubTokenInUse): Promise<CopilotToken> {
  try {
    return await shareExchange(githubToken);
  } catch (error) {
    if (error instanceof TokenInvalidError) {
      throw new TokenInvalidError(refusals.invalid);
    }
    if (error instanceof SubscriptionRequiredError) {
      throw new SubscriptionRequiredError(refusals.noCopilot);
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
 * Simultaneous calls share one request to GitHub, and its error.
 *
 * @param opts.getGitHubToken - Returns a GitHub OAuth token to use instead of both
 *                             sources. Such a call always asks GitHub, and shares
 *                             nothing with other calls. For tests.
 */
export async function getToken(opts?: {
  getGitHubToken?: () => Promise<string>;
}): Promise<CopilotToken> {
  if (opts?.getGitHubToken) {
    const githubToken = await opts.getGitHubToken();
    if (!githubToken) throw new TokenInvalidError();
    return await exchangeToken(githubToken);
  }
  if (cachedToken && isTokenFresh(cachedToken)) return cachedToken;

  const generation = cacheGeneration;
  const isCurrent = () => generation === cacheGeneration;
  // Not shared: it can wait for the user to unlock the credential store.
  const tokenInUse = await loadGitHubTokenInUse();
  // Another call can have finished meanwhile.
  if (isCurrent() && cachedToken && isTokenFresh(cachedToken)) {
    return cachedToken;
  }

  const token = await exchangeOrExplain(tokenInUse);
  // It can belong to a sign-in that was deleted while GitHub answered.
  if (isCurrent()) cachedToken = token;
  return token;
}

/**
 * Resets the in-memory cache. A token that is being requested meanwhile is not
 * kept either.
 */
export function clearTokenCache(): void {
  cachedToken = null;
  pendingExchange = null;
  cacheGeneration++;
}

/** Makes the next {@link getToken} ask for a new token, if it would return `token`. */
export function discardRefusedToken(token: string): void {
  if (cachedToken?.token === token) cachedToken = null;
}

/**
 * Sends a request to Copilot with `token`. If Copilot refuses that token, sends
 * the request once more with a new one, which later calls of {@link getToken}
 * then use too.
 *
 * @param opts - The options that `token` was requested with.
 */
export async function sendWithToken(
  token: string,
  send: (token: string) => Promise<Response>,
  opts?: Parameters<typeof getToken>[0],
): Promise<Response> {
  const response = await send(token);
  if (response.status !== 401) return response;
  await response.body?.cancel();
  discardRefusedToken(token);
  return await send((await getToken(opts)).token);
}
