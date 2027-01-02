import { afterEach, expect, test, vi } from "vitest";
import {
  __resetCopilotSdkTestDeps,
  __resetCopilotSdkTestState,
  __setCopilotSdkTestDeps,
  clearQuotaCache,
  fetchGitHubCopilotQuota,
  selectGitHubQuotaSnapshot,
} from "../../gateway/src/copilot-sdk.ts";
import type { AuthToken, TokenStore } from "../../gateway/src/token.ts";

function token(overrides?: Partial<AuthToken>): AuthToken {
  return {
    accessToken: "copilot-token",
    expiresAt: Date.now() + 60_000,
    createdAt: Date.now(),
    ...overrides,
  };
}

function makeTokenStore(tokenValue: AuthToken | null): TokenStore {
  return {
    save: () => Promise.resolve(),
    load: () => Promise.resolve(tokenValue),
    clear: () => Promise.resolve(),
    isValid: (value) => !!value && value.expiresAt > Date.now(),
  };
}

function makeResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function setDeps(options: {
  tokenValue: AuthToken | null;
  fetchImpl?: typeof fetch;
}) {
  __setCopilotSdkTestDeps({
    createTokenStore: () => makeTokenStore(options.tokenValue),
    fetch: options.fetchImpl ?? fetch,
    log: () => Promise.resolve(),
  });
}

afterEach(async () => {
  await __resetCopilotSdkTestState();
  __resetCopilotSdkTestDeps();
});

test("selectGitHubQuotaSnapshot ignores repeated placeholder quotas", () => {
  const snapshot = selectGitHubQuotaSnapshot({
    chat: {
      entitlement: 1,
      remaining: 0,
      unlimited: false,
      overage_count: 0,
      overage_permitted: false,
      percent_remaining: 100,
    },
    completions: {
      entitlement: 1,
      remaining: 0,
      unlimited: false,
      overage_count: 0,
      overage_permitted: false,
      percent_remaining: 100,
    },
  });

  expect(snapshot).toBe(null);
});

test("selectGitHubQuotaSnapshot prefers the largest real quota", () => {
  const snapshot = selectGitHubQuotaSnapshot({
    chat: {
      entitlement: 30,
      remaining: 20,
      unlimited: false,
      overage_count: 0,
      overage_permitted: false,
      percent_remaining: 67,
    },
    completions: {
      entitlement: 300,
      remaining: 275,
      unlimited: false,
      overage_count: 0,
      overage_permitted: false,
      percent_remaining: 92,
    },
  });

  expect(snapshot).toStrictEqual([
    "completions",
    {
      entitlement: 300,
      remaining: 275,
      unlimited: false,
      overage_count: 0,
      overage_permitted: false,
      percent_remaining: 92,
    },
  ]);
});

test("fetchGitHubCopilotQuota returns error when all snapshots are placeholders", async () => {
  let fetchCalls = 0;
  setDeps({
    tokenValue: token(),
    fetchImpl: () => {
      fetchCalls += 1;
      return Promise.resolve(
        makeResponse({
          quota_reset_date: "2026-05-07T00:00:00.000Z",
          quota_snapshots: {
            chat: {
              entitlement: 1,
              remaining: 0,
              unlimited: false,
              overage_count: 0,
              overage_permitted: false,
              percent_remaining: 100,
            },
            completions: {
              entitlement: 1,
              remaining: 0,
              unlimited: false,
              overage_count: 0,
              overage_permitted: false,
              percent_remaining: 100,
            },
          },
        }),
      );
    },
  });

  const usage = await fetchGitHubCopilotQuota();
  expect(usage?.status).toBe("error");
  expect(fetchCalls).toBe(1);
});

