import { getEnv, remove } from "@modmux/platform";
import { join } from "@std/path";

function miseConfigDir(): string {
  const xdgConfigHome = getEnv("XDG_CONFIG_HOME");
  if (xdgConfigHome) return join(xdgConfigHome, "mise");
  const home = getEnv("HOME") ?? getEnv("USERPROFILE") ?? ".";
  return join(home, ".config", "mise");
}

/**
 * Removes the mise hook that modmux 0.8.0 and earlier wrote, if there is one.
 * mise runs it before the new version is in use, so it can restart the old one.
 */
export async function removeMiseRestartHook(): Promise<void> {
  try {
    await remove(join(miseConfigDir(), "conf.d", "modmux-restart.toml"));
  } catch {
    // Non-fatal: the file rarely exists.
  }
}
