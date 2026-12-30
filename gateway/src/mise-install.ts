import { readTextFile } from "@modmux/platform";
import { basename, dirname, join, relative, SEPARATOR } from "@std/path";
import { parse as parseToml } from "@std/toml";

/** A tool as mise installed it, with one folder for each version. */
export interface MiseTool {
  /** What mise calls it in commands. An alias replaces `github:modmux/modmux`. */
  name: string;
  dir: string;
}

interface MiseRecord {
  short?: unknown;
  full?: unknown;
}

const MODMUX_BACKEND = /[:/]modmux\/modmux(\[|$)/i;

/** Returns null if mise did not install `program`, or if it is not modmux. */
export async function findMiseTool(program: string): Promise<MiseTool | null> {
  for (let dir = dirname(program); dir !== dirname(dir); dir = dirname(dir)) {
    const { short, full } = (await readMiseRecord(dir)) ?? {};
    if (typeof short !== "string" || typeof full !== "string") continue;
    return MODMUX_BACKEND.test(full) ? { name: short, dir } : null;
  }
  return null;
}

/**
 * Returns the path that `program`, which belongs to `tool`, has in another
 * version's folder, or in a link to one.
 */
export function programInVersion(
  tool: MiseTool,
  program: string,
  versionDir: string,
): string {
  const [, ...pathInVersion] = relative(tool.dir, program).split(SEPARATOR);
  return join(versionDir, ...pathInVersion);
}

/** Where mise records which tool a folder holds depends on mise's version. */
async function readMiseRecord(toolDir: string): Promise<MiseRecord | null> {
  const ownRecord = await readToml(join(toolDir, ".mise.backend.toml"));
  if (ownRecord) return ownRecord;

  const allTools = await readToml(
    join(dirname(toolDir), ".mise-installs.toml"),
  );
  const listed = allTools?.[basename(toolDir)];
  if (listed) return listed as MiseRecord;

  const lines = await readTextFile(join(toolDir, ".mise.backend")).catch(
    () => null,
  );
  if (lines === null) return null;
  const [short, full] = lines.split(/\r?\n/);
  return { short, full };
}

async function readToml(path: string): Promise<Record<string, unknown> | null> {
  try {
    return parseToml(await readTextFile(path));
  } catch {
    return null;
  }
}
