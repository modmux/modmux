/** What happens after Copilot refuses a token that Modmux still kept. */
import { beforeEach, expect, test } from "vitest";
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

test.each(MESSAGE_ENDPOINTS)(
  "$path uses a new token after Copilot refused the last one",
  async ({ path, body }) => {
    const copilot = stubRefusals(false);
    const { port } = await startGateway();
    const ask = async () => {
      const answer = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, model: "gpt-4o" }),
      });
      return await answer.text();
    };
    expect(await ask()).toContain("pong");
    copilot.accepted = "copilot-2";
    expect(await ask()).not.toContain("pong");
    expect(await ask()).toContain("pong");
    expect(copilot.tokenRequests).toBe(2);
  },
);

test("a refused list of models also leads to a new token", async () => {
  const copilot = stubRefusals(true);
  copilot.accepted = "copilot-2";
  const { port } = await startGateway();
  await (await fetch(`http://127.0.0.1:${port}/v1/models`)).text();
  const answer = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messages, max_tokens: 10, model: "gpt-4o" }),
  });
  expect(await answer.text()).toContain("pong");
  expect(copilot.tokenRequests).toBe(2);
});
