import { runProcess } from "@modmux/platform";
import { findFirstBinary } from "../process.ts";
import {
  generateConfig as crossGenerateConfig,
  installService as crossInstallService,
  uninstallService as crossUninstallService,
} from "@cross/service";
import type {
  ServiceInstallOptions,
  ServiceInstallResult,
  ServiceUninstallResult,
} from "../autostart.ts";
import type { ServiceManager } from "./interfaces.ts";
import { waitUntilStopped } from "./wait-until-stopped.ts";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const SERVICE_NAME = "modmux";
/** Windows error ERROR_SERVICE_DOES_NOT_EXIST. */
const SERVICE_NOT_FOUND = 1060;

// ---------------------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------------------

async function isRegistered(): Promise<boolean> {
  try {
    const { code } = await runProcess("sc.exe", ["query", SERVICE_NAME], {
      output: "ignore",
    });
    return code === 0;
  } catch {
    return false;
  }
}

/** A service that is still shutting down reports STOP_PENDING. */
async function isStopped(): Promise<boolean> {
  const { code, stdout } = await runProcess("sc.exe", ["query", SERVICE_NAME]);
  if (code === SERVICE_NOT_FOUND) return true;
  if (code !== 0) throw new Error(`sc.exe query failed (exit ${code})`);
  return stdout.includes("STOPPED");
}

// ---------------------------------------------------------------------------
// WindowsServiceManager
// ---------------------------------------------------------------------------

export class WindowsServiceManager implements ServiceManager {
  async isInstalled(): Promise<boolean> {
    return await isRegistered();
  }

  async isRunning(): Promise<boolean> {
    try {
      const { code, stdout } = await runProcess("sc.exe", [
        "query",
        SERVICE_NAME,
      ]);
      if (code !== 0) return false;
      return stdout.includes("RUNNING");
    } catch {
      return false;
    }
  }

  async install(
    opts: ServiceInstallOptions = {},
  ): Promise<ServiceInstallResult> {
    const modmuxPath = await findFirstBinary(["modmux"]);
    if (!modmuxPath) {
      if (opts.dryRun) {
        const cmd = "modmux";
        let configContent: string;
        try {
          configContent = await crossGenerateConfig({
            system: false,
            name: SERVICE_NAME,
            cmd: `${cmd} --daemon`,
          });
        } catch {
          configContent = `sc create ${SERVICE_NAME} binPath="modmux --daemon"`;
        }
        return {
          installed: true,
          binaryPath: cmd,
          configPath: "Windows SCM registry",
          configContent,
        };
      }
      throw new Error(
        "'modmux' is not installed globally. Run: deno task install",
      );
    }

    const cmd = `${modmuxPath} --daemon`;
    let configContent: string;
    try {
      configContent = await crossGenerateConfig({
        system: false,
        name: SERVICE_NAME,
        cmd,
      });
    } catch {
      configContent = `sc create ${SERVICE_NAME} binPath="${modmuxPath} --daemon"`;
    }
    const configPath = "Windows SCM registry";

    if (opts.dryRun) {
      return {
        installed: true,
        binaryPath: modmuxPath as string,
        configPath,
        configContent,
      };
    }

    await crossInstallService(
      { system: false, name: SERVICE_NAME, cmd },
      false,
    );
    return {
      installed: true,
      binaryPath: modmuxPath as string,
      configPath,
      configContent,
    };
  }

  async uninstall(
    opts: ServiceInstallOptions = {},
  ): Promise<ServiceUninstallResult> {
    if (!(await isRegistered())) return { removed: false };
    if (opts.dryRun) return { removed: true };
    await crossUninstallService({ system: false, name: SERVICE_NAME });
    return { removed: true };
  }

  async start(): Promise<void> {
    const { code } = await runProcess("sc.exe", ["start", SERVICE_NAME], {
      output: "ignore",
    });
    if (code !== 0) {
      throw new Error(`sc.exe start failed (exit ${code})`);
    }
  }

  async stop(): Promise<void> {
    await runProcess("sc.exe", ["stop", SERVICE_NAME], { output: "ignore" });
    // ignoreFailure — already stopped is not an error
    await waitUntilStopped(isStopped);
  }
}
