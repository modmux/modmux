import { getEnv, isFile, os } from "@modmux/platform";

/**
 * Search for a binary by name. Checks PATH entries and common tool-specific
 * install locations (local bin, go bin).
 * Returns the absolute path if found, otherwise null.
 */
export async function findBinary(name: string): Promise<string | null> {
  const isWindows = os === "windows";
  const separator = isWindows ? ";" : ":";
  const pathEnv = getEnv("PATH") ?? "";
  const dirs = pathEnv.split(separator).filter(Boolean);

  // Extra locations not always on PATH
  const home = getEnv("HOME") ?? getEnv("USERPROFILE") ?? "";
  if (home) {
    dirs.push(`${home}/.local/bin`, `${home}/go/bin`);
  }
  if (isWindows) {
    // Add Windows-specific paths if needed
  }

  const exts = isWindows ? [".exe", ".cmd", ".bat", ""] : [""];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = `${dir}${isWindows ? "\\" : "/"}${name}${ext}`;
      if (await isFile(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Search for the first available binary in priority order.
 */
export async function findFirstBinary(
  names: readonly string[],
): Promise<string | null> {
  for (const name of names) {
    const found = await findBinary(name);
    if (found) return found;
  }
  return null;
}
