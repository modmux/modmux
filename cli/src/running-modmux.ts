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
