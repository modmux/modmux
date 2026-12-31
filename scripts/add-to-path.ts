// add-to-path.ts — adds a folder to the PATH of the user's future sessions.

import { spawnSync } from "node:child_process";
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import { isNotFoundError } from "@modmux/platform";

/** `"present"` means that PATH already had the folder and did not change. */
export type PathChange = "added" | "present";

const GUARD_BEGIN = "# modmux-path-begin";
const GUARD_END = "# modmux-path-end";

/**
 * Adds `folder` to PATH in ~/.profile, which login shells read. Throws with a
 * reason for the user if it cannot.
 */
export async function addToUnixProfile(folder: string): Promise<PathChange> {
  if (folder.includes(":")) {
    throw new Error("a folder in PATH cannot have a colon in its name");
  }
  const { HOME } = process.env;
  if (!HOME) throw new Error("HOME is not set");
  const profile = join(HOME, ".profile");

  const existing = await readFile(profile, "utf8").catch((error: unknown) => {
    if (isNotFoundError(error)) return "";
    throw error;
  });
  const command = `export PATH="${escapeInDoubleQuotes(folder)}:$PATH"`;
  if (existing.includes(command)) return "present";
  if (existing.includes(GUARD_BEGIN)) {
    throw new Error(
      `${profile} already adds another folder, between "${GUARD_BEGIN}" and "${GUARD_END}"`,
    );
  }

  await appendFile(profile, `\n${GUARD_BEGIN}\n${command}\n${GUARD_END}\n`);
  return "added";
}

function escapeInDoubleQuotes(text: string): string {
  return text.replace(/[\\"$`]/g, "\\$&");
}

/**
 * Prints "added" or "present". On failure, prints the reason and exits with 1.
 *
 * Reads and writes the registry directly, because .NET's own methods for
 * environment variables replace variables such as %USERPROFILE% by their value.
 * The last one, which deletes a variable that never exists, only tells open
 * programs that the environment changed.
 */
const ADD_TO_REGISTRY = `
$ErrorActionPreference = 'Stop'
try {
  $folder = $env:MODMUX_PATH_FOLDER
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($env:MODMUX_PATH_KEY, $true)
  $kind = 'ExpandString'
  if ($key.GetValueNames() -contains 'Path') { $kind = [string]$key.GetValueKind('Path') }
  if ('String', 'ExpandString' -notcontains $kind) { throw "PATH in the registry has the type $kind" }
  $path = [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')

  function Expand($text) {
    if ($kind -eq 'ExpandString') { [Environment]::ExpandEnvironmentVariables($text) } else { $text }
  }
  if ((Expand $folder) -ne $folder) { throw 'Windows would replace the part of its name between % signs' }

  foreach ($entry in [regex]::Matches($path, '(?:"[^"]*"|[^;"])+')) {
    $name = (Expand $entry.Value).Replace('"', '').Trim().TrimEnd('\\')
    if ($name -eq $folder.TrimEnd('\\')) { 'present'; exit 0 }
  }

  if ($folder.Contains(';')) { $folder = '"' + $folder + '"' }
  $separator = if ($path -eq '' -or $path.EndsWith(';')) { '' } else { ';' }
  $key.SetValue('Path', $path + $separator + $folder, $kind)
  $key.Close()
} catch { "$_"; exit 1 }
try { [Environment]::SetEnvironmentVariable('MODMUX_PATH_CHANGED', $null, 'User') } catch {}
'added'
`;

/**
 * Adds `folder` to the user's PATH in the registry, and leaves its other
 * entries and its type as they are. Throws with a reason for the user if it
 * cannot. `registryKey` is under HKEY_CURRENT_USER; tests use one of their own.
 */
export function addToWindowsUserPath(
  folder: string,
  registryKey = "Environment",
): PathChange {
  const { status, stdout, stderr, error } = spawnSync(
    "powershell",
    ["-NoProfile", "-NonInteractive", "-Command", ADD_TO_REGISTRY],
    {
      encoding: "utf8",
      // Variables carry any folder name as it is, without quoting.
      env: {
        ...process.env,
        MODMUX_PATH_FOLDER: folder,
        MODMUX_PATH_KEY: registryKey,
      },
    },
  );
  if (error) throw error;
  const answer = stdout.trim();
  if (status === 0 && (answer === "added" || answer === "present")) {
    return answer;
  }
  throw new Error(
    answer || stderr.trim() || `PowerShell failed (exit ${status})`,
  );
}
