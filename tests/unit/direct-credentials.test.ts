import { afterEach, beforeEach, expect, test } from "vitest";
import {
  type AuthToken,
  FileTokenStore,
  WindowsCredentialManagerStore,
} from "../../gateway/src/token.ts";
import {
  type DirectCredentialCalls,
  useDirectCredentialCalls,
} from "../../gateway/src/windows-credential.ts";
import { hideSavedSignIn } from "../support/copilot.ts";
import { useTempHome } from "../support/temp-dir.ts";

const token: AuthToken = {
  accessToken: "made-up-é😀",
  expiresAt: 4102444800000,
  createdAt: 1,
};

let stored: Map<string, Uint8Array>;
let calls: DirectCredentialCalls;
let file: FileTokenStore;

beforeEach(async () => {
  file = new FileTokenStore(`${await useTempHome()}/.modmux`);
  // Any attempt to start PowerShell or cmdkey fails.
  hideSavedSignIn();
  stored = new Map();
  calls = {
    read: (target) => stored.get(target) ?? null,
    write: (target, _username, password) => void stored.set(target, password),
    delete: (target) => void stored.delete(target),
  };
  useDirectCredentialCalls(calls);
});

afterEach(() => useDirectCredentialCalls(null));

test("saves, loads and deletes a token without starting a program", async () => {
  const store = new WindowsCredentialManagerStore();
  expect(await store.load()).toBeNull();
  await store.save(token);
  expect(await store.load()).toEqual(token);
  expect(await file.load()).toBeNull();
  await store.clear();
  expect(await store.load()).toBeNull();
});

test("stores the same bytes as PowerShell: UTF-16 and a null character", async () => {
  await new WindowsCredentialManagerStore().save(token);
  const [password] = stored.values();
  expect(Buffer.from(password).toString("utf16le")).toBe(
    `${JSON.stringify(token)}\0`,
  );
});

test("never uses the target of a real sign-in while testing", async () => {
  await new WindowsCredentialManagerStore().save(token);
  expect([...stored.keys()]).toEqual(["modmux-test"]);
});

test("saves to the file when the credential is lost without an error", async () => {
  calls.write = () => {};
  await new WindowsCredentialManagerStore().save(token);
  expect(await file.load()).toEqual(token);
});

test("reports a failed read instead of a missing token", async () => {
  calls.read = () => {
    throw new Error("CredReadW failed (code 5)");
  };
  await expect(new WindowsCredentialManagerStore().load()).rejects.toThrow(
    "code 5",
  );
});

test("reports a failed delete", async () => {
  calls.delete = () => {
    throw new Error("CredDeleteW failed (code 5)");
  };
  await expect(new WindowsCredentialManagerStore().clear()).rejects.toThrow(
    "code 5",
  );
});
