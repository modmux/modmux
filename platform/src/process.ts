import process from "node:process";
import { isatty } from "node:tty";

const EXECUTABLE_AND_SCRIPT = 2;
const STDOUT_FD = 1;

export type TerminationSignal = "SIGINT" | "SIGTERM";

/** Command-line arguments, without the executable and script paths. */
export const args: readonly string[] = process.argv.slice(
  EXECUTABLE_AND_SCRIPT,
);

/** Absolute path of the running executable: modmux itself when compiled. */
export const execPath: string = process.execPath;

/** Process ID of the running process. */
export const pid: number = process.pid;

/** Ends the process immediately with the given exit code. */
export function exit(code: number): never {
  process.exit(code);
}

/** Calls `handler` on every `signal`. The signal no longer ends the process. */
export function onSignal(signal: TerminationSignal, handler: () => void): void {
  process.on(signal, handler);
}

/** Sends `signal` to another process. Throws if that process does not exist. */
export function sendSignal(targetPid: number, signal: TerminationSignal): void {
  process.kill(targetPid, signal);
}

/** Whether stdout is an interactive terminal rather than a pipe or file. */
export function stdoutIsTerminal(): boolean {
  return isatty(STDOUT_FD);
}
