/** Which models Modmux chooses from a list like the one in GitHub's docs. */
import { describe, expect, test } from "vitest";
import { resolveModelForEndpoint } from "@modmux/gateway";
import type { CopilotModel } from "@modmux/providers";
import { resolveModelCandidates } from "../../providers/src/models.ts";
import { stubCopilot } from "../support/copilot.ts";

type ListedModel = Partial<CopilotModel> & { id: string };

const MODELS: ListedModel[] = Object.entries({
  powerful: [
    "gpt-5.3-codex",
    "gpt-5.6-sol",
    "gpt-6.2-sol",
    "gpt-6.1-sol",
    "gpt-6.3-astra",
    "claude-opus-5.5",
    "claude-opus-5.6",
    "claude-fable-5.2",
  ],
  versatile: [
    "gpt-6.1-terra",
    "claude-haiku-4.5",
    "claude-sonnet-4.6",
    "claude-sonnet-5.6",
    "claude-sonnet-5",
  ],
  lightweight: ["gpt-5.4-nano", "gpt-6-luna", "claude-haiku-5.5"],
}).flatMap(([category, ids]) =>
  ids.map((id) => ({ id, model_picker_category: category })),
);

async function chatModels(
  ...args: Parameters<typeof resolveModelCandidates>
): Promise<string[]> {
  return (await resolveModelCandidates(...args)).map(({ id }) => id);
}

const ENDPOINTS = {
  "/v1/messages": (name: string) => chatModels(name),
  "/v1/chat/completions": async (name: string) => {
    const { resolvedModel } = await resolveModelForEndpoint(
      name,
      "chat_completions",
    );
    return chatModels(resolvedModel, { passUnknownNames: true });
  },
  "/v1/responses": async (name: string) =>
    (await resolveModelForEndpoint(name, "responses")).candidateModels,
};

function offer(models: ListedModel[]): void {
  stubCopilot({
    models: models.map((model) => ({
      supported_endpoints: ["/chat/completions", "/responses"],
      ...model,
    })),
  });
}

