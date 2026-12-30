import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  removeReplacedExecutables,
  replaceExecutable,
} from "../../cli/src/replace-executable.ts";

const platform = vi.hoisted(() => ({ rename: vi.fn() }));
vi.mock("@modmux/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@modmux/platform")>()),
  rename: platform.rename,
}));

const NEW_PROGRAM = new TextEncoder().encode("new");
let dir: string;
let program: string;

/** Windows lets a running program be renamed, but not replaced. */
function renameAsWindowsWould(from: string, to: string): Promise<void> {
  return readFile(to).then(
    () => Promise.reject(new Error("Access is denied")),
    () => rename(from, to),
  );
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "modmux-replace-"));
  program = join(dir, "modmux.exe");
  await writeFile(program, "old");
  platform.rename.mockImplementation(rename);
});

afterEach(() => rm(dir, { recursive: true }));

describe("replaceExecutable", () => {
  test("replaces the program and leaves nothing else behind", async () => {
    await replaceExecutable(program, NEW_PROGRAM);
    expect(await readFile(program, "utf8")).toBe("new");
    expect(await readdir(dir)).toEqual(["modmux.exe"]);
  });

  test.skipIf(process.platform === "win32")("can be run", async () => {
    await replaceExecutable(program, NEW_PROGRAM);
    expect((await stat(program)).mode & 0o777).toBe(0o755);
  });

  test("sets aside a running program that cannot be replaced", async () => {
    platform.rename.mockImplementation(renameAsWindowsWould);
    await replaceExecutable(program, NEW_PROGRAM);
    expect(await readFile(program, "utf8")).toBe("new");

    await removeReplacedExecutables(program);
    expect(await readdir(dir)).toEqual(["modmux.exe"]);
  });

  test("puts the old program back when the new one cannot be moved", async () => {
    platform.rename.mockImplementation((from: string, to: string) =>
      from.endsWith("-tmp")
        ? Promise.reject(new Error("Access is denied"))
        : rename(from, to),
    );
    await expect(replaceExecutable(program, NEW_PROGRAM)).rejects.toThrow(
      "Access is denied",
    );
    expect(await readFile(program, "utf8")).toBe("old");
    expect(await readdir(dir)).toEqual(["modmux.exe"]);
  });

  test("does not move a folder that has the program's name", async () => {
    const folder = join(dir, "modmux");
    await mkdir(folder);
    await expect(replaceExecutable(folder, NEW_PROGRAM)).rejects.toThrow();
    expect((await readdir(dir)).sort()).toEqual(["modmux", "modmux.exe"]);
    expect(await readdir(folder)).toEqual([]);
  });

  test("keeps the old program when the new one cannot be written", async () => {
    const missing = join(dir, "missing", "modmux");
    await expect(replaceExecutable(missing, NEW_PROGRAM)).rejects.toThrow();
    expect(await readFile(program, "utf8")).toBe("old");
  });
});

describe("removeReplacedExecutables", () => {
  test("removes only what upgrades left next to the program", async () => {
    const unrelated = ["modmux.exe", "modmux.exe.bak", "other.upgrade-old1"];
    for (const name of [
      ...unrelated,
      "modmux.exe.upgrade-old12",
      "modmux.exe.upgrade-helper34",
    ]) {
      await writeFile(join(dir, name), "");
    }
    await removeReplacedExecutables(program);
    expect((await readdir(dir)).sort()).toEqual(unrelated.sort());
  });

  test("ignores a folder it cannot read", async () => {
    await removeReplacedExecutables(join(dir, "missing", "modmux.exe"));
  });
});
