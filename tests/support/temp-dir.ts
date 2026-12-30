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

/** Variables that can point modmux at files outside the home directory. */
const DIRECTORY_OVERRIDES = [
  "MODMUX_CONFIG_DIR",
  "MISE_DATA_DIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
];

/**
 * Makes modmux, and any program the current test starts, use a new, empty home
 * directory. Returns its path.
 *
 * Only files are isolated. On Linux and Windows the system credential store is
 * still the real one, so do not sign in or out in a test that relies on this.
 * `hideSavedSignIn` keeps modmux from reading it.
 */
export async function useTempHome(): Promise<string> {
  const home = await makeTempDir();
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("APPDATA", join(home, "AppData", "Roaming"));
  vi.stubEnv("LOCALAPPDATA", join(home, "AppData", "Local"));
  for (const name of DIRECTORY_OVERRIDES) vi.stubEnv(name, undefined);
  return home;
}
