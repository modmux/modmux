import {
  createDirectory,
  exists,
  getEnv,
  type ProcessResult,
  remove,
  runProcess,
  writeFile,
} from "@modmux/platform";
import { join } from "@std/path";
import { findServiceProgram } from "./service-program.ts";
import { UnsupportedPlatformError } from "../autostart.ts";
import type {
  ServiceInstallOptions,
  ServiceInstallResult,
  ServiceUninstallResult,
} from "../autostart.ts";
import type { ServiceManager, ServiceProcess } from "./interfaces.ts";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const SERVICE_NAME = "modmux.service";
const LEGACY_SERVICE_NAME = "modmux.service";
/** Values of systemd's ActiveState in which no process is left. */
const STOPPED_STATES = ["inactive", "failed"];

// ---------------------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------------------

function homeDir(override?: string): string {
  return override ?? getEnv("HOME") ?? getEnv("USERPROFILE") ?? ".";
}

function unitPath(home: string): string {
  return join(home, ".config", "systemd", "user", SERVICE_NAME);
}

function legacyUnitPath(home: string): string {
  return join(home, ".config", "systemd", "user", LEGACY_SERVICE_NAME);
}

function logPath(home: string): string {
  return join(home, ".modmux", "modmux.log");
}

function generateUnit(binaryPath: string, log: string): string {
  return `[Unit]
Description=Modmux — GitHub Copilot gateway for coding agents
After=network.target

[Service]
Type=simple
ExecStart=${binaryPath} --daemon
StandardOutput=append:${log}
StandardError=append:${log}
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`;
}

async function hasSystemctl(): Promise<boolean> {
  try {
    const { code } = await runProcess("systemctl", ["--version"], {
      output: "ignore",
    });
    return code === 0;
  } catch {
    return false;
  }
}

async function runCommand(
  args: string[],
  opts: { ignoreFailure?: boolean } = {},
): Promise<void> {
  const { code } = await runProcess(args[0], args.slice(1), {
    output: "ignore",
  });
  if (code !== 0 && !opts.ignoreFailure) {
    throw new Error(`Command failed (exit ${code}): ${args.join(" ")}`);
  }
}

/** Runs `systemctl --user`. Throws only if there is no systemctl. */
async function userSystemctl(...args: string[]): Promise<ProcessResult> {
  try {
    return await runProcess("systemctl", ["--user", ...args]);
  } catch {
    throw new Error(
      "Could not find systemctl, which controls the Modmux service.\n" +
        "If this is a container, run modmux outside it, where you installed the service.",
    );
  }
}

/** Throws if the user's systemd cannot be reached. */
async function readServiceProperties(
  ...names: string[]
): Promise<Map<string, string>> {
  const { success, stdout, stderr } = await userSystemctl(
    "show",
    `--property=${names.join(",")}`,
    SERVICE_NAME,
  );
  if (!success) {
    throw new Error(
      `Could not reach systemd for this user: ${stderr.trim()}\n` +
        "Sign in as this user directly, not with su or sudo.",
    );
  }
  return new Map(
    stdout
      .trim()
      .split("\n")
      .map((line) => {
        const [name, ...value] = line.split("=");
        return [name, value.join("=")];
      }),
  );
}

/** Throws if the user's systemd cannot be reached. */
async function readServiceState(): Promise<string> {
  return (await readServiceProperties("ActiveState")).get("ActiveState") ?? "";
}

// ---------------------------------------------------------------------------
// LinuxServiceManager
// ---------------------------------------------------------------------------

export class LinuxServiceManager implements ServiceManager {
  readonly #home: string;

  constructor(home?: string) {
    this.#home = homeDir(home);
  }

  async isInstalled(): Promise<boolean> {
    return (
      (await exists(unitPath(this.#home))) ||
      (await exists(legacyUnitPath(this.#home)))
    );
  }

  async isRunning(): Promise<boolean> {
    try {
      const { code } = await runProcess(
        "systemctl",
        ["--user", "is-active", SERVICE_NAME],
        { output: "ignore" },
      );
      return code === 0;
    } catch {
      return false;
    }
  }

  async checkRunning(): Promise<boolean> {
    try {
      return !STOPPED_STATES.includes(await readServiceState());
    } catch (error) {
      if (!(await this.isInstalled())) return false;
      throw error;
    }
  }

  async readProcess(): Promise<ServiceProcess> {
    const properties = await readServiceProperties(
      "ActiveState",
      "SubState",
      "MainPID",
    );
    if (STOPPED_STATES.includes(properties.get("ActiveState") ?? "")) {
      return { state: "stopped" };
    }
    if (properties.get("SubState")?.startsWith("auto-restart")) {
      return { state: "retrying" };
    }
    return { state: "running", pid: Number(properties.get("MainPID")) || null };
  }

  async install(
    opts: ServiceInstallOptions = {},
  ): Promise<ServiceInstallResult> {
    if (!(await hasSystemctl())) {
      throw new UnsupportedPlatformError("Linux (non-systemd)");
    }

    const home = opts.home ?? this.#home;
    const up = unitPath(home);
    const lp = logPath(home);

    const modmuxPath = await findServiceProgram();
    if (!modmuxPath) {
      if (opts.dryRun) {
        const configContent = generateUnit("modmux", lp);
        return {
          installed: true,
          binaryPath: "modmux",
          configPath: up,
          configContent,
        };
      }
      throw new Error(
        "'modmux' is not installed globally. Run: deno task install",
      );
    }

    const configContent = generateUnit(modmuxPath, lp);

    if (opts.dryRun) {
      return {
        installed: true,
        binaryPath: modmuxPath as string,
        configPath: up,
        configContent,
      };
    }

    // Once the unit file exists, every command relies on systemd.
    await readServiceState();
    await createDirectory(join(home, ".config", "systemd", "user"));
    await writeFile(up, configContent);

    await runCommand(["systemctl", "--user", "daemon-reload"]);
    await runCommand(["systemctl", "--user", "enable", "--now", SERVICE_NAME]);

    return {
      installed: true,
      binaryPath: modmuxPath as string,
      configPath: up,
      configContent,
    };
  }

  async uninstall(
    opts: ServiceInstallOptions = {},
  ): Promise<ServiceUninstallResult> {
    const home = opts.home ?? this.#home;
    const up = unitPath(home);
    const legacy = legacyUnitPath(home);

    let targetUnit = up;

    if (!(await exists(up))) {
      if (!(await exists(legacy))) return { removed: false };
      targetUnit = legacy;
    }

    if (!(await hasSystemctl())) {
      throw new UnsupportedPlatformError("Linux (non-systemd)");
    }

    if (opts.dryRun) return { removed: true };

    // First, because without the unit file the service is hard to stop.
    await this.stop();
    await runCommand(["systemctl", "--user", "disable", SERVICE_NAME], {
      ignoreFailure: true,
    });

    try {
      await remove(targetUnit);
    } catch {
      // ignore if already gone
    }

    await runCommand(["systemctl", "--user", "daemon-reload"], {
      ignoreFailure: true,
    });

    return { removed: true };
  }

  async start(): Promise<void> {
    await runCommand(["systemctl", "--user", "start", SERVICE_NAME]);
  }

  async stop(): Promise<void> {
    // Waits for the service to end, and kills it if that takes too long.
    const { success, stderr } = await userSystemctl("stop", SERVICE_NAME);
    // It also fails when systemd has not loaded the service.
    if (success || STOPPED_STATES.includes(await readServiceState())) return;
    throw new Error(`Could not stop the Modmux service: ${stderr.trim()}`);
  }
}
