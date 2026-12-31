import { VERSION } from "../../cli/src/version.ts";
import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, test } from "vitest";
import { hideSavedSignIn } from "../support/copilot.ts";
import { startGateway } from "../support/gateway.ts";
import { useTempHome } from "../support/temp-dir.ts";
import { testedProgram } from "../support/tested-program.ts";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import {
  DEFAULT_CONFIG,
  getConfig,
  loadConfig,
  saveConfig,
} from "@modmux/gateway";
import {
  __resetServerTestDeps,
  __setServerTestDeps,
  initializeServerRuntime,
  shutdown,
} from "../../gateway/src/server.ts";

// Tests that start a real HTTP server to verify the server lifecycle.

let homeDir: string;

beforeEach(async () => {
  homeDir = await useTempHome();
  hideSavedSignIn();
});

afterEach(__resetServerTestDeps);

test("Server - starts on configured port and accepts connections", async () => {
  const { port } = await startGateway();
  assert(port > 0);

  const res = await fetch(`http://127.0.0.1:${port}/v1/messages/count_tokens`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "claude-3-5-sonnet-20241022",
      messages: [{ role: "user", content: "Hello" }],
    }),
  });
  assertEquals(res.status, 200);
  await res.body?.cancel();
});

test("Server - /health endpoint returns 200 with status ok", async () => {
  const { port, pid } = await startGateway();
  const res = await fetch(`http://127.0.0.1:${port}/health`);
  assertEquals(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assertEquals(body, { status: "ok", pid, version: VERSION });
});

test.skipIf(testedProgram)(
  "Server - hostname is always 127.0.0.1 (never 0.0.0.0)",
  async () => {
    // Verify that the server module always binds to loopback
    const config = await getConfig();
    assertEquals(config.hostname, "127.0.0.1");
  },
);

// Only Linux has more loopback addresses to try without a network.
test.runIf(testedProgram && process.platform === "linux")(
  "Server - refuses connections to other addresses than 127.0.0.1",
  async () => {
    const { port } = await startGateway();
    await assertRejects(() => fetch(`http://127.0.0.2:${port}/health`));
  },
);

test("Server - handles concurrent requests correctly", async () => {
  const { port } = await startGateway();

  const requests = Array.from({ length: 3 }, (_, i) =>
    fetch(`http://127.0.0.1:${port}/v1/messages/count_tokens`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "claude-3-5-sonnet-20241022",
        messages: [{ role: "user", content: `Message ${i}` }],
      }),
    }),
  );

  const responses = await Promise.all(requests);
  for (const res of responses) {
    assertEquals(res.status, 200);
    await res.body?.cancel();
  }
});

test("Server - graceful shutdown stops accepting new connections", async () => {
  const { port, stop } = await startGateway();

  // Verify it's running
  const before = await fetch(
    `http://127.0.0.1:${port}/v1/messages/count_tokens`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "claude-3-5-sonnet-20241022",
        messages: [{ role: "user", content: "Hello" }],
      }),
    },
  );
  assertEquals(before.status, 200);
  await before.body?.cancel();

  // Shutdown
  await stop();

  // After shutdown, connections should be refused
  let refused = false;
  try {
    await fetch(`http://127.0.0.1:${port}/v1/messages/count_tokens`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "claude-3-5-sonnet-20241022",
        messages: [{ role: "user", content: "Hello" }],
      }),
    });
  } catch {
    refused = true;
  }
  assert(refused, "Expected connection to be refused after shutdown");
});

test.runIf(testedProgram)("Server - saves when it was started", async () => {
  await startGateway();
  const { lastStarted } = await loadConfig();
  assertEquals(typeof lastStarted, "string");
});

test.skipIf(testedProgram)(
  "Server runtime initializes config and shuts down runtime services",
  async () => {
    await saveConfig(DEFAULT_CONFIG);

    const stopped: string[] = [];

    __setServerTestDeps({
      shutdownUsageMetrics: () => {
        stopped.push("metrics");
        return Promise.resolve();
      },
      stopClient: () => {
        stopped.push("client");
        return Promise.resolve();
      },
      log: () => Promise.resolve(),
    });

    await initializeServerRuntime();
    const config = await loadConfig();

    assert(config.lastStarted !== null);
    assertEquals(typeof config.lastStarted, "string");

    const configFile = await readFile(
      join(homeDir, ".modmux", "config.json"),
      "utf8",
    );
    assert(configFile.includes('"lastStarted"'));

    await shutdown();
    assertEquals(stopped, ["metrics", "client"]);
  },
);
