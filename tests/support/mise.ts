import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeTempDir } from "./temp-dir.ts";

/** The name that mise gives to modmux when it is installed as the docs say. */
export const MISE_NAME = "github:modmux/modmux";

const PROGRAM = process.platform === "win32" ? "modmux.exe" : "modmux";

/** Creates the folder in which mise keeps the versions of one tool. */
export async function makeMiseToolDir({
  name = MISE_NAME,
  backend = MISE_NAME,
  folder = "github-modmux-modmux",
} = {}): Promise<string> {
  const dir = join(await makeTempDir(), "installs", folder);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, ".mise.backend.toml"),
    `short = "${name}"\nfull = "${backend}"\nexplicit_backend = true\n`,
  );
  return dir;
}

/** Adds a version to a folder from `makeMiseToolDir`. Returns its program. */
export async function addMiseVersion(
  toolDir: string,
  version: string,
): Promise<string> {
  await mkdir(join(toolDir, version));
  const program = join(toolDir, version, PROGRAM);
  await writeFile(program, "");
  return program;
}

/** Points a link such as `latest` at `version`. Returns the program's path through it. */
export async function linkMiseVersion(
  toolDir: string,
  link: string,
  version: string,
): Promise<string> {
  await rm(join(toolDir, link), { force: true, recursive: true });
  await symlink(join(toolDir, version), join(toolDir, link), "junction");
  return join(toolDir, link, PROGRAM);
}
