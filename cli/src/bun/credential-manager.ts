// Calls Windows Credential Manager directly, without starting a program.
// https://learn.microsoft.com/windows/win32/api/wincred/

import { dlopen, ptr, toArrayBuffer } from "bun:ffi";
import type { DirectCredentialCalls } from "../../../gateway/src/windows-credential.ts";

const CRED_TYPE_GENERIC = 1;
const CRED_PERSIST_LOCAL_MACHINE = 2;
const ERROR_NOT_FOUND = 1168;
const NO_FLAGS = 0;

/** Where each field starts in CREDENTIALW, on 64-bit Windows. */
const CREDENTIAL = {
  type: 4,
  targetName: 8,
  blobSize: 32,
  blob: 40,
  persist: 48,
  userName: 72,
  byteLength: 80,
} as const;

function loadCredentialFunctions() {
  const advapi32 = dlopen("advapi32.dll", {
    CredReadW: { args: ["ptr", "u32", "u32", "ptr"], returns: "i32" },
    CredWriteW: { args: ["ptr", "u32"], returns: "i32" },
    CredDeleteW: { args: ["ptr", "u32", "u32"], returns: "i32" },
    CredFree: { args: ["ptr"], returns: "void" },
  });
  const kernel32 = dlopen("kernel32.dll", {
    GetLastError: { args: [], returns: "u32" },
  });
  return { ...advapi32.symbols, ...kernel32.symbols };
}

function toWideString(text: string): Uint16Array {
  const terminated = `${text}\0`;
  return Uint16Array.from({ length: terminated.length }, (_, index) =>
    terminated.charCodeAt(index),
  );
}

/** Returns null if this computer does not allow the direct calls. */
export function openCredentialManager(): DirectCredentialCalls | null {
  let windows: ReturnType<typeof loadCredentialFunctions>;
  try {
    windows = loadCredentialFunctions();
  } catch {
    return null;
  }

  return {
    read(target) {
      const found = new BigUint64Array(1);
      const succeeded = windows.CredReadW(
        toWideString(target),
        CRED_TYPE_GENERIC,
        NO_FLAGS,
        found,
      );
      // Read first: anything else could replace the error code.
      const errorCode = windows.GetLastError();
      if (!succeeded) {
        if (errorCode === ERROR_NOT_FOUND) return null;
        throw new Error(`CredReadW failed (code ${errorCode})`);
      }

      const credential = Number(found[0]);
      try {
        const fields = new DataView(
          toArrayBuffer(credential, 0, CREDENTIAL.byteLength),
        );
        const size = fields.getUint32(CREDENTIAL.blobSize, true);
        if (size === 0) return new Uint8Array();
        const blob = Number(fields.getBigUint64(CREDENTIAL.blob, true));
        return new Uint8Array(toArrayBuffer(blob, 0, size)).slice();
      } finally {
        windows.CredFree(credential);
      }
    },

    write(target, username, password) {
      const targetName = toWideString(target);
      const userName = toWideString(username);
      const fields = new DataView(new ArrayBuffer(CREDENTIAL.byteLength));
      const setPointer = (offset: number, pointer: number) =>
        fields.setBigUint64(offset, BigInt(pointer), true);

      fields.setUint32(CREDENTIAL.type, CRED_TYPE_GENERIC, true);
      fields.setUint32(CREDENTIAL.blobSize, password.byteLength, true);
      fields.setUint32(CREDENTIAL.persist, CRED_PERSIST_LOCAL_MACHINE, true);
      // `ptr` keeps memory alive until this function returns, so call it here.
      setPointer(CREDENTIAL.targetName, ptr(targetName));
      setPointer(CREDENTIAL.userName, ptr(userName));
      setPointer(CREDENTIAL.blob, ptr(password));

      const succeeded = windows.CredWriteW(fields, NO_FLAGS);
      const errorCode = windows.GetLastError();
      if (!succeeded) throw new Error(`CredWriteW failed (code ${errorCode})`);
    },

    delete(target) {
      const succeeded = windows.CredDeleteW(
        toWideString(target),
        CRED_TYPE_GENERIC,
        NO_FLAGS,
      );
      const errorCode = windows.GetLastError();
      if (!succeeded && errorCode !== ERROR_NOT_FOUND) {
        throw new Error(`CredDeleteW failed (code ${errorCode})`);
      }
    },
  };
}
