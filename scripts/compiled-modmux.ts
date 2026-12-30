// compiled-modmux.ts — runs a compiled modmux for the smoke tests, and checks it.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

const COMMAND_TIMEOUT_MS = 60_000;
const START_TIMEOUT_MS = 30_000;

export interface CommandResult {
  code: number | null;
  /** What it printed, errors included. */
  output: string;
}

/** What `GET /health` returns. */
export interface Health {
  status: string;
  pid: number;
  version: string;
}

/** Returns functions that run `program` with only the variables in `env`. */
export function prepareCommands(program: string, env: Record<string, string>) {
  async function modmux(
    args: string[],
    extraEnv: Record<string, string> = {},
  ): Promise<CommandResult> {
    const child = spawn(program, args, {
      env: { ...env, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: COMMAND_TIMEOUT_MS,
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8").on("data", (text: string) => (output += text));
    }
    // "exit", because "close" would also wait for the daemon it may leave running.
    const [code] = (await once(child, "exit")) as [number | null];
    await sleep(50); // For the last output
    console.log(`  $ modmux ${args.join(" ")} (exit ${code})`);
    console.log(output.trim().replace(/^/gm, "    "));
    return { code, output };
  }

  /** Runs modmux. Throws unless it exits with `code` and its output has `says`. */
  async function expectModmux(
    args: string[],
    { code, says }: { code: number; says: string },
    extraEnv?: Record<string, string>,
  ): Promise<void> {
    const result = await modmux(args, extraEnv);
    assert.equal(result.code, code, `Exit code of modmux ${args.join(" ")}`);
    assert.ok(
      result.output.includes(says),
      `The output does not say "${says}"`,
    );
  }

  return { modmux, expectModmux };
}

/** Waits until modmux answers: `start` returns once its process exists. */
export async function waitForHealth(port: number): Promise<Health> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      return (await response.json()) as Health;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await sleep(100);
    }
  }
}

export function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Runs the tests in order, and stops at the first that fails, because each one
 * continues where the last one ended. Then it shows the log and returns false.
 */
export async function runTests(
  tests: Record<string, () => Promise<void>>,
  logPath: string,
): Promise<boolean> {
  const startedAt = Date.now();
  try {
    for (const [name, test] of Object.entries(tests)) {
      console.log(`\n${name}`);
      await test();
    }
  } catch (error) {
    console.error("\nFAILED:", error);
    const log = await readFile(logPath, "utf8").catch(String);
    console.error(`${logPath}:\n${log}`);
    return false;
  }
  const seconds = ((Date.now() - startedAt) / 1000).toFixed(0);
  console.log(
    `\nAll ${Object.keys(tests).length} tests passed in ${seconds} s.`,
  );
  return true;
}
