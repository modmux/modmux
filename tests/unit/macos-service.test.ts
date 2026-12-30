import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { exists, type ProcessResult } from "@modmux/platform";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { ServiceProcess } from "../../gateway/src/managers/interfaces.ts";
import { MacOSServiceManager } from "../../gateway/src/managers/macos.ts";
import { type Program, runProcessFrom } from "../support/programs.ts";
import { makeTempDir } from "../support/temp-dir.ts";

const runProcess = vi.hoisted(() => vi.fn());
vi.mock("@modmux/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@modmux/platform")>()),
  runProcess,
}));

/** What `launchctl print` does in each state, as seen on macOS 27. */
const PRINT = {
  running: { stdout: "\tstate = running\n\tpid = 42\n" },
  starting: { stdout: "\tstate = spawn scheduled\n" },
  stopping: { stdout: "\tstate = SIGTERMed\n\tpid = 42\n" },
  stopped: { stdout: "\tstate = not running\n\t\tpid = 7\n" },
  notLoaded: { code: 113, stderr: "Could not find service\n" },
  noDesktop: {
    code: 112,
    stderr: "Could not find domain for user gui: 501\n",
  },
  unreachable: { code: 125, stderr: "Not permitted\n" },
} satisfies Record<string, Partial<ProcessResult>>;
type State = keyof typeof PRINT;

let home: string;
let plist: string;
let manager: MacOSServiceManager;
let programs: Record<string, Program>;
let serviceState: State;
/** The launchctl subcommands that ran. */
let calls: string[];

/** Installs a stand-in for launchctl. `actions` holds its other subcommands. */
function stubLaunchctl(
  state: State,
  actions: Record<string, Program> = {},
): void {
  serviceState = state;
  programs.launchctl = (args) => {
    const [action] = args;
    calls.push(action);
    if (action === "print") return PRINT[serviceState];
    return actions[action]?.(args) ?? {};
  };
}

/** A subcommand that changes the state of the service, then exits. */
const become =
  (state: State, code = 0): Program =>
  () => {
    serviceState = state;
    return { code };
  };

const fail =
  (code: number, stderr = ""): Program =>
  () => ({ code, stderr });

const printCount = () => calls.filter((action) => action === "print").length;

async function writePlist(content = "old"): Promise<void> {
  await mkdir(dirname(plist), { recursive: true });
  await writeFile(plist, content);
}

beforeEach(async () => {
  const dir = await makeTempDir();
  home = await makeTempDir();
  plist = join(home, "Library", "LaunchAgents", "com.modmux.modmux.plist");
  await writeFile(join(dir, "modmux"), "");
  vi.stubEnv("PATH", dir);
  calls = [];
  programs = { id: () => ({ stdout: "501\n" }) };
  runProcess.mockImplementation(runProcessFrom(programs));
  manager = new MacOSServiceManager(home);
});

