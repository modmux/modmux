import type { ProcessResult } from "@modmux/platform";

/** What a program does when it runs. By default it succeeds without output. */
export type Program = (args: readonly string[]) => Partial<ProcessResult>;

/**
 * A stand-in for `runProcess` that starts nothing: `programs` holds the only
 * programs that are installed, by command. Shell scripts on PATH do the same,
 * but starting them takes seconds on a busy computer.
 */
export function runProcessFrom(programs: Record<string, Program>) {
  return (
    command: string,
    args: readonly string[] = [],
  ): Promise<ProcessResult> => {
    const program = programs[command];
    if (!program) return Promise.reject(new Error(`spawn ${command} ENOENT`));
    const result = { code: 0, stdout: "", stderr: "", ...program(args) };
    return Promise.resolve({ ...result, success: result.code === 0 });
  };
}
