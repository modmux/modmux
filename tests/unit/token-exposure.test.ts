import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  type AuthToken,
  FileTokenStore,
  MacOSKeychainStore,
  WindowsCredentialManagerStore,
} from "../../gateway/src/token.ts";
import { handleForgetSignIn } from "../../gateway/src/forget-sign-in.ts";
import {
  winCredDelete,
  winCredRead,
  winCredWrite,
} from "../../gateway/src/windows-credential.ts";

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

/** Puts a program on PATH that records how it was called, and prints `output`. */
async function installRecorder(name: string, output = ""): Promise<void> {
  const path = join(dir, name);
  await writeFile(
    path,
    `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/args"\ncat > "${dir}/input"\necho '${output}'\n`,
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
    await installRecorder("pwsh", "STORED");
    await winCredWrite("modmux", "copilot", token.accessToken);
    expect(await recorded("args")).not.toContain("secret");
    const password = Buffer.from(await recorded("input"), "base64");
    expect(password.toString("utf16le")).toBe(`${token.accessToken}\0`);
  });

  test("removes an older token file once Credential Manager has the token", async () => {
    await installRecorder("pwsh", "STORED");
    const file = new FileTokenStore(join(dir, ".modmux"));
    await file.save({ ...token, accessToken: "older" });
    await new WindowsCredentialManagerStore().save(token);
    expect(await file.load()).toBeNull();
  });
});

describe.skipIf(process.platform === "win32")("Credential Manager", () => {
  const stored = `TOKEN=${Buffer.from("saved\0", "utf16le").toString("base64")}`;

  /** Puts a pwsh on PATH that prints `output` and counts how often it runs. */
  async function installPowerShell(output: string, code = 0): Promise<void> {
    for (const name of ["pwsh", "powershell.exe"]) {
      const path = join(dir, name);
      await writeFile(
        path,
        `#!/bin/sh\necho run >> "${dir}/runs"\necho '${output}'\nexit ${code}\n`,
      );
      await chmod(path, 0o755);
    }
  }

  /** Puts a cmdkey on PATH that lists `targets` whatever it is asked to do. */
  async function installCmdkey(...targets: string[]): Promise<void> {
    const list = targets.map((name) => `Target: LegacyGeneric:target=${name}`);
    const path = join(dir, "cmdkey");
    await writeFile(path, `#!/bin/sh\necho '${list.join("\r\n")}'\n`);
    await chmod(path, 0o755);
  }

  async function runs(): Promise<number> {
    return (await readFile(join(dir, "runs"), "utf8")).trim().split("\n")
      .length;
  }

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await installCmdkey("modmux-other");
    await winCredDelete("modmux");
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("starts PowerShell once for reads close together", async () => {
    await installPowerShell(stored);
    const reads = [winCredRead("modmux"), winCredRead("modmux")];
    expect(await Promise.all(reads)).toEqual(["saved", "saved"]);
    expect(await runs()).toBe(1);
  });

  test("notices a change by another process after 30 seconds", async () => {
    await installPowerShell(stored);
    expect(await winCredRead("modmux")).toBe("saved");
    await installPowerShell("NOT_FOUND");
    vi.setSystemTime(Date.now() + 30_000);
    expect(await winCredRead("modmux")).toBeNull();
  });

  test("reads again after the sign-in was forgotten", async () => {
    await installPowerShell(stored);
    expect(await winCredRead("modmux")).toBe("saved");
    await installPowerShell("NOT_FOUND");
    handleForgetSignIn(new Request("http://127.0.0.1", { method: "POST" }));
    expect(await winCredRead("modmux")).toBeNull();
  });

  test("reads again after a write", async () => {
    await installPowerShell("NOT_FOUND");
    expect(await winCredRead("modmux")).toBeNull();
    await installPowerShell("STORED");
    await winCredWrite("modmux", "copilot", "saved");
    await installPowerShell(stored);
    expect(await winCredRead("modmux")).toBe("saved");
  });

  test("throws when PowerShell fails, and tries again after 30 seconds", async () => {
    await installPowerShell("", 1);
    await expect(winCredRead("modmux")).rejects.toThrow("exited with code 1");
    await installPowerShell(stored);
    await expect(winCredRead("modmux")).rejects.toThrow("exited with code 1");
    vi.setSystemTime(Date.now() + 30_000);
    expect(await winCredRead("modmux")).toBe("saved");
  });

  test("reports a write that PowerShell stopped early, without repeating it", async () => {
    await installPowerShell("");
    await expect(winCredWrite("modmux", "copilot", "saved")).rejects.toThrow(
      "stopped early",
    );
    expect(await runs()).toBe(1);
  });

  test("reports a write that printed something but did not finish", async () => {
    await installPowerShell("WARNING: something else");
    await expect(winCredWrite("modmux", "copilot", "saved")).rejects.toThrow(
      "did not store",
    );
  });

  test("reports a read that PowerShell stopped early", async () => {
    await installPowerShell("");
    await expect(winCredRead("modmux")).rejects.toThrow("stopped early");
  });

  describe("token store", () => {
    const encode = (value: AuthToken) =>
      `TOKEN=${Buffer.from(JSON.stringify(value), "utf16le").toString("base64")}`;
    const older = { ...token, accessToken: "older", createdAt: 1 };
    const newer = { ...token, accessToken: "newer", createdAt: 2 };
    const file = () => new FileTokenStore(join(dir, ".modmux"));

    test("prefers a newer token in the file, and moves it", async () => {
      // The same output answers the read and then the write.
      await installPowerShell(`${encode(older)}\nSTORED`);
      await file().save(newer);
      expect(await new WindowsCredentialManagerStore().load()).toEqual(newer);
      expect(await file().load()).toBeNull();
    });

    test("ignores an older token in the file", async () => {
      await installPowerShell(encode(newer));
      await file().save(older);
      expect(await new WindowsCredentialManagerStore().load()).toEqual(newer);
    });

    test("uses the file when PowerShell fails", async () => {
      await installPowerShell("", 1);
      await file().save(older);
      expect(await new WindowsCredentialManagerStore().load()).toEqual(older);
    });

    test("saves to the file when PowerShell stops early", async () => {
      await installPowerShell("");
      await new WindowsCredentialManagerStore().save(newer);
      expect(await file().load()).toEqual(newer);
    });

    test("reports a failed read", async () => {
      await installPowerShell("", 1);
      await expect(new WindowsCredentialManagerStore().load()).rejects.toThrow(
        "exited with code 1",
      );
    });

    test("reports a token it could not delete, and clears the file", async () => {
      await installCmdkey("modmux-other", "modmux-test");
      await file().save(older);
      await expect(new WindowsCredentialManagerStore().clear()).rejects.toThrow(
        "could not delete",
      );
      expect(await file().load()).toBeNull();
    });
  });
});
