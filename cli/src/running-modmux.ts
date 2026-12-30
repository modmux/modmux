import { runProcess } from "@modmux/platform";
import {
  getDaemonManager,
  getServiceManager,
} from "../../gateway/src/managers/mod.ts";

/** `reason` says why it is unknown, and can span several lines. */
export type RunningState =
  | { state: "running" | "stopped" }
  | { state: "unknown"; reason: string };

/** Whether modmux runs in the background, by itself or as a login service. */
export async function checkModmux(): Promise<RunningState> {
  if (await getDaemonManager().isRunning()) return { state: "running" };
  try {
    const running = await getServiceManager().checkRunning();
    return { state: running ? "running" : "stopped" };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { state: "unknown", reason };
  }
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
  // What runs can also be the new version, if it has not answered yet.
  const problem =
    (await checkModmux()).state === "stopped"
      ? "Could not restart modmux."
      : "Could not confirm that modmux restarted, so the old version may still be running.";
  return `${problem} Run 'modmux restart' to use the new version.`;
}

/** What to tell the user when `checkModmux` could not tell whether to restart. */
export function describeSkippedRestart(reason: string): string {
  return (
    `Modmux was not restarted, so the old version may still be running.\n${reason}\n` +
    "To use the new version, run 'modmux restart'."
  );
}
