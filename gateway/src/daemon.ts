import {
  createDirectory,
  execPath,
  getEnv,
  readTextFile,
  remove,
  sendSignal,
  sourceArgs,
  writeFile,
} from "@modmux/platform";
import { join } from "@std/path";
import { findFreePort, spawnDetached } from "./background-process.ts";
import { syncConfiguredAgentsToPort } from "./config.ts";
import {
  isDaemon,
  isProbablyDaemon,
  normalizeCommandLine,
} from "./daemon-process.ts";
import { configDir, loadConfig } from "./store.ts";
import { log } from "./log.ts";
import { stopsWithin } from "./managers/wait-until-stopped.ts";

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
  /** The command line that started it. Null in a file without one. */
  command: string | null;
}

/** The PID stays on the first line, where older versions look for it. */
async function writeDaemonRecord(record: DaemonRecord): Promise<void> {
  const { pid, port, command } = record;
  await createDirectory(configDir());
  await writeFile(pidPath(), `${pid}\n${port}\n${command}\n`);
}

async function readDaemonRecord(): Promise<DaemonRecord | null> {
  for (const path of [pidPath(), legacyPidPath()]) {
    try {
      const lines = (await readTextFile(path)).split("\n");
      const [pid, port] = lines.map((line) => parseInt(line, 10));
      const command = lines.at(2) || null;
      if (!isNaN(pid)) return { pid, port: port || null, command };
    } catch {
      // keep looking
    }
  }
  return null;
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

/**
 * Removes the PID file that `record` was read from. Keeps it if a new daemon
 * started in the meantime: checking the old one can take seconds.
 */
async function removeRecord(record: DaemonRecord | null): Promise<void> {
  if ((await readDaemonRecord())?.pid === record?.pid) await removePid();
}

/**
 * Environment variables for a daemon that listens on `port`. The port replaces
 * any `MODMUX_PORT` the user set, which may be in use.
 */
export function getDaemonEnv(port: number): Record<string, string> {
  return {
    MODMUX_PORT: String(port),
    // Compiled programs always trust the system's certificates. This makes Bun
    // and Node do so too, when they run modmux from source.
    NODE_USE_SYSTEM_CA: "1",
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
  const existing = await readDaemonRecord();
  if (existing !== null && (await isDaemon(existing.pid, existing.command))) {
    const config = await loadConfig();
    return { already: true, port: existing.port ?? config.port };
  }

  // Stale PID — clean up
  if (existing !== null) {
    await removeRecord(existing);
  }

  const config = await loadConfig();
  const port = await findFreePort(config.port);

  if (port !== config.port) {
    log("info", `Port ${config.port} occupied; using ${port}`);
  }
  // Agents can still point at the port an earlier start fell back to.
  await syncConfiguredAgentsToPort(port, config);

  const daemonArgs = [...sourceArgs, "--daemon"];
  const command = normalizeCommandLine([execPath, ...daemonArgs].join(" "));
  const pid = await spawnDetached(execPath, daemonArgs, getDaemonEnv(port));

  await writeDaemonRecord({ pid, port, command });

  // Verify process stays alive by checking multiple times.
  // On Windows, PowerShell spawning may have timing issues.
  for (let i = 0; i < 10; i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const alive = await isProbablyDaemon(pid, command);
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
 * Stops the daemon and removes the PID file. Returns false if it was not running.
 * Throws, and keeps the PID file, if the daemon is still running afterwards or
 * if it cannot tell whether the recorded process is the daemon.
 */
export async function stopDaemon(timeoutMs = 10_000): Promise<boolean> {
  const record = await readDaemonRecord();
  if (record === null || !(await isDaemon(record.pid, record.command))) {
    await removeRecord(record);
    return false;
  }
  const { pid, command } = record;

  try {
    sendSignal(pid, "SIGTERM");
  } catch (error) {
    // It can end just before the signal, which also fails then.
    if (await isProbablyDaemon(pid, command)) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Modmux is still running (process ${pid}), because this user could not stop it: ${reason}. If another user started it, stop it as that user.`,
      );
    }
  }

  const hasStopped = async () => !(await isProbablyDaemon(pid, command));
  if (!(await stopsWithin(timeoutMs, hasStopped))) {
    throw new Error(
      `Modmux is still running (process ${pid}). It was asked to stop, but did not within ${timeoutMs / 1000} seconds. Wait a moment and try again, or end the process yourself.`,
    );
  }

  await removePid();
  return true;
}

/**
 * Returns the PID of the running daemon, or null if not running.
 */
export async function getDaemonPid(): Promise<number | null> {
  const record = await readDaemonRecord();
  if (record === null) return null;
  if (await isProbablyDaemon(record.pid, record.command)) return record.pid;
  await removeRecord(record);
  return null;
}

/**
 * Returns the port the running daemon was started on, or null if it is not
 * running or did not record one. This can differ from the configured port when
 * MODMUX_PORT names a port that was taken.
 */
export async function getDaemonPort(): Promise<number | null> {
  const record = await readDaemonRecord();
  if (record === null) return null;
  const isRunning = await isProbablyDaemon(record.pid, record.command);
  return isRunning ? record.port : null;
}
