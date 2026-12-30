const POLL_INTERVAL_MS = 100;

/** Waits until `isStopped` returns true. Returns false if that takes too long. */
export async function stopsWithin(
  timeoutMs: number,
  isStopped: () => Promise<boolean>,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!(await isStopped())) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  return true;
}

/** Waits until the service has stopped. Throws if that takes too long. */
export async function waitUntilStopped(
  isStopped: () => Promise<boolean>,
  timeoutMs = 30_000,
): Promise<void> {
  if (!(await stopsWithin(timeoutMs, isStopped))) {
    throw new Error(
      `The Modmux service did not stop within ${timeoutMs / 1000} seconds.`,
    );
  }
}
