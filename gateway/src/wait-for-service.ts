import { postToLocalPort } from "@modmux/platform";
import { readLastErrorSince } from "./log.ts";
import type { ServiceManager, ServiceProcess } from "./managers/interfaces.ts";
import { loadServicePort } from "./store.ts";

const POLL_INTERVAL_MS = 100;

export interface HealthAnswer {
  status: "ok";
  /** The process that answers. Missing in versions up to 0.8.0. */
  pid?: number;
  /** Missing in versions up to 0.8.0. */
  version?: string;
}

export type ServiceStart =
  | { state: "running"; port: number }
  /** `error` is what the service last logged since the start, if anything. */
  | { state: "stopped" | "retrying"; error: string | null }
  /** It may still be starting. */
  | { state: "silent"; port: number };

interface WaitLimits {
  /** Windows can take over 10 seconds to scan a new program before it runs. */
  timeoutMs: number;
  /** macOS and Windows can report "stopped" just before the process starts. */
  stoppedMs: number;
  /**
   * After this, a service whose process ID stays unknown counts as the modmux
   * that answers. It would have ended if another one had its port.
   */
  unknownPidMs: number;
}

const DEFAULT_LIMITS: WaitLimits = {
  timeoutMs: 30_000,
  stoppedMs: 1_000,
  unknownPidMs: 3_000,
};

type ProcessReader = Pick<ServiceManager, "readProcess">;

/** The port on which the login service answers now, or null. Never throws. */
export async function findRunningService(
  service: ProcessReader,
): Promise<number | null> {
  const process = await readProcessIfPossible(service);
  if (process?.state !== "running") return null;
  const port = await loadServicePort();
  return (await isAnswering(port, process)) ? port : null;
}

/**
 * The version of the modmux that answers on the login service's port. Null if
 * none answers, or if it is 0.8.0 or older, which does not tell.
 */
export async function readServiceVersion(): Promise<string | null> {
  return (await readHealth(await loadServicePort()))?.version ?? null;
}

/**
 * Waits until the login service, started at `startedAt`, answers on its port or
 * has failed. Another program on that port does not count. If the system cannot
 * tell which process is the service, any modmux counts.
 */
export async function waitForService(
  service: ProcessReader,
  startedAt: number,
  { timeoutMs, stoppedMs, unknownPidMs }: WaitLimits = DEFAULT_LIMITS,
): Promise<ServiceStart> {
  const port = await loadServicePort();
  const deadline = Date.now() + timeoutMs;
  let stoppedSince: number | null = null;
  let unknownPidSince: number | null = null;

  while (Date.now() < deadline) {
    const process = await readProcessIfPossible(service);
    if (process?.state === "retrying") {
      return { ...process, error: await readLastErrorSince(startedAt) };
    }
    if (process?.state === "stopped") {
      unknownPidSince = null;
      stoppedSince ??= Date.now();
      if (Date.now() - stoppedSince >= stoppedMs) {
        return { ...process, error: await readLastErrorSince(startedAt) };
      }
    } else {
      stoppedSince = null;
      if (process?.pid !== null) unknownPidSince = null;
      else unknownPidSince ??= Date.now();
      const acceptsAnyModmux =
        unknownPidSince !== null &&
        Date.now() - unknownPidSince >= unknownPidMs;
      if (await isAnswering(port, acceptsAnyModmux ? null : process)) {
        return { state: "running", port };
      }
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  return { state: "silent", port };
}

/** Null if the system cannot tell. */
function readProcessIfPossible(
  service: ProcessReader,
): Promise<ServiceProcess | null> {
  return service.readProcess().catch(() => null);
}

async function isAnswering(
  port: number,
  process: Extract<ServiceProcess, { state: "running" }> | null,
): Promise<boolean> {
  const health = await readHealth(port);
  if (health?.status !== "ok") return false;
  const isOlderVersion = health.pid === undefined;
  return process === null || isOlderVersion || health.pid === process.pid;
}

/** Null if nothing answers on the port, or something other than JSON. */
async function readHealth(port: number): Promise<Partial<HealthAnswer> | null> {
  const answer = await postToLocalPort(port, "/health");
  if (answer === null) return null;
  try {
    return JSON.parse(answer.body) as Partial<HealthAnswer> | null;
  } catch {
    return null;
  }
}
