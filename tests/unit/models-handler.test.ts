import { afterEach, beforeEach, test, vi } from "vitest";
import { hideSavedSignIn } from "../support/copilot.ts";
import { useTempHome } from "../support/temp-dir.ts";
import { assertEquals } from "@std/assert";
import { clearTokenCache } from "@modmux/providers";
import { handleModels } from "../../gateway/src/models-handler.ts";
import { clearModelCatalogCache } from "../../gateway/src/model-catalog.ts";
import { clearModelIdsCache } from "../../providers/src/models.ts";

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

function makeModelsResponse(ids: string[]): Response {
  return new Response(
    JSON.stringify({
      data: ids.map((id) => ({ id, name: id, vendor: "GitHub" })),
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

beforeEach(async () => {
  await useTempHome();
  hideSavedSignIn();
  vi.stubEnv("MODMUX_GITHUB_TOKEN", TEST_GITHUB_TOKEN);
});

afterEach(() => {
  clearModelCatalogCache();
  clearModelIdsCache();
  clearTokenCache();
});

/** Answers the first request for models with the first list, and so on. */
function stubLiveModels(...idsPerRequest: string[][]): void {
  vi.stubGlobal("fetch", (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);

    if (url.includes("copilot_internal")) {
      return Promise.resolve(makeTokenResponse());
    }

    const ids = url.includes("/models") ? idsPerRequest.shift() : undefined;
    if (ids) return Promise.resolve(makeModelsResponse(ids));

    throw new Error(`Unexpected fetch URL in test: ${url}`);
  });
}

async function handledModelIds(): Promise<string[]> {
  const response = await handleModels();
  const body = (await response.json()) as { data: Array<{ id: string }> };
  return body.data.map((model) => model.id);
}

test("handleModels returns only live Copilot model ids", async () => {
  stubLiveModels(["claude-sonnet-4.6", "claude-opus-4.8", "gpt-5.4"]);

  assertEquals(await handledModelIds(), [
    "claude-sonnet-4.6",
    "claude-opus-4.8",
    "gpt-5.4",
  ]);
});

test("handleModels appends auto to each new live model list while it is on", async () => {
  vi.stubEnv("MODMUX_AUTO_ROUTING_ENABLED", "true");
  stubLiveModels(
    ["claude-sonnet-4.6"],
    ["claude-sonnet-4.6", "claude-opus-4.8"],
  );
  assertEquals(await handledModelIds(), ["claude-sonnet-4.6", "auto"]);

  clearModelCatalogCache();
  assertEquals(await handledModelIds(), [
    "claude-sonnet-4.6",
    "claude-opus-4.8",
    "auto",
  ]);
});
