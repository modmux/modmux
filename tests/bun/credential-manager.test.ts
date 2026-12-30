import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "vitest";
import type { DirectCredentialCalls } from "../../gateway/src/windows-credential.ts";
import {
  useDirectCredentialCalls,
  winCredDelete,
  winCredRead,
  winCredWrite,
} from "../../gateway/src/windows-credential.ts";

const isBun = Boolean(process.versions.bun);
const isWindows = process.platform === "win32";

async function open(): Promise<DirectCredentialCalls | null> {
  // Node cannot load this module.
  const bun = await import("../../cli/src/bun/credential-manager.ts");
  return bun.openCredentialManager();
}

test.runIf(isBun && !isWindows)("is unavailable outside Windows", async () => {
  expect(await open()).toBeNull();
});

describe.runIf(isBun && isWindows)("Windows Credential Manager", () => {
  /** The largest password that Windows stores. */
  const MAX_PASSWORD_BYTES = 2560;
  let direct: DirectCredentialCalls;
  let target: string;

  beforeAll(async () => {
    const calls = await open();
    if (!calls) throw new Error("The direct calls are unavailable");
    direct = calls;
  });

  beforeEach(() => {
    target = `modmux-test-${crypto.randomUUID()}`;
  });

  afterEach(() => {
    useDirectCredentialCalls(null);
    direct.delete(target);
  });

  test("stores, replaces and deletes a password", () => {
    expect(direct.read(target)).toBeNull();
    direct.write(target, "copilot", Uint8Array.of(1, 2, 3));
    direct.write(target, "copilot", Uint8Array.of(4, 0, 5));
    expect(direct.read(target)).toEqual(Uint8Array.of(4, 0, 5));
    direct.delete(target);
    expect(direct.read(target)).toBeNull();
    direct.delete(target);
  });

  test("rejects a password over the size limit and keeps the old one", () => {
    const largest = new Uint8Array(MAX_PASSWORD_BYTES).fill(7);
    direct.write(target, "copilot", largest);
    expect(() =>
      direct.write(target, "copilot", new Uint8Array(MAX_PASSWORD_BYTES + 1)),
    ).toThrow(/CredWriteW failed \(code [1-9]/);
    expect(direct.read(target)).toEqual(largest);
  });

  test("shares passwords with PowerShell in both directions", async () => {
    await winCredWrite(target, "copilot", "from PowerShell é😀");
    useDirectCredentialCalls(direct);
    expect(await winCredRead(target)).toBe("from PowerShell é😀");
    await winCredWrite(target, "copilot", "direct é😀");
    useDirectCredentialCalls(null);
    expect(await winCredRead(target)).toBe("direct é😀");
    await winCredDelete(target);
    expect(direct.read(target)).toBeNull();
  }, 60_000);
});
