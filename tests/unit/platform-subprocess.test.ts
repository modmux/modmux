import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import {
  isNotFoundError,
  runProcess,
  spawnDetachedProcess,
} from "@modmux/platform";
import { makeTempDir } from "../support/temp-dir.ts";

const onWindows = process.platform === "win32";

function runScript(
  script: string,
  options?: Parameters<typeof runProcess>[2],
): ReturnType<typeof runProcess> {
  return runProcess(process.execPath, ["-e", script], options);
}

describe("runProcess", () => {
  test("returns output and a failing exit code", async () => {
    const result = await runScript(
      `process.stdout.write("out é"); process.stderr.write("err"); process.exitCode = 3`,
    );
    expect(result).toEqual({
      success: false,
      code: 3,
      stdout: "out é",
      stderr: "err",
    });
  });

  test("passes arguments without a shell interpreting them", async () => {
    // On Windows, Vitest runs Bun as "node.exe", which drops arguments after -e.
    const script = join(await makeTempDir(), "print-argument.cjs");
    await writeFile(script, "process.stdout.write(process.argv[2])");
    const arg = `$HOME "quoted" 'single' ; echo no`;
    const result = await runProcess(process.execPath, [script, arg]);
    expect(result.stdout).toBe(arg);
  });

  test("ends a program that takes too long", async () => {
    // The program's own child also holds its output open.
    const hang = `console.log(process.pid); require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 3000)"], { stdio: "inherit" }); setInterval(() => {}, 1000)`;
    const started = Date.now();
    await expect(runScript(hang, { timeoutMs: 500 })).rejects.toThrow(
      "did not finish within 0.5 seconds",
    );
    expect(Date.now() - started).toBeLessThan(2_500);
  });

  test("sends input", async () => {
    const result = await runScript("process.stdin.pipe(process.stdout)", {
      input: "héllo",
    });
    expect(result.stdout).toBe("héllo");
  });

  test("gives the program empty stdin when there is no input", async () => {
    const result = await runScript(
      `process.stdin.on("end", () => console.log("ended")).resume()`,
    );
    expect(result.stdout.trim()).toBe("ended");
  });

  test("succeeds when the program does not read its input", async () => {
    const result = await runScript("process.exit(0)", {
      input: "x".repeat(300_000),
    });
    expect(result.success).toBe(true);
  });

  test("returns output larger than a pipe holds", async () => {
    const result = await runScript(
      `process.stdout.write("a".repeat(3_000_000))`,
    );
    expect(result.stdout.length).toBe(3_000_000);
  });

  test("discards ignored output", async () => {
    const result = await runScript(`console.log("hidden")`, {
      output: "ignore",
    });
    expect(result).toEqual({ success: true, code: 0, stdout: "", stderr: "" });
  });

  test("rejects when the program is not installed", async () => {
    const error = await runProcess("modmux-no-such-program").catch(
      (caught: unknown) => caught,
    );
    expect(isNotFoundError(error)).toBe(true);
  });

  test.skipIf(onWindows)("reports a signal as a failing code", async () => {
    const result = await runProcess("sh", ["-c", "kill -TERM $$"]);
    expect(result).toMatchObject({ success: false, code: 143 });
  });

  test.skipIf(onWindows)(
    "does not wait for background programs when output is ignored",
    async () => {
      const started = Date.now();
      await runProcess("sh", ["-c", "sleep 3 &"], { output: "ignore" });
      expect(Date.now() - started).toBeLessThan(2_000);
    },
  );
});

describe("spawnDetachedProcess", () => {
  test("starts the program with the added environment", async () => {
    const dir = await mkdtemp(join(tmpdir(), "modmux-spawn-"));
    const report = join(dir, "report");
    const pid = spawnDetachedProcess(
      process.execPath,
      [
        "-e",
        `require("node:fs").writeFileSync(process.env.REPORT, [process.pid, !!process.env.PATH].join())`,
      ],
      { REPORT: report },
    );
    await vi.waitFor(
      async () => expect(await readFile(report, "utf8")).toBe(`${pid},true`),
      5_000,
    );
    await rm(dir, { recursive: true });
  });

  test("throws when the program is not installed", () => {
    expect(() => spawnDetachedProcess("modmux-no-such-program", [])).toThrow(
      "Could not start modmux-no-such-program",
    );
  });
});
