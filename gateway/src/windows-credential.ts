// Windows Credential Manager access. The Bun build calls advapi32.dll directly.
// Otherwise reads and writes use PowerShell, which calls it from inline C#:
// `cmdkey` cannot return a stored password, and takes a new one only as an
// argument, which other programs can read. The PowerShell cmdlets for credentials
// do not work without an interactive session.

import { runProcess } from "@modmux/platform";

/** Credential Manager calls that do not start a program. Each throws if it fails. */
export interface DirectCredentialCalls {
  /** Returns the stored bytes, or null if there is no such credential. */
  read(target: string): Uint8Array | null;
  write(target: string, username: string, password: Uint8Array): void;
  /** Does nothing if there is no such credential. */
  delete(target: string): void;
}

let directCalls: DirectCredentialCalls | null = null;

/** Uses `calls` from now on, or PowerShell and `cmdkey` if it is null. */
export function useDirectCredentialCalls(
  calls: DirectCredentialCalls | null,
): void {
  directCalls = calls;
}

/** Each read starts PowerShell, which can take seconds. */
const READ_CACHE_MS = 30_000;

/** Antivirus software can leave PowerShell hanging. */
const POWERSHELL_TIMEOUT_MS = 60_000;

/** Windows error for a credential that does not exist. */
const ERROR_NOT_FOUND = 1168;

/** What the read script prints when there is no such credential. */
const NOT_FOUND = "NOT_FOUND";

/** What the write script prints when Windows has stored the password. */
const STORED = "STORED";

/** UTF-16 bytes with a terminating null character, as earlier versions stored. */
function toWide(s: string): Uint8Array<ArrayBuffer> {
  const ab = new ArrayBuffer((s.length + 1) * 2);
  const view = new Uint16Array(ab);
  for (let i = 0; i < s.length; i++) view[i] = s.charCodeAt(i);
  view[s.length] = 0;
  return new Uint8Array(ab);
}

function fromWide(bytes: Uint8Array): string | null {
  return new TextDecoder("utf-16le").decode(bytes).replace(/\0$/, "") || null;
}

function q(s: string): string {
  return s.replace(/'/g, "''");
}

// Inline C# struct shared by read/write scripts
const CS_CREDENTIAL_STRUCT = `
[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
public struct CREDENTIAL {
    public int Flags;
    public int Type;
    public string TargetName;
    public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int CredentialBlobSize;
    public IntPtr CredentialBlob;
    public int Persist;
    public int AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
}`.trim();

/**
 * The script reads the password from stdin, as Base64 of its UTF-16 bytes, and
 * prints `STORED`.
 */
function buildWriteScript(target: string, username: string): string {
  return `
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class CredMan {
    ${CS_CREDENTIAL_STRUCT}
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool CredWriteW(ref CREDENTIAL credential, int flags);
}
"@
$Cred = New-Object CredMan+CREDENTIAL
$Cred.Type = 1
$Cred.TargetName = '${q(target)}'
$Cred.UserName = '${q(username)}'
$Cred.Persist = 2
$Bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())
$Cred.CredentialBlobSize = $Bytes.Length
$Cred.CredentialBlob = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($Bytes.Length)
try {
    [System.Runtime.InteropServices.Marshal]::Copy($Bytes, 0, $Cred.CredentialBlob, $Bytes.Length)
    if (-not [CredMan]::CredWriteW([ref]$Cred, 0)) { throw 'CredWriteW failed' }
} finally {
    [System.Runtime.InteropServices.Marshal]::FreeHGlobal($Cred.CredentialBlob)
}
Write-Host '${STORED}'`.trim();
}

/**
 * The script prints the password as `TOKEN=` and Base64 of its UTF-16 bytes, or
 * `NOT_FOUND`.
 */
function buildReadScript(target: string): string {
  return `
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class CredMan {
    ${CS_CREDENTIAL_STRUCT}
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CredReadW(string targetName, int type, int flags, out IntPtr credential);
    [DllImport("advapi32.dll")]
    public static extern void CredFree(IntPtr credential);
    public static int Read(string targetName, out IntPtr credential) {
        return CredReadW(targetName, 1, 0, out credential) ? 0 : Marshal.GetLastWin32Error();
    }
}
"@
$Ptr = [IntPtr]::Zero
$Code = [CredMan]::Read('${q(target)}', [ref]$Ptr)
if ($Code -eq ${ERROR_NOT_FOUND}) { Write-Host '${NOT_FOUND}'; exit 0 }
if ($Code -ne 0) { throw "CredReadW failed (code $Code)" }
try {
    $Cred = [System.Runtime.InteropServices.Marshal]::PtrToStructure($Ptr, [type][CredMan+CREDENTIAL])
    $Bytes = New-Object byte[] $Cred.CredentialBlobSize
    [System.Runtime.InteropServices.Marshal]::Copy($Cred.CredentialBlob, $Bytes, 0, $Cred.CredentialBlobSize)
    Write-Host ('TOKEN=' + [Convert]::ToBase64String($Bytes))
} finally {
    [CredMan]::CredFree($Ptr)
}`.trim();
}

/** Runs a script and returns what it prints, which must not be empty. */
async function psInvoke(script: string, input?: string): Promise<string> {
  const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script];
  let stdout: string | null = null;
  let lastErr: Error = new Error("PowerShell unavailable");
  for (const exe of ["pwsh", "powershell.exe"]) {
    try {
      const out = await runProcess(exe, args, {
        input,
        timeoutMs: POWERSHELL_TIMEOUT_MS,
      });
      if (out.success) {
        stdout = out.stdout;
        break;
      }
      lastErr = new Error(
        out.stderr.trim() || `${exe} exited with code ${out.code}`,
      );
    } catch (e) {
      lastErr = e instanceof Error ? e : new Error(String(e));
    }
  }
  if (stdout === null) throw lastErr;
  // Microsoft Defender can end PowerShell with a successful exit code. Running
  // the script again would only repeat what it blocked.
  if (!stdout.trim()) {
    throw new Error(
      "PowerShell stopped early. Security software may have blocked it.",
    );
  }
  return stdout;
}

