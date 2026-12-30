import { getServiceLogPath } from "../../gateway/src/log.ts";
import { getServiceManager } from "../../gateway/src/managers/mod.ts";
import {
  findRunningService,
  type ServiceStart,
  waitForService,
} from "../../gateway/src/wait-for-service.ts";

/** Starts the login service and says where it runs. Throws if it does not. */
export async function startService(): Promise<void> {
  const service = getServiceManager();
  const port = await findRunningService(service);
  if (port !== null) {
    console.log(`Modmux is already running on http://localhost:${port}`);
    return;
  }
  const startedAt = Date.now();
  await service.start();
  await confirmServiceStarted(startedAt);
}

/** Says where the service runs once it answers. Throws if it does not. */
export async function confirmServiceStarted(startedAt: number): Promise<void> {
  const start = await waitForService(getServiceManager(), startedAt);
  if (start.state !== "running") {
    throw new Error(describeFailedStart(start, await getServiceLogPath()));
  }
  console.log(`Modmux is running on http://localhost:${start.port}`);
}

/** Says so if the login service is waiting to try again. */
export async function reportRetryingService(): Promise<void> {
  const process = await getServiceManager()
    .readProcess()
    .catch(() => null);
  if (process?.state === "retrying") {
    console.error(
      "Modmux is not running yet. Its login service keeps trying to start it.",
    );
  }
}

function describeFailedStart(
  start: Exclude<ServiceStart, { state: "running" }>,
  log: string,
): string {
  if (start.state === "silent") {
    return (
      `Modmux has not answered on port ${start.port} yet. It may still be starting.\n` +
      `Check it with 'modmux status', or see ${log}. If that does not help, run 'modmux restart'.`
    );
  }
  const isRetrying = start.state === "retrying";
  const problem = isRetrying
    ? "Modmux is not running yet"
    : "Modmux did not start";
  const reason = start.error
    ? `${problem}. Its log says: ${start.error}`
    : `${problem}. For the reason, see ${log}. If that says nothing, the program may have been moved or deleted: run 'modmux install-service' to set up the login service again.`;
  return isRetrying
    ? `${reason}\nIts login service keeps trying to start it.`
    : reason;
}
