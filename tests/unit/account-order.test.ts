import { beforeEach, describe, expect, test, vi } from "vitest";
import { SubscriptionRequiredError, TokenInvalidError } from "@modmux/gateway";
import { ensureAuthenticated } from "@modmux/cli";
import { resolveModelForEndpoint } from "@modmux/gateway";
import { fetchModelList, getToken } from "@modmux/providers";
import type { AuthToken } from "../../gateway/src/token.ts";
import { hideSavedSignIn, tokenResponse } from "../support/copilot.ts";
import { useTempHome } from "../support/temp-dir.ts";

const MODMUX_VARIABLE = "made-up-modmux-variable";
const SAVED = "made-up-saved-sign-in";
const GH_VARIABLE = "made-up-gh-variable";
const GITHUB_VARIABLE = "made-up-github-variable";
const GH_CLI = "made-up-gh-cli";

const fakes = vi.hoisted(() => ({
  load: vi.fn<() => Promise<AuthToken | null>>(),
  runProcess: vi.fn(),
}));

vi.mock("../../gateway/src/token.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/src/token.ts")>()),
  createTokenStore: () => ({ load: fakes.load }),
}));

vi.mock("@modmux/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@modmux/platform")>()),
  runProcess: fakes.runProcess,
}));

/** The GitHub tokens that were sent to GitHub, in order. */
let sent: string[];

/** Answers with the given status for some tokens, and accepts all others. */
function stubGitHub(refused: Record<string, number> = {}): void {
  vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
    const header = new Headers(init.headers).get("Authorization") ?? "";
    const token = header.replace("token ", "");
    sent.push(token);
    const status = refused[token];
    return Promise.resolve(
      status ? new Response(null, { status }) : tokenResponse(),
    );
  });
}

function savedSignIn(expiresAt = Date.now() + 60_000): AuthToken {
  return { accessToken: SAVED, expiresAt, createdAt: 1 };
}

beforeEach(async () => {
  await useTempHome();
  hideSavedSignIn();
  sent = [];
  stubGitHub();
  vi.stubEnv("GH_TOKEN", GH_VARIABLE);
  vi.stubEnv("GITHUB_TOKEN", GITHUB_VARIABLE);
  fakes.load.mockReset().mockResolvedValue(savedSignIn());
  fakes.runProcess
    .mockReset()
    .mockResolvedValue({ success: true, code: 0, stdout: GH_CLI, stderr: "" });
});

/** Makes sure that no other account was tried. */
function expectOnlySent(...tokens: string[]): void {
  expect(sent).toEqual(tokens);
  expect(fakes.runProcess).not.toHaveBeenCalled();
}

describe("with a modmux sign-in", () => {
  test("uses it, not the GitHub CLI's account", async () => {
    await getToken();
    expectOnlySent(SAVED);
  });

  test("still uses it after its date", async () => {
    fakes.load.mockResolvedValue(savedSignIn(1));
    await getToken();
    expectOnlySent(SAVED);
  });

  test.each([
    [401, TokenInvalidError, "did not accept your modmux sign-in"],
    [403, SubscriptionRequiredError, "cannot use Copilot"],
  ])(
    "names the problem and tries no other account if GitHub answers %i",
    async (status, type, problem) => {
      stubGitHub({ [SAVED]: status });
      const error: Error = await getToken().then(
        () => expect.unreachable(),
        (reason) => reason,
      );
      expect(error).toBeInstanceOf(type);
      expect(error.message).toContain(problem);
      expect(error.message).toContain("modmux auth login");
      expect(error.message).not.toContain(SAVED);
      expectOnlySent(SAVED);
    },
  );

  test("needs no second token if another request got one meanwhile", async () => {
    const slowRead = Promise.withResolvers<AuthToken>();
    fakes.load.mockReturnValueOnce(slowRead.promise);
    const slow = getToken();
    const token = await getToken();
    slowRead.resolve(savedSignIn());
    expect(await slow).toBe(token);
    expectOnlySent(SAVED);
  });

  test("uses no other account if it cannot be read", async () => {
    fakes.load.mockRejectedValue(new Error("Your keyring is locked"));
    await expect(getToken()).rejects.toThrow("Your keyring is locked");
    expectOnlySent();
  });
});

test("without a modmux sign-in, asks for one and tries no other account", async () => {
  fakes.load.mockResolvedValue(null);
  await expect(getToken()).rejects.toThrow("modmux auth login");
  expectOnlySent();
});

describe("with MODMUX_GITHUB_TOKEN", () => {
  beforeEach(() => vi.stubEnv("MODMUX_GITHUB_TOKEN", MODMUX_VARIABLE));

  test("uses it instead of the sign-in", async () => {
    await getToken();
    expectOnlySent(MODMUX_VARIABLE);
  });

  test("does not need a sign-in that can be read", async () => {
    fakes.load.mockRejectedValue(new Error("Your keyring is locked"));
    await getToken();
    expectOnlySent(MODMUX_VARIABLE);
    expect(await ensureAuthenticated()).toBe(true);
  });

  test.each([401, 403])(
    "names the variable and tries no other account if GitHub answers %i",
    async (status) => {
      stubGitHub({ [MODMUX_VARIABLE]: status });
      await expect(getToken()).rejects.toThrow("MODMUX_GITHUB_TOKEN");
      expectOnlySent(MODMUX_VARIABLE);
    },
  );

  test("ignores it if it is empty", async () => {
    vi.stubEnv("MODMUX_GITHUB_TOKEN", "");
    await getToken();
    expectOnlySent(SAVED);
  });
});

test("models work at once after the credential store is unlocked", async () => {
  const strategy = async () =>
    (await resolveModelForEndpoint("gpt-4o", "chat_completions", {}, "strict"))
      .strategy;
  fakes.load.mockRejectedValue(new Error("The Keychain is locked."));
  await expect(getToken()).rejects.toThrow("The Keychain is locked.");
  expect(await strategy()).toBe("passthrough");

  fakes.load.mockResolvedValue(savedSignIn());
  vi.stubGlobal("fetch", (url: string) =>
    Promise.resolve(
      url.endsWith("/models")
        ? Response.json({ data: [{ id: "gpt-4o" }] })
        : tokenResponse(),
    ),
  );
  expect(await strategy()).toBe("exact");
});

test("a locked credential store does not hold up requests that have a token", async () => {
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    if (!url.endsWith("/models")) {
      return Promise.resolve(tokenResponse({ token: `copilot-${++tokens}` }));
    }
    const authorization = new Headers(init.headers).get("Authorization");
    return Promise.resolve(
      authorization === "Bearer copilot-1"
        ? new Response(null, { status: 401 })
        : Response.json({ data: [{ id: "gpt-4o" }] }),
    );
  });
  let tokens = 0;
  await getToken();
  const unlocked = Promise.withResolvers<AuthToken>();
  fakes.load.mockReturnValueOnce(unlocked.promise);
  const waiting = fetchModelList();
  await vi.waitFor(() => expect(fakes.load).toHaveBeenCalledTimes(2));

  expect(await fetchModelList()).toEqual(["gpt-4o"]);
  unlocked.resolve(savedSignIn());
  expect(await waiting).toEqual(["gpt-4o"]);
});
