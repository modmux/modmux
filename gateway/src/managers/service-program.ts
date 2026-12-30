import { pathAcrossUpgrades } from "../mise-install.ts";
import { findFirstBinary } from "../process.ts";

/**
 * Finds the modmux program that a login service should start. Returns null if
 * it is not on PATH.
 */
export async function findServiceProgram(): Promise<string | null> {
  const program = await findFirstBinary(["modmux"]);
  return program && pathAcrossUpgrades(program);
}
