/** Runs `main` with stand-ins, so no test can start a sign-in or a service. */

import type { AuthToken } from "@modmux/gateway";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { main } from "../../cli/src/main.ts";
import { useTempHome } from "../support/temp-dir.ts";

const HOUR_MS = 60 * 60 * 1000;

const stub = vi.hoisted(() => ({
  args: [] as string[],
  exitCode: undefined as number | undefined,
  loadSignIn: vi.fn<() => Promise<AuthToken | null>>(),
  authenticate: vi.fn(),
  logout: vi.fn<() => Promise<void>>(),
  forgetSignIn: vi.fn(),
  startServer: vi.fn(() => Promise.resolve({ finished: Promise.resolve() })),
  service: {
    install: vi.fn(),
    isInstalled: vi.fn(),
    isRunning: vi.fn(),
    readProcess: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
  },
  findRunningService: vi.fn(),
  waitForService: vi.fn(),
  daemon: { isRunning: vi.fn(), start: vi.fn(), stop: vi.fn() },
}));

vi.mock("@modmux/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@modmux/platform")>()),
  args: stub.args,
  exit: (code: number) => {
    stub.exitCode ??= code;
    throw new Error("The real exit would have ended the program.");
  },
}));
vi.mock("@modmux/gateway", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@modmux/gateway")>()),
  startServer: stub.startServer,
  forgetSignInInRunningModmux: stub.forgetSignIn,
}));
vi.mock("../../cli/src/auth.ts", () => ({
  authenticate: stub.authenticate,
  getStoredToken: stub.loadSignIn,
  logout: stub.logout,
  isTokenValid: (token: AuthToken | null) =>
    token !== null && token.expiresAt > Date.now(),
}));
vi.mock("../../gateway/src/managers/mod.ts", () => ({
  getServiceManager: () => stub.service,
  getDaemonManager: () => stub.daemon,
}));
vi.mock("../../gateway/src/wait-for-service.ts", () => ({
  findRunningService: stub.findRunningService,
  waitForService: stub.waitForService,
}));
vi.mock("../../cli/src/mise-hook.ts");

let home: string;

beforeEach(async () => {
  vi.resetAllMocks();
  home = await useTempHome();
  vi.stubEnv("MODMUX_UPDATE_CHECK_ENABLED", "false");
  vi.stubEnv("MODMUX_GITHUB_TOKEN", undefined);
  stub.startServer.mockResolvedValue({ finished: Promise.resolve() });
});

function signIn({ expiresIn }: { expiresIn: number }): AuthToken {
  const now = Date.now();
  return { accessToken: "made-up", createdAt: now, expiresAt: now + expiresIn };
}

