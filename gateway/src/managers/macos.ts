import {
  createDirectory,
  exists,
  getEnv,
  type ProcessResult,
  remove,
  rename,
  runProcess,
  writeFile,
} from "@modmux/platform";
import { join } from "@std/path";
import { findServiceProgram } from "./service-program.ts";
import type {
  ServiceInstallOptions,
  ServiceInstallResult,
  ServiceUninstallResult,
} from "../autostart.ts";
import type { ServiceManager, ServiceProcess } from "./interfaces.ts";
import { waitUntilStopped } from "./wait-until-stopped.ts";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const PLIST_LABEL = "com.modmux.modmux";
/** Exit codes of launchctl. `launchctl error <code>` describes them. */
const IN_PROGRESS = 36;
const NO_SUCH_DOMAIN = 112;
const NO_SUCH_SERVICE = 113;
/** `launchctl print` indents the service's own properties with one tab. */
const PROCESS_ID = /^\tpid = (\d+)$/m;
const IS_STARTING = /^\tstate = spawn scheduled$/m;

// ---------------------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------------------

function homeDir(override?: string): string {
  return override ?? getEnv("HOME") ?? getEnv("USERPROFILE") ?? ".";
}

function plistPath(home: string): string {
  return join(home, "Library", "LaunchAgents", "com.modmux.modmux.plist");
}

function legacyPlistPath(home: string): string {
  return join(home, "Library", "LaunchAgents", "com.modmux.modmux.plist");
}

function logPath(home: string): string {
  return join(home, ".modmux", "modmux.log");
}

