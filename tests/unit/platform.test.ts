import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmod,
  mkdir,
  mkdtemp,
  rm,
  stat,
  symlink,
  writeFile as writeFixture,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  copyFile,
  createDirectory,
  exists,
  getEnv,
  isFile,
  isNotFoundError,
  onSignal,
  pid,
  processExists,
  readDirectory,
  readTextFile,
  remove,
  rename,
  requireTrustedCertificates,
  sendSignal,
  writeFile,
} from "@modmux/platform";
import { toSourceArgs } from "../../platform/src/process.ts";
import { toArchitecture, toOperatingSystem } from "../../platform/src/os.ts";

const onWindows = process.platform === "win32";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "modmux-platform-"));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true });
});

async function permissions(path: string): Promise<number> {
  return (await stat(path)).mode & 0o777;
}

describe("operating system and architecture", () => {
  test.each([
    ["darwin", "darwin"],
    ["linux", "linux"],
    ["win32", "windows"],
    ["freebsd", "freebsd"],
  ] as const)("reports %s as %s", (nodeName, expected) => {
    expect(toOperatingSystem(nodeName)).toBe(expected);
  });

  test.each([
    ["x64", "x86_64"],
    ["arm64", "aarch64"],
    ["riscv64", "riscv64"],
  ] as const)("reports %s as %s", (nodeName, expected) => {
    expect(toArchitecture(nodeName)).toBe(expected);
  });
});

describe("sourceArgs", () => {
  test.each([
    ["/opt/bin/deno", ["run", "--allow-all", "/src/main.ts"]],
    ["/opt/bin/node", ["/src/main.ts"]],
    ["/opt/bin/BUN.EXE", ["/src/main.ts"]],
    ["/opt/bin/modmux", []],
    ["/opt/bin/modmux-darwin-arm64", []],
  ])("for %s is %j", (executable, expected) => {
    expect(toSourceArgs(executable, "/src/main.ts")).toEqual(expected);
  });
});

test("requireTrustedCertificates overrides an environment that skips the check", () => {
  vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
  requireTrustedCertificates();
  expect(getEnv("NODE_TLS_REJECT_UNAUTHORIZED")).toBeUndefined();
});

describe("getEnv", () => {
  test("distinguishes an empty variable from a missing one", () => {
    vi.stubEnv("MODMUX_PLATFORM_TEST", "");
    expect(getEnv("MODMUX_PLATFORM_TEST")).toBe("");
    vi.stubEnv("MODMUX_PLATFORM_TEST", undefined);
    expect(getEnv("MODMUX_PLATFORM_TEST")).toBeUndefined();
  });
});

describe("writeFile", () => {
  test("replaces longer contents", async () => {
    const path = join(dir, "file");
    await writeFile(path, "a longer first version");
    await writeFile(path, "short é");
    expect(await readTextFile(path)).toBe("short é");
  });

  test("appends, creating the file first if needed", async () => {
    const path = join(dir, "log");
    await writeFile(path, "one\n", { append: true });
    await writeFile(path, "two\n", { append: true });
    expect(await readTextFile(path)).toBe("one\ntwo\n");
  });

  test("writes bytes unchanged", async () => {
    const path = join(dir, "binary");
    await writeFile(path, new Uint8Array([0x68, 0x69]));
    expect(await readTextFile(path)).toBe("hi");
  });

  test.skipIf(onWindows)("creates a file with the given mode", async () => {
    const path = join(dir, "tokens.json");
    await writeFile(path, "secret", { mode: 0o600 });
    expect(await permissions(path)).toBe(0o600);
  });

  test.skipIf(onWindows)("restricts a file that already exists", async () => {
    const path = join(dir, "tokens.json");
    await writeFixture(path, "old");
    await chmod(path, 0o644);
    await writeFile(path, "secret", { mode: 0o600 });
    expect(await permissions(path)).toBe(0o600);
  });

  test.skipIf(onWindows)(
    "keeps permissions when no mode is given",
    async () => {
      const path = join(dir, "config.json");
      await writeFixture(path, "old");
      await chmod(path, 0o640);
      await writeFile(path, "new");
      expect(await permissions(path)).toBe(0o640);
    },
  );
});

describe("files and directories", () => {
  test("creates nested directories and accepts existing ones", async () => {
    const path = join(dir, "a", "b");
    await createDirectory(path);
    await createDirectory(path);
    expect(await exists(path)).toBe(true);
    expect(await isFile(path)).toBe(false);
  });

  test("reports files and missing paths", async () => {
    const path = join(dir, "file");
    expect(await exists(path)).toBe(false);
    expect(await isFile(path)).toBe(false);
    await writeFixture(path, "");
    expect(await exists(path)).toBe(true);
    expect(await isFile(path)).toBe(true);
  });

  test("lists entries and marks directories", async () => {
    await mkdir(join(dir, "extension-1.2.3"));
    await writeFixture(join(dir, "file"), "");
    const entries = await readDirectory(dir);
    expect(entries.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: "extension-1.2.3", isDirectory: true },
      { name: "file", isDirectory: false },
    ]);
  });

  test.skipIf(onWindows)("removes a link but not its target", async () => {
    const target = join(dir, "target");
    const link = join(dir, "link");
    await writeFixture(target, "");
    await symlink(target, link);
    await remove(link);
    expect(await exists(link)).toBe(false);
    expect(await exists(target)).toBe(true);
  });

  test("renames over an existing file", async () => {
    const from = join(dir, "from");
    const to = join(dir, "to");
    await writeFixture(from, "new");
    await writeFixture(to, "old");
    await rename(from, to);
    expect(await readTextFile(to)).toBe("new");
    expect(await exists(from)).toBe(false);
  });

  test.skipIf(onWindows)("copies permissions with the contents", async () => {
    const from = join(dir, "from");
    const to = join(dir, "to");
    await writeFixture(from, "new");
    await chmod(from, 0o755);
    await writeFixture(to, "old");
    await copyFile(from, to);
    expect(await readTextFile(to)).toBe("new");
    expect(await permissions(to)).toBe(0o755);
  });
});

describe("isNotFoundError", () => {
  test.each([
    ["reading", () => readTextFile(join(dir, "missing"))],
    ["removing", () => remove(join(dir, "missing"))],
    ["listing", () => readDirectory(join(dir, "missing"))],
  ])("recognizes %s a missing path", async (_action, attempt) => {
    const error = await attempt().catch((caught: unknown) => caught);
    expect(isNotFoundError(error)).toBe(true);
  });

  test("rejects other errors", async () => {
    const error = await readTextFile(dir).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(isNotFoundError(error)).toBe(false);
    expect(isNotFoundError(new Error("ENOENT"))).toBe(false);
    expect(isNotFoundError(undefined)).toBe(false);
  });
});

test.skipIf(onWindows)(
  "a handled signal does not end the process",
  async () => {
    const received = new Promise<void>((resolve) =>
      onSignal("SIGTERM", resolve),
    );
    sendSignal(pid, "SIGTERM");
    await received;
  },
);

test("finds processes this user may signal", async () => {
  const program = spawn(process.execPath, ["-e", ""]);
  expect(processExists(pid)).toBe(true);
  await once(program, "exit");
  expect(processExists(program.pid!)).toBe(false);
});