describe.skipIf(process.platform === "win32")("MacOSServiceManager", () => {
  test.each<[State, boolean]>([
    ["running", true],
    ["starting", true],
    ["stopping", true],
    ["stopped", false],
    ["notLoaded", false],
    ["noDesktop", false],
    ["unreachable", false],
  ])("isRunning when the service is %s: %s", async (state, running) => {
    stubLaunchctl(state);
    expect(await manager.isRunning()).toBe(running);
  });

  test.each<[State, ServiceProcess]>([
    ["running", { state: "running", pid: 42 }],
    ["starting", { state: "running", pid: null }],
    ["stopped", { state: "stopped" }],
    ["notLoaded", { state: "stopped" }],
  ])("readProcess when the service is %s", async (state, process) => {
    stubLaunchctl(state);
    expect(await manager.readProcess()).toEqual(process);
  });

  test("readProcess throws when launchctl cannot tell", async () => {
    stubLaunchctl("unreachable");
    await expect(manager.readProcess()).rejects.toThrow("Not permitted");
  });

  test("checkRunning throws only if a service is installed", async () => {
    stubLaunchctl("unreachable");
    expect(await manager.checkRunning()).toBe(false);
    await writePlist();
    await expect(manager.checkRunning()).rejects.toThrow("Not permitted");
    expect(await manager.isRunning()).toBe(false);
  });

  test("isRunning is false without launchctl", async () => {
    expect(await manager.isRunning()).toBe(false);
  });

  test("stop waits for the service to end", async () => {
    stubLaunchctl("running", { stop: become("stopping") });
    let stopped = false;
    const stop = manager.stop().then(() => (stopped = true));
    await vi.waitFor(() => expect(printCount()).toBeGreaterThan(2));
    expect(stopped).toBe(false);
    serviceState = "stopped";
    await stop;
  });

  test.each<State>(["stopped", "notLoaded", "noDesktop"])(
    "stop accepts a failure when the service is %s",
    async (state) => {
      stubLaunchctl(state, { stop: fail(3) });
      await manager.stop();
    },
  );

  test("stop throws when launchctl fails and the service is running", async () => {
    stubLaunchctl("running", { stop: fail(1, "No access\n") });
    await expect(manager.stop()).rejects.toThrow(
      "Could not stop the Modmux service: launchctl stop failed (exit 1): No access",
    );
  });

  test("stop throws when launchctl cannot tell the state", async () => {
    stubLaunchctl("unreachable", { stop: fail(1) });
    await expect(manager.stop()).rejects.toThrow(/exit 125.*Not permitted/);
  });

  test.each<[string, State, Program]>([
    ["is running", "running", become("notLoaded")],
    // Older versions of macOS report that the service is still ending.
    ["is slow to end", "running", become("notLoaded", 36)],
    ["is not loaded", "notLoaded", fail(3)],
    ["has stopped but cannot be unloaded", "stopped", fail(5)],
    ["has no desktop session", "noDesktop", fail(112)],
  ])("uninstall removes a service that %s", async (_, state, bootout) => {
    await writePlist();
    stubLaunchctl(state, { bootout });
    expect(await manager.uninstall()).toEqual({ removed: true });
    expect(await exists(plist)).toBe(false);
  });

  test("uninstall keeps the plist until the service has ended", async () => {
    await writePlist();
    stubLaunchctl("running", { bootout: become("stopping") });
    const uninstall = manager.uninstall();
    await vi.waitFor(() => expect(printCount()).toBeGreaterThan(2));
    expect(await exists(plist)).toBe(true);
    serviceState = "notLoaded";
    expect(await uninstall).toEqual({ removed: true });
    expect(await exists(plist)).toBe(false);
  });

  test.each<State>(["running", "unreachable"])(
    "uninstall keeps the plist when launchctl fails and the service is %s",
    async (state) => {
      await writePlist();
      stubLaunchctl(state, { bootout: fail(5) });
      await expect(manager.uninstall()).rejects.toThrow("launchctl");
      expect(await exists(plist)).toBe(true);
    },
  );

  test("install replaces a running service once it has ended", async () => {
    await writePlist();
    stubLaunchctl("running", {
      bootout: (args) => {
        setTimeout(() => (serviceState = "notLoaded"), 50);
        return become("stopping")(args);
      },
      bootstrap: (args) =>
        (serviceState === "notLoaded" ? become("running") : fail(5))(args),
    });
    const { configContent } = await manager.install();
    expect(await readFile(plist, "utf8")).toBe(configContent);
    expect(await manager.isRunning()).toBe(true);
  });

  test.each<[State, string]>([
    ["running", "launchctl bootout failed (exit 5)"],
    ["unreachable", "Not permitted"],
    ["noDesktop", "Sign in on this Mac's desktop"],
  ])("install changes nothing when it is %s", async (state, message) => {
    await writePlist();
    stubLaunchctl(state, { bootout: fail(5) });
    await expect(manager.install()).rejects.toThrow(message);
    expect(await readFile(plist, "utf8")).toBe("old");
    expect(calls).not.toContain("bootstrap");
  });

  test("install reports why a stopped service cannot be replaced", async () => {
    await writePlist();
    stubLaunchctl("stopped", { bootout: fail(5) });
    await expect(manager.install()).rejects.toThrow("launchctl bootout failed");
    expect(await readFile(plist, "utf8")).toBe("old");
    expect(await readdir(dirname(plist))).toHaveLength(1);
  });

  test("install keeps the service running when it cannot write", async () => {
    await writePlist();
    await mkdir(`${plist}.new`); // In the way of the file that install writes.
    stubLaunchctl("running", { bootout: become("notLoaded") });
    await expect(manager.install()).rejects.toThrow("EISDIR");
    expect(await manager.isRunning()).toBe(true);
  });

  test("start explains that it needs a desktop session", async () => {
    stubLaunchctl("noDesktop", { start: fail(3) });
    await expect(manager.start()).rejects.toThrow(
      "Sign in on this Mac's desktop",
    );
  });

  test("start reports why launchctl failed", async () => {
    stubLaunchctl("notLoaded", { start: fail(3) });
    await expect(manager.start()).rejects.toThrow(
      "launchctl start failed (exit 3)",
    );
  });
});
