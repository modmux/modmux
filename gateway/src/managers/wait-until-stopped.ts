const POLL_INTERVAL_MS = 100;

/** Waits until `isStopped` returns true. Throws if that takes too long. */
export async function waitUntilStopped(
  isStopped: () => Promise<boolean>,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await isStopped())) {
    if (Date.now() >= deadline) {
      throw new Error(
        `The Modmux service did not stop within ${timeoutMs / 1000} seconds.`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}
