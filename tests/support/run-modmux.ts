import { fileURLToPath } from "node:url";
import { execPath, type ProcessResult, runProcess } from "@modmux/platform";
import { testedProgram } from "./tested-program.ts";

const MAIN = fileURLToPath(new URL("../../cli/src/main.ts", import.meta.url));

/**
 * Runs modmux and waits for it to finish: the tested program, or else the source
 * with the runtime that runs the tests. It uses the real home directory unless
 * the test calls `useTempHome` first.
 */
export function runModmux(...args: string[]): Promise<ProcessResult> {
  return testedProgram
    ? runProcess(testedProgram, args)
    : runProcess(execPath, [MAIN, ...args]);
}
