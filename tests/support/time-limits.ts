import { onTestFinished, vi } from "vitest";

/** Makes every `AbortSignal.timeout` short for the rest of the current test. */
export function shortenTimeouts(): void {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const spy = vi
    .spyOn(AbortSignal, "timeout")
    .mockImplementation(() => timeout(100));
  onTestFinished(() => spy.mockRestore());
}
