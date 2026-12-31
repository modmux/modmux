import { afterEach, describe, expect, test, vi } from "vitest";
import { assertEquals } from "@std/assert";
import { clearTokenCache } from "@modmux/providers";
import {
  clearModelResolverCache,
  resolveModelForEndpoint,
} from "@modmux/gateway";
import { hideSavedSignIn } from "../support/copilot.ts";

const TEST_GITHUB_TOKEN = "ghu_modmux_test_token";

function makeTokenResponse(): Response {
  return new Response(
    JSON.stringify({
      token: "tid=mock-copilot-token",
      expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
      refresh_in: 1500,
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

afterEach(() => {
  clearTokenCache();
  clearModelResolverCache();
});

function stubLiveModels(models: Array<Record<string, unknown>>): void {
  hideSavedSignIn();
  vi.stubEnv("MODMUX_GITHUB_TOKEN", TEST_GITHUB_TOKEN);
  vi.stubGlobal("fetch", (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);

    if (url.includes("copilot_internal")) {
      return Promise.resolve(makeTokenResponse());
    }

    if (url.includes("/models")) {
      return Promise.resolve(Response.json({ data: models }));
    }

    throw new Error(`Unexpected fetch URL in test: ${url}`);
  });
}

test("resolveModelForEndpoint keeps OpenAI fallback within same family", async () => {
  stubLiveModels([
    {
      id: "gpt-4o",
      name: "gpt-4o",
      vendor: "GitHub",
      supported_endpoints: ["/responses"],
      model_picker_category: "versatile",
    },
    {
      id: "gpt-4o-mini",
      name: "gpt-4o-mini",
      vendor: "GitHub",
      supported_endpoints: ["/responses"],
      model_picker_category: "lightweight",
    },
    {
      id: "claude-sonnet-4-6",
      name: "claude-sonnet-4-6",
      vendor: "GitHub",
      supported_endpoints: ["/responses"],
      model_picker_category: "powerful",
    },
  ]);
  const resolution = await resolveModelForEndpoint("gpt-5.1", "responses");

  assertEquals(resolution.resolvedModel, "gpt-4o");
  assertEquals(resolution.candidateModels, ["gpt-4o", "gpt-4o-mini"]);
});

test("resolveModelForEndpoint keeps Claude fallback within same family", async () => {
  stubLiveModels([
    {
      id: "claude-sonnet-4-5",
      name: "claude-sonnet-4-5",
      vendor: "GitHub",
      supported_endpoints: ["/chat/completions"],
      model_picker_category: "powerful",
    },
    {
      id: "gpt-4o",
      name: "gpt-4o",
      vendor: "GitHub",
      supported_endpoints: ["/chat/completions"],
      model_picker_category: "versatile",
    },
  ]);
  const resolution = await resolveModelForEndpoint(
    "claude-3-5-sonnet",
    "chat_completions",
  );

  assertEquals(resolution.resolvedModel, "claude-sonnet-4-5");
  assertEquals(resolution.candidateModels, ["claude-sonnet-4-5"]);
});

test("resolveModelForEndpoint preserves exact model before same-family fallbacks", async () => {
  stubLiveModels([
    {
      id: "gpt-4o",
      name: "gpt-4o",
      vendor: "GitHub",
      supported_endpoints: ["/responses"],
      model_picker_category: "versatile",
    },
    {
      id: "gpt-4o-mini",
      name: "gpt-4o-mini",
      vendor: "GitHub",
      supported_endpoints: ["/responses"],
      model_picker_category: "lightweight",
    },
    {
      id: "claude-sonnet-4-6",
      name: "claude-sonnet-4-6",
      vendor: "GitHub",
      supported_endpoints: ["/responses"],
      model_picker_category: "powerful",
    },
  ]);
  const resolution = await resolveModelForEndpoint("gpt-4o", "responses");

  assertEquals(resolution.resolvedModel, "gpt-4o");
  assertEquals(resolution.candidateModels, ["gpt-4o", "gpt-4o-mini"]);
});

test("resolveModelForEndpoint strict mode rejects unsupported endpoint model", async () => {
  stubLiveModels([
    {
      id: "gpt-4o",
      name: "gpt-4o",
      vendor: "GitHub",
      supported_endpoints: ["/responses"],
      model_picker_category: "versatile",
    },
  ]);
  const resolution = await resolveModelForEndpoint(
    "gpt-5.4",
    "responses",
    {},
    "strict",
  );

  assertEquals(resolution.rejected, true);
  assertEquals(
    resolution.rejectReason,
    'Model "gpt-5.4" is not endpoint-compatible without remapping',
  );
});

describe("Claude names on the OpenAI endpoints", () => {
  const claudeModel = (id: string, model_picker_category: string) => ({
    id,
    model_picker_category,
    supported_endpoints: ["/chat/completions", "/responses"],
  });
  const OPUS = claudeModel("claude-opus-4.6", "powerful");
  const SONNET_4_5 = claudeModel("claude-sonnet-4.5", "versatile");
  const SONNET_4_6 = claudeModel("claude-sonnet-4.6", "versatile");
  const HAIKU = claudeModel("claude-haiku-4.5", "lightweight");
  const ENDPOINTS = ["chat_completions", "responses"] as const;

  test.each([
    ["claude-sonnet-4.5", "claude-sonnet-4.5"],
    ["claude-sonnet-4-5", "claude-sonnet-4.5"],
    ["claude-sonnet-4-5-20250929", "claude-sonnet-4.5"],
    ["claude-sonnet-4-6", "claude-sonnet-4.6"],
    ["claude-haiku-4-5", "claude-haiku-4.5"],
    ["claude-haiku-4-5-20251001", "claude-haiku-4.5"],
  ])("%s finds %s", async (requested, expected) => {
    stubLiveModels([OPUS, SONNET_4_5, SONNET_4_6, HAIKU]);
    for (const endpoint of ENDPOINTS) {
      const { resolvedModel } = await resolveModelForEndpoint(
        requested,
        endpoint,
      );
      expect(resolvedModel).toBe(expected);
    }
  });

  test.each([
    ["claude-haiku-4-7", "claude-haiku-4.5"],
    ["claude-3-5-haiku-20241022", "claude-haiku-4.5"],
    ["claude-sonnet-4-7", "claude-sonnet-4.6"],
  ])("%s, which is not there, gets %s", async (requested, expected) => {
    stubLiveModels([OPUS, SONNET_4_5, SONNET_4_6, HAIKU]);
    for (const endpoint of ENDPOINTS) {
      const { resolvedModel } = await resolveModelForEndpoint(
        requested,
        endpoint,
      );
      expect(resolvedModel).toBe(expected);
    }
  });

  test.each([
    ["claude-3-5-sonnet-20241022", "claude-3.5-sonnet"],
    ["claude-3.5-sonnet", "claude-3-5-sonnet"],
    ["claude-haiku-4.5", "claude-haiku-4-5"],
    ["claude-haiku-4-5-20251001", "claude-haiku-4-5"],
    ["claude-opus-4-10", "claude-opus-4.10"],
  ])("%s finds %s in a list with that spelling", async (requested, listed) => {
    stubLiveModels([OPUS, claudeModel(listed, "lightweight")]);
    const { resolvedModel } = await resolveModelForEndpoint(
      requested,
      "chat_completions",
    );
    expect(resolvedModel).toBe(listed);
  });
});
