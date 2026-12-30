import {
  isFile,
  pid,
  readDirectory,
  remove,
  rename,
  writeFile,
} from "@modmux/platform";
import { basename, dirname, join } from "@std/path";

const NEW_SUFFIX = ".upgrade-tmp";
const OLD_SUFFIX = ".upgrade-old";
/** Versions up to 0.8.0 upgraded from a copy they could not delete on Windows. */
const OLDER_HELPER_SUFFIX = ".upgrade-helper";

/**
 * Replaces the program at `path`, which may be running. If this throws, the
 * program is unchanged. On Windows it can leave the old program next to the new
 * one, for `removeReplacedExecutables` to delete later.
 */
export async function replaceExecutable(
  path: string,
  contents: Uint8Array,
): Promise<void> {
  const newPath = `${path}${NEW_SUFFIX}`;
  try {
    await writeFile(newPath, contents, { mode: 0o755 });
    await moveOverRunningProgram(newPath, path);
  } catch (error) {
    await remove(newPath).catch(() => {});
    throw error;
  }
}

async function moveOverRunningProgram(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
    return;
  } catch (error) {
    if (!(await isFile(to))) throw error;
    // Windows does not replace a running program, but does let it be renamed.
  }

  const oldPath = `${to}${OLD_SUFFIX}${pid}`;
  await rename(to, oldPath);
  try {
    await rename(from, to);
  } catch (error) {
    await rename(oldPath, to);
    throw error;
  }
}

/**
 * Deletes old programs that upgrades left next to the program at `path`. Skips
 * any that are still running.
 */
export async function removeReplacedExecutables(path: string): Promise<void> {
  const dir = dirname(path);
  const leftoverPrefixes = [OLD_SUFFIX, OLDER_HELPER_SUFFIX].map(
    (suffix) => `${basename(path)}${suffix}`,
  );
  const entries = await readDirectory(dir).catch(() => []);
  for (const { name } of entries) {
    if (leftoverPrefixes.some((prefix) => name.startsWith(prefix))) {
      await remove(join(dir, name)).catch(() => {});
    }
  }
}
