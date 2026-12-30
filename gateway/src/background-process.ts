/**
 * Shared helpers for detached background processes and local port discovery.
 */

import {
  isPortFree,
  os,
  runProcess,
  spawnDetachedProcess,
} from "@modmux/platform";

/** How many ports `findFreePort` tries. */
export const PORT_CANDIDATES = 20;

/**
 * Find the first free TCP port starting at `preferred`, scanning upward.
 * Throws if none of the `PORT_CANDIDATES` ports is free.
 */
export async function findFreePort(preferred: number): Promise<number> {
  for (let port = preferred; port < preferred + PORT_CANDIDATES; port++) {
    if (await isPortFree("127.0.0.1", port)) return port;
  }
  const last = preferred + PORT_CANDIDATES - 1;
  throw new Error(`No free port found in range ${preferred}-${last}`);
}

/**
 * Spawn a detached background process and return its PID.
 *
 * On Windows, Deno-compiled binaries are console-subsystem executables.
 * Spawning them with `detached: true` causes the Deno runtime to call
 * `AllocConsole()` (it has no inherited console), which flashes a visible
 * terminal window. Work around this by routing through PowerShell
 * `Start-Process -WindowStyle Hidden`, which sets SW_HIDE in STARTUPINFO
 * so the console window is never shown.
 *
 * If PowerShell spawning fails (e.g., execution policy, non-interactive mode),
 * falls back to a plain detached process (will show window but succeeds).
 */
export async function spawnDetached(
  exe: string,
  args: string[],
  env?: Record<string, string>,
): Promise<number> {
  if (os === "windows") {
    // Try PowerShell spawning first (hides window)
    try {
      const pid = await spawnDetachedViaPS(exe, args, env);
      return pid;
    } catch {
      // PowerShell failed — fall back to a plain detached process (shows window but works)
      return spawnDetachedProcess(exe, args, env);
    }
  }

  return spawnDetachedProcess(exe, args, env);
}

/**
 * Spawn via PowerShell Start-Process (hides window on Windows).
 * Runs Start-Process with -PassThru to obtain the spawned process ID.
 */
async function spawnDetachedViaPS(
  exe: string,
  args: string[],
  env?: Record<string, string>,
): Promise<number> {
  const esc = (s: string) => s.replace(/'/g, "''");
  // Start-Process joins arguments with spaces and does not quote them itself.
  const quoteSpaces = (s: string) => (/\s/.test(s) ? `"${s}"` : s);
  const argList = args.map((a) => `'${esc(quoteSpaces(a))}'`).join(",");
  const envPrefix = Object.entries(env ?? {})
    .map(([key, value]) => `$env:${key}='${esc(value)}'`)
    .join("; ");

  // Use Start-Process with -PassThru to get the process ID
  // Start-Process manages window style; PassThru returns the new process object
  const processExpr =
    args.length > 0
      ? `$p = Start-Process -FilePath '${esc(
          exe,
        )}' -ArgumentList ${argList} -WindowStyle Hidden -PassThru; $p.Id`
      : `$p = Start-Process -FilePath '${esc(
          exe,
        )}' -WindowStyle Hidden -PassThru; $p.Id`;

  const script = envPrefix.trim()
    ? `${envPrefix}; ${processExpr}`
    : processExpr;

  const { success, stdout, stderr } = await runProcess("powershell", [
    "-NonInteractive",
    "-NoProfile",
    "-NoLogo",
    "-Command",
    script,
  ]);

  if (!success) {
    const errMsg = stderr.trim();
    throw new Error(`PowerShell spawn failed: ${errMsg || "unknown error"}`);
  }

  const pidStr = stdout.trim();
  // Use the last non-empty line in case PowerShell emits advisory text before the PID.
  const lastLine = pidStr.split(/\r?\n/).filter(Boolean).at(-1) ?? "";
  if (!lastLine) {
    throw new Error("PowerShell returned empty PID");
  }

  const pid = parseInt(lastLine, 10);
  if (isNaN(pid)) {
    throw new Error(`Could not parse PID from PowerShell: "${pidStr}"`);
  }

  return pid;
}
