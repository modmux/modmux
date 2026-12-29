import { expect, test, vi } from "vitest";
import { spawnDetached } from "../../gateway/src/background-process.ts";

const runProcess = vi.hoisted(() => vi.fn());
vi.mock("@modmux/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@modmux/platform")>()),
  os: "windows",
  runProcess,
}));

test("keeps an argument with spaces whole on Windows", async () => {
  runProcess.mockResolvedValue({ success: true, stdout: "42\r\n", stderr: "" });
  const script = "C:\\Jane O'Doe\\main.ts";
  expect(await spawnDetached("deno.exe", ["run", script, "--daemon"])).toBe(42);
  expect(runProcess.mock.lastCall?.[1].at(-1)).toContain(
    `-ArgumentList 'run','"C:\\Jane O''Doe\\main.ts"','--daemon' `,
  );
});
