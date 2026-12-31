import {
  execPath,
  isPortListening,
  os,
  processExists,
  runProcess,
} from "@modmux/platform";
import { basename } from "@std/path";
import { PORT_CANDIDATES } from "./background-process.ts";
import { DEFAULT_CONFIG, loadConfig } from "./store.ts";

/** Also matches a download that is still named after its platform. */
const MODMUX_PROGRAM = /^modmux[^\\/]*$/i;
const MODMUX_SOURCE = /(^|[\\/])cli[\\/]src[\\/](bun[\\/])?main\.ts$/;
/**
 * These run modmux from source, so their name does not identify it. A daemon of
 * version 0.8.0 or earlier can still run under Deno.
 */
const RUNTIME_IMAGE = /^(deno|node|bun)\.exe$/i;
const RUNTIME_WITH_ARGUMENTS = /(^|[\\/])(deno|node|bun)(\.exe)? /i;

const HIGHEST_PORT = 65_535;

/**
 * Whether `pid` is a running modmux daemon, and not another program that was
 * given the PID after the daemon ended. Throws if that cannot be determined.
 *
 * `startCommand` is the command line that the daemon was started with, if it was
 * recorded. It identifies a daemon whose program is not called modmux.
 */
export async function isDaemon(
  pid: number,
  startCommand: string | null = null,
): Promise<boolean> {
  if (os === "windows") return isWindowsDaemon(pid, startCommand);
  // This also works for another user's process, which `processExists` hides.
  const commandLine = await readCommandLine(pid);
  if (commandLine !== null) {
    return isDaemonCommand(pid, commandLine, startCommand);
  }
  if (!processExists(pid)) return false;
  throw unknownProcessError(pid);
}

/**
 * Like `isDaemon`, but trusts the recorded PID if the process cannot be
 * identified. Do not use this to decide whether to signal the process.
 */
export function isProbablyDaemon(
  pid: number,
  startCommand: string | null = null,
): Promise<boolean> {
  return isDaemon(pid, startCommand).catch(() => processExists(pid));
}

/** `isDaemon` for Windows. */
export async function isWindowsDaemon(
  pid: number,
  startCommand: string | null = null,
): Promise<boolean> {
  const image = await readWindowsImage(pid);
  if (image === "") return false;
  const compiledImage = image && !RUNTIME_IMAGE.test(image) ? image : null;
  if (compiledImage && isModmuxProgram(compiledImage)) return true;

  const commandLine = await readWindowsCommandLine(pid);
  if (commandLine !== null) {
    return isDaemonCommand(pid, commandLine, startCommand);
  }
  // Windows hides the command line of its own services, which often reuse a PID.
  if (compiledImage && !startCommand?.includes(compiledImage)) return false;
  throw unknownProcessError(pid);
}

/** Makes command lines comparable, however each system quotes them. */
export function normalizeCommandLine(commandLine: string): string {
  return commandLine.replaceAll('"', "").replace(/\s+/g, " ").trim();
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

/** Throws if it might be a renamed modmux, and `startCommand` cannot tell. */
async function isDaemonCommand(
  pid: number,
  commandLine: string,
  startCommand: string | null,
): Promise<boolean> {
  const normalized = normalizeCommandLine(commandLine);
  if (normalized === startCommand) return true;

  const [command, ...rest] = normalized
    .replace(" run --allow-all ", " ") // How Deno ran modmux from source
    .split(/ --daemon(?=\s|$)/);
  // With other options first, the name can be an argument of another program.
  if (rest.length === 0 || /\s-/.test(command)) return false;
  const name = command.split(/[\\/]/).at(-1) ?? "";
  if (isModmuxProgram(name) || MODMUX_SOURCE.test(command)) return true;

  const hasOtherArguments = rest.join("") !== "";
  const couldBeRenamed =
    !hasOtherArguments && !RUNTIME_WITH_ARGUMENTS.test(command);
  if (
    startCommand === null &&
    couldBeRenamed &&
    (await isAnyModmuxPortListening())
  ) {
    throw unknownProcessError(pid);
  }
  return false;
}

/** Also checks the ports that modmux uses when the configured one is taken. */
async function isAnyModmuxPortListening(): Promise<boolean> {
  const { port } = await loadConfig().catch(() => DEFAULT_CONFIG);
  const ports = Array.from({ length: PORT_CANDIDATES }, (_, i) => port + i);
  const validPorts = ports.filter((candidate) => candidate <= HIGHEST_PORT);
  return (await Promise.all(validPorts.map(isPortListening))).includes(true);
}

/** Returns null if the command line cannot be read. */
function readCommandLine(pid: number): Promise<string | null> {
  if (os === "darwin") {
    // Without a UTF-8 locale, `ps` replaces letters such as "é".
    return outputOf("/usr/bin/env", [
      "LC_ALL=en_US.UTF-8",
      ...["ps", "-ww", "-o", "command=", "-p", String(pid)],
    ]);
  }
  // Minimal containers have no `ps`.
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
async function readWindowsCommandLine(pid: number): Promise<string | null> {
  // PowerShell's own output encoding cannot represent every path. Managed
  // computers can block method calls, so this uses only casts.
  const output = await outputOf("powershell", [
    "-NonInteractive",
    "-NoProfile",
    "-Command",
    `$ErrorActionPreference = 'Stop'; $p = Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}'; if ($p -and -not $p.CommandLine) { exit 1 }; if ($p) { [int[]][char[]]$p.CommandLine -join ',' }`,
  ]);
  if (!output) return output;
  const charCodes = output.split(/\r?\n/).at(-1) ?? "";
  if (!/^\d+(,\d+)*$/.test(charCodes)) return null;
  return String.fromCharCode(...charCodes.split(",").map(Number));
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
