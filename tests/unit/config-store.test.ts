import * as fs from "node:fs/promises";
import { test, vi } from "vitest";
import { useTempHome } from "../support/temp-dir.ts";
import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { DEFAULT_CONFIG, loadConfig, saveConfig } from "@modmux/gateway";
import type { ModmuxConfig } from "@modmux/gateway";

test("loadConfig — returns DEFAULT_CONFIG on first run", async () => {
  await useTempHome();
  const config = await loadConfig();
  assertEquals(config.port, DEFAULT_CONFIG.port);
  assertEquals(config.logLevel, DEFAULT_CONFIG.logLevel);
  assertEquals(config.agents, []);
  assertEquals(config.modelMap, {});
  assertEquals(config.modelMappingPolicy, "compatible");
  assertEquals(config.lastStarted, null);
  assertEquals(config.usageMetrics.persist, false);
  assertEquals(config.usageMetrics.snapshotIntervalMs, 60_000);
  assertEquals(config.usageMetrics.filePath, null);
  assertEquals(config.autoRouting.enabled, false);
  assertEquals(config.autoRouting.endpoints.responses, true);
  assertEquals(config.autoRouting.endpoints.chatCompletions, true);
  assertEquals(config.autoRouting.endpoints.messages, true);
  assertEquals(config.autoRouting.fallbackMode, "family_fallback");
  assertEquals(config.autoRouting.catalogTtlMs, 60_000);
  assertEquals(config.autoRouting.allowStaleCatalog, true);
  assertEquals(config.autoRouting.logDecisions, true);
});

test("loadConfig — creates ~/.modmux dir if absent", async () => {
  const home = await useTempHome();
  await loadConfig();
  const stat = await fs.stat(join(home, ".modmux"));
  assertEquals(stat.isDirectory(), true);
});

test("loadConfig — migrates legacy ~/.modmux/config.json to ~/.modmux", async () => {
  const home = await useTempHome();
  const legacyDir = join(home, ".modmux");
  const canonicalDir = join(home, ".modmux");
  await fs.mkdir(legacyDir, { recursive: true });

  const legacyConfig: ModmuxConfig = {
    ...DEFAULT_CONFIG,
    port: 12000,
    logLevel: "debug",
  };

  await fs.writeFile(
    join(legacyDir, "config.json"),
    JSON.stringify(legacyConfig, null, 2) + "\n",
  );

  const loaded = await loadConfig();
  assertEquals(loaded.port, 12000);
  assertEquals(loaded.logLevel, "debug");

  const migratedRaw = await fs.readFile(
    join(canonicalDir, "config.json"),
    "utf8",
  );
  const migrated = JSON.parse(migratedRaw) as ModmuxConfig;
  assertEquals(migrated.port, 12000);
  assertEquals(migrated.logLevel, "debug");
});

test("loadConfig — migration remains idempotent across repeated loads", async () => {
  const home = await useTempHome();
  const legacyDir = join(home, ".modmux");
  const canonicalDir = join(home, ".modmux");
  await fs.mkdir(legacyDir, { recursive: true });

  await fs.writeFile(
    join(legacyDir, "config.json"),
    JSON.stringify({ ...DEFAULT_CONFIG, port: 14000 }, null, 2) + "\n",
  );

  const first = await loadConfig();
  const second = await loadConfig();

  assertEquals(first.port, 14000);
  assertEquals(second.port, 14000);

  const canonicalRaw = await fs.readFile(
    join(canonicalDir, "config.json"),
    "utf8",
  );
  const canonical = JSON.parse(canonicalRaw) as ModmuxConfig;
  assertEquals(canonical.port, 14000);
});

