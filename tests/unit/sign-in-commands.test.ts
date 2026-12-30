/** Runs `main` with stand-ins, so no test can start a sign-in or a service. */

import type { AuthToken } from "@modmux/gateway";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, expect, test, vi } from "vitest";
import { main } from "../../cli/src/main.ts";
import { useTempHome } from "../support/temp-dir.ts";

const HOUR_MS = 60 * 60 * 1000;

const stub = vi.hoisted(() => ({
  args: [] as string[],
  loadSignIn: vi.fn<() => Promise<AuthToken | null>>(),
  authenticate: vi.fn(),
  startServer: vi.fn(() => Promise.resolve({ finished: Promise.resolve() })),
  service: { install: vi.fn() },
  daemon: { stop: vi.fn() },
}));

vi.mock("@modmux/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@modmux/platform")>()),
  args: stub.args,
  exit: (code: number) => {
    throw new Exit(code);
  },
}));
vi.mock("@modmux/gateway", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@modmux/gateway")>()),
  startServer: stub.startServer,
}));
vi.mock("../../cli/src/auth.ts", () => ({
  authenticate: stub.authenticate,
  getStoredToken: stub.loadSignIn,
  isTokenValid: (token: AuthToken | null) =>
    token !== null && token.expiresAt > Date.now(),
}));
vi.mock("../../gateway/src/managers/mod.ts", () => ({
  getServiceManager: () => stub.service,
  getDaemonManager: () => stub.daemon,
}));
vi.mock("../../cli/src/mise-hook.ts");

class Exit extends Error {
  readonly code: number;
  constructor(code: number) {
    super(`exit ${code}`);
    this.code = code;
  }
}

let home: string;

beforeEach(async () => {
  vi.resetAllMocks();
  home = await useTempHome();
  vi.stubEnv("MODMUX_UPDATE_CHECK_ENABLED", "false");
  stub.startServer.mockResolvedValue({ finished: Promise.resolve() });
});

function signIn({ expiresIn }: { expiresIn: number }): AuthToken {
  const now = Date.now();
  return { accessToken: "made-up", createdAt: now, expiresAt: now + expiresIn };
}

/** Runs modmux with `args`. Returns its exit code and everything it printed. */
async function run(...args: string[]) {
  stub.args.splice(0, Infinity, ...args);
  const printed: string[] = [];
  const print = (line: string) => void printed.push(line);
  const spies = [
    vi.spyOn(console, "log").mockImplementation(print),
    vi.spyOn(console, "error").mockImplementation(print),
  ];
  try {
    await main();
    return { code: 0, output: printed.join("\n") };
  } catch (error) {
    if (!(error instanceof Exit)) throw error;
    return { code: error.code, output: printed.join("\n") };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

const readLog = () => readFile(join(home, ".modmux", "modmux.log"), "utf8");

test.each([
  ["nobody is signed in", null],
  ["the sign-in has expired", signIn({ expiresIn: -HOUR_MS })],
])("the daemon ends without an error code when %s", async (_, token) => {
  stub.loadSignIn.mockResolvedValue(token);
  // systemd starts the service again after any other exit code.
  expect((await run("--daemon")).code).toBe(0);
  expect(stub.authenticate).not.toHaveBeenCalled();
  expect(stub.startServer).not.toHaveBeenCalled();
  expect(await readLog()).toContain("modmux auth login");
});

test("the daemon fails, so that systemd tries again, when the sign-in cannot be read", async () => {
  stub.loadSignIn.mockRejectedValue(new Error("Your keyring is locked."));
  expect((await run("--daemon")).code).toBe(1);
  expect(stub.authenticate).not.toHaveBeenCalled();
  expect(stub.startServer).not.toHaveBeenCalled();
  expect(await readLog()).toContain("Your keyring is locked.");
});

test("the daemon starts when someone is signed in", async () => {
  stub.loadSignIn.mockResolvedValue(signIn({ expiresIn: HOUR_MS }));
  expect((await run("--daemon")).code).toBe(0);
  expect(stub.startServer).toHaveBeenCalledOnce();
});

const INSTALLED = { installed: true, configPath: "unit", binaryPath: "modmux" };

test("install-service says how to start modmux when nobody is signed in", async () => {
  stub.service.install.mockResolvedValue(INSTALLED);
  stub.loadSignIn.mockResolvedValue(null);
  const { code, output } = await run("install-service");
  expect(code).toBe(0);
  expect(output).toContain("Modmux service installed.");
  expect(output).toContain("modmux auth login");
  expect(output).not.toContain("is running");
  expect(stub.authenticate).not.toHaveBeenCalled();
});

test("install-service does not say that modmux runs when the sign-in cannot be read", async () => {
  stub.service.install.mockResolvedValue(INSTALLED);
  stub.loadSignIn.mockRejectedValue(new Error("Your keyring is locked."));
  const { output } = await run("install-service");
  expect(output).toContain("Your keyring is locked.");
  expect(output).not.toContain("is running");
});

test("install-service says where modmux runs when someone is signed in", async () => {
  stub.service.install.mockResolvedValue(INSTALLED);
  stub.loadSignIn.mockResolvedValue(signIn({ expiresIn: HOUR_MS }));
  const { output } = await run("install-service");
  expect(output).toContain("Modmux is running on http://localhost:");
});
