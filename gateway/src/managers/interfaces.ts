import type {
  ServiceInstallOptions,
  ServiceInstallResult,
  ServiceUninstallResult,
} from "../autostart.ts";
import type { StartResult } from "../daemon.ts";

export interface ServiceManager {
  isInstalled(): Promise<boolean>;
  /** Also returns false if the system cannot tell whether it runs. */
  isRunning(): Promise<boolean>;
  /**
   * Like `isRunning`, but throws with the reason if a service is installed and
   * the system cannot tell whether it runs.
   */
  checkRunning(): Promise<boolean>;
  install(opts?: ServiceInstallOptions): Promise<ServiceInstallResult>;
  uninstall(opts?: ServiceInstallOptions): Promise<ServiceUninstallResult>;
  start(): Promise<void>;
  /** Resolves once the service has stopped. Throws if it does not stop. */
  stop(): Promise<void>;
}

export interface DaemonManager {
  isRunning(): Promise<boolean>;
  getPid(): Promise<number | null>;
  /** The port the running daemon was started on, or null if unknown. */
  getPort(): Promise<number | null>;
  start(): Promise<StartResult>;
  stop(): Promise<boolean>;
}
