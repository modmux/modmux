import { mkdir, rm, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { findServiceProgram } from "../../gateway/src/managers/service-program.ts";
import { findMiseTool } from "../../gateway/src/mise-install.ts";
import {
  addMiseVersion,
  linkMiseVersion,
  makeMiseToolDir,
  MISE_NAME,
} from "../support/mise.ts";
import { makeTempDir } from "../support/temp-dir.ts";

describe("findMiseTool", () => {
  test.each([
    ["the documented install", MISE_NAME, MISE_NAME, "github-modmux-modmux"],
    ["an alias", "mm", MISE_NAME, "mm"],
    ["the older ubi backend", "ubi:modmux/modmux", "ubi:modmux/modmux", "u"],
    [
      "other capital letters",
      "github:Modmux/modmux",
      "github:Modmux/modmux",
      "g",
    ],
    ["an install with options", MISE_NAME, `${MISE_NAME}[bin=modmux]`, "g"],
  ])("recognizes %s", async (_, name, backend, folder) => {
    const dir = await makeMiseToolDir({ name, backend, folder });
    const program = await addMiseVersion(dir, "0.9.0");
    expect(await findMiseTool(program)).toEqual({ name, dir });
  });

  test("recognizes a program that was started through a link", async () => {
    const dir = await makeMiseToolDir();
    await addMiseVersion(dir, "0.9.0");
    const program = await linkMiseVersion(dir, "latest", "0.9.0");
    expect(await findMiseTool(program)).toEqual({ name: MISE_NAME, dir });
  });

  test("reads the list that mise 2026.3 keeps for all tools", async () => {
    const dir = await makeMiseToolDir();
    await rm(join(dir, ".mise.backend.toml"));
    await writeFile(
      join(dirname(dir), ".mise-installs.toml"),
      `[node]\nshort = "node"\nfull = "core:node"\n\n[github-modmux-modmux]\nshort = "${MISE_NAME}"\nfull = "${MISE_NAME}"\n`,
    );
    const program = await addMiseVersion(dir, "0.9.0");
    expect(await findMiseTool(program)).toEqual({ name: MISE_NAME, dir });
  });

  test("reads the file that mise 2025.10 writes", async () => {
    const dir = await makeMiseToolDir();
    await rm(join(dir, ".mise.backend.toml"));
    await writeFile(join(dir, ".mise.backend"), `${MISE_NAME}\n${MISE_NAME}\n`);
    const program = await addMiseVersion(dir, "0.9.0");
    expect(await findMiseTool(program)).toEqual({ name: MISE_NAME, dir });
  });

  test.each([
    ["core:node", "node"],
    ["github:someone/modmux", "modmux"],
    ["github:modmux/modmux-extras", "github-modmux-modmux-extras"],
  ])("does not take the folder of %s for modmux", async (backend, folder) => {
    const dir = await makeMiseToolDir({ name: folder, backend, folder });
    const program = await addMiseVersion(dir, "26.0.0");
    expect(await findMiseTool(program)).toBeNull();
  });

  test("returns null for a program that mise did not install", async () => {
    const dir = await makeTempDir();
    expect(await findMiseTool(join(dir, "bin", "modmux"))).toBeNull();
  });

  test("returns null when mise's file is damaged", async () => {
    const dir = await makeMiseToolDir();
    await writeFile(join(dir, ".mise.backend.toml"), "short = ");
    const program = await addMiseVersion(dir, "0.9.0");
    expect(await findMiseTool(program)).toBeNull();
  });
});

describe("findServiceProgram", () => {
  function putOnPath(program: string): void {
    vi.stubEnv("PATH", `${dirname(program)}${delimiter}${process.env.PATH}`);
  }

  test("follows the version that mise's global config selects", async () => {
    const dir = await makeMiseToolDir();
    putOnPath(await addMiseVersion(dir, "0.8.0"));
    await addMiseVersion(dir, "0.9.0");
    await linkMiseVersion(dir, "latest", "0.9.0");
    const global = await linkMiseVersion(dir, "global", "0.8.0");
    expect(await findServiceProgram()).toBe(global);
  });

  test("does not follow the newest version when another one is selected", async () => {
    const dir = await makeMiseToolDir();
    const selected = await addMiseVersion(dir, "0.8.0");
    putOnPath(selected);
    await addMiseVersion(dir, "0.9.0");
    await linkMiseVersion(dir, "latest", "0.9.0");
    expect(await findServiceProgram()).toBe(selected);
  });

  test("follows the newest version when mise makes no global link", async () => {
    const dir = await makeMiseToolDir();
    putOnPath(await addMiseVersion(dir, "0.9.0"));
    const latest = await linkMiseVersion(dir, "latest", "0.9.0");
    expect(await findServiceProgram()).toBe(latest);
  });

  test("keeps the version's own path when mise made no links", async () => {
    const dir = await makeMiseToolDir();
    const program = await addMiseVersion(dir, "0.9.0");
    putOnPath(program);
    expect(await findServiceProgram()).toBe(program);
  });

  test("does not change the path of a program that mise did not install", async () => {
    const dir = await makeTempDir();
    await mkdir(join(dir, "latest"));
    const name = process.platform === "win32" ? "modmux.exe" : "modmux";
    await writeFile(join(dir, name), "");
    putOnPath(join(dir, name));
    expect(await findServiceProgram()).toBe(join(dir, name));
  });
});
