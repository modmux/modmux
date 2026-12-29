import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  type AuthToken,
  FileTokenStore,
  MacOSKeychainStore,
  SecretServiceStore,
  WindowsCredentialManagerStore,
} from "../../gateway/src/token.ts";
import { winCredWrite } from "../../gateway/src/windows-credential.ts";

const token: AuthToken = {
  accessToken: `secret-é"'$x`,
  expiresAt: 4102444800000,
  createdAt: 0,
};

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "modmux-token-"));
  vi.stubEnv("HOME", dir);
  vi.stubEnv("PATH", `${dir}${delimiter}${process.env.PATH}`);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true });
});

/** Puts a program on PATH that records how it was called. */
async function installRecorder(name: string): Promise<void> {
  const path = join(dir, name);
  await writeFile(
    path,
    `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/args"\ncat > "${dir}/input"\n`,
  );
  await chmod(path, 0o755);
}

function recorded(file: "args" | "input"): Promise<string> {
  return readFile(join(dir, file), "utf8");
}

describe.skipIf(process.platform === "win32")("saving a token", () => {
  test("sends it to the macOS Keychain as input, not arguments", async () => {
    await installRecorder("security");
    await new MacOSKeychainStore().save(token);
    expect(await recorded("args")).toBe("-i\n");
    const hexValue = (await recorded("input")).trim().split(" ").at(-1) ?? "";
    expect(JSON.parse(Buffer.from(hexValue, "hex").toString())).toEqual(token);
  });

  test("refuses a token too long for the macOS Keychain command", async () => {
    await installRecorder("security");
    const save = new MacOSKeychainStore().save({
      ...token,
      accessToken: "x".repeat(2_000),
    });
    await expect(save).rejects.toThrow("too long");
    await expect(recorded("input")).rejects.toThrow("ENOENT");
  });

  test("sends it to PowerShell as input, not arguments", async () => {
    await installRecorder("pwsh");
    await winCredWrite("modmux", "copilot", token.accessToken);
    expect(await recorded("args")).not.toContain("secret");
    const password = Buffer.from(await recorded("input"), "base64");
    expect(password.toString("utf16le")).toBe(`${token.accessToken}\0`);
  });

  test.each([
    [
      "Secret Service",
      "secret-tool",
      (file: FileTokenStore) => new SecretServiceStore(file),
    ],
    ["Credential Manager", "pwsh", () => new WindowsCredentialManagerStore()],
  ] as const)(
    "removes an older token file once %s has the token",
    async (_name, program, createStore) => {
      await installRecorder(program);
      const file = new FileTokenStore(join(dir, ".modmux"));
      await file.save({ ...token, accessToken: "older" });
      await createStore(file).save(token);
      expect(await file.load()).toBeNull();
    },
  );
});
