import { exit, onSignal } from "@modmux/platform";
import { stopClient } from "./copilot.ts";
import { shutdownUsageMetrics } from "./usage-metrics.ts";
import { loadConfig, saveConfig } from "./store.ts";
import { log, setLogLevel } from "./log.ts";

interface ServerRuntimeDeps {
  loadConfig: typeof loadConfig;
  saveConfig: typeof saveConfig;
  setLogLevel: typeof setLogLevel;
  shutdownUsageMetrics: typeof shutdownUsageMetrics;
  stopClient: typeof stopClient;
  log: typeof log;
}

const defaultServerRuntimeDeps: ServerRuntimeDeps = {
  loadConfig,
  saveConfig,
  setLogLevel,
  shutdownUsageMetrics,
  stopClient,
  log,
};

let serverRuntimeDeps: ServerRuntimeDeps = { ...defaultServerRuntimeDeps };

export function __setServerTestDeps(
  overrides: Partial<ServerRuntimeDeps>,
): void {
  serverRuntimeDeps = { ...serverRuntimeDeps, ...overrides };
}

export function __resetServerTestDeps(): void {
  serverRuntimeDeps = { ...defaultServerRuntimeDeps };
}

export interface ServerConfig {
  port: number;
  hostname: string;
  usageMetrics: {
    persist: boolean;
    snapshotIntervalMs: number;
    filePath: string | null;
  };
}

export async function getConfig(): Promise<ServerConfig> {
  const config = await serverRuntimeDeps.loadConfig();
  serverRuntimeDeps.setLogLevel(config.logLevel);

  return {
    port: config.port,
    hostname: "127.0.0.1",
    usageMetrics: config.usageMetrics,
  };
}

export async function initializeServerRuntime(): Promise<void> {
  const config = await serverRuntimeDeps.loadConfig();
  serverRuntimeDeps.setLogLevel(config.logLevel);

  await serverRuntimeDeps.saveConfig({
    ...config,
    lastStarted: new Date().toISOString(),
  });
}

export async function shutdown(): Promise<void> {
  serverRuntimeDeps.log("info", "Server shutting down");
  await serverRuntimeDeps.shutdownUsageMetrics();
  await serverRuntimeDeps.stopClient();
}

export function addShutdownHandler(): void {
  onSignal("SIGTERM", async () => {
    await shutdown();
    exit(0);
  });

  onSignal("SIGINT", async () => {
    await shutdown();
    exit(0);
  });
}
