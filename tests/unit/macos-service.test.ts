import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { exists } from "@modmux/platform";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { MacOSServiceManager } from "../../gateway/src/managers/macos.ts";
import { makeTempDir } from "../support/temp-dir.ts";

/** What `launchctl print` does in each state, as seen on macOS 27. */
const PRINT = {
  running: `printf '\\tstate = running\\n\\tpid = 42\\n'`,
  starting: `printf '\\tstate = spawn scheduled\\n'`,
  stopping: `printf '\\tstate = SIGTERMed\\n\\tpid = 42\\n'`,
  stopped: `printf '\\tstate = not running\\n\\t\\tpid = 7\\n'`,
  notLoaded: `echo 'Could not find service' >&2; exit 113`,
  noDesktop: `echo 'Could not find domain for user gui: 501' >&2; exit 112`,
  unreachable: `echo 'Not permitted' >&2; exit 125`,
};
type State = keyof typeof PRINT;

let dir: string;
let home: string;
let plist: string;
let manager: MacOSServiceManager;

/**
 * Puts a stand-in for launchctl on PATH. Each value in `actions` is the shell
 * code of one subcommand, which can call `become <state>`.
 */
async function stubLaunchctl(
  state: State,
  actions: Record<string, string> = {},
): Promise<void> {
  await writeFile(join(dir, "state"), `${state}\n`);
  const cases = (scripts: Record<string, string>) =>
    Object.entries(scripts)
      .map(([name, script]) => `${name}) ${script} ;;`)
      .join("\n");
  await installProgram(
    "launchctl",
    `cd "${dir}"
become() { echo "$1" > state; }
echo "$@" >> calls
read -r state < state
case "$1" in
print) case "$state" in
${cases(PRINT)}
esac ;;
${cases(actions)}
esac`,
  );
}

async function installProgram(name: string, script: string): Promise<void> {
  await writeFile(join(dir, name), `#!/bin/sh\n${script}\n`);
  await chmod(join(dir, name), 0o755);
}

const calls = () => readFile(join(dir, "calls"), "utf8");

async function writePlist(content = "old"): Promise<void> {
  await mkdir(dirname(plist), { recursive: true });
  await writeFile(plist, content);
}

beforeEach(async () => {
  dir = await makeTempDir();
  home = await makeTempDir();
  plist = join(home, "Library", "LaunchAgents", "com.modmux.modmux.plist");
  // Nothing else is on PATH, so no test can reach the real launchctl, which
  // would stop or remove the developer's own login service.
  vi.stubEnv("PATH", dir);
  await installProgram("id", "echo 501");
  await installProgram("modmux", "");
  manager = new MacOSServiceManager(home);
});

