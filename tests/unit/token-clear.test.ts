import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import {
  type AuthToken,
  FileTokenStore,
  MacOSKeychainStore,
  SecretServiceStore,
  WindowsCredentialManagerStore,
} from "../../gateway/src/token.ts";
import { useTempHome } from "../support/temp-dir.ts";

const older: AuthToken = {
  accessToken: "made-up-older",
  expiresAt: 4102444800000,
  createdAt: 1,
};
const newer: AuthToken = {
  ...older,
  accessToken: "made-up-newer",
  createdAt: 2,
};

let home: string;
let tokenFile: string;
let file: FileTokenStore;

beforeEach(async () => {
  home = await useTempHome();
  await mkdir(join(home, ".modmux"));
  // modmux uses this separator on Windows too.
  tokenFile = `${join(home, ".modmux")}/tokens.json`;
  file = new FileTokenStore(join(home, ".modmux"), join(home, ".modmux"));
});

async function makeReadOnly(path: string): Promise<void> {
  await chmod(path, 0o444);
  onTestFinished(() => chmod(path, 0o600));
}

/** Puts a program on PATH that runs `script`, in shell code. */
async function installProgram(name: string, script: string): Promise<void> {
  const path = join(home, name);
  await writeFile(path, `#!/bin/sh\n${script}\n`);
  await chmod(path, 0o755);
  vi.stubEnv("PATH", `${home}${delimiter}${process.env.PATH}`);
}

/** Puts a `secret-tool` on PATH that runs `script`, behind GNOME Keyring. */
async function installSecretTool(script: string): Promise<void> {
  await installProgram("busctl", "echo Comm=gnome-keyring-d");
  await installProgram("secret-tool", script);
}

async function messageOf(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => null,
    (reason: Error) => reason,
  );
  return error?.message ?? "";
}

describe("clearing the token file", () => {
  test("reports a file it cannot change, without the token", async () => {
    await file.save(older);
    await makeReadOnly(tokenFile);
    const message = await messageOf(file.clear());
    expect(message).toContain(tokenFile);
    expect(message).not.toContain(older.accessToken);
    expect(await file.load()).toEqual(older);
  });

  test("does nothing without a file", async () => {
    await file.clear();
    await expect(readFile(tokenFile)).rejects.toThrow("ENOENT");
  });

  test("keeps other entries", async () => {
    await writeFile(tokenFile, JSON.stringify({ copilot: older, other: 1 }));
    await file.clear();
    expect(JSON.parse(await readFile(tokenFile, "utf8"))).toEqual({ other: 1 });
  });

  test("does not write to a file without a token", async () => {
    await writeFile(tokenFile, "{}");
    await makeReadOnly(tokenFile);
    await file.clear();
  });

  test.each(['{"copilot":{"accessToken":"made-up-older', "null", '["a"]'])(
    "empties a file that is not a list of tokens: %s",
    async (contents) => {
      await writeFile(tokenFile, contents);
      await file.clear();
      expect(await readFile(tokenFile, "utf8")).toBe("{}");
    },
  );
});

describe.skipIf(process.platform === "win32")("clearing a system store", () => {
  test("accepts a macOS Keychain without the token", async () => {
    await installProgram("security", "exit 44");
    await new MacOSKeychainStore().clear();
  });

  test("reports a token the macOS Keychain did not delete", async () => {
    await installProgram("security", "echo 'keychain locked' >&2; exit 36");
    await expect(new MacOSKeychainStore().clear()).rejects.toThrow(
      "keychain locked",
    );
  });

  test("reports a missing security program", async () => {
    vi.stubEnv("PATH", home);
    await expect(new MacOSKeychainStore().clear()).rejects.toThrow("security");
  });

  test("reports a token that Secret Service still returns, and clears the file", async () => {
    await installSecretTool(
      `[ "$1" = clear ] && exit 1; printf '[/1]\\nsecret = %s\\n' '${JSON.stringify(newer)}'`,
    );
    await file.save(older);
    await expect(new SecretServiceStore(file).clear()).rejects.toThrow(
      "Secret Service",
    );
    expect(await file.load()).toBeNull();
  });

  test("accepts a Secret Service without the token", async () => {
    // It ends with this code when there is nothing to delete.
    await installSecretTool('[ "$1" = search ] || exit 1');
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    await new SecretServiceStore(file).clear();
    expect(warn).not.toHaveBeenCalled();
  });

  test("warns when it cannot reach Secret Service, and clears the file", async () => {
    await installSecretTool('echo "no D-Bus" >&2; exit 1');
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    await file.save(older);
    await new SecretServiceStore(file).clear();
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("no D-Bus"),
    );
    expect(await file.load()).toBeNull();
  });

  test("reports both when Credential Manager and the file keep it", async () => {
    await installProgram(
      "cmdkey",
      "echo 'Target: LegacyGeneric:target=modmux-test'",
    );
    vi.stubEnv("MODMUX_CREDENTIAL_TARGET", "modmux-test");
    await file.save(older);
    await makeReadOnly(tokenFile);
    const message = await messageOf(
      new WindowsCredentialManagerStore().clear(),
    );
    expect(message).toContain("cmdkey");
    expect(message).toContain(tokenFile);
  });
});

describe.skipIf(process.platform === "win32")(
  "a sign-in that cannot remove the older token file",
  () => {
    beforeEach(async () => {
      await file.save(older);
      await makeReadOnly(tokenFile);
    });

    test("is saved in Secret Service and used", async () => {
      await installSecretTool(
        `case "$1" in store) cat > "${home}/saved";; search) echo "[/1]"; echo "secret = $(cat "${home}/saved")";; esac`,
      );
      const store = new SecretServiceStore(file);
      await store.save(newer);
      expect(await store.load()).toEqual(newer);
    });

    test("is saved in Credential Manager and used", async () => {
      const password = Buffer.from(JSON.stringify(newer), "utf16le");
      await installProgram(
        "pwsh",
        `echo STORED; echo TOKEN=${password.toString("base64")}`,
      );
      vi.stubEnv("MODMUX_CREDENTIAL_TARGET", "modmux-test");
      const store = new WindowsCredentialManagerStore();
      await store.save(newer);
      expect(await store.load()).toEqual(newer);
    });
  },
);
