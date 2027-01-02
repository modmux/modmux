import { afterEach, expect, test, vi } from "vitest";
import { DEFAULT_CONFIG, formatStatus, ServiceState } from "@modmux/gateway";
import type {
  DaemonManager,
  ServiceManager,
} from "../../gateway/src/managers/interfaces.ts";
import {
  __resetStatusTestDeps,
  __setStatusTestDeps,
  getServiceState,
} from "../../gateway/src/status.ts";

const mockUsage = {
  quota: {
    entitlementRequests: 100,
    usedRequests: 12,
    remainingRequests: 88,
    remainingPercentage: 88,
    overage: 0,
  },
  status: "authenticated" as const,
  lastUpdated: "2026-05-07T00:00:00.000Z",
};

function makeServiceManager(
  installed: boolean,
  running: boolean,
): ServiceManager {
  return {
    isInstalled: () => Promise.resolve(installed),
    isRunning: () => Promise.resolve(running),
    checkRunning: () => Promise.resolve(running),
    readProcess: () =>
      Promise.resolve(
        running ? { state: "running", pid: null } : { state: "stopped" },
      ),
    install: () => Promise.reject(new Error("not used")),
    uninstall: () => Promise.reject(new Error("not used")),
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
  };
}

function makeDaemonManager(
  pid: number | null,
  port: number | null = null,
): DaemonManager {
  return {
    isRunning: () => Promise.resolve(pid !== null),
    getPid: () => Promise.resolve(pid),
    getPort: () => Promise.resolve(port),
    start: () => Promise.reject(new Error("not used")),
    stop: () => Promise.resolve(false),
  };
}

afterEach(() => {
  __resetStatusTestDeps();
});