function generatePlist(binaryPath: string, log: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${PLIST_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${binaryPath}</string>
    <string>--daemon</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
  <key>StandardOutPath</key>
  <string>${log}</string>
  <key>StandardErrorPath</key>
  <string>${log}</string>
</dict>
</plist>
`;
}

type Service =
  | { state: "running"; pid: number | null }
  | { state: "stopped" | "not loaded" | "no desktop session" };

function launchctl(...args: string[]): Promise<ProcessResult> {
  return runProcess("launchctl", args);
}

function launchctlError(command: string, result: ProcessResult): Error {
  const reason = result.stderr.trim();
  const problem = `${command} failed (exit ${result.code})`;
  return new Error(reason ? `${problem}: ${reason}` : problem);
}

function noDesktopSessionError(): Error {
  return new Error(
    "The Modmux service only runs while you are signed in. " +
      "Sign in on this Mac's desktop, then try again.",
  );
}

/** The launchd domain of the user's desktop session, also when used over SSH. */
async function desktopDomain(): Promise<string> {
  const { stdout } = await runProcess("id", ["-u"]);
  return `gui/${stdout.trim()}`;
}

async function serviceTarget(): Promise<string> {
  return `${await desktopDomain()}/${PLIST_LABEL}`;
}

/** Throws if launchctl cannot tell. */
async function readService(): Promise<Service> {
  const result = await launchctl("print", await serviceTarget());
  if (result.code === NO_SUCH_SERVICE) return { state: "not loaded" };
  if (result.code === NO_SUCH_DOMAIN) return { state: "no desktop session" };
  if (!result.success) {
    const { message } = launchctlError("launchctl print", result);
    throw new Error(
      `Could not check the Modmux service: ${message}\n` +
        "Sign in as this user directly, not with su or sudo.",
    );
  }
  const pid = PROCESS_ID.exec(result.stdout)?.[1];
  if (pid) return { state: "running", pid: Number(pid) };
  return IS_STARTING.test(result.stdout)
    ? { state: "running", pid: null }
    : { state: "stopped" };
}

/** Throws if launchctl cannot tell. */
async function readServiceState(): Promise<Service["state"]> {
  return (await readService()).state;
}

async function isServiceLoaded(): Promise<boolean> {
  const state = await readServiceState();
  return state === "running" || state === "stopped";
}

/** Ends the service and makes launchd forget it. Throws if that fails. */
async function unloadService(): Promise<void> {
  const result = await launchctl("bootout", await serviceTarget());
  if (result.success || result.code === IN_PROGRESS) {
    // launchctl returns before the service has ended.
    await waitUntilStopped(async () => !(await isServiceLoaded()));
  } else if (await isServiceLoaded()) {
    throw launchctlError(
      "Could not stop the Modmux service: launchctl bootout",
      result,
    );
  }
}

// ---------------------------------------------------------------------------
// MacOSServiceManager
// ---------------------------------------------------------------------------

export class MacOSServiceManager implements ServiceManager {
  readonly #home: string;

  constructor(home?: string) {
    this.#home = homeDir(home);
  }

  async isInstalled(): Promise<boolean> {
    return (
      (await exists(plistPath(this.#home))) ||
      (await exists(legacyPlistPath(this.#home)))
    );
  }

  isRunning(): Promise<boolean> {
    return this.checkRunning().catch(() => false);
  }

  async checkRunning(): Promise<boolean> {
    try {
      return (await readServiceState()) === "running";
    } catch (error) {
      if (!(await this.isInstalled())) return false;
      throw error;
    }
  }

  async readProcess(): Promise<ServiceProcess> {
    const service = await readService();
    return service.state === "running" ? service : { state: "stopped" };
  }

  async install(
    opts: ServiceInstallOptions = {},
  ): Promise<ServiceInstallResult> {
    const home = opts.home ?? this.#home;
    const pp = plistPath(home);
    const lp = logPath(home);

    const modmuxPath = await findServiceProgram();
    if (!modmuxPath) {
      if (opts.dryRun) {
        const configContent = generatePlist("modmux", lp);
        return {
          installed: true,
          binaryPath: "modmux",
          configPath: pp,
          configContent,
        };
      }
      throw new Error(
        "'modmux' is not installed globally. Run: deno task install",
      );
    }

    const configContent = generatePlist(modmuxPath, lp);

    if (opts.dryRun) {
      return {
        installed: true,
        binaryPath: modmuxPath as string,
        configPath: pp,
        configContent,
      };
    }

    if ((await readServiceState()) === "no desktop session") {
      throw noDesktopSessionError();
    }
    // Until the old service has ended, a failure must leave it as it was.
    const newPlist = `${pp}.new`;
    await createDirectory(join(home, "Library", "LaunchAgents"));
    await writeFile(newPlist, configContent);
    try {
      await unloadService();
      await rename(newPlist, pp);
    } catch (error) {
      await remove(newPlist).catch(() => {});
      throw error;
    }

    const bootstrap = await launchctl("bootstrap", await desktopDomain(), pp);
    if (!bootstrap.success) {
      throw launchctlError("launchctl bootstrap", bootstrap);
    }

    return {
      installed: true,
      binaryPath: modmuxPath as string,
      configPath: pp,
      configContent,
    };
  }

  async uninstall(
    opts: ServiceInstallOptions = {},
  ): Promise<ServiceUninstallResult> {
    const home = opts.home ?? this.#home;
    const pp = plistPath(home);
    const legacy = legacyPlistPath(home);

    let targetPath = pp;

    if (!(await exists(pp))) {
      if (!(await exists(legacy))) return { removed: false };
      targetPath = legacy;
    }

    if (opts.dryRun) return { removed: true };

    try {
      await unloadService();
    } catch (error) {
      // Without its plist, a stopped service is gone after the next sign-in.
      if ((await readServiceState()) !== "stopped") throw error;
    }

    try {
      await remove(targetPath);
    } catch {
      // ignore if already gone
    }

    return { removed: true };
  }

  async start(): Promise<void> {
    const result = await launchctl("start", PLIST_LABEL);
    if (result.success) return;
    if ((await readServiceState()) === "no desktop session") {
      throw noDesktopSessionError();
    }
    throw launchctlError("launchctl start", result);
  }

  async stop(): Promise<void> {
    // Unlike `launchctl kill`, this also ends a service that ignores SIGTERM.
    const result = await launchctl("stop", PLIST_LABEL);
    if ((await readServiceState()) !== "running") return;
    if (!result.success) {
      throw launchctlError(
        "Could not stop the Modmux service: launchctl stop",
        result,
      );
    }
    await waitUntilStopped(
      async () => (await readServiceState()) !== "running",
    );
  }
}