test("fetchGitHubCopilotQuota reuses cached data", async () => {
  let fetchCalls = 0;
  setDeps({
    tokenValue: token(),
    fetchImpl: () => {
      fetchCalls += 1;
      return Promise.resolve(
        makeResponse({
          quota_reset_date: "2026-05-07T00:00:00.000Z",
          quota_snapshots: {
            completions: {
              entitlement: 300,
              remaining: 275,
              unlimited: false,
              overage_count: 0,
              overage_permitted: false,
              percent_remaining: 92,
            },
          },
        }),
      );
    },
  });

  const first = await fetchGitHubCopilotQuota();
  const second = await fetchGitHubCopilotQuota();

  expect(first?.quota.entitlementRequests).toBe(300);
  expect(second?.quota.entitlementRequests).toBe(300);
  expect(fetchCalls).toBe(1);
});

test("fetchGitHubCopilotQuota resets cache after token change", async () => {
  let currentToken = token({ accessToken: "copilot-token-a" });
  let fetchCalls = 0;

  setDeps({
    tokenValue: null,
    fetchImpl: () => {
      fetchCalls += 1;
      return Promise.resolve(
        makeResponse({
          quota_reset_date: "2026-05-07T00:00:00.000Z",
          quota_snapshots: {
            completions: {
              entitlement: 120,
              remaining: 100,
              unlimited: false,
              overage_count: 0,
              overage_permitted: false,
              percent_remaining: 83,
            },
          },
        }),
      );
    },
  });
  __setCopilotSdkTestDeps({
    createTokenStore: () => ({
      save: () => Promise.resolve(),
      load: () => Promise.resolve(currentToken),
      clear: () => Promise.resolve(),
      isValid: (value) => !!value && value.expiresAt > Date.now(),
    }),
  });

  const first = await fetchGitHubCopilotQuota();
  currentToken = token({ accessToken: "copilot-token-b" });

  const second = await fetchGitHubCopilotQuota();

  expect(first?.status).toBe("authenticated");
  expect(second?.status).toBe("authenticated");
  expect(fetchCalls).toBe(2);
});

test("fetchGitHubCopilotQuota maps auth failures to unauthenticated", async () => {
  setDeps({
    tokenValue: token(),
    fetchImpl: () =>
      Promise.resolve(makeResponse({ message: "Unauthorized" }, 401)),
  });

  const usage = await fetchGitHubCopilotQuota();
  expect(usage?.status).toBe("unauthenticated");
});

test("fetchGitHubCopilotQuota returns error when the token cannot be read", async () => {
  __setCopilotSdkTestDeps({
    createTokenStore: () => ({
      ...makeTokenStore(null),
      load: () => Promise.reject(new Error("PowerShell failed")),
    }),
    log: () => Promise.resolve(),
  });

  expect((await fetchGitHubCopilotQuota())?.status).toBe("error");
});

test.each([
  [undefined, "Bearer made-up-variable"],
  [{ savedSignInOnly: true }, "Bearer copilot-token"],
])(
  "fetchGitHubCopilotQuota(%o) chooses the account when MODMUX_GITHUB_TOKEN is set",
  async (options, expected) => {
    vi.stubEnv("MODMUX_GITHUB_TOKEN", "made-up-variable");
    let authorization: string | null = null;
    setDeps({
      tokenValue: token(),
      fetchImpl: (_input, init) => {
        authorization = new Headers(init?.headers).get("Authorization");
        return Promise.resolve(makeResponse({}));
      },
    });

    await fetchGitHubCopilotQuota(options);
    expect(authorization).toStrictEqual(expected);
  },
);

test("a usage lookup does not fill the cache again after it was cleared", async () => {
  const usage = {
    quota_snapshots: {
      premium_interactions: {
        entitlement: 300,
        remaining: 250,
        unlimited: false,
        overage_count: 0,
        overage_permitted: false,
        percent_remaining: 83,
      },
    },
  };
  let fetchCalls = 0;
  setDeps({
    tokenValue: token(),
    fetchImpl: () => {
      fetchCalls++;
      if (fetchCalls === 1) clearQuotaCache();
      return Promise.resolve(makeResponse(usage));
    },
  });
  for (const _ of [1, 2, 3]) {
    expect((await fetchGitHubCopilotQuota())?.status).toBe("authenticated");
  }
  expect(fetchCalls).toBe(2);
});