/** Runs modmux with `args`. Returns its exit code and everything it printed. */
async function run(...args: string[]) {
  stub.args.splice(0, Infinity, ...args);
  stub.exitCode = undefined;
  const printed: string[] = [];
  const print = (line: string) => {
    if (stub.exitCode === undefined) printed.push(line);
  };
  const spies = [
    vi.spyOn(console, "log").mockImplementation(print),
    vi.spyOn(console, "error").mockImplementation(print),
  ];
  try {
    await main();
  } catch (error) {
    if (stub.exitCode === undefined) throw error;
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return { code: stub.exitCode ?? 0, output: printed.join("\n") };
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

test("the daemon starts with MODMUX_GITHUB_TOKEN even if the sign-in cannot be read", async () => {
  vi.stubEnv("MODMUX_GITHUB_TOKEN", "made-up");
  stub.loadSignIn.mockRejectedValue(new Error("Your keyring is locked."));
  expect((await run("--daemon")).code).toBe(0);
  expect(stub.startServer).toHaveBeenCalledOnce();
});

test.each([
  ["not-running", /^Logged out\..*re-authenticate\.$/],
  ["forgot", /^Logged out\.[^]*agents cannot use it until you sign in/],
  ["uses-token-variable", /^Logged out\.[^]*MODMUX_GITHUB_TOKEN.*modmux stop/],
])("logout tells what happens to modmux: %s", async (result, output) => {
  stub.forgetSignIn.mockResolvedValue(result);
  expect(await run("auth", "logout")).toEqual({
    code: 0,
    output: expect.stringMatching(output),
  });
  // Before that, modmux would read the saved sign-in again.
  expect(stub.logout).toHaveBeenCalledBefore(stub.forgetSignIn);
});

test("logout fails when a running modmux may keep its token", async () => {
  stub.forgetSignIn.mockRejectedValue(new Error("Modmux is still running"));
  const { code, output } = await run("auth", "logout");
  expect(code).toBe(1);
  expect(output).toBe("Error: Modmux is still running");
});

test("modmux forgets its token even if the saved sign-in cannot be deleted", async () => {
  stub.logout.mockRejectedValue(new Error("Your keyring is locked."));
  stub.forgetSignIn.mockResolvedValue("forgot");
  const { code, output } = await run("auth", "logout");
  expect(code).toBe(1);
  expect(output).toBe(
    "Error: Could not delete your saved sign-in: Your keyring is locked.",
  );
  expect(stub.forgetSignIn).toHaveBeenCalledOnce();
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
  stub.waitForService.mockResolvedValue({ state: "running", port: 4321 });
  const { code, output } = await run("install-service");
  expect(code).toBe(0);
  expect(output).toContain("Modmux is running on http://localhost:4321");
});

const REASON = "The daemon stopped: the port is in use.";
const FAILED_STARTS = [
  [{ state: "stopped", error: REASON }, /did not start.*the port is in use/],
  [{ state: "stopped", error: null }, /did not start[^]*install-service/],
  [
    { state: "retrying", error: REASON },
    /not running yet.*the port is in use[^]*keeps trying/,
  ],
  [{ state: "silent", port: 4321 }, /port 4321.*yet[^]*modmux status/],
] as const;

test.each(FAILED_STARTS)(
  "install-service fails when the service is %o",
  async (start, message) => {
    stub.service.install.mockResolvedValue(INSTALLED);
    stub.loadSignIn.mockResolvedValue(signIn({ expiresIn: HOUR_MS }));
    stub.waitForService.mockResolvedValue(start);
    const { code, output } = await run("install-service");
    expect(code).toBe(1);
    expect(output).toMatch(message);
    expect(output).not.toContain("is running");
  },
);

describe("with the login service", () => {
  beforeEach(() => {
    stub.service.isInstalled.mockResolvedValue(true);
    stub.findRunningService.mockResolvedValue(null);
    stub.loadSignIn.mockResolvedValue(signIn({ expiresIn: HOUR_MS }));
  });

  test.each(["start", "restart"])("%s says where it runs", async (command) => {
    stub.waitForService.mockResolvedValue({ state: "running", port: 4321 });
    expect(await run(command)).toEqual({
      code: 0,
      output: "Modmux is running on http://localhost:4321",
    });
    expect(stub.service.start).toHaveBeenCalledBefore(stub.waitForService);
  });

  test.each(FAILED_STARTS)("start fails when it is %o", async (start, text) => {
    stub.waitForService.mockResolvedValue(start);
    const { code, output } = await run("start");
    expect(code).toBe(1);
    expect(output).toMatch(text);
    expect(output).not.toContain("is running");
  });

  test("start leaves a service that already runs alone", async () => {
    stub.findRunningService.mockResolvedValue(4321);
    expect(await run("start")).toEqual({
      code: 0,
      output: "Modmux is already running on http://localhost:4321",
    });
    expect(stub.service.start).not.toHaveBeenCalled();
  });

  test.each([
    ["retrying", true],
    ["stopped", false],
  ])(
    "start with a locked keyring, while the service is %s",
    async (state, keepsTrying) => {
      stub.loadSignIn.mockRejectedValue(new Error("Your keyring is locked."));
      stub.service.readProcess.mockResolvedValue({ state });
      const { code, output } = await run("start");
      expect(code).toBe(1);
      expect(output).toContain("Your keyring is locked.");
      expect(output.includes("not running yet")).toBe(keepsTrying);
      expect(stub.service.start).not.toHaveBeenCalled();
    },
  );
});

test.each([
  ["with MODMUX_GITHUB_TOKEN", stub.daemon, null],
  ["as a service", stub.service, signIn({ expiresIn: -HOUR_MS })],
])(
  "install-service changes nothing if modmux runs %s and could not start again",
  async (_, manager, token) => {
    manager.isRunning.mockResolvedValue(true);
    stub.loadSignIn.mockResolvedValue(token);
    const { code, output } = await run("install-service");
    expect(code).toBe(1);
    expect(output).toContain("modmux auth login");
    expect(stub.daemon.stop).not.toHaveBeenCalled();
    expect(stub.service.install).not.toHaveBeenCalled();
  },
);

test.each([
  ["auth login", ["auth", "login"]],
  ["a sign-in that another command needs", ["start"]],
])("a running modmux switches to the new account after %s", async (_, args) => {
  stub.loadSignIn.mockResolvedValue(null);
  stub.forgetSignIn.mockResolvedValue("forgot");
  stub.daemon.start.mockResolvedValue({ already: true, port: 1 });
  expect((await run(...args)).code).toBe(0);
  // Before that, modmux would read the old sign-in again.
  expect(stub.authenticate).toHaveBeenCalledBefore(stub.forgetSignIn);
});

test("a sign-in counts even if a running modmux may keep the old account", async () => {
  stub.forgetSignIn.mockRejectedValue(new Error("Run 'modmux stop'."));
  const { code, output } = await run("auth", "login");
  expect(code).toBe(0);
  expect(output).toContain("Authenticated successfully.");
  expect(output).toContain("Run 'modmux stop'. Then run 'modmux start'");
});

test("auth login says when a running modmux uses MODMUX_GITHUB_TOKEN", async () => {
  stub.forgetSignIn.mockResolvedValue("uses-token-variable");
  const { code, output } = await run("auth", "login");
  expect(code).toBe(0);
  expect(output).toMatch(/running.*MODMUX_GITHUB_TOKEN.*modmux restart/);
});

test("a failed sign-in leaves a running modmux alone", async () => {
  stub.authenticate.mockRejectedValue(new Error("Device flow expired."));
  expect((await run("auth", "login")).code).toBe(1);
  expect(stub.forgetSignIn).not.toHaveBeenCalled();
});

test("advises to sign in again only where that can help", async () => {
  stub.loadSignIn.mockRejectedValue(new Error("It is locked."));
  const { code, output } = await run("auth", "status");
  expect(code).toBe(1);
  expect(output).toContain("It is locked.");
  // On macOS, a new sign-in needs the same Keychain.
  expect(output.includes("modmux auth login")).toBe(
    process.platform !== "darwin",
  );
});
