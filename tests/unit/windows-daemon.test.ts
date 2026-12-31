import { beforeEach, expect, test, vi } from "vitest";
import { isWindowsDaemon } from "../../gateway/src/daemon-process.ts";
import { useTempHome } from "../support/temp-dir.ts";

const NO_MATCH = "INFO: No tasks are running which match the criteria.";
const BLOCKED = Symbol("blocked");

const runProcess = vi.hoisted(() => vi.fn());
const isPortListening = vi.hoisted(() => vi.fn());
vi.mock("@modmux/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@modmux/platform")>()),
  execPath: "/tools/gateway.exe",
  runProcess,
  isPortListening,
}));

const outputs: Record<string, string | typeof BLOCKED> = {};

beforeEach(async () => {
  await useTempHome(); // Its config names the port
  isPortListening.mockResolvedValue(false);
  outputs["tasklist.exe"] = BLOCKED;
  outputs.powershell = BLOCKED;
  runProcess.mockImplementation((command: string) => {
    const stdout = outputs[command];
    return stdout === BLOCKED
      ? Promise.reject(new Error("blocked"))
      : Promise.resolve({ success: true, code: 0, stdout, stderr: "" });
  });
});

/** What PowerShell prints for a process with this command line. */
const encoded = (commandLine: string) =>
  `${Array.from(commandLine, (char) => char.charCodeAt(0)).join(",")}\r\n`;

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
  [String.raw`"C:\bun.exe" C:\modmux\cli\src\bun\main.ts --daemon`, true],
  [String.raw`"C:\deno.exe" run C:\other\main.ts --daemon`, false],
  [String.raw`"C:\deno.exe" run C:\modmux\cli\src\main.ts status`, false],
  ["", false],
])("identifies a daemon run from source: %j", async (output, expected) => {
  outputs["tasklist.exe"] = row("deno.exe");
  outputs.powershell = encoded(output);
  expect(await isWindowsDaemon(42)).toBe(expected);
});

test("reads the command line where tasklist is blocked", async () => {
  outputs.powershell = encoded(String.raw`"C:\bin\modmux.exe" --daemon`);
  expect(await isWindowsDaemon(42)).toBe(true);
});

const RECORDED = String.raw`C:\José\mm.exe --daemon`;

test.each([
  ["mm.exe", String.raw`"C:\José\mm.exe" --daemon`, true],
  ["mm.exe.upgrade-old12", String.raw`"C:\José\mm.exe" --daemon`, true],
  ["mm.exe", String.raw`"C:\other\mm.exe" --daemon`, false],
  ["mm.exe", String.raw`"C:\José\mm.exe" status`, false],
])(
  "identifies a renamed daemon by its recorded command: %s, %s",
  async (image, commandLine, expected) => {
    outputs["tasklist.exe"] = row(image);
    outputs.powershell = encoded(commandLine);
    expect(await isWindowsDaemon(42, RECORDED)).toBe(expected);
  },
);

test("throws when only the name matches the recorded command", async () => {
  outputs["tasklist.exe"] = row("mm.exe");
  await expect(isWindowsDaemon(42, RECORDED)).rejects.toThrow("process 42");
});

test("throws for a possible renamed daemon only while the port is in use", async () => {
  outputs["tasklist.exe"] = row("mm.exe");
  outputs.powershell = encoded(String.raw`"C:\José\mm.exe" --daemon`);
  expect(await isWindowsDaemon(42)).toBe(false);
  // As when another program has the configured port, 11435.
  isPortListening.mockImplementation((port) => Promise.resolve(port === 11436));
  await expect(isWindowsDaemon(42)).rejects.toThrow("process 42");
});

test("checks no port above the highest one", async () => {
  vi.stubEnv("MODMUX_PORT", "65530");
  isPortListening.mockImplementation((port) =>
    port > 65535 ? Promise.reject(new RangeError()) : Promise.resolve(false),
  );
  outputs["tasklist.exe"] = row("other.exe");
  outputs.powershell = encoded(String.raw`"C:\other.exe" --daemon`);
  expect(await isWindowsDaemon(42)).toBe(false);
});

test("ignores other text that PowerShell prints", async () => {
  outputs["tasklist.exe"] = row("deno.exe");
  const command = String.raw`"C:\deno.exe" "C:\cli\src\main.ts" --daemon`;
  outputs.powershell = `Notice\r\n${encoded(command)}`;
  expect(await isWindowsDaemon(42)).toBe(true);
  outputs.powershell = "Notice\r\n";
  await expect(isWindowsDaemon(42)).rejects.toThrow("process 42 is Modmux");
});

test.each([null, RECORDED])(
  "ignores another program whose command line is hidden, with %s recorded",
  async (recorded) => {
    outputs["tasklist.exe"] = row("svchost.exe");
    expect(await isWindowsDaemon(42, recorded)).toBe(false);
  },
);

test("throws when nothing can identify the process", async () => {
  await expect(isWindowsDaemon(42)).rejects.toThrow("process 42 is Modmux");
});
