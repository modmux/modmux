// Windows Credential Manager access through PowerShell, which calls advapi32.dll
// from inline C#. `cmdkey` cannot return a stored password, and the PowerShell
// cmdlets for credentials do not work without an interactive session.

import { runProcess } from "@modmux/platform";

/** Each read starts PowerShell, which can take seconds. */
const READ_CACHE_MS = 30_000;

/** Windows error for a credential that does not exist. */
const ERROR_NOT_FOUND = 1168;

/** What the read script prints when there is no such credential. */
const NOT_FOUND = "NOT_FOUND";

/** UTF-16 bytes with a terminating null character, as earlier versions stored. */
function toWide(s: string): Uint8Array<ArrayBuffer> {
  const ab = new ArrayBuffer((s.length + 1) * 2);
  const view = new Uint16Array(ab);
  for (let i = 0; i < s.length; i++) view[i] = s.charCodeAt(i);
  view[s.length] = 0;
  return new Uint8Array(ab);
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

/** The script reads the password from stdin, as Base64 of its UTF-16 bytes. */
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
}`.trim();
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

function buildDeleteScript(target: string): string {
  return `
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class CredMan {
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CredDeleteW(string targetName, int type, int flags);
    public static int Delete(string targetName) {
        return CredDeleteW(targetName, 1, 0) ? 0 : Marshal.GetLastWin32Error();
    }
}
"@
$Code = [CredMan]::Delete('${q(target)}')
if ($Code -ne 0 -and $Code -ne ${ERROR_NOT_FOUND}) { throw "CredDeleteW failed (code $Code)" }`.trim();
}

async function psInvoke(
  script: string,
  { capture = false, input }: { capture?: boolean; input?: string } = {},
): Promise<string> {
  const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script];
  let lastErr: Error = new Error("PowerShell unavailable");
  for (const exe of ["pwsh", "powershell.exe"]) {
    try {
      const out = await runProcess(exe, args, {
        input,
        output: capture ? "capture" : "ignore",
      });
      if (out.success) {
        return out.stdout;
      }
      lastErr = new Error(
        out.stderr.trim() || `${exe} exited with code ${out.code}`,
      );
    } catch (e) {
      lastErr = e instanceof Error ? e : new Error(String(e));
    }
  }
  throw lastErr;
}

async function readPassword(target: string): Promise<string | null> {
  const out = await psInvoke(buildReadScript(target), { capture: true });
  for (const line of out.split(/\r?\n/)) {
    if (line.trim() === NOT_FOUND) return null;
    if (!line.startsWith("TOKEN=")) continue;
    const bytes = Uint8Array.from(
      atob(line.slice("TOKEN=".length).trim()),
      (char) => char.charCodeAt(0),
    );
    const password = new TextDecoder("utf-16le").decode(bytes);
    return password.replace(/\0$/, "") || null;
  }
  throw new Error("PowerShell did not return a credential");
}

let lastRead: {
  target: string;
  password: Promise<string | null>;
  expiresAt: number;
} | null = null;

/** Stores a password in Credential Manager, replacing any earlier one. */
export async function winCredWrite(
  target: string,
  username: string,
  password: string,
): Promise<void> {
  try {
    // Other programs can read a command's arguments, so send the password as input.
    await psInvoke(buildWriteScript(target, username), {
      input: btoa(String.fromCharCode(...toWide(password))),
    });
  } finally {
    lastRead = null;
  }
}

/**
 * Returns the stored password, or null if there is none. Throws if Credential
 * Manager cannot be read. Another process's change can take up to 30 seconds to
 * show.
 */
export function winCredRead(target: string): Promise<string | null> {
  if (lastRead?.target === target && Date.now() < lastRead.expiresAt) {
    return lastRead.password;
  }
  const read = {
    target,
    password: readPassword(target),
    expiresAt: Date.now() + READ_CACHE_MS,
  };
  lastRead = read;
  read.password.catch(() => {
    if (lastRead === read) lastRead = null;
  });
  return read.password;
}

/** Deletes a password if it exists. Throws if it could not be deleted. */
export async function winCredDelete(target: string): Promise<void> {
  try {
    await psInvoke(buildDeleteScript(target));
  } finally {
    lastRead = null;
  }
}