describe.each(Object.entries(ENDPOINTS))("%s", (path, modelsToTry) => {
  test.each([
    ["claude-sonnet-4-5", "claude-sonnet-5.6"],
    ["claude-3-5-sonnet-20241022", "claude-sonnet-5.6"],
    ["claude-3-5-haiku-20241022", "claude-haiku-5.5"],
    ["claude-haiku-4-1", "claude-haiku-5.5"],
    ["claude-3-opus-20240229", "claude-opus-5.6"],
    ["claude-fable-5", "claude-fable-5.2"],
    ["sonnet", "claude-sonnet-5.6"],
    ["haiku", "claude-haiku-5.5"],
    ["claude-2.1", "claude-sonnet-5.6"],
    ["anthropic/claude-haiku-4.1", "claude-haiku-5.5"],
    ["us.anthropic.claude-opus-4-1-20250805-v1:0", "claude-opus-5.6"],
    ["gpt-6.4-sol", "gpt-6.2-sol"],
    ["gpt-6.2-astra", "gpt-6.3-astra"],
    ["gpt-4o-mini", "gpt-6-luna"],
    ["gpt-7-luna", "gpt-6-luna"],
    ["codex-mini-latest", "gpt-6-luna"],
    ["gpt-4o", "gpt-6.1-terra"],
    ["gpt-5.1", "gpt-6.1-terra"],
    ["gpt-5.1-codex", "gpt-6.1-terra"],
    ["gpt-5.1-codex-max", "gpt-6.1-terra"],
    ["o3", "gpt-6.1-terra"],
  ])("%s, which is not there, gets %s", async (requested, expected) => {
    offer(MODELS);
    expect((await modelsToTry(requested))?.[0]).toBe(expected);
  });

  test("a model that is there is never replaced", async () => {
    offer(MODELS);
    for (const { id } of MODELS) {
      expect((await modelsToTry(id))?.[0]).toBe(id);
    }
  });

  test.each([
    ["claude-haiku-4.5", ["claude-haiku-5.5", "claude-sonnet-5.6"]],
    ["claude-opus-5.6", ["claude-opus-5.5", "claude-sonnet-5.6"]],
    ["gpt-6.2-sol", ["gpt-6.1-sol", "gpt-5.6-sol", "gpt-6.1-terra"]],
    ["gpt-6-luna", ["gpt-5.4-nano", "gpt-6.1-terra"]],
    ["gpt-5.3-codex", ["gpt-6.1-terra", "gpt-6-luna"]],
  ])("a refused %s is followed by %j", async (requested, others) => {
    offer(MODELS);
    expect(await modelsToTry(requested)).toEqual([requested, ...others]);
  });

  test("version 5.10 is newer than 5.6", async () => {
    offer([...MODELS, { id: "claude-sonnet-5.10" }]);
    expect((await modelsToTry("claude-sonnet-4-5"))?.[0]).toBe(
      "claude-sonnet-5.10",
    );
  });

  test("a preview model is chosen only if there is no finished one", async () => {
    const preview = { id: "claude-sonnet-6", preview: true };
    offer([...MODELS, preview]);
    expect((await modelsToTry("claude-sonnet-4-5"))?.[0]).toBe(
      "claude-sonnet-5.6",
    );
    offer([preview, { id: "claude-haiku-5.5" }]);
    expect((await modelsToTry("claude-sonnet-4-5"))?.[0]).toBe(
      "claude-sonnet-6",
    );
  });

  test("a preview keeps its kind", async () => {
    offer([{ id: "claude-haiku-6-preview" }, { id: "claude-sonnet-5.6" }]);
    expect((await modelsToTry("claude-haiku-4-5"))?.[0]).toBe(
      "claude-haiku-6-preview",
    );
  });

  test("a model that Copilot hides, or a variant, comes after the others", async () => {
    offer([
      { id: "claude-opus-5.7", model_picker_enabled: false },
      { id: "claude-opus-5.6-fast" },
      { id: "claude-opus-5.6" },
      { id: "claude-opus-5.5" },
    ]);
    expect(await modelsToTry("claude-opus-4-1")).toEqual([
      "claude-opus-5.6",
      "claude-opus-5.5",
      "claude-opus-5.6-fast",
      "claude-opus-5.7",
    ]);
  });

  test("a more expensive kind is used only if nothing else is there", async () => {
    offer([{ id: "claude-haiku-5.5" }, { id: "claude-opus-5.6" }]);
    expect(await modelsToTry("claude-haiku-5.5")).toEqual(["claude-haiku-5.5"]);
    offer([{ id: "claude-opus-5.6" }]);
    expect(await modelsToTry("claude-haiku-5.5")).toEqual(["claude-opus-5.6"]);
  });

  test("a missing OpenAI model gets a small one rather than a powerful one", async () => {
    offer([
      { id: "gpt-6.2-sol", model_picker_category: "powerful" },
      { id: "gpt-6-luna", model_picker_category: "lightweight" },
    ]);
    expect(await modelsToTry("gpt-4o")).toEqual(["gpt-6-luna"]);
  });

  test("words about the release or format are not a kind", async () => {
    offer([...MODELS, { id: "gpt-3.5-turbo" }, { id: "gpt-4-o-preview" }]);
    for (const requested of ["gpt-4-turbo", "o1-preview"]) {
      expect((await modelsToTry(requested))?.[0]).toBe("gpt-6.1-terra");
    }
  });

  test("the name default works without a model of the usual family", async () => {
    for (const id of ["claude-sonnet-5.6", "gpt-6.1-terra"]) {
      offer([{ id }]);
      expect(await modelsToTry("default")).toEqual([id]);
    }
  });

  test("a refused model without a kind is followed by all versatile ones", async () => {
    offer([
      { id: "gpt-5.2", model_picker_category: "versatile" },
      { id: "gpt-5.4", model_picker_category: "versatile" },
      { id: "gpt-6.1-terra", model_picker_category: "versatile" },
      { id: "gpt-6-luna", model_picker_category: "lightweight" },
    ]);
    expect(await modelsToTry("gpt-5.4")).toEqual([
      "gpt-5.4",
      "gpt-6.1-terra",
      "gpt-5.2",
      "gpt-6-luna",
    ]);
  });

  test("a model without a category comes after a small one", async () => {
    offer([
      { id: "gpt-3.5-turbo" },
      { id: "gpt-5-mini", model_picker_category: "lightweight" },
    ]);
    expect((await modelsToTry("gpt-4o"))?.[0]).toBe("gpt-5-mini");
  });

  test("a fast form comes after the normal model", async () => {
    offer([{ id: "gpt-5.5-fast" }, { id: "gpt-5.5" }]);
    expect((await modelsToTry("gpt-4o"))?.[0]).toBe("gpt-5.5");
  });

  test("numbers that are not versions do not make a model newer", async () => {
    offer([
      { id: "gpt-41-copilot" },
      { id: "gpt-oss-120b" },
      { id: "gpt-5-2025-08-07" },
      { id: "gpt-5.2" },
    ]);
    expect((await modelsToTry("gpt-6"))?.[0]).toBe("gpt-5.2");
  });

  test("a date does not hide the model that was asked for", async () => {
    offer([...MODELS, { id: "gpt-4o" }]);
    expect((await modelsToTry("gpt-4o-2024-11-20"))?.[0]).toBe("gpt-4o");
    expect((await modelsToTry("claude-haiku-4-5-latest"))?.[0]).toBe(
      "claude-haiku-4.5",
    );
  });

  const usesClaude = path === "/v1/messages";
  test("the name default gets the default of the endpoint", async () => {
    offer(MODELS);
    expect((await modelsToTry("default"))?.[0]).toBe(
      usesClaude ? "claude-sonnet-5.6" : "gpt-6.1-terra",
    );
  });

  test("an unknown name", async () => {
    offer(MODELS);
    expect((await modelsToTry("gemini-9"))?.[0]).toBe(
      usesClaude ? "claude-sonnet-5.6" : "gemini-9",
    );
  });
});

