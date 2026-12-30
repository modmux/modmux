import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { exists, runProcess } from "@modmux/platform";
import { removeMiseRestartHook } from "../../cli/src/mise-hook.ts";
import { hideSavedSignIn } from "../support/copilot.ts";
import { makeTempDir, useTempHome } from "../support/temp-dir.ts";

const HOME_VARIABLES = ["HOME", "USERPROFILE", "MODMUX_CONFIG_DIR"] as const;

function homeEnv(): (string | undefined)[] {
  return HOME_VARIABLES.map((name) => process.env[name]);
}

describe("makeTempDir", () => {
  let dir: string;
  let existedInAfterEach: boolean;

  afterEach(async () => {
    existedInAfterEach = await exists(dir);
  });

  test("creates a new directory each time", async () => {
    dir = await makeTempDir();
    await writeFile(join(dir, "file"), "");
    expect(await makeTempDir()).not.toBe(dir);
  });

  test("deletes it after the test's afterEach hooks", async () => {
    expect(existedInAfterEach).toBe(true);
    expect(await exists(dir)).toBe(false);
  });
});

describe("useTempHome", () => {
  const original = homeEnv();
  let home: string;

  // The failure is expected: cleanup must not depend on the test passing.
  test.fails("replaces every variable that locates modmux's files", async () => {
    vi.stubEnv("MODMUX_CONFIG_DIR", "/somewhere/else");
    home = await useTempHome();
    if (homeEnv().join() === [home, home, undefined].join()) {
      throw new Error("the test failed after changing the environment");
    }
  });

  test("covers the variables that can point outside the home directory", async () => {
    vi.stubEnv("XDG_CONFIG_HOME", "/real/config");
    const temporaryHome = await useTempHome();
    await mkdir(join(temporaryHome, ".config/mise/conf.d"), {
      recursive: true,
    });
    const hook = join(temporaryHome, ".config/mise/conf.d/modmux-restart.toml");
    await writeFile(hook, "");
    await removeMiseRestartHook();
    expect(await exists(hook)).toBe(false);
  });

  test("restores the environment and deletes the directory after a failure", async () => {
    expect(homeEnv()).toStrictEqual(original);
    expect(await exists(home)).toBe(false);
  });
});

describe("hideSavedSignIn", () => {
  test.each([
    "gh",
    "security",
    "secret-tool",
    "busctl",
    "pwsh",
    "powershell.exe",
    "cmdkey",
  ])("makes %s impossible to run", async (program) => {
    hideSavedSignIn();
    await expect(runProcess(program, ["--version"])).rejects.toThrow();
  });
});