function baseState(overrides: Partial<ServiceState>): ServiceState {
  return {
    running: false,
    serviceInstalled: false,
    pid: null,
    port: 11434,
    authStatus: "authenticated",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Service line
// ---------------------------------------------------------------------------

test("formatStatus — service not installed shows 'Not installed'", () => {
  const out = formatStatus(baseState({ serviceInstalled: false }), [], "0.7.1");
  expect(out).toContain("Service:  Not installed");
});

test("formatStatus — service installed shows 'Installed'", () => {
  const out = formatStatus(baseState({ serviceInstalled: true }), [], "0.7.1");
  expect(out).toContain("Service:  Installed");
});

// ---------------------------------------------------------------------------
// State line
// ---------------------------------------------------------------------------

test("formatStatus — not installed, not running → State: Not running", () => {
  const out = formatStatus(
    baseState({ serviceInstalled: false, running: false }),
    [],
    "0.7.1",
  );
  expect(out).toContain("State:    Not running");
});

test("formatStatus — installed, stopped → State: Stopped", () => {
  const out = formatStatus(
    baseState({ serviceInstalled: true, running: false }),
    [],
    "0.7.1",
  );
  expect(out).toContain("State:    Stopped");
});

test("formatStatus — service running → State: Running at http://localhost:<port>", () => {
  const out = formatStatus(
    baseState({ serviceInstalled: true, running: true, port: 11434 }),
    [],
    "0.7.1",
  );
  expect(out).toContain("State:    Running at http://localhost:11434");
});

test("formatStatus — daemon running (no service) → State: Running at http://localhost:<port>", () => {
  const out = formatStatus(
    baseState({ serviceInstalled: false, running: true, port: 8080 }),
    [],
    "0.7.1",
  );
  expect(out).toContain("State:    Running at http://localhost:8080");
});

// ---------------------------------------------------------------------------
// Agents line
// ---------------------------------------------------------------------------

test("formatStatus — no agents configured → Agents: none", () => {
  const out = formatStatus(baseState({}), [], "0.7.1");
  expect(out).toContain("Agents:   none");
});

test("formatStatus — agents list rendered comma-separated", () => {
  const out = formatStatus(baseState({}), ["claude-code", "codex"], "0.7.1");
  expect(out).toContain("Agents:   claude-code, codex");
});

test("formatStatus — single agent rendered without trailing comma", () => {
  const out = formatStatus(baseState({}), ["codex"], "0.7.1");
  expect(out).toContain("Agents:   codex");
});

// ---------------------------------------------------------------------------
// Copilot line
// ---------------------------------------------------------------------------

test("formatStatus — authenticated shows Authenticated", () => {
  const out = formatStatus(
    baseState({ authStatus: "authenticated" }),
    [],
    "0.7.1",
  );
  expect(out).toContain("Copilot:  Authenticated");
});

test("formatStatus — unauthenticated shows Not authenticated", () => {
  const out = formatStatus(
    baseState({ authStatus: "unauthenticated" }),
    [],
    "0.7.1",
  );
  expect(out).toContain("Copilot:  Not authenticated");
});

test("formatStatus — unknown auth shows Unknown", () => {
  const out = formatStatus(baseState({ authStatus: "unknown" }), [], "0.7.1");
  expect(out).toContain("Copilot:  Unknown");
});

// ---------------------------------------------------------------------------
// Usage line
// ---------------------------------------------------------------------------

test("formatStatus — authenticated usage shows request counts", () => {
  const out = formatStatus(
    baseState({
      copilotUsage: {
        used: 12,
        total: 100,
        remainingPercentage: 88,
        status: "authenticated",
      },
    }),
    [],
    "0.7.1",
  );
  expect(out).toContain("Usage:    12/100 requests (88% remaining)");
});

test("formatStatus — usage error stays distinct from auth status", () => {
  const out = formatStatus(
    baseState({
      authStatus: "authenticated",
      copilotUsage: {
        used: 0,
        total: 0,
        remainingPercentage: 0,
        status: "error",
      },
    }),
    [],
    "0.7.1",
  );
  expect(out).toContain("Copilot:  Authenticated");
  expect(out).toContain("Usage:    Not available (error)");
});

// ---------------------------------------------------------------------------
// Version line
// ---------------------------------------------------------------------------

test("formatStatus — version shows current version", () => {
  const out = formatStatus(baseState({}), [], "0.7.1");
  expect(out).toContain("Version:  v0.7.1");
});

// ---------------------------------------------------------------------------
// Overall structure
// ---------------------------------------------------------------------------

test("formatStatus — output contains all five label lines", () => {
  const state = baseState({
    serviceInstalled: true,
    running: true,
    port: 11434,
    authStatus: "authenticated",
  });
  const out = formatStatus(state, ["claude-code"], "0.7.1");
  const lines = out.split("\n");
  expect(lines.length).toBe(5);
  expect(lines[0]).toContain("Service:");
  expect(lines[1]).toContain("State:");
  expect(lines[2]).toContain("Agents:");
  expect(lines[3]).toContain("Copilot:");
  expect(lines[4]).toContain("Version:");
});

test("formatStatus — output includes usage line when quota data is available", () => {
  const out = formatStatus(
    baseState({
      serviceInstalled: true,
      running: true,
      port: 11434,
      authStatus: "authenticated",
      copilotUsage: {
        used: 8,
        total: 50,
        remainingPercentage: 84,
        status: "authenticated",
      },
    }),
    ["claude-code"],
    "0.7.1",
  );
  const lines = out.split("\n");
  expect(lines.length).toBe(6);
  expect(lines[4]).toContain("Usage:");
  expect(lines[5]).toContain("Version:");
});

test("getServiceState — includes usage when service is running", async () => {
  __setStatusTestDeps({
    loadConfig: () =>
      Promise.resolve({
        ...DEFAULT_CONFIG,
        port: 4321,
      }),
    getServiceManager: () => makeServiceManager(true, true),
    getDaemonManager: () => makeDaemonManager(null),
    getStoredToken: () => Promise.resolve(null),
    isTokenValid: () => false,
    fetch: () =>
      Promise.resolve(new Response('{"status":"ok"}', { status: 200 })),
    fetchGitHubCopilotQuota: () => Promise.resolve(mockUsage),
  });

  const state = await getServiceState();
  expect(state.running).toBe(true);
  expect(state.serviceInstalled).toBe(true);
  expect(state.copilotUsage).toStrictEqual({
    used: 12,
    total: 100,
    remainingPercentage: 88,
    status: "authenticated",
  });
});

test("getServiceState — includes usage when daemon health check fails", async () => {
  __setStatusTestDeps({
    loadConfig: () =>
      Promise.resolve({
        ...DEFAULT_CONFIG,
        port: 4321,
      }),
    getServiceManager: () => makeServiceManager(false, false),
    getDaemonManager: () => makeDaemonManager(9876),
    getStoredToken: () => Promise.resolve(null),
    isTokenValid: () => false,
    fetch: () => Promise.reject(new Error("connection refused")),
    fetchGitHubCopilotQuota: () => Promise.resolve(mockUsage),
  });

  const state = await getServiceState();
  // Even if health check fails, if PID exists, we consider it running
  // (health check is best-effort; process liveness is more reliable)
  expect(state.running).toBe(true);
  expect(state.pid).toBe(9876);
  expect(state.copilotUsage).toStrictEqual({
    used: 12,
    total: 100,
    remainingPercentage: 88,
    status: "authenticated",
  });
});

test("getServiceState — reports the port the daemon runs on, not the configured one", async () => {
  __setStatusTestDeps({
    loadConfig: () => Promise.resolve({ ...DEFAULT_CONFIG, port: 4321 }),
    getServiceManager: () => makeServiceManager(false, false),
    getDaemonManager: () => makeDaemonManager(9876, 4322),
    getStoredToken: () => Promise.resolve(null),
    isTokenValid: () => false,
    fetch: () => Promise.resolve(new Response("{}")),
    fetchGitHubCopilotQuota: () => Promise.resolve(null),
  });

  expect((await getServiceState()).port).toBe(4322);
});

test("getServiceState — does not call an unreadable sign-in signed out", async () => {
  __setStatusTestDeps({
    loadConfig: () => Promise.resolve(DEFAULT_CONFIG),
    getServiceManager: () => makeServiceManager(false, false),
    getDaemonManager: () => makeDaemonManager(null),
    getStoredToken: () => Promise.reject(new Error("Your keyring is locked")),
    fetchGitHubCopilotQuota: () => Promise.resolve(null),
  });

  expect((await getServiceState()).authStatus).toBe("unknown");
});

test("getServiceState — says when MODMUX_GITHUB_TOKEN replaces the sign-in", async () => {
  vi.stubEnv("MODMUX_GITHUB_TOKEN", "made-up-variable");
  __setStatusTestDeps({
    loadConfig: () => Promise.resolve(DEFAULT_CONFIG),
    getServiceManager: () => makeServiceManager(false, false),
    getDaemonManager: () => makeDaemonManager(null),
    getStoredToken: () => Promise.resolve(null),
    fetchGitHubCopilotQuota: () => Promise.resolve(null),
  });

  const output = formatStatus(await getServiceState(), [], "1.0.0");
  expect(output).toContain("Copilot:  Using MODMUX_GITHUB_TOKEN");
});

test("getServiceState — ignores this shell's MODMUX_GITHUB_TOKEN for the login service", async () => {
  vi.stubEnv("MODMUX_GITHUB_TOKEN", "made-up-variable");
  const fetchGitHubCopilotQuota = vi.fn(() => Promise.resolve(null));
  __setStatusTestDeps({
    loadConfig: () => Promise.resolve(DEFAULT_CONFIG),
    getServiceManager: () => makeServiceManager(true, true),
    getDaemonManager: () => makeDaemonManager(null),
    getStoredToken: () => Promise.resolve(null),
    isTokenValid: () => true,
    fetchGitHubCopilotQuota,
  });

  expect((await getServiceState()).authStatus).toBe("authenticated");
  expect(fetchGitHubCopilotQuota).toHaveBeenCalledWith({
    savedSignInOnly: true,
  });
});
