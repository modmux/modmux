import { beforeEach, expect, test, vi } from "vitest";
import { isWindowsDaemon } from "../../gateway/src/daemon-process.ts";

const NO_MATCH = "INFO: No tasks are running which match the criteria.";
const BLOCKED = Symbol("blocked");

const runProcess = vi.hoisted(() => vi.fn());
vi.mock("@modmux/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@modmux/platform")>()),
  execPath: "/tools/gateway.exe",
  runProcess,
}));

const outputs: Record<string, string | typeof BLOCKED> = {};

beforeEach(() => {
  outputs["tasklist.exe"] = BLOCKED;
  outputs.powershell = BLOCKED;
  runProcess.mockImplementation((command: string) => {
    const stdout = outputs[command];
    return stdout === BLOCKED
      ? Promise.reject(new Error("blocked"))
      : Promise.resolve({ success: true, code: 0, stdout, stderr: "" });
  });
});

const row = (image: string) => `"${image}","42","Console","1","9,876 K"\r\n`;

test.each([
  [row("modmux.exe"), true],
  [row("modmux-windows-x64.exe"), true],
  [row("gateway.exe"), true], // The name of the running program
  [row("notepad.exe"), false],
  [NO_MATCH, false],
])("identifies a compiled daemon by its name: %j", async (output, expected) => {
  outputs["tasklist.exe"] = output;
  expect(await isWindowsDaemon(42)).toBe(expected);
});

test.each([
  [
    String.raw`"C:\deno.exe" run --allow-all "C:\Jane Doe\cli\src\main.ts" --daemon`,
    true,
  ],
  [String.raw`"C:\deno.exe" run C:\other\main.ts --daemon`, false],
  [String.raw`"C:\deno.exe" run C:\modmux\cli\src\main.ts status`, false],
  ["", false],
])("identifies a daemon run from source: %j", async (output, expected) => {
  outputs["tasklist.exe"] = row("deno.exe");
  outputs.powershell = `${output}\r\n`;
  expect(await isWindowsDaemon(42)).toBe(expected);
});

test("reads the command line where tasklist is blocked", async () => {
  outputs.powershell = String.raw`"C:\bin\modmux.exe" --daemon`;
  expect(await isWindowsDaemon(42)).toBe(true);
});

test("throws when nothing can identify the process", async () => {
  await expect(isWindowsDaemon(42)).rejects.toThrow("process 42 is Modmux");
});
