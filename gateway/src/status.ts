import { os } from "@modmux/platform";
import { loadConfig } from "./store.ts";
import { getStoredToken, isTokenValid } from "../../cli/src/auth.ts";
import { tokenFromVariable } from "./token.ts";
import { getDaemonManager, getServiceManager } from "./managers/mod.ts";
import type {
  fetchGitHubCopilotQuota,
  GitHubCopilotUsageData,
} from "./copilot-sdk.ts";

interface CopilotUsage {
  used: number;
  total: number;
  remainingPercentage: number;
  status: "authenticated" | "unauthenticated" | "error";
}

interface StatusRuntimeDeps {
  loadConfig: typeof loadConfig;
  getStoredToken: typeof getStoredToken;
  isTokenValid: typeof isTokenValid;
  getServiceManager: typeof getServiceManager;
  getDaemonManager: typeof getDaemonManager;
  fetch: typeof fetch;
  fetchGitHubCopilotQuota: typeof fetchGitHubCopilotQuota;
}

const defaultFetchGitHubCopilotQuota: typeof fetchGitHubCopilotQuota = async (
  options,
) => {
  const { fetchGitHubCopilotQuota } = await import("./copilot-sdk.ts");
  return await fetchGitHubCopilotQuota(options);
};

const defaultStatusRuntimeDeps: StatusRuntimeDeps = {
  loadConfig,
  getStoredToken,
  isTokenValid,
  getServiceManager,
  getDaemonManager,
  fetch,
  fetchGitHubCopilotQuota: defaultFetchGitHubCopilotQuota,
};

let statusRuntimeDeps: StatusRuntimeDeps = { ...defaultStatusRuntimeDeps };

export function __setStatusTestDeps(
  overrides: Partial<StatusRuntimeDeps>,
): void {
  statusRuntimeDeps = { ...statusRuntimeDeps, ...overrides };
}

export function __resetStatusTestDeps(): void {
  statusRuntimeDeps = { ...defaultStatusRuntimeDeps };
}

function toCopilotUsage(data: GitHubCopilotUsageData): CopilotUsage {
  return {
    used: data.quota.usedRequests,
    total: data.quota.entitlementRequests,
    remainingPercentage: data.quota.remainingPercentage,
    status: data.status,
  };
}

async function fetchCopilotUsage(options?: {
  savedSignInOnly: boolean;
}): Promise<CopilotUsage | null> {
  const usage = await statusRuntimeDeps.fetchGitHubCopilotQuota(options);
  return usage ? toCopilotUsage(usage) : null;
}

export interface ServiceState {
  running: boolean;
  serviceInstalled: boolean;
  pid: number | null;
  port: number | null;
  /** "variable" means that MODMUX_GITHUB_TOKEN replaces the saved sign-in. */
  authStatus: "authenticated" | "variable" | "unauthenticated" | "unknown";
  copilotUsage?: {
    used: number;
    total: number;
    remainingPercentage: number;
    status: "authenticated" | "unauthenticated" | "error";
  };
}

export const AUTH_LABELS: Record<ServiceState["authStatus"], string> = {
  authenticated: "Authenticated \u2713",
  variable: "Using MODMUX_GITHUB_TOKEN",
  unauthenticated: "Not authenticated",
  unknown: "Unknown (run 'modmux auth' to see why)",
};

/**
 * Compute the current service state by:
 * 1. Checking whether the OS service is installed
 * 2. If installed — checking service running state via OS manager
 * 3. If not installed — reading the PID file and checking liveness + /health
 * 4. Taking the port from the running daemon, or else from the config
 * 5. Checking MODMUX_GITHUB_TOKEN, or else stored token validity
 */
