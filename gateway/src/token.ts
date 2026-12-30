import {
  createDirectory,
  getEnv,
  isNotFoundError,
  os,
  readTextFile,
  runProcess,
  writeFile,
} from "@modmux/platform";
import {
  winCredDelete,
  winCredRead,
  winCredWrite,
} from "./windows-credential.ts";
import { log } from "./log.ts";

export interface AuthToken {
  accessToken: string;
  expiresAt: number;
  refreshToken?: string;
  createdAt: number;
}

export interface TokenStore {
  save(token: AuthToken): Promise<void>;
  load(): Promise<AuthToken | null>;
  /** Deletes the token, if there is one. Throws if it is known to remain. */
  clear(): Promise<void>;
  isValid(token: AuthToken | null): boolean;
}

// ---------------------------------------------------------------------------
// Factory -- selects the most secure store available for the current platform
// ---------------------------------------------------------------------------

/**
 * Returns the most secure TokenStore available on the current platform:
 * - macOS  : macOS Keychain via `security` CLI
 * - Windows: Windows Credential Manager, falling back to a file when it cannot
 *            store the token
 * - Linux  : Secret Service via `secret-tool`, falling back to a
 *            permission-locked (0600) file when the daemon is unavailable
 */
export function createTokenStore(): TokenStore {
  if (os === "darwin") {
    return new MacOSKeychainStore();
  }
  if (os === "windows") {
    return new WindowsCredentialManagerStore();
  }
  // Linux / other -- try Secret Service; fall back to locked file
  return new SecretServiceStore(
    new FileTokenStore(getDataDir(), getLegacyDataDir()),
  );
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function homeDir(): string {
  return getEnv("HOME") || getEnv("USERPROFILE") || ".";
}

function getDataDir(): string {
  return `${homeDir()}/.modmux`;
}

function getLegacyDataDir(): string {
  return `${homeDir()}/.modmux`;
}

const KEYCHAIN_SERVICE = "modmux";
const LEGACY_KEYCHAIN_SERVICE = "modmux";
const KEYCHAIN_ACCOUNT = "copilot";

function parseToken(raw: string): AuthToken | null {
  try {
    return JSON.parse(raw.trim()) as AuthToken;
  } catch {
    return null;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Waits for every deletion, then throws one error for all that failed. */
async function finishAll(deletions: Promise<void>[]): Promise<void> {
  const failures = (await Promise.allSettled(deletions)).filter(
    (result) => result.status === "rejected",
  );
  if (failures.length > 0) {
    throw new Error(failures.map(({ reason }) => messageOf(reason)).join(" "));
  }
}

/** For after a sign-in, which has worked even if an older token stays in the file. */
async function clearOlderToken(file: FileTokenStore): Promise<void> {
  try {
    await file.clear();
  } catch (error) {
    await log("warn", `An older sign-in is still saved. ${messageOf(error)}`);
  }
}

// ---------------------------------------------------------------------------
// macOS Keychain  (security CLI -- ships with every macOS install)
// ---------------------------------------------------------------------------

function toHex(text: string): string {
  return Array.from(new TextEncoder().encode(text), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** `security -i` splits longer lines, which would run part of the token as a command. */
const MAX_SECURITY_COMMAND_LENGTH = 4000;

/** How `security` exits when the Keychain has no such entry. */
const SECURITY_NOT_FOUND = 44;

export class MacOSKeychainStore implements TokenStore {
  async save(token: AuthToken): Promise<void> {
    const hexValue = toHex(JSON.stringify(token));
    // -U updates an existing entry; creates a new one if absent
    const command = `add-generic-password -s ${KEYCHAIN_SERVICE} -a ${KEYCHAIN_ACCOUNT} -U -X ${hexValue}\n`;
    if (command.length > MAX_SECURITY_COMMAND_LENGTH) {
      throw new Error("Keychain save failed: the token is too long");
    }

    // Other programs can read a command's arguments, so send the token as input.
    const { success, stderr } = await runProcess("security", ["-i"], {
      input: command,
    });

    if (!success) {
      const msg = stderr.trim();
      throw new Error(`Keychain save failed: ${msg}`);
    }
  }

  async load(): Promise<AuthToken | null> {
    const canonical = await this.loadForService(KEYCHAIN_SERVICE);
    if (canonical) return canonical;
    return this.loadForService(LEGACY_KEYCHAIN_SERVICE);
  }

  async clear(): Promise<void> {
    for (const service of [KEYCHAIN_SERVICE, LEGACY_KEYCHAIN_SERVICE]) {
      const { success, code, stderr } = await runProcess("security", [
        "delete-generic-password",
        "-s",
        service,
        "-a",
        KEYCHAIN_ACCOUNT,
      ]);
      if (!success && code !== SECURITY_NOT_FOUND) {
        throw new Error(
          `The Keychain kept it (${stderr.trim() || `security exited with code ${code}`}). Unlock the Keychain, or delete "${service}" in Keychain Access, then try again.`,
        );
      }
    }
  }

  isValid(token: AuthToken | null): boolean {
    return !!token && token.expiresAt > Date.now();
  }

  private async loadForService(service: string): Promise<AuthToken | null> {
    const { success, stdout } = await runProcess("security", [
      "find-generic-password",
      "-s",
      service,
      "-a",
      KEYCHAIN_ACCOUNT,
      "-w",
    ]);

    if (!success) return null;
    return parseToken(stdout);
  }
}

// ---------------------------------------------------------------------------
// Windows  (Credential Manager, file fallback)
// ---------------------------------------------------------------------------

/** Tests set another name to keep away from the user's saved sign-in. */
function credentialTarget(): string {
  return getEnv("MODMUX_CREDENTIAL_TARGET") || "modmux";
}

/** Token files written by early versions have no creation time. */
function isNewer(token: AuthToken, other: AuthToken): boolean {
  return (token.createdAt ?? 0) > (other.createdAt ?? 0);
}

export class WindowsCredentialManagerStore implements TokenStore {
  private readonly fallback = new FileTokenStore(
    getDataDir(),
    getLegacyDataDir(),
  );

  async save(token: AuthToken): Promise<void> {
    try {
      await winCredWrite(
        credentialTarget(),
        KEYCHAIN_ACCOUNT,
        JSON.stringify(token),
      );
    } catch {
      return this.fallback.save(token);
    }
    await clearOlderToken(this.fallback);
  }

  /** Throws if Credential Manager cannot be read and there is no token file. */
  async load(): Promise<AuthToken | null> {
    let stored: AuthToken | null = null;
    try {
      stored = parseToken((await winCredRead(credentialTarget())) ?? "");
    } catch (error) {
      const fileToken = await this.fallback.load();
      if (fileToken) return fileToken;
      throw error;
    }

    // The file is newer if the last sign-in could not reach Credential Manager.
    const fileToken = await this.fallback.load();
    if (!fileToken || (stored && !isNewer(fileToken, stored))) return stored;
    try {
      await winCredWrite(
        credentialTarget(),
        KEYCHAIN_ACCOUNT,
        JSON.stringify(fileToken),
      );
      await clearOlderToken(this.fallback);
    } catch {
      // Migration failed; return file token as-is
    }
    return fileToken;
  }

  async clear(): Promise<void> {
    await finishAll([
      winCredDelete(credentialTarget()).catch((error) => {
        throw new Error(
          `Credential Manager kept it (${messageOf(error)}). Delete "${credentialTarget()}" in Credential Manager, then try again.`,
        );
      }),
      this.fallback.clear(),
    ]);
  }

  isValid(token: AuthToken | null): boolean {
    return !!token && token.expiresAt > Date.now();
  }
}

// ---------------------------------------------------------------------------
// Linux Secret Service  (secret-tool -- part of libsecret)
// ---------------------------------------------------------------------------

/**
 * Uses `secret-tool` (GNOME/libsecret) when available.
 * Transparently delegates to a FileTokenStore fallback if the daemon is
 * absent or the command fails.
 */
export class SecretServiceStore implements TokenStore {
  private fallback: FileTokenStore;

  constructor(fallback: FileTokenStore) {
    this.fallback = fallback;
  }

  async save(token: AuthToken): Promise<void> {
    if (!(await this.isAvailable())) {
      return this.fallback.save(token);
    }

    const value = JSON.stringify(token);
    const { success } = await runProcess(
      "secret-tool",
      [
        "store",
        "--label=Modmux Copilot Token",
        "service",
        KEYCHAIN_SERVICE,
        "account",
        KEYCHAIN_ACCOUNT,
      ],
      { input: value, output: "ignore" },
    );
    if (!success) {
      return this.fallback.save(token);
    }
    await clearOlderToken(this.fallback);
  }

  async load(): Promise<AuthToken | null> {
    if (!(await this.isAvailable())) {
      return this.fallback.load();
    }

    const canonical = await this.loadForService(KEYCHAIN_SERVICE);
    if (canonical) return canonical;

    const legacy = await this.loadForService(LEGACY_KEYCHAIN_SERVICE);
    if (legacy) return legacy;

    return this.fallback.load();
  }

  async clear(): Promise<void> {
    await finishAll([this.clearSecretService(), this.fallback.clear()]);
  }

  isValid(token: AuthToken | null): boolean {
    return !!token && token.expiresAt > Date.now();
  }

  private async clearSecretService(): Promise<void> {
    if (!(await this.isAvailable())) return;
    for (const service of [KEYCHAIN_SERVICE, LEGACY_KEYCHAIN_SERVICE]) {
      const { success, stderr } = await runProcess("secret-tool", [
        "clear",
        "service",
        service,
        "account",
        KEYCHAIN_ACCOUNT,
      ]);
      // `secret-tool clear` also fails when there was nothing to delete.
      if (await this.loadForService(service)) {
        throw new Error(
          `Secret Service kept it. Delete "Modmux Copilot Token" in your keyring app, then try again.`,
        );
      }
      if (!success && stderr.trim()) {
        // Not an error: without a desktop session, only the file is ever used.
        console.error(
          `Warning: Could not reach Secret Service (${stderr.trim()}). If you signed in from a desktop session, log out there too.`,
        );
        return;
      }
    }
  }

  private async isAvailable(): Promise<boolean> {
    try {
      const { success } = await runProcess("secret-tool", ["--version"]);
      return success;
    } catch {
      return false;
    }
  }

  private async loadForService(service: string): Promise<AuthToken | null> {
    const { success, stdout } = await runProcess("secret-tool", [
      "lookup",
      "service",
      service,
      "account",
      KEYCHAIN_ACCOUNT,
    ]);

    if (!success) return null;

    const raw = stdout.trim();
    if (!raw) return null;

    return parseToken(raw);
  }
}

// ---------------------------------------------------------------------------
// File fallback  (permission-locked; last resort when no keychain is present)
// ---------------------------------------------------------------------------

export class FileTokenStore implements TokenStore {
  private readonly dir: string;
  private readonly path: string;
  private readonly legacyPath: string | null;

  constructor(dir: string, legacyDir?: string) {
    this.dir = dir;
    this.path = `${this.dir}/tokens.json`;
    this.legacyPath = legacyDir ? `${legacyDir}/tokens.json` : null;
  }

  async save(token: AuthToken): Promise<void> {
    await createDirectory(this.dir);
    const data = await this.readAll();
    data[KEYCHAIN_ACCOUNT] = token;
    await writeFile(this.path, JSON.stringify(data, null, 2), {
      mode: 0o600,
    });
  }

  async load(): Promise<AuthToken | null> {
    try {
      const data = await this.readAll();
      return data[KEYCHAIN_ACCOUNT] ?? null;
    } catch {
      return null;
    }
  }

  /** Also empties a file that cannot be parsed, which can still hold the token. */
  async clear(): Promise<void> {
    const paths = new Set([this.path, this.legacyPath ?? this.path]);
    await finishAll(
      [...paths].map((path) =>
        removeTokenFrom(path).catch((error) => {
          throw new Error(
            `${path} could not be changed (${messageOf(error)}). Close any program that uses this file, or delete the file yourself, then try again.`,
          );
        }),
      ),
    );
  }

  isValid(token: AuthToken | null): boolean {
    return !!token && token.expiresAt > Date.now();
  }

  private async readAll(): Promise<Record<string, AuthToken>> {
    try {
      return JSON.parse(await readTextFile(this.path));
    } catch {
      if (!this.legacyPath) return {};
      try {
        return JSON.parse(await readTextFile(this.legacyPath));
      } catch {
        return {};
      }
    }
  }
}

async function removeTokenFrom(path: string): Promise<void> {
  let contents: string;
  try {
    contents = await readTextFile(path);
  } catch (error) {
    if (isNotFoundError(error)) return;
    throw error;
  }
  const entries = parseEntries(contents);
  if (entries && !(KEYCHAIN_ACCOUNT in entries)) return;
  const { [KEYCHAIN_ACCOUNT]: _token, ...others } = entries ?? {};
  await writeFile(path, JSON.stringify(others, null, 2), { mode: 0o600 });
}

/** Returns null if `contents` is not a JSON object. */
function parseEntries(contents: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(contents);
    const isObject =
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
    return isObject ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
