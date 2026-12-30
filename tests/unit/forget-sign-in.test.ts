import {
  forgetSignInInRunningModmux,
  resolveModelForEndpoint,
} from "@modmux/gateway";
import { getToken, resolveModel } from "@modmux/providers";
import { getModelCatalog } from "../../gateway/src/model-catalog.ts";
import { type HttpServer, serveHttp } from "@modmux/platform";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { stubCopilot } from "../support/copilot.ts";
import { startGateway } from "../support/gateway.ts";
import { makeTempDir, useTempHome } from "../support/temp-dir.ts";

const running = vi.hoisted(() => ({
  daemonPort: null as number | null,
  service: false,
}));

vi.mock("../../gateway/src/token.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/src/token.ts")>()),
  createTokenStore: () => ({ load: () => Promise.resolve(null) }),
}));
vi.mock("../../gateway/src/managers/mod.ts", () => ({
  getDaemonManager: () => ({
    isRunning: () => Promise.resolve(running.daemonPort !== null),
    getPort: () => Promise.resolve(running.daemonPort),
  }),
  getServiceManager: () => ({
    isRunning: () => Promise.resolve(running.service),
  }),
}));

let home: string;

beforeEach(async () => {
  home = await useTempHome();
  // The default port can belong to the modmux of the person running the tests.
  await savePort(await freePort());
  running.daemonPort = null;
  running.service = false;
});

/** What versions without this feature answer to the request. */
const OLDER_MODMUX_ANSWER =
  '{"type":"error","error":{"type":"invalid_request_error","message":"Not found","param":null}}';

/** Saves `port` in the config file, which the login service reads. */
async function savePort(port: number): Promise<void> {
  await mkdir(join(home, ".modmux"), { recursive: true });
  await writeFile(
    join(home, ".modmux", "config.json"),
    JSON.stringify({ port }),
  );
}

const freePort = async () => {
  const { port, stop } = await serveOther();
  await stop();
  return port;
};

/** Serves a program that answers every request with a 404 and `body`. */
async function serveOther(body = "Not found"): Promise<HttpServer> {
  const handler = () => new Response(body, { status: 404 });
  const server = await serveHttp({ hostname: "127.0.0.1", port: 0, handler });
  onTestFinished(server.stop);
  return server;
}

test("a running modmux forgets its token, even behind a proxy", async () => {
  stubCopilot();
  const { port } = await startGateway();
  running.daemonPort = port;
  vi.stubEnv("MODMUX_PORT", String(await freePort()));
  const token = await getToken();
  vi.stubEnv("MODMUX_GITHUB_TOKEN", undefined);
  // Only one spelling: on Windows both are the same variable, and it would not
  // be restored.
  vi.stubEnv("http_proxy", `http://127.0.0.1:${await freePort()}`);
  const exceptions = Object.keys(process.env).filter((name) =>
    /^no_proxy$/i.test(name),
  );
  for (const name of exceptions) vi.stubEnv(name, undefined);

  expect(await getToken()).toBe(token);
  expect(await forgetSignInInRunningModmux()).toBe("forgot");
  await expect(getToken()).rejects.toThrow("Nobody is signed in");
});

test("finds the login service at the saved port, not at MODMUX_PORT", async () => {
  stubCopilot();
  vi.stubEnv("MODMUX_GITHUB_TOKEN", undefined);
  running.service = true;
  await savePort((await startGateway()).port);
  vi.stubEnv("MODMUX_PORT", String(await freePort()));
  vi.stubEnv("MODMUX_CONFIG_DIR", await makeTempDir());
  expect(await forgetSignInInRunningModmux()).toBe("forgot");
});

test("fails when an older modmux runs beside one that confirms", async () => {
  stubCopilot();
  await savePort((await serveOther(OLDER_MODMUX_ANSWER)).port);
  running.daemonPort = (await startGateway()).port;
  await expect(forgetSignInInRunningModmux()).rejects.toThrow("older Modmux");
});

