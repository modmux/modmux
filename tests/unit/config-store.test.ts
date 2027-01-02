import * as fs from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { useTempHome } from "../support/temp-dir.ts";
import { DEFAULT_CONFIG, loadConfig, saveConfig } from "@modmux/gateway";
import type { ModmuxConfig } from "@modmux/gateway";

test("loadConfig — returns DEFAULT_CONFIG on first run", async () => {
  await useTempHome();
  const config = await loadConfig();
  expect(config.port).toStrictEqual(DEFAULT_CONFIG.port);
  expect(config.logLevel).toStrictEqual(DEFAULT_CONFIG.logLevel);
  expect(config.agents).toStrictEqual([]);
  expect(config.modelMap).toStrictEqual({});
  expect(config.modelMappingPolicy).toBe("compatible");
  expect(config.lastStarted).toBe(null);
  expect(config.usageMetrics.persist).toBe(false);
  expect(config.usageMetrics.snapshotIntervalMs).toBe(60_000);
  expect(config.usageMetrics.filePath).toBe(null);
  expect(config.autoRouting.enabled).toBe(false);
  expect(config.autoRouting.endpoints.responses).toBe(true);
  expect(config.autoRouting.endpoints.chatCompletions).toBe(true);
  expect(config.autoRouting.endpoints.messages).toBe(true);
  expect(config.autoRouting.fallbackMode).toBe("family_fallback");
  expect(config.autoRouting.catalogTtlMs).toBe(60_000);
  expect(config.autoRouting.allowStaleCatalog).toBe(true);
  expect(config.autoRouting.logDecisions).toBe(true);
});

test("loadConfig — creates ~/.modmux dir if absent", async () => {
  const home = await useTempHome();
  await loadConfig();
  const stat = await fs.stat(join(home, ".modmux"));
  expect(stat.isDirectory()).toBe(true);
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
  expect(loaded.port).toBe(12000);
  expect(loaded.logLevel).toBe("debug");

  const migratedRaw = await fs.readFile(
    join(canonicalDir, "config.json"),
    "utf8",
  );
  const migrated = JSON.parse(migratedRaw) as ModmuxConfig;
  expect(migrated.port).toBe(12000);
  expect(migrated.logLevel).toBe("debug");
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

  expect(first.port).toBe(14000);
  expect(second.port).toBe(14000);

  const canonicalRaw = await fs.readFile(
    join(canonicalDir, "config.json"),
    "utf8",
  );
  const canonical = JSON.parse(canonicalRaw) as ModmuxConfig;
  expect(canonical.port).toBe(14000);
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
  expect(loaded.port).toBe(12345);
  expect(loaded.logLevel).toBe("debug");
  expect(loaded.modelMap).toStrictEqual({ "claude-3": "claude-3-sonnet" });
  expect(loaded.modelMappingPolicy).toBe("strict");
  expect(loaded.lastStarted).toBe("2026-01-01T00:00:00.000Z");
  expect(loaded.streaming).toStrictEqual({ highWaterMark: 32768 });
  expect(loaded.usageMetrics.persist).toBe(true);
  expect(loaded.usageMetrics.snapshotIntervalMs).toBe(120_000);
  expect(loaded.usageMetrics.filePath).toBe("/tmp/modmux-usage.json");
  expect(loaded.updates.checkEnabled).toBe(false);
  expect(loaded.autoRouting.enabled).toBe(true);
  expect(loaded.autoRouting.endpoints.chatCompletions).toBe(false);
  expect(loaded.autoRouting.fallbackMode).toBe("strict_error");
  expect(loaded.autoRouting.catalogTtlMs).toBe(90_000);
  expect(loaded.autoRouting.allowStaleCatalog).toBe(false);
  expect(loaded.autoRouting.logDecisions).toBe(false);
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
    expect(loaded.port).toBe(12000);
    expect(loaded.streaming).toStrictEqual({ highWaterMark: 32768 });

    await saveConfig(loaded);
    const saved = JSON.parse(await fs.readFile(file, "utf8")) as ModmuxConfig;
    expect(saved.port).toBe(12000);
    expect(saved.streaming).toStrictEqual({ highWaterMark: 32768 });
  },
);

test("loadConfig — returns default updates config on first run", async () => {
  await useTempHome();
  const config = await loadConfig();
  expect(config.updates.checkEnabled).toBe(true);
});

test("loadConfig — MODMUX_UPDATE_CHECK_ENABLED overrides default", async () => {
  await useTempHome();
  vi.stubEnv("MODMUX_UPDATE_CHECK_ENABLED", "false");
  const loaded = await loadConfig();
  expect(loaded.updates.checkEnabled).toBe(false);
});

test("loadConfig — throws on invalid MODMUX_UPDATE_CHECK_ENABLED", async () => {
  await useTempHome();
  vi.stubEnv("MODMUX_UPDATE_CHECK_ENABLED", "yes");
  await expect(() => loadConfig()).rejects.toThrow(
    "Invalid MODMUX_UPDATE_CHECK_ENABLED value",
  );
});
