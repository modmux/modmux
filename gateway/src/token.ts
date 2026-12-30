import {
  createDirectory,
  getEnv,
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

export interface AuthToken {
  accessToken: string;
  expiresAt: number;
  refreshToken?: string;
  createdAt: number;
}

export interface TokenStore {
  save(token: AuthToken): Promise<void>;
  load(): Promise<AuthToken | null>;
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
      await runProcess("security", [
        "delete-generic-password",
        "-s",
        service,
        "-a",
        KEYCHAIN_ACCOUNT,
      ]).catch(() => {});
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
    await this.fallback.clear();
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
      await this.fallback.clear();
    } catch {
      // Migration failed; return file token as-is
    }
    return fileToken;
  }

  /** Throws if the token could not be deleted from Credential Manager. */
  async clear(): Promise<void> {
    try {
      await winCredDelete(credentialTarget());
    } finally {
      await this.fallback.clear();
    }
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
    await this.fallback.clear();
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
    if (await this.isAvailable()) {
      for (const service of [KEYCHAIN_SERVICE, LEGACY_KEYCHAIN_SERVICE]) {
        await runProcess("secret-tool", [
          "clear",
          "service",
          service,
          "account",
          KEYCHAIN_ACCOUNT,
        ]).catch(() => {});
      }
    }
    await this.fallback.clear();
  }

  isValid(token: AuthToken | null): boolean {
    return !!token && token.expiresAt > Date.now();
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

  async clear(): Promise<void> {
    for (const path of [this.path, this.legacyPath]) {
      if (!path) continue;
      try {
        const raw = await readTextFile(path);
        const parsed = JSON.parse(raw) as Record<string, AuthToken>;
        delete parsed[KEYCHAIN_ACCOUNT];
        await writeFile(path, JSON.stringify(parsed, null, 2), {
          mode: 0o600,
        });
      } catch {
        // Ignore errors on clear
      }
    }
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