// The stand-in is a shell script, which Windows cannot run.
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
    await stubLaunchctl(state);
    expect(await manager.isRunning()).toBe(running);
  });

  test("checkRunning throws only if a service is installed", async () => {
    await stubLaunchctl("unreachable");
    expect(await manager.checkRunning()).toBe(false);
    await writePlist();
    await expect(manager.checkRunning()).rejects.toThrow("Not permitted");
    expect(await manager.isRunning()).toBe(false);
  });

  test("isRunning is false without launchctl", async () => {
    expect(await manager.isRunning()).toBe(false);
  });

  test("stop waits for the service to end", async () => {
    await stubLaunchctl("running", { stop: "become stopping" });
    let stopped = false;
    const stop = manager.stop().then(() => (stopped = true));
    await vi.waitFor(async () =>
      expect((await calls()).match(/print/g)?.length).toBeGreaterThan(2),
    );
    expect(stopped).toBe(false);
    await writeFile(join(dir, "state"), "stopped\n");
    await stop;
  });

  test.each<State>(["stopped", "notLoaded", "noDesktop"])(
    "stop accepts a failure when the service is %s",
    async (state) => {
      await stubLaunchctl(state, { stop: "exit 3" });
      await manager.stop();
    },
  );

  test("stop throws when launchctl fails and the service is running", async () => {
    await stubLaunchctl("running", { stop: "echo 'No access' >&2; exit 1" });
    await expect(manager.stop()).rejects.toThrow(
      "Could not stop the Modmux service: launchctl stop failed (exit 1): No access",
    );
  });

  test("stop throws when launchctl cannot tell the state", async () => {
    await stubLaunchctl("unreachable", { stop: "exit 1" });
    await expect(manager.stop()).rejects.toThrow(/exit 125.*Not permitted/);
  });

  test.each<[string, State, string]>([
    ["is running", "running", "become notLoaded"],
    // Older versions of macOS report that the service is still ending.
    ["is slow to end", "running", "become notLoaded; exit 36"],
    ["is not loaded", "notLoaded", "exit 3"],
    ["has stopped but cannot be unloaded", "stopped", "exit 5"],
    ["has no desktop session", "noDesktop", "exit 112"],
  ])("uninstall removes a service that %s", async (_, state, bootout) => {
    await writePlist();
    await stubLaunchctl(state, { bootout });
    expect(await manager.uninstall()).toEqual({ removed: true });
    expect(await exists(plist)).toBe(false);
  });

  test("uninstall keeps the plist until the service has ended", async () => {
    await writePlist();
    await stubLaunchctl("running", { bootout: "become stopping" });
    const uninstall = manager.uninstall();
    await vi.waitFor(async () =>
      expect((await calls()).match(/print/g)?.length).toBeGreaterThan(2),
    );
    expect(await exists(plist)).toBe(true);
    await writeFile(join(dir, "state"), "notLoaded\n");
    expect(await uninstall).toEqual({ removed: true });
    expect(await exists(plist)).toBe(false);
  });

  test.each<State>(["running", "unreachable"])(
    "uninstall keeps the plist when launchctl fails and the service is %s",
    async (state) => {
      await writePlist();
      await stubLaunchctl(state, { bootout: "exit 5" });
      await expect(manager.uninstall()).rejects.toThrow("launchctl");
      expect(await exists(plist)).toBe(true);
    },
  );

  test("install replaces a running service once it has ended", async () => {
    await writePlist();
    await stubLaunchctl("running", {
      bootout: "become stopping; (become notLoaded) > /dev/null 2>&1 &",
      bootstrap: `[ "$state" = notLoaded ] || exit 5; become running`,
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
    await stubLaunchctl(state, { bootout: "exit 5" });
    await expect(manager.install()).rejects.toThrow(message);
    expect(await readFile(plist, "utf8")).toBe("old");
    expect(await calls()).not.toContain("bootstrap");
  });

  test("install reports why a stopped service cannot be replaced", async () => {
    await writePlist();
    await stubLaunchctl("stopped", { bootout: "exit 5" });
    await expect(manager.install()).rejects.toThrow("launchctl bootout failed");
    expect(await readFile(plist, "utf8")).toBe("old");
    expect(await readdir(dirname(plist))).toHaveLength(1);
  });

  test("install keeps the service running when it cannot write", async () => {
    await writePlist();
    await mkdir(`${plist}.new`); // In the way of the file that install writes.
    await stubLaunchctl("running", { bootout: "become notLoaded" });
    await expect(manager.install()).rejects.toThrow("EISDIR");
    expect(await manager.isRunning()).toBe(true);
  });

  test("start explains that it needs a desktop session", async () => {
    await stubLaunchctl("noDesktop", { start: "exit 3" });
    await expect(manager.start()).rejects.toThrow(
      "Sign in on this Mac's desktop",
    );
  });

  test("start reports why launchctl failed", async () => {
    await stubLaunchctl("notLoaded", { start: "exit 3" });
    await expect(manager.start()).rejects.toThrow(
      "launchctl start failed (exit 3)",
    );
  });
});