export async function getServiceState(): Promise<ServiceState> {
  const serviceManager = statusRuntimeDeps.getServiceManager();
  const daemonManager = statusRuntimeDeps.getDaemonManager();

  const [serviceInstalled, pid, daemonPort, config, token] = await Promise.all([
    serviceManager.isInstalled().catch(() => false),
    daemonManager.getPid(),
    daemonManager.getPort(),
    statusRuntimeDeps.loadConfig().catch(() => null),
    statusRuntimeDeps.getStoredToken().catch(() => "unreadable" as const),
  ]);

  const configuredPort = config?.port ?? null;
  const port = serviceInstalled
    ? configuredPort
    : (daemonPort ?? configuredPort);

  let authStatus: ServiceState["authStatus"] = "unknown";
  try {
    // The login service does not get the variables of this shell.
    if (!serviceInstalled && tokenFromVariable()) {
      authStatus = "variable";
    } else if (token !== "unreadable") {
      authStatus = statusRuntimeDeps.isTokenValid(token)
        ? "authenticated"
        : "unauthenticated";
    }
  } catch {
    authStatus = "unknown";
  }

  if (serviceInstalled) {
    const running = await serviceManager.isRunning().catch(() => false);
    const result: ServiceState = {
      running,
      serviceInstalled,
      pid: null,
      port,
      authStatus,
    };

    if (port !== null) {
      const usage = await fetchCopilotUsage({ savedSignInOnly: true });
      if (usage) {
        result.copilotUsage = usage;
      }
    }

    return result;
  }

  // Modmux-managed daemon: check PID + /health (on non-Windows)
  const running = pid !== null;

  // On non-Windows, try to confirm reachability via /health (best-effort).
  // Windows network initialization is slower, making health checks unreliable.
  // We already have robust process detection (Get-Process + tasklist),
  // so skipping health checks on Windows is safe and avoids timeouts.
  // Health check failures don't override PID-based detection anyway.
  if (running && port !== null && os !== "windows") {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 1000);
      try {
        const resp = await statusRuntimeDeps.fetch(
          `http://127.0.0.1:${port}/health`,
          { signal: controller.signal },
        );
        if (!resp.ok) {
          throw new Error(`health check returned ${resp.status}`);
        }
      } finally {
        clearTimeout(timeout);
      }
    } catch {
      // Health check failed — ignore (best-effort only).
      // Process is verified alive, so a health check failure is likely a
      // transient networking or server initialization issue.
    }
  }

  const effectivePid = running ? pid : null;
  const result: ServiceState = {
    running,
    serviceInstalled,
    pid: effectivePid,
    port,
    authStatus,
  };

  if (port !== null) {
    const usage = await fetchCopilotUsage();
    if (usage) {
      result.copilotUsage = usage;
    }
  }

  return result;
}

/**
 * Format a ServiceState for human-readable `modmux status` output.
 * agents: list of configured agent names from Modmux config entries
 * version: application version string to display
 */
export function formatStatus(
  state: ServiceState,
  agents: string[],
  version: string,
): string {
  const serviceLine = state.serviceInstalled
    ? "Service:  Installed"
    : "Service:  Not installed";

  let stateLine: string;
  if (state.running && state.port !== null) {
    stateLine = `State:    Running at http://localhost:${state.port}`;
  } else if (state.serviceInstalled) {
    stateLine = "State:    Stopped";
  } else {
    stateLine = "State:    Not running";
  }

  const agentsLine =
    agents.length > 0 ? `Agents:   ${agents.join(", ")}` : "Agents:   none";

  const authLine = `Copilot:  ${AUTH_LABELS[state.authStatus]}`;

  const versionLine = `Version:  v${version}`;

  // Add usage line when available
  let usageLine = "";
  if (state.copilotUsage) {
    const { used, total, remainingPercentage, status } = state.copilotUsage;
    if (status === "authenticated") {
      usageLine = `Usage:    ${used}/${total} requests (${remainingPercentage.toFixed(
        0,
      )}% remaining)`;
    } else {
      usageLine = `Usage:    Not available (${status})`;
    }
  }

  const lines = [serviceLine, stateLine, agentsLine, authLine];
  if (usageLine) lines.push(usageLine);
  lines.push(versionLine);

  return lines.join("\n");
}
