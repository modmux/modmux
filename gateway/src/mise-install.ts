import { isFile, readTextFile } from "@modmux/platform";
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

const MODMUX_BACKEND = /[:/]modmux\/modmux(\[|$)/;

/** Links that mise points at another version when it upgrades, best one first. */
const VERSION_LINKS = [
  "global", // The version in use outside any project. Older mise has no such link.
  "latest",
];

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
 * Returns a path to `program` that leads to the new version after mise upgrades
 * modmux. Returns `program` itself if mise did not install it.
 */
export async function pathAcrossUpgrades(program: string): Promise<string> {
  const tool = await findMiseTool(program);
  if (!tool) return program;
  const [, ...pathInVersion] = relative(tool.dir, program).split(SEPARATOR);
  for (const link of VERSION_LINKS) {
    const linked = join(tool.dir, link, ...pathInVersion);
    if (await isFile(linked)) return linked;
  }
  return program;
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
