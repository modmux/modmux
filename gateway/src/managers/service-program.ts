import { isFile, realPath } from "@modmux/platform";
import { join } from "@std/path";
import { findMiseTool, programInVersion } from "../mise-install.ts";
import { findFirstBinary } from "../process.ts";

export const NOT_ON_PATH_MESSAGE =
  "modmux is not on your PATH, so the login service cannot find it. Check that " +
  "the program's file is named modmux (modmux.exe on Windows) and that its " +
  "folder is in PATH, then run 'modmux install-service' again.";

/**
 * Finds the modmux program that a login service should start. Returns null if
 * it is not on PATH.
 */
export async function findServiceProgram(): Promise<string | null> {
  const program = await findFirstBinary(["modmux"]);
  return program && pathAcrossMiseUpgrades(program);
}

/** mise deletes a version's folder some time after an upgrade, but moves its links. */
async function pathAcrossMiseUpgrades(program: string): Promise<string> {
  const tool = await findMiseTool(program);
  if (!tool) return program;
  const through = (link: string) =>
    programInVersion(tool, program, join(tool.dir, link));

  // Leads to the version in use outside any project. Older mise does not make it.
  const global = through("global");
  if (await isFile(global)) return global;

  // Leads to the newest version, even if the user selected another one.
  const latest = through("latest");
  return (await leadToSameFile(latest, program)) ? latest : program;
}

async function leadToSameFile(a: string, b: string): Promise<boolean> {
  try {
    return (await realPath(a)) === (await realPath(b));
  } catch {
    return false;
  }
}
