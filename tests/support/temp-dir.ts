import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, vi } from "vitest";

/** Creates an empty directory that is deleted when the current test ends. */
export async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "modmux-test-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Makes modmux, and any program the current test starts, use a new, empty home
 * directory. Returns its path. The saved GitHub sign-in is not available there.
 */
export async function useTempHome(): Promise<string> {
  const home = await makeTempDir();
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("MODMUX_CONFIG_DIR", undefined);
  return home;
}
