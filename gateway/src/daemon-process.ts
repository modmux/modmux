import { execPath, os, processExists, runProcess } from "@modmux/platform";
import { basename } from "@std/path";

/** Also matches a download that is still named after its platform. */
const MODMUX_PROGRAM = /^modmux[^\\/]*$/i;
const MODMUX_SOURCE = /(^|[\\/])cli[\\/]src[\\/]main\.ts$/;
/** These run modmux from source, so their name does not identify it. */
const RUNTIME_IMAGE = /^(deno|node|bun)\.exe$/i;

/**
 * Whether `pid` is a running modmux daemon, and not another program that was
 * given the PID after the daemon ended. Throws if that cannot be determined.
 */
export async function isDaemon(pid: number): Promise<boolean> {
  if (os === "windows") return isWindowsDaemon(pid);
  if (!processExists(pid)) return false;
  const commandLine = await readCommandLine(pid);
  if (commandLine !== null) return isDaemonCommand(commandLine);
  // The process can end between the two checks.
  if (!processExists(pid)) return false;
  throw unknownProcessError(pid);
}

/**
 * Like `isDaemon`, but trusts the recorded PID if the process cannot be
 * identified. Do not use this to decide whether to signal the process.
 */
export function isProbablyDaemon(pid: number): Promise<boolean> {
  return isDaemon(pid).catch(() => processExists(pid));
}

/** `isDaemon` for Windows. */
export async function isWindowsDaemon(pid: number): Promise<boolean> {
  const image = await readWindowsImage(pid);
  if (image === "") return false;
  if (image !== null && !RUNTIME_IMAGE.test(image)) {
    return isModmuxProgram(image);
  }
  const commandLine = await readWindowsCommandLine(pid);
  if (commandLine === null) throw unknownProcessError(pid);
  return isDaemonCommand(commandLine);
}

function unknownProcessError(pid: number): Error {
  return new Error(
    `Could not check whether process ${pid} is Modmux. If it is, end it yourself. Then delete modmux.pid from the Modmux folder and try again.`,
  );
}

/** The program can have been renamed, so also accept this one's name. */
function isModmuxProgram(name: string): boolean {
  return MODMUX_PROGRAM.test(name) || name === basename(execPath);
}

function isDaemonCommand(commandLine: string): boolean {
  const [command, ...rest] = commandLine
    .replaceAll('"', "")
    .replace(" run --allow-all ", " ") // How Deno runs modmux from source
    .split(/ --daemon(?=\s|$)/);
  // With other options first, the name can be an argument of another program.
  if (rest.length === 0 || /\s-/.test(command)) return false;
  const name = command.split(/[\\/]/).at(-1) ?? "";
  return isModmuxProgram(name) || MODMUX_SOURCE.test(command);
}

/** Returns null if the command line cannot be read. */
function readCommandLine(pid: number): Promise<string | null> {
  if (os === "darwin") {
    return outputOf("ps", ["-ww", "-o", "command=", "-p", String(pid)]);
  }
  // Minimal containers have no `ps`. Deno lets only `--allow-all` read /proc.
  return outputOf("cat", [`/proc/${pid}/cmdline`]).then(
    (output) => output?.replaceAll("\0", " ") ?? null,
  );
}

/** Returns "" if no process has the PID, or null if that cannot be checked. */
async function readWindowsImage(pid: number): Promise<string | null> {
  const output = await outputOf("tasklist.exe", [
    "/fi",
    `PID eq ${pid}`,
    "/fo",
    "csv",
    "/nh",
  ]);
  // Without a match, tasklist prints a translated message instead of a row.
  return output && (/^"([^"]+)"/m.exec(output)?.[1] ?? "");
}

/**
 * Returns "" if no process has the PID, or null if Windows hides its command
 * line, as it does for other users. Slower than `tasklist`.
 */
function readWindowsCommandLine(pid: number): Promise<string | null> {
  return outputOf("powershell", [
    "-NonInteractive",
    "-NoProfile",
    "-Command",
    `$ErrorActionPreference = 'Stop'; $p = Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}'; if ($p -and -not $p.CommandLine) { exit 1 }; $p.CommandLine`,
  ]);
}

async function outputOf(
  command: string,
  args: string[],
): Promise<string | null> {
  try {
    const { success, stdout } = await runProcess(command, args);
    return success ? stdout.trim() : null;
  } catch {
    return null; // Not installed, or blocked on a managed computer.
  }
}
