import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ServeOptions, serveHttp } from "@modmux/platform";
import { afterAll } from "vitest";
import { interceptHttps } from "../../scripts/intercept-https.ts";
import { testedProgram } from "./tested-program.ts";

const HOSTS = ["api.github.com", "api.githubcopilot.com"];
const nothing: ServeOptions["handler"] = () =>
  new Response("This test has no Copilot", { status: 500 });

let answer = nothing;

/**
 * Answers the requests that programs with `copilotEnvironment` send to GitHub and
 * Copilot. Each call replaces the answers of the one before.
 */
export function answerPrograms(handler: ServeOptions["handler"]): void {
  answer = handler;
}

async function startServer(): Promise<Record<string, string>> {
  const dir = await mkdtemp(join(tmpdir(), "modmux-test-copilot-"));
  afterAll(() => rm(dir, { recursive: true, force: true }));
  // Under Node, the signal of a garbage-collected Request never aborts.
  const requests: Request[] = [];
  const { port } = await serveHttp({
    hostname: "127.0.0.1",
    port: 0,
    handler: (received) => {
      const url = received.url.replace(/^http:/, "https:");
      const request = new Request(url, received);
      requests.push(received, request);
      return answer(request);
    },
  });
  return interceptHttps({ dir, hosts: HOSTS, port });
}

/**
 * The variables that send a program's requests for Copilot to the tests. Empty
 * without a tested program.
 */
// Starts before any test, because tests hide `openssl` with `hideSavedSignIn`.
export const copilotEnvironment = testedProgram ? await startServer() : {};