test("saveConfig + loadConfig — round-trip", async () => {
  await useTempHome();
  const config: ModmuxConfig = {
    port: 12345,
    logLevel: "debug",
    modelMap: { "claude-3": "claude-3-sonnet" },
    agents: [],
    modelMappingPolicy: "strict",
    lastStarted: "2026-01-01T00:00:00.000Z",
    streaming: { highWaterMark: 32768 },
    usageMetrics: {
      persist: true,
      snapshotIntervalMs: 120_000,
      filePath: "/tmp/modmux-usage.json",
    },
    updates: {
      checkEnabled: false,
    },
    autoRouting: {
      enabled: true,
      endpoints: {
        responses: true,
        chatCompletions: false,
        messages: true,
      },
      fallbackMode: "strict_error",
      catalogTtlMs: 90_000,
      allowStaleCatalog: false,
      logDecisions: false,
    },
  };
  await saveConfig(config);
  const loaded = await loadConfig();
  assertEquals(loaded.port, 12345);
  assertEquals(loaded.logLevel, "debug");
  assertEquals(loaded.modelMap, { "claude-3": "claude-3-sonnet" });
  assertEquals(loaded.modelMappingPolicy, "strict");
  assertEquals(loaded.lastStarted, "2026-01-01T00:00:00.000Z");
  assertEquals(loaded.streaming, { highWaterMark: 32768 });
  assertEquals(loaded.usageMetrics.persist, true);
  assertEquals(loaded.usageMetrics.snapshotIntervalMs, 120_000);
  assertEquals(loaded.usageMetrics.filePath, "/tmp/modmux-usage.json");
  assertEquals(loaded.updates.checkEnabled, false);
  assertEquals(loaded.autoRouting.enabled, true);
  assertEquals(loaded.autoRouting.endpoints.chatCompletions, false);
  assertEquals(loaded.autoRouting.fallbackMode, "strict_error");
  assertEquals(loaded.autoRouting.catalogTtlMs, 90_000);
  assertEquals(loaded.autoRouting.allowStaleCatalog, false);
  assertEquals(loaded.autoRouting.logDecisions, false);
});

test.each([
  {
    name: "defaults of an older version",
    streaming: {
      flushTimeoutMs: 50,
      maxBufferBytes: 1024,
      enableAggressiveFlushing: true,
      enableDiagnostics: false,
      highWaterMark: 32768,
    },
  },
  {
    name: "values that an older version rejects",
    streaming: {
      flushTimeoutMs: 0,
      maxBufferBytes: "large",
      enableAggressiveFlushing: null,
      highWaterMark: 32768,
    },
  },
])(
  "loadConfig — drops removed streaming settings and keeps the rest: $name",
  async ({ streaming }) => {
    const configDir = join(await useTempHome(), ".modmux");
    const file = join(configDir, "config.json");
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(
      file,
      JSON.stringify({ ...DEFAULT_CONFIG, port: 12000, streaming }),
    );

    const loaded = await loadConfig();
    assertEquals(loaded.port, 12000);
    assertEquals(loaded.streaming, { highWaterMark: 32768 });

    await saveConfig(loaded);
    const saved = JSON.parse(await fs.readFile(file, "utf8")) as ModmuxConfig;
    assertEquals(saved.port, 12000);
    assertEquals(saved.streaming, { highWaterMark: 32768 });
  },
);

test("loadConfig — returns default updates config on first run", async () => {
  await useTempHome();
  const config = await loadConfig();
  assertEquals(config.updates.checkEnabled, true);
});

test("loadConfig — MODMUX_UPDATE_CHECK_ENABLED overrides default", async () => {
  await useTempHome();
  vi.stubEnv("MODMUX_UPDATE_CHECK_ENABLED", "false");
  const loaded = await loadConfig();
  assertEquals(loaded.updates.checkEnabled, false);
});

test("loadConfig — throws on invalid MODMUX_UPDATE_CHECK_ENABLED", async () => {
  await useTempHome();
  vi.stubEnv("MODMUX_UPDATE_CHECK_ENABLED", "yes");
  await assertRejects(
    () => loadConfig(),
    Error,
    "Invalid MODMUX_UPDATE_CHECK_ENABLED value",
  );
});
