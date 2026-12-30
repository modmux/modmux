import { os } from "@modmux/platform";
import { UnsupportedPlatformError } from "../autostart.ts";
import type {
  ServiceInstallOptions,
  ServiceInstallResult,
  ServiceUninstallResult,
} from "../autostart.ts";
import type {
  DaemonManager,
  ServiceManager,
  ServiceProcess,
} from "./interfaces.ts";
import { ModmuxDaemonManager } from "./daemon.ts";
import { MacOSServiceManager } from "./macos.ts";
import { LinuxServiceManager } from "./linux.ts";
import { WindowsServiceManager } from "./windows.ts";

// ---------------------------------------------------------------------------
// Fallback for unsupported platforms
// ---------------------------------------------------------------------------

class UnsupportedServiceManager implements ServiceManager {
  isInstalled(): Promise<boolean> {
    return Promise.resolve(false);
  }
  isRunning(): Promise<boolean> {
    return Promise.resolve(false);
  }
  checkRunning(): Promise<boolean> {
    return Promise.resolve(false);
  }
  readProcess(): Promise<ServiceProcess> {
    return Promise.resolve({ state: "stopped" });
  }
  install(_opts?: ServiceInstallOptions): Promise<ServiceInstallResult> {
    return Promise.reject(new UnsupportedPlatformError(os));
  }
  uninstall(_opts?: ServiceInstallOptions): Promise<ServiceUninstallResult> {
    return Promise.resolve({ removed: false });
  }
  start(): Promise<void> {
    return Promise.reject(new UnsupportedPlatformError(os));
  }
  stop(): Promise<void> {
    return Promise.resolve();
  }
}

// ---------------------------------------------------------------------------
// Factory functions
// ---------------------------------------------------------------------------

/**
 * Returns the ServiceManager for the current platform.
 * Accepts an optional `home` override, primarily for testing with
 * temporary home directories.
 */
export function getServiceManager(opts?: { home?: string }): ServiceManager {
  if (os === "darwin") return new MacOSServiceManager(opts?.home);
  if (os === "linux") return new LinuxServiceManager(opts?.home);
  if (os === "windows") return new WindowsServiceManager(opts?.home);
  return new UnsupportedServiceManager();
}

/**
 * Returns the DaemonManager for Modmux's PID-based background daemon.
 */
export function getDaemonManager(): DaemonManager {
  return new ModmuxDaemonManager();
}
