import {
  getDaemonPid,
  getDaemonPort,
  startDaemon,
  stopDaemon,
} from "../daemon.ts";
import type { StartResult } from "../daemon.ts";
import type { DaemonManager } from "./interfaces.ts";

export class ModmuxDaemonManager implements DaemonManager {
  async isRunning(): Promise<boolean> {
    return (await getDaemonPid()) !== null;
  }

  getPid(): Promise<number | null> {
    return getDaemonPid();
  }

  getPort(): Promise<number | null> {
    return getDaemonPort();
  }

  start(): Promise<StartResult> {
    return startDaemon();
  }

  stop(): Promise<boolean> {
    return stopDaemon();
  }
}