describe("with models that Copilot has on different endpoints", () => {
  const responsesOnly = ["/responses", "ws:/responses"];
  const chatOnly = undefined;
  const versatile = { model_picker_category: "versatile" };

  test.each(["/v1/messages", "/v1/chat/completions"] as const)(
    "%s chooses the newest one with text",
    async (path) => {
      offer([
        {
          id: "gpt-7-image",
          supported_endpoints: ["/images/generations"],
          ...versatile,
        },
        {
          id: "gpt-7-luna-decisions",
          supported_endpoints: ["/v1/decisions"],
          model_picker_category: "lightweight",
        },
        {
          id: "gpt-6.2-sol",
          supported_endpoints: responsesOnly,
          model_picker_category: "powerful",
        },
        {
          id: "gpt-6.1-terra",
          supported_endpoints: responsesOnly,
          ...versatile,
        },
        {
          id: "gpt-6-luna",
          supported_endpoints: responsesOnly,
          model_picker_category: "lightweight",
        },
        { id: "gpt-4.1", supported_endpoints: chatOnly, ...versatile },
        { id: "gpt-4o-mini-2024-07-18", supported_endpoints: chatOnly },
      ]);
      const first = async (name: string) => (await ENDPOINTS[path](name))?.[0];
      expect(await first("gpt-4o")).toBe("gpt-6.1-terra");
      expect(await first("gpt-5-mini")).toBe("gpt-6-luna");
      expect(await first("gpt-6-sol")).toBe("gpt-6.2-sol");
      expect(await first("gpt-4.1")).toBe("gpt-4.1");
      const all = await ENDPOINTS[path]("gpt-4o");
      expect(all?.join()).not.toMatch(/image|decisions/);
    },
  );

  test("/v1/responses chooses none that are only for chat", async () => {
    offer([{ id: "gpt-5.2", supported_endpoints: ["/chat/completions"] }]);
    expect(await ENDPOINTS["/v1/responses"]("gpt-4o")).toEqual(["gpt-4o"]);
  });
});

test("a user's own name can stand for the default", async () => {
  offer(MODELS);
  const { resolvedModel } = await resolveModelForEndpoint(
    "mine",
    "chat_completions",
    { mine: "default" },
  );
  const [first] = await chatModels(resolvedModel, {
    passUnknownNames: true,
  });
  expect(first).toBe("gpt-6.1-terra");
});
