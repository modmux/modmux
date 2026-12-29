import { spawn } from "node:child_process";
import { constants } from "node:os";
import process from "node:process";

const SIGNAL_EXIT_CODE_BASE = 128;
const OUTPUT_STDIO = {
  capture: "pipe",
  ignore: "ignore",
  terminal: "inherit",
} as const;

export interface RunProcessOptions {
  /** Text to send to the program's stdin. Without it, stdin is empty. */
  input?: string;
  /**
   * What happens to the program's output:
   * - `"capture"` (default) returns it, and waits for any background process
   *   that the program leaves holding its output.
   * - `"ignore"` discards it. Use it for programs that stay in the background.
   * - `"terminal"` shares the terminal with the program, including its input.
   */
  output?: "capture" | "ignore" | "terminal";
  /** Ends the program and rejects if it takes longer than this. */
  timeoutMs?: number;
}

export interface ProcessResult {
  success: boolean;
  /** Exit code, or 128 plus the signal number if a signal ended the program. */
  code: number;
  /** Captured output. Empty unless `output` is `"capture"`. */
  stdout: string;
  /** Captured errors. Empty unless `output` is `"capture"`. */
  stderr: string;
}

/**
 * Runs a program without a shell and waits for it to finish.
 *
 * A failing exit code is returned, not thrown. Rejects only if the program could
 * not be started, for example because it is not installed, or if it timed out.
 */
export function runProcess(
  command: string,
  args: readonly string[] = [],
  { input, output = "capture", timeoutMs }: RunProcessOptions = {},
): Promise<ProcessResult> {
  const outputStdio = OUTPUT_STDIO[output];
  const emptyStdin = output === "terminal" ? "inherit" : "ignore";

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: [
        input === undefined ? emptyStdin : "pipe",
        outputStdio,
        outputStdio,
      ],
    });
    const stdout = collectText(child.stdout);
    const stderr = collectText(child.stderr);

    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            child.kill();
            // Programs it started can keep these open, and this process with them.
            child.stdout?.destroy();
            child.stderr?.destroy();
            reject(
              new Error(
                `${command} did not finish within ${timeoutMs / 1000} seconds`,
              ),
            );
          }, timeoutMs);

    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    // A program may exit without reading its input; its exit code decides.
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer);
      const code =
        exitCode ??
        SIGNAL_EXIT_CODE_BASE + (signal ? constants.signals[signal] : 0);
      resolve({
        success: code === 0,
        code,
        stdout: stdout(),
        stderr: stderr(),
      });
    };
    // "close" also waits for the output streams, which "exit" does not.
    child.on(output === "capture" ? "close" : "exit", finish);
  });
}

/**
 * Starts a program that keeps running after this one exits, and returns its
 * process ID. `env` is added to the current environment. Throws if the program
 * could not be started.
 */
export function spawnDetachedProcess(
  command: string,
  args: readonly string[],
  env: Record<string, string> = {},
): number {
  const child = spawn(command, args, {
    detached: true,
    env: { ...process.env, ...env },
    stdio: "ignore",
  });
  // Without a listener, a failed start would also crash this process.
  child.on("error", () => {});
  if (child.pid === undefined) throw new Error(`Could not start ${command}`);
  child.unref();
  return child.pid;
}

function collectText(stream: NodeJS.ReadableStream | null): () => string {
  const chunks: Uint8Array[] = [];
  stream?.on("data", (chunk: Uint8Array) => chunks.push(chunk));
  return () => new TextDecoder().decode(Buffer.concat(chunks));
}