test("models of the old account that arrive late are not kept", async () => {
  const [old, next] = ["claude-sonnet-4", "claude-sonnet-5"];
  const models = [{ id: old }];
  let answer = () => {};
  const mayAnswer = new Promise<void>((resolve) => (answer = resolve));
  let waiting = 0;
  stubCopilot({
    models,
    beforeSetup: async ({ url }) => {
      if (!url.endsWith("/models") || models[0].id === next) return;
      waiting++;
      await mayAnswer;
    },
  });
  await savePort((await startGateway()).port);
  const listModels = () =>
    Promise.all([
      resolveModel("claude-sonnet"),
      getModelCatalog().then(({ modelIds }) => modelIds[0]),
      resolveModelForEndpoint(next, "chat_completions", {}, "strict").then(
        ({ rejected }) => (rejected ? old : next),
      ),
    ]);

  const late = listModels();
  await vi.waitFor(() => expect(waiting).toBe(3));
  await forgetSignInInRunningModmux();
  answer();
  expect(await late).toEqual([old, old, old]);

  models[0] = { id: next };
  expect(await listModels()).toEqual([next, next, next]);
});

test("the next account gets its own models at once", async () => {
  const [first, next] = ["claude-sonnet-4", "claude-sonnet-5"];
  const models = [{ id: first }];
  stubCopilot({ models });
  await savePort((await startGateway()).port);
  const usableModel = async () => ({
    listed: (await getModelCatalog()).modelIds,
    exact: (await resolveModelForEndpoint(next, "chat_completions")).strategy,
    resolved: await resolveModel("claude-sonnet"),
  });
  expect(await usableModel()).toMatchObject({ listed: [first] });

  vi.stubEnv("MODMUX_GITHUB_TOKEN", undefined);
  await forgetSignInInRunningModmux();
  // An agent that tries again while nobody is signed in changes nothing.
  await resolveModelForEndpoint(next, "chat_completions");

  vi.stubEnv("MODMUX_GITHUB_TOKEN", "made-up-next-account");
  models[0].id = next;
  expect(await usableModel()).toEqual({
    listed: [next],
    exact: "exact",
    resolved: next,
  });
});

test("fails when another modmux confirms, but not the user's own", async () => {
  stubCopilot();
  await savePort((await startGateway()).port);
  running.daemonPort = (await serveOther(OLDER_MODMUX_ANSWER)).port;
  await expect(forgetSignInInRunningModmux()).rejects.toThrow("modmux stop");
});

test("fails when an older modmux runs that the system does not report", async () => {
  await savePort((await serveOther(OLDER_MODMUX_ANSWER)).port);
  await expect(forgetSignInInRunningModmux()).rejects.toThrow("older Modmux");
});

test("web pages cannot make modmux forget", async () => {
  stubCopilot();
  const { port } = await startGateway();
  const token = await getToken();
  const response = await fetch(`http://127.0.0.1:${port}/auth/forget`, {
    method: "POST",
    headers: { Origin: "https://example.com" },
  });
  expect(response.status).toBe(403);
  expect(await getToken()).toBe(token);
});

test("says when the running modmux still has MODMUX_GITHUB_TOKEN", async () => {
  stubCopilot();
  running.daemonPort = (await startGateway()).port;
  vi.stubEnv("MODMUX_PORT", String(await freePort()));
  expect(await forgetSignInInRunningModmux()).toBe("uses-token-variable");
});

test("does not mistake another program for modmux", async () => {
  vi.stubEnv("MODMUX_PORT", String((await serveOther()).port));
  expect(await forgetSignInInRunningModmux()).toBe("not-running");
});

test("nothing listens when modmux is not running", async () => {
  vi.stubEnv("MODMUX_PORT", String(await freePort()));
  expect(await forgetSignInInRunningModmux()).toBe("not-running");
});

test("fails when a running modmux does not confirm", async () => {
  const { port } = await serveOther();
  running.daemonPort = port;
  vi.stubEnv("MODMUX_PORT", String(port));
  await expect(forgetSignInInRunningModmux()).rejects.toThrow("modmux stop");
});

test("does not keep a token that arrives after modmux forgot the sign-in", async () => {
  let requested = () => {};
  let answer = () => {};
  const isRequested = new Promise<void>((resolve) => (requested = resolve));
  const mayAnswer = new Promise<void>((resolve) => (answer = resolve));
  stubCopilot({
    beforeSetup: () => {
      requested();
      return mayAnswer;
    },
  });
  running.daemonPort = (await startGateway()).port;
  vi.stubEnv("MODMUX_PORT", String(await freePort()));

  const pending = getToken();
  await isRequested;
  vi.stubEnv("MODMUX_GITHUB_TOKEN", undefined);
  await forgetSignInInRunningModmux();
  answer();
  await pending;
  await expect(getToken()).rejects.toThrow("Nobody is signed in");
});
