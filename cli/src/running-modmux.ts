import { runProcess } from "@modmux/platform";
import {
  getDaemonManager,
  getServiceManager,
} from "../../gateway/src/managers/mod.ts";

/** Whether modmux runs in the background, by itself or as a login service. */
export async function isModmuxRunning(): Promise<boolean> {
  return (
    (await getDaemonManager().isRunning()) ||
    (await getServiceManager().isRunning())
  );
}

/**
 * Has the program at `path` stop the running modmux and start its own version.
 * Returns whether that worked.
 */
export async function restartWith(path: string): Promise<boolean> {
  try {
    const { success } = await runProcess(path, ["restart"], {
      output: "terminal",
    });
    return success;
  } catch {
    return false;
  }
}

/** What to tell the user after `restartWith` returned false. */
export async function describeFailedRestart(): Promise<string> {
  const outcome = (await isModmuxRunning())
    ? "Could not restart modmux. The old version is still running."
    : "Could not restart modmux.";
  return `${outcome} Run 'modmux restart' to use the new version.`;
}
