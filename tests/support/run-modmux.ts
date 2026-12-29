import { fileURLToPath } from "node:url";
import { execPath, type ProcessResult, runProcess } from "@modmux/platform";

const MAIN = fileURLToPath(new URL("../../cli/src/main.ts", import.meta.url));

/**
 * Runs modmux from source, with the runtime that runs the tests, and waits for
 * it to finish. It uses the real home directory unless the test calls
 * `useTempHome` first.
 */
export function runModmux(...args: string[]): Promise<ProcessResult> {
  return runProcess(execPath, [MAIN, ...args]);
}
