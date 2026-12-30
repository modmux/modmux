import { chmod, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { type AuthToken, MacOSKeychainStore } from "../../gateway/src/token.ts";
import { makeTempDir, useTempHome } from "../support/temp-dir.ts";

const token: AuthToken = {
  accessToken: "made-up",
  expiresAt: 4102444800000,
  createdAt: 1,
};

/** Replaces `security`, so that no test reaches the real Keychain. */
async function installSecurity(script: string): Promise<void> {
  const programs = await makeTempDir();
  const path = join(programs, "security");
  await writeFile(path, `#!/bin/sh\n${script}\n`);
  await chmod(path, 0o755);
  vi.stubEnv("PATH", `${programs}${delimiter}${process.env.PATH}`);
}

beforeEach(async () => void (await useTempHome()));

describe.skipIf(process.platform === "win32")("MacOSKeychainStore", () => {
  test("loads the saved sign-in", async () => {
    await installSecurity(`echo '${JSON.stringify(token)}'`);
    expect(await new MacOSKeychainStore().load()).toEqual(token);
  });

  test("nobody is signed in when the Keychain has no entry", async () => {
    await installSecurity("echo 'could not be found' >&2; exit 44");
    expect(await new MacOSKeychainStore().load()).toBeNull();
  });

  test.each([
    ["locked", 36, "User interaction is not allowed."],
    ["not opened by the person", 128, "User canceled the operation."],
  ])("load throws when the Keychain is %s", async (_, code, reason) => {
    await installSecurity(`echo '${reason}' >&2; exit ${code}`);
    const load = new MacOSKeychainStore().load();
    await expect(load).rejects.toThrow(reason);
    await expect(load).rejects.toThrow("security unlock-keychain");
  });

  test("load gives the exit code when security prints nothing", async () => {
    await installSecurity("exit 36");
    await expect(new MacOSKeychainStore().load()).rejects.toThrow(
      "exited with code 36",
    );
  });

  test("a failed sign-in says how to unlock the Keychain", async () => {
    await installSecurity("echo 'not allowed' >&2; exit 36");
    const save = new MacOSKeychainStore().save(token);
    await expect(save).rejects.toThrow("security unlock-keychain");
    await expect(save).rejects.not.toThrow(token.accessToken);
  });
});
