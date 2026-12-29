import { describe, expect, test, vi } from "vitest";
import { waitUntilStopped } from "../../gateway/src/managers/wait-until-stopped.ts";

describe("waitUntilStopped", () => {
  test("keeps checking until the service has stopped", async () => {
    const isStopped = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    await waitUntilStopped(isStopped);
    expect(isStopped).toHaveBeenCalledTimes(2);
  });

  test("throws when the service does not stop in time", async () => {
    await expect(
      waitUntilStopped(() => Promise.resolve(false), 200),
    ).rejects.toThrow("did not stop within 0.2 seconds");
  });
});
