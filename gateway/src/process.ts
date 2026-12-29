/**
 * Process utilities: binary discovery and PID liveness checks.
 */

import { runProcess } from "@modmux/platform";

/**
 * Search for a binary by name. Checks PATH entries and common tool-specific
 * install locations (local bin, go bin).
 * Returns the absolute path if found, otherwise null.
 */
export async function findBinary(name: string): Promise<string | null> {
  const isWindows = Deno.build.os === "windows";
  const separator = isWindows ? ";" : ":";
  const pathEnv = Deno.env.get("PATH") ?? "";
  const dirs = pathEnv.split(separator).filter(Boolean);

  // Extra locations not always on PATH
  const home = Deno.env.get("HOME") ?? Deno.env.get("USERPROFILE") ?? "";
  if (home) {
    dirs.push(`${home}/.local/bin`, `${home}/go/bin`);
  }
  if (isWindows) {
    // Add Windows-specific paths if needed
  }

  const exts = isWindows ? [".exe", ".cmd", ".bat", ""] : [""];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = `${dir}${isWindows ? "\\" : "/"}${name}${ext}`;
      try {
        const info = await Deno.stat(candidate);
        if (info.isFile) return candidate;
      } catch {
        // not found here
      }
    }
  }
  return null;
}

/**
 * Search for the first available binary in priority order.
 */
export async function findFirstBinary(
  names: readonly string[],
): Promise<string | null> {
  for (const name of names) {
    const found = await findBinary(name);
    if (found) return found;
  }
  return null;
}

/**
 * Check whether a process identified by PID is alive.
 * Uses `kill -0` on Unix and PowerShell Get-Process on Windows.
 * On Windows, also tries Tasklist as a fallback for robustness.
 */
export async function isProcessAlive(pid: number): Promise<boolean> {
  try {
    if (Deno.build.os === "windows") {
      // Try Get-Process first (more reliable)
      try {
        const { stdout } = await runProcess("powershell", [
          "-NonInteractive",
          "-NoProfile",
          "-Command",
          // Emit 'True'/'False' explicitly — $? is unreliable because Out-Null
          // always succeeds even when Get-Process returns nothing.
          `if (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) { 'True' } else { 'False' }`,
        ]);
        return stdout.trim() === "True";
      } catch {
        // Fallback: try tasklist
        const { stdout } = await runProcess("tasklist", [
          "/FI",
          `PID eq ${pid}`,
        ]);
        // Use word-boundary regex to match exact PID (avoid false positives like 123 matching 5123)
        return new RegExp(`\\b${pid}\\b`).test(stdout);
      }
    } else {
      const { success } = await runProcess("kill", ["-0", String(pid)], {
        output: "ignore",
      });
      return success;
    }
  } catch {
    return false;
  }
}
