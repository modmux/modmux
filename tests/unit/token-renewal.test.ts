/** When modmux asks GitHub for a new Copilot token, and who waits for it. */
import { NetworkError, RateLimitError } from "@modmux/gateway";
import { clearTokenCache, getToken } from "@modmux/providers";
import { beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { stubCopilot, tokenResponse } from "../support/copilot.ts";
import { useTempHome } from "../support/temp-dir.ts";
import { shortenTimeouts } from "../support/time-limits.ts";

const MINUTE_MS = 60_000;
const inSeconds = (ms: number) => Math.floor((Date.now() + ms) / 1000);
const asText = (ms: number) => new Date(Date.now() + ms).toISOString();

/** The GitHub tokens that were exchanged, in order. */
let exchanged: string[];

type TokenAnswer = (
  githubToken: string,
  request: Request,
) => Response | Promise<Response>;

/** Answers each request for a Copilot token. */
function stubTokenAnswers(answer: TokenAnswer): void {
  exchanged = [];
  stubCopilot({
    beforeSetup: (request) => {
      const authorization = request.headers.get("Authorization")!;
      const githubToken = authorization.replace("token ", "");
      exchanged.push(githubToken);
      return answer(githubToken, request);
    },
  });
}

/** An answer that starts, and then ends only when the request is stopped. */
const endlessAnswer = (_: string, { signal }: Request) =>
  new Response(
    new ReadableStream({
      start: (controller) =>
        signal.addEventListener("abort", () => controller.error(signal.reason)),
    }),
  );

beforeEach(async () => {
  await useTempHome();
});

describe("keeps a token", () => {
  const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => void vi.useRealTimers());
  });

  /** Expects one token request until `ms` have passed, and a second one then. */
  async function expectKeptFor(ms: number): Promise<void> {
    await getToken();
    await getToken();
    pass(ms - 1000);
    await getToken();
    expect(exchanged).toHaveLength(1);
    pass(2000);
    await getToken();
    expect(exchanged).toHaveLength(2);
  }

  test.each([
    ["a number of seconds", inSeconds],
    ["a date as text", asText],
  ])("until a minute before expires_at as %s", async (_, format) => {
    stubTokenAnswers(() =>
      tokenResponse({
        expires_at: format(30 * MINUTE_MS + 500),
        refresh_in: undefined,
      }),
    );
    await expectKeptFor(29 * MINUTE_MS);
  });

  test.each([
    ["ahead", -24 * 60],
    ["behind", 24 * 60],
  ])("for refresh_in if this computer's clock is %s", async (_, minutes) => {
    stubTokenAnswers(() =>
      tokenResponse({
        expires_at: inSeconds(minutes * MINUTE_MS),
        refresh_in: 1500,
      }),
    );
    await expectKeptFor(25 * MINUTE_MS);
  });

  test.each([
    ["missing", undefined],
    ["null", null],
    ["unreadable", "soon"],
    ["an object", {}],
    ["already past", 1],
  ])("for a minute if expires_at is %s", async (_, expires_at) => {
    stubTokenAnswers(() => tokenResponse({ expires_at, refresh_in: 0 }));
    await expectKeptFor(MINUTE_MS);
  });

  test.each([
    ["expires_at", { expires_at: 4102444800, refresh_in: undefined }],
    ["refresh_in", { refresh_in: 1e12 }],
  ])("for a day at most, whatever %s is", async (_, answer) => {
    stubTokenAnswers(() => tokenResponse(answer));
    await expectKeptFor(24 * 60 * MINUTE_MS);
  });

  test("only until the clock is set back", async () => {
    stubTokenAnswers(() => tokenResponse());
    await getToken();
    pass(-24 * 60 * MINUTE_MS);
    await getToken();
    await getToken();
    expect(exchanged).toHaveLength(2);
  });
});

describe("simultaneous requests", () => {
  const askFourTimes = () =>
    Promise.allSettled(Array.from({ length: 4 }, () => getToken()));

  test("share one renewal", async () => {
    stubTokenAnswers(() => tokenResponse());
    const answers = await askFourTimes();
    expect(answers.map(({ status }) => status)).toEqual(
      Array(4).fill("fulfilled"),
    );
    expect(exchanged).toHaveLength(1);
  });

  test("share its error, which is not kept", async () => {
    let status = 429;
    stubTokenAnswers(() =>
      status === 200 ? tokenResponse() : new Response(null, { status }),
    );
    for (const {
      reason,
    } of (await askFourTimes()) as PromiseRejectedResult[]) {
      expect(reason).toBeInstanceOf(RateLimitError);
    }
    expect(exchanged).toHaveLength(1);

    status = 200;
    await getToken();
    expect(exchanged).toHaveLength(2);
  });

  test.each([
    ["never answers", () => new Promise<Response>(() => {})],
    ["never finishes its answer", endlessAnswer],
  ])("stop waiting if GitHub %s", async (_, stalled) => {
    shortenTimeouts();
    let answer: TokenAnswer = stalled;
    stubTokenAnswers((...request) => answer(...request));
    for (const {
      reason,
    } of (await askFourTimes()) as PromiseRejectedResult[]) {
      expect(reason).toBeInstanceOf(NetworkError);
      expect(reason.message).toContain("did not answer");
    }

    answer = () => tokenResponse();
    await getToken();
    expect(exchanged).toHaveLength(2);
  });
});

test("another account does not wait for the renewal of the old one", async () => {
  const oldAnswer = Promise.withResolvers<Response>();
  stubTokenAnswers((githubToken) =>
    githubToken === "old"
      ? oldAnswer.promise
      : tokenResponse({ token: `copilot-${githubToken}` }),
  );
  vi.stubEnv("MODMUX_GITHUB_TOKEN", "old");
  const late = getToken();
  await vi.waitFor(() => expect(exchanged).toEqual(["old"]));

  clearTokenCache();
  vi.stubEnv("MODMUX_GITHUB_TOKEN", "new");
  expect((await getToken()).token).toBe("copilot-new");

  oldAnswer.resolve(tokenResponse({ token: "copilot-old" }));
  await late;
  expect((await getToken()).token).toBe("copilot-new");
  expect(exchanged).toEqual(["old", "new"]);
});

test("a call with its own GitHub token does not touch the shared one", async () => {
  stubTokenAnswers((githubToken) =>
    tokenResponse({ token: `copilot-${githubToken}` }),
  );
  vi.stubEnv("MODMUX_GITHUB_TOKEN", "shared");
  const own = () => getToken({ getGitHubToken: () => Promise.resolve("own") });

  expect((await own()).token).toBe("copilot-own");
  expect((await getToken()).token).toBe("copilot-shared");
  expect((await own()).token).toBe("copilot-own");
});

test("an answer without a token is an error, and is not kept", async () => {
  stubTokenAnswers(() => tokenResponse({ token: undefined }));
  await expect(getToken()).rejects.toThrow(NetworkError);
  await expect(getToken()).rejects.toThrow(NetworkError);
  expect(exchanged).toHaveLength(2);
});
