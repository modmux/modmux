import {
  createDirectory,
  getEnv,
  readTextFile,
  remove,
  sendSignal,
  writeFile,
} from "@modmux/platform";
import { basename, join } from "@std/path";
import { findFreePort, spawnDetached } from "./background-process.ts";
import { syncConfiguredAgentsToPort } from "./config.ts";
import { configDir, loadConfig } from "./store.ts";
import { isProcessAlive } from "./process.ts";
import { log } from "./log.ts";

// ---------------------------------------------------------------------------
// File paths
// ---------------------------------------------------------------------------

function legacyDir(): string {
  const home = getEnv("HOME") ?? getEnv("USERPROFILE") ?? ".";
  return join(home, ".modmux");
}

function pidPath(): string {
  return join(configDir(), "modmux.pid");
}

function legacyPidPath(): string {
  return join(legacyDir(), "modmux.pid");
}

// ---------------------------------------------------------------------------
// PID file helpers
// ---------------------------------------------------------------------------

interface DaemonRecord {
  pid: number;
  /** Null in a file written by a version that recorded only the PID. */
  port: number | null;
}

/** The PID stays on the first line, where older versions look for it. */
async function writeDaemonRecord(pid: number, port: number): Promise<void> {
  await createDirectory(configDir());
  await writeFile(pidPath(), `${pid}\n${port}\n`);
}

async function readDaemonRecord(): Promise<DaemonRecord | null> {
  for (const path of [pidPath(), legacyPidPath()]) {
    try {
      const [pid, port] = (await readTextFile(path))
        .split("\n")
        .map((line) => parseInt(line, 10));
      if (!isNaN(pid)) return { pid, port: port || null };
    } catch {
      // keep looking
    }
  }
  return null;
}

async function readPid(): Promise<number | null> {
  return (await readDaemonRecord())?.pid ?? null;
}

async function removePid(): Promise<void> {
  for (const path of [pidPath(), legacyPidPath()]) {
    try {
      await remove(path);
    } catch {
      // Ignore — file may not exist
    }
  }
}

function isDenoExecutable(path: string): boolean {
  const name = basename(path).toLowerCase();
  return name === "deno" || name === "deno.exe";
}

function daemonSpawnArgs(self: string): string[] {
  if (isDenoExecutable(self)) {
    return ["run", "--allow-all", Deno.mainModule, "--daemon"];
  }
  return ["--daemon"];
}

/**
 * Environment variables for a daemon that listens on `port`. The port replaces
 * any `MODMUX_PORT` the user set, which may be in use.
 */
export function getDaemonEnv(port: number): Record<string, string> {
  return {
    MODMUX_PORT: String(port),
    DENO_TLS_CA_STORE: getEnv("DENO_TLS_CA_STORE") ?? "system",
  };
}

// ---------------------------------------------------------------------------
// Public daemon API
// ---------------------------------------------------------------------------

export interface StartResult {
  already: boolean;
  port: number;
}

/**
 * Spawn the background daemon process using the self-spawn pattern.
 * The parent writes the PID to disk, then returns immediately.
 * The child runs with --daemon flag and keeps the process alive.
 */
export async function startDaemon(): Promise<StartResult> {
  // Check if already running
  const existingPid = await readPid();
  if (existingPid !== null && (await isProcessAlive(existingPid))) {
    const config = await loadConfig();
    return { already: true, port: (await getDaemonPort()) ?? config.port };
  }

  // Stale PID — clean up
  if (existingPid !== null) {
    await removePid();
  }

  const config = await loadConfig();
  const port = await findFreePort(config.port);

  if (port !== config.port) {
    log("info", `Port ${config.port} occupied; using ${port}`);
  }
  // Agents can still point at the port an earlier start fell back to.
  await syncConfiguredAgentsToPort(port, config);

  // Self-spawn current CLI entrypoint with --daemon
  const self = Deno.execPath();
  // Inject DENO_TLS_CA_STORE=system so the daemon uses the OS trust store by
  // default. This makes modmux work transparently on corporate networks with
  // TLS inspection (e.g. Zscaler) without any user-side env var configuration.
  const daemonEnv = getDaemonEnv(port);
  if (getEnv("DENO_TLS_CA_STORE") === undefined) {
    log(
      "info",
      "System CA store auto-activated for daemon (DENO_TLS_CA_STORE=system)",
    );
  }
  const pid = await spawnDetached(self, daemonSpawnArgs(self), daemonEnv);

  await writeDaemonRecord(pid, port);

  // Verify process stays alive by checking multiple times.
  // On Windows, PowerShell spawning may have timing issues.
  for (let i = 0; i < 10; i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const alive = await isProcessAlive(pid);
    if (alive) {
      log("info", `Daemon started successfully on port ${port}`);
      return { already: false, port };
    }
  }

  log("error", `Daemon process (PID ${pid}) exited immediately`);
  await removePid();
  throw new Error(
    "Failed to start daemon process. Check ~/.modmux/modmux.log for details.",
  );
}

/**
 * Send SIGTERM to the daemon and remove the PID file.
 * Returns true if the daemon was running and was stopped.
 */
export async function stopDaemon(): Promise<boolean> {
  const pid = await readPid();
  if (pid === null || !isProcessAlive(pid)) {
    await removePid();
    return false;
  }

  try {
    sendSignal(pid, "SIGTERM");
  } catch {
    // Process may have already exited
  }

  // Wait up to 3s for process to exit
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (!(await isProcessAlive(pid))) break;
  }

  await removePid();
  return true;
}

/**
 * Returns the PID of the running daemon, or null if not running.
 */
export async function getDaemonPid(): Promise<number | null> {
  const pid = await readPid();
  if (pid !== null && (await isProcessAlive(pid))) return pid;
  if (pid !== null) await removePid();
  return null;
}

/**
 * Returns the port the running daemon was started on, or null if it is not
 * running or did not record one. This can differ from the configured port when
 * MODMUX_PORT names a port that was taken.
 */
export async function getDaemonPort(): Promise<number | null> {
  const record = await readDaemonRecord();
  if (record === null || !(await isProcessAlive(record.pid))) return null;
  return record.port;
}