async function readPassword(target: string): Promise<string | null> {
  const out = await psInvoke(buildReadScript(target));
  for (const line of out.split(/\r?\n/)) {
    if (line.trim() === NOT_FOUND) return null;
    if (!line.startsWith("TOKEN=")) continue;
    const bytes = Uint8Array.from(
      atob(line.slice("TOKEN=".length).trim()),
      (char) => char.charCodeAt(0),
    );
    return fromWide(bytes);
  }
  throw new Error("PowerShell did not return a credential");
}

let lastRead: {
  target: string;
  password: Promise<string | null>;
  expiresAt: number;
} | null = null;

/**
 * Stores a password in Credential Manager, replacing any earlier one. Throws if
 * it was not stored.
 */
export async function winCredWrite(
  target: string,
  username: string,
  password: string,
): Promise<void> {
  if (directCalls) {
    directCalls.write(target, username, toWide(password));
    if ((await winCredRead(target)) !== password) {
      throw new Error("The credential was not stored");
    }
    return;
  }
  try {
    // Other programs can read a command's arguments, so send the password as input.
    const out = await psInvoke(
      buildWriteScript(target, username),
      btoa(String.fromCharCode(...toWide(password))),
    );
    if (!out.split(/\r?\n/).some((line) => line.trim() === STORED)) {
      throw new Error("PowerShell did not store the credential");
    }
  } finally {
    lastRead = null;
  }
}

/**
 * Returns the stored password, or null if there is none. Throws if Credential
 * Manager cannot be read. Without direct calls, another process's change can take
 * up to 30 seconds to show.
 */
export async function winCredRead(target: string): Promise<string | null> {
  if (directCalls) {
    const password = directCalls.read(target);
    return password && fromWide(password);
  }
  return await readWithPowerShell(target);
}

function readWithPowerShell(target: string): Promise<string | null> {
  if (lastRead?.target === target && Date.now() < lastRead.expiresAt) {
    return lastRead.password;
  }
  // This also keeps a failure, which is as slow to repeat.
  const password = readPassword(target);
  lastRead = { target, password, expiresAt: Date.now() + READ_CACHE_MS };
  return password;
}

/** Makes the next {@link winCredRead} notice another process's change at once. */
export function forgetCredentialRead(): void {
  lastRead = null;
}

/** Deletes a password if it exists. Throws if it could not be deleted. */
export async function winCredDelete(target: string): Promise<void> {
  if (directCalls) return directCalls.delete(target);
  try {
    // Unlike PowerShell, cmdkey is quick and works where inline C# is blocked.
    await runProcess("cmdkey", [`/delete:${target}`]);
    // It fails in the same way for a missing credential, so check the list.
    const { success, stdout } = await runProcess("cmdkey", ["/list"]);
    const isStored = stdout
      .split(/\r?\n/)
      .some((line) => line.trimEnd().endsWith(`target=${target}`));
    if (!success || isStored) throw new Error("cmdkey could not delete it");
  } finally {
    lastRead = null;
  }
}
