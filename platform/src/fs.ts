import { constants, ftruncateSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";

const OPEN_WITHOUT_EMPTYING = constants.O_WRONLY | constants.O_CREAT;

export interface WriteFileOptions {
  /** Add to the end of the file instead of replacing its contents. */
  append?: boolean;
  /** Unix permissions, applied even if the file already exists. */
  mode?: number;
}

export interface DirectoryEntry {
  name: string;
  isDirectory: boolean;
}

/** Reads a UTF-8 file. */
export function readTextFile(path: string): Promise<string> {
  return fs.readFile(path, "utf8");
}

/** Writes text as UTF-8, or bytes as they are, creating the file if needed. */
export async function writeFile(
  path: string,
  data: string | Uint8Array,
  options: WriteFileOptions = {},
): Promise<void> {
  const flags = options.append ? "a" : OPEN_WITHOUT_EMPTYING;
  const file = await fs.open(path, flags, options.mode);
  try {
    // open() ignores the mode of an existing file. Restrict it before writing,
    // so that secrets are never readable by other users.
    if (options.mode !== undefined) await file.chmod(options.mode);
    if (options.append) {
      await file.writeFile(data);
    } else {
      // Another modmux process may be reading the file. Replacing the contents
      // synchronously, then trimming, means it is never seen empty.
      writeFileSync(file.fd, data);
      ftruncateSync(file.fd, Buffer.byteLength(data));
    }
  } finally {
    await file.close();
  }
}

/** Creates a directory and any missing parents. Does nothing if it exists. */
export async function createDirectory(path: string): Promise<void> {
  await fs.mkdir(path, { recursive: true });
}

/** Lists a directory. Symbolic links are not reported as directories. */
export async function readDirectory(path: string): Promise<DirectoryEntry[]> {
  const entries = await fs.readdir(path, { withFileTypes: true });
  return entries.map((entry) => ({
    name: entry.name,
    isDirectory: entry.isDirectory(),
  }));
}

/** Deletes a file or symbolic link. Throws if it is missing or a directory. */
export function remove(path: string): Promise<void> {
  return fs.rm(path);
}

/** Moves a file, replacing any file already at `to`. */
export function rename(from: string, to: string): Promise<void> {
  return fs.rename(from, to);
}

/** Copies a file and its permissions, replacing any file already at `to`. */
export function copyFile(from: string, to: string): Promise<void> {
  return fs.copyFile(from, to);
}

/** Whether anything exists at `path`. Also `false` if it cannot be accessed. */
export async function exists(path: string): Promise<boolean> {
  try {
    await fs.stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Whether `path` is a file, or a link to one. `false` if it cannot be accessed. */
export async function isFile(path: string): Promise<boolean> {
  try {
    return (await fs.stat(path)).isFile();
  } catch {
    return false;
  }
}

/** Returns the path to which every link in `path` leads. Throws if it is missing. */
export function realPath(path: string): Promise<string> {
  return fs.realpath(path);
}

/** Whether `error` was thrown because a file or directory does not exist. */
export function isNotFoundError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
