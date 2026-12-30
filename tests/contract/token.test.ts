import { beforeEach, test, vi } from "vitest";
import {
  FAKE_GITHUB_TOKEN,
  hideSavedSignIn,
  tokenResponse,
} from "../support/copilot.ts";
import { useTempHome } from "../support/temp-dir.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import {
  NetworkError,
  RateLimitError,
  SubscriptionRequiredError,
  TlsCertificateError,
  TokenInvalidError,
} from "@modmux/gateway";
import { getToken } from "@modmux/providers";
import { startDeviceFlow } from "@modmux/gateway";

beforeEach(async () => {
  await useTempHome();
  hideSavedSignIn();
});

// ---------------------------------------------------------------------------
// Test: getToken() with getGitHubToken option → uses provided token
// ---------------------------------------------------------------------------

test("getToken() - with getGitHubToken option → uses provided token", async () => {
  let callCount = 0;
  vi.stubGlobal("fetch", () => {
    callCount++;
    return Promise.resolve(tokenResponse());
  });

  const token = await getToken({
    getGitHubToken: () => Promise.resolve(FAKE_GITHUB_TOKEN),
  });

  assertEquals(callCount, 1, "fetch should be called once");
  assertEquals(token.token, "tid=mock-copilot-token");
});

test("getToken() - uses GH_TOKEN env when present", async () => {
  vi.stubEnv("GH_TOKEN", FAKE_GITHUB_TOKEN);

  const seenAuthHeaders: string[] = [];
  vi.stubGlobal("fetch", (_input: string | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    seenAuthHeaders.push(headers.get("Authorization") ?? "");

    return Promise.resolve(tokenResponse());
  });

  await getToken();
  assertEquals(seenAuthHeaders.length, 1);
  assertEquals(seenAuthHeaders[0], `token ${FAKE_GITHUB_TOKEN}`);
});

// ---------------------------------------------------------------------------
// Test: getToken() with valid cache → returns cached, zero fetch calls
// ---------------------------------------------------------------------------

test("getToken() - valid cache → returns cached token, zero fetch calls", async () => {
  let callCount = 0;
  vi.stubGlobal("fetch", () => {
    callCount++;
    return Promise.resolve(tokenResponse());
  });

  await getToken({
    getGitHubToken: () => Promise.resolve(FAKE_GITHUB_TOKEN),
  });
  callCount = 0;

  const token = await getToken({
    getGitHubToken: () => Promise.resolve(FAKE_GITHUB_TOKEN),
  });
  assertEquals(callCount, 0, "fetch should not be called when cache is valid");
  assertEquals(typeof token.token, "string");
});

// ---------------------------------------------------------------------------
// Test: 401 response → throws TokenInvalidError
// ---------------------------------------------------------------------------

test("getToken() - 401 response → throws TokenInvalidError", async () => {
  vi.stubGlobal("fetch", () =>
    Promise.resolve(new Response("Unauthorized", { status: 401 })),
  );

  await assertRejects(
    () =>
      getToken({
        getGitHubToken: () => Promise.resolve(FAKE_GITHUB_TOKEN),
      }),
    TokenInvalidError,
  );
});

// ---------------------------------------------------------------------------
// Test: 403 response → throws SubscriptionRequiredError
// ---------------------------------------------------------------------------

test("getToken() - 403 response → throws SubscriptionRequiredError", async () => {
  vi.stubGlobal("fetch", () =>
    Promise.resolve(new Response("Forbidden", { status: 403 })),
  );

  await assertRejects(
    () =>
      getToken({
        getGitHubToken: () => Promise.resolve(FAKE_GITHUB_TOKEN),
      }),
    SubscriptionRequiredError,
  );
});

// ---------------------------------------------------------------------------
// Test: 429 response → throws RateLimitError
// ---------------------------------------------------------------------------

test("getToken() - 429 response → throws RateLimitError", async () => {
  vi.stubGlobal("fetch", () =>
    Promise.resolve(new Response("Too Many Requests", { status: 429 })),
  );

  await assertRejects(
    () =>
      getToken({
        getGitHubToken: () => Promise.resolve(FAKE_GITHUB_TOKEN),
      }),
    RateLimitError,
  );
});

// ---------------------------------------------------------------------------
// Test: 500 response → throws NetworkError
// ---------------------------------------------------------------------------

test("getToken() - 500 response → throws NetworkError", async () => {
  vi.stubGlobal("fetch", () =>
    Promise.resolve(new Response("Internal Server Error", { status: 500 })),
  );

  await assertRejects(
    () =>
      getToken({
        getGitHubToken: () => Promise.resolve(FAKE_GITHUB_TOKEN),
      }),
    NetworkError,
  );
});

// ---------------------------------------------------------------------------
// Test: TLS failure → throws TlsCertificateError
// ---------------------------------------------------------------------------

test("getToken() - TLS TypeError → throws TlsCertificateError", async () => {
  vi.stubGlobal("fetch", () =>
    Promise.reject(new TypeError("self-signed certificate")),
  );

  await assertRejects(
    () =>
      getToken({
        getGitHubToken: () => Promise.resolve(FAKE_GITHUB_TOKEN),
      }),
    TlsCertificateError,
  );
});

// ---------------------------------------------------------------------------
// Test: device flow TLS failure → throws TlsCertificateError
// ---------------------------------------------------------------------------

test("startDeviceFlow() - TLS TypeError → throws TlsCertificateError", async () => {
  vi.stubGlobal("fetch", () =>
    Promise.reject(new TypeError("certificate verify failed")),
  );

  await assertRejects(() => startDeviceFlow(), TlsCertificateError);
});

// ---------------------------------------------------------------------------
// Test: v2 404 → v1 200 fallback succeeds
// ---------------------------------------------------------------------------

test("getToken() - v2 404 then v1 200 → succeeds via fallback", async () => {
  const seenUrls: string[] = [];
  vi.stubGlobal("fetch", (input: string | URL) => {
    const url = String(input);
    seenUrls.push(url);

    if (url.endsWith("/copilot_internal/v2/token")) {
      return Promise.resolve(new Response("Not Found", { status: 404 }));
    }

    if (url.endsWith("/copilot_internal/token")) {
      return Promise.resolve(tokenResponse());
    }

    return Promise.resolve(new Response("Unexpected URL", { status: 500 }));
  });

  const token = await getToken({
    getGitHubToken: () => Promise.resolve(FAKE_GITHUB_TOKEN),
  });
  assertEquals(typeof token.token, "string");
  assertEquals(seenUrls.length, 2);
  assertStringIncludes(seenUrls[0], "/copilot_internal/v2/token");
  assertStringIncludes(seenUrls[1], "/copilot_internal/token");
});

// ---------------------------------------------------------------------------
// Test: v2 404 + v1 404 → throws diagnostic NetworkError
// ---------------------------------------------------------------------------

test("getToken() - v2 404 and v1 404 → throws diagnostic NetworkError", async () => {
  const seenUrls: string[] = [];
  vi.stubGlobal("fetch", (input: string | URL) => {
    seenUrls.push(String(input));
    return Promise.resolve(new Response("Not Found", { status: 404 }));
  });

  await assertRejects(
    () =>
      getToken({
        getGitHubToken: () => Promise.resolve(FAKE_GITHUB_TOKEN),
      }),
    NetworkError,
    "Copilot token endpoint returned HTTP 404 after trying v2 and v1",
  );
  assertEquals(seenUrls.length, 2);
  assertStringIncludes(seenUrls[0], "/copilot_internal/v2/token");
  assertStringIncludes(seenUrls[1], "/copilot_internal/token");
});
