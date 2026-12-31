/** What happens after Copilot refuses a token that Modmux still kept. */
import { beforeEach, describe, expect, test } from "vitest";
import { stubCopilot, tokenResponse } from "../support/copilot.ts";
import { startGateway } from "../support/gateway.ts";
import { useTempHome } from "../support/temp-dir.ts";

const messages = [{ role: "user", content: "ping" }];
const MESSAGE_ENDPOINTS = [
  { path: "/v1/messages", body: { messages, max_tokens: 10 } },
  { path: "/v1/chat/completions", body: { messages } },
  { path: "/v1/responses", body: { input: "ping" } },
];

/** Copilot accepts only the token that `accepted` names. GitHub gives out copilot-1, copilot-2... */
function stubRefusals(refuseModelList: boolean) {
  const state = { accepted: "copilot-1", tokenRequests: 0 };
  const refusal = ({ headers }: Request) =>
    headers.get("Authorization") === `Bearer ${state.accepted}`
      ? undefined
      : new Response("unauthorized", { status: 401 });
  stubCopilot({
    beforeSetup: (request) => {
      if (request.url.endsWith("/token")) {
        return tokenResponse({ token: `copilot-${++state.tokenRequests}` });
      }
      if (refuseModelList) return refusal(request);
    },
    answer: (request) =>
      refusal(request) ??
      Response.json({
        choices: [{ message: { content: "pong" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
        output: [{ content: [{ type: "output_text", text: "pong" }] }],
      }),
  });
  return state;
}

beforeEach(async () => {
  await useTempHome();
});

async function ask(
  { path, body }: (typeof MESSAGE_ENDPOINTS)[number],
  port: number,
): Promise<string> {
  const answer = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, model: "gpt-4o" }),
  });
  return await answer.text();
}

describe.each(MESSAGE_ENDPOINTS)("$path", (endpoint) => {
  test("sends a message again with a new token", async () => {
    const copilot = stubRefusals(false);
    const { port } = await startGateway();
    expect(await ask(endpoint, port)).toContain("pong");
    copilot.accepted = "copilot-2";
    expect(await ask(endpoint, port)).toContain("pong");
    expect(copilot.tokenRequests).toBe(2);
  });

  test("gives up if Copilot refuses the new token too", async () => {
    const copilot = stubRefusals(false);
    copilot.accepted = "none";
    const { port } = await startGateway();
    expect(await ask(endpoint, port)).toContain("unauthorized");
    expect(copilot.tokenRequests).toBe(2);
  });
});

test("asks for the list of models again with a new token", async () => {
  const copilot = stubRefusals(true);
  copilot.accepted = "copilot-2";
  const { port } = await startGateway();
  const answer = await fetch(`http://127.0.0.1:${port}/v1/models`);
  expect(await answer.text()).toContain("gpt-4o-mini");
  expect(copilot.tokenRequests).toBe(2);
});
