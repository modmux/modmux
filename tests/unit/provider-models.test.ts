import { expect, test } from "vitest";
import { clearTokenCache } from "@modmux/providers";
import {
  inCopilotSpelling,
  resolveModelCandidates,
} from "../../providers/src/models.ts";

async function modelsToTry(
  ...args: Parameters<typeof resolveModelCandidates>
): Promise<string[]> {
  return (await resolveModelCandidates(...args)).map(({ id }) => id);
}

function makeModelsResponse(ids: string[]): Response {
  return new Response(
    JSON.stringify({
      data: ids.map((id) => ({ id, name: id, vendor: "GitHub" })),
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

function withModelsStub(ids: string[], fn: () => Promise<void>): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;

    if (url.includes("/models")) {
      return Promise.resolve(makeModelsResponse(ids));
    }

    throw new Error(`Unexpected fetch URL in test: ${url}`);
  }) as typeof globalThis.fetch;

  return Promise.resolve(fn()).finally(() => {
    globalThis.fetch = original;
    clearTokenCache();
  });
}

test("resolveModelCandidates normalizes dashed Claude ids to live dotted ids", async () => {
  await withModelsStub(["claude-sonnet-4.6", "claude-sonnet-4.5"], async () => {
    const candidates = await modelsToTry("claude-sonnet-4-6", {
      token: "tid=test-copilot-token",
    });

    expect(candidates).toStrictEqual([
      "claude-sonnet-4.6",
      "claude-sonnet-4.5",
    ]);
  });
});

test("resolveModelCandidates maps legacy Claude family aliases to live dotted ids", async () => {
  await withModelsStub(["claude-haiku-4.5", "claude-sonnet-4.5"], async () => {
    const candidates = await modelsToTry("claude-3-5-haiku", {
      token: "tid=test-copilot-token",
    });

    expect(candidates).toStrictEqual(["claude-haiku-4.5", "claude-sonnet-4.5"]);
  });
});

test("resolveModelCandidates maps generic opus alias to latest live Opus model", async () => {
  await withModelsStub(
    ["claude-opus-4.7", "claude-opus-4.8", "claude-sonnet-4.6"],
    async () => {
      const candidates = await modelsToTry("opus", {
        token: "tid=test-copilot-token",
      });

      expect(candidates).toStrictEqual([
        "claude-opus-4.8",
        "claude-opus-4.7",
        "claude-sonnet-4.6",
      ]);
    },
  );
});

test("resolveModelCandidates falls back from generic opus alias to latest live Sonnet model", async () => {
  await withModelsStub(
    ["claude-sonnet-4.5", "claude-sonnet-4.6", "claude-haiku-4.5"],
    async () => {
      const candidates = await modelsToTry("opus", {
        token: "tid=test-copilot-token",
      });

      expect(candidates).toStrictEqual([
        "claude-sonnet-4.6",
        "claude-sonnet-4.5",
        "claude-haiku-4.5",
      ]);
    },
  );
});

test.each([
  ["claude-sonnet-4-5-20250929", "claude-sonnet-4.5"],
  ["claude-opus-4-6", "claude-opus-4.6"],
  ["claude-sonnet-4.5", "claude-sonnet-4.5"],
  ["claude-sonnet-4-20250514", "claude-sonnet-4"],
  ["claude-sonnet-4-0", "claude-sonnet-4"],
  ["claude-sonnet-4.5-20250929", "claude-sonnet-4.5"],
  ["claude-opus-4-6-fast", "claude-opus-4.6-fast"],
  ["claude-3-5-haiku-20241022", "claude-3-5-haiku-20241022"],
  ["sonnet", "sonnet"],
  ["gpt-4o-2024-11-20", "gpt-4o-2024-11-20"],
])("inCopilotSpelling writes %s as %s", (requested, expected) => {
  expect(inCopilotSpelling(requested)).toStrictEqual(expected);
});

test.each([
  ["claude-3-5-sonnet-20241022", "claude-sonnet-4.6"],
  ["claude-3-7-sonnet-20250219", "claude-sonnet-4.6"],
  ["claude-3-haiku-20240307", "claude-sonnet-4.6"],
  ["claude-3-opus-20240229", "claude-opus-4.5"],
])("the retired %s becomes %s", async (requested, expected) => {
  await withModelsStub(
    ["claude-sonnet-4.6", "claude-sonnet-4.5", "claude-opus-4.5"],
    async () => {
      const [first] = await modelsToTry(requested, {
        token: "tid=test-copilot-token",
      });
      expect(first).toStrictEqual(expected);
    },
  );
});
