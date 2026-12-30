import {
  createDirectory,
  getEnv,
  isNotFoundError,
  os,
  type ProcessResult,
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

/**
 * Returns the GitHub token that is set for modmux in `MODMUX_GITHUB_TOKEN`, or
 * undefined. It comes before the saved sign-in.
 */
export function tokenFromVariable(): string | undefined {
  return getEnv("MODMUX_GITHUB_TOKEN") || undefined;
}

// ---------------------------------------------------------------------------
// Factory -- selects the most secure store available for the current platform
// ---------------------------------------------------------------------------

/**
 * Returns the most secure TokenStore available on the current platform:
 * - macOS  : macOS Keychain via `security` CLI
 * - Windows: Windows Credential Manager, falling back to a file when it cannot
 *            store the token
 * - Linux  : GNOME Keyring via `secret-tool`, falling back to a
 *            permission-locked (0600) file when it cannot store the token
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
/** Entry in the token file that says that the keyring has the token. */
const KEYRING_MARKER = "savedInKeyring";
const KEYRING_ATTRIBUTES = [
  "service",
  KEYCHAIN_SERVICE,
  "account",
  KEYCHAIN_ACCOUNT,
] as const;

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

function failureReason({ stderr, code }: ProcessResult): string {
  return stderr.trim() || `exited with code ${code}`;
}

/** Token files written by early versions have no creation time. */
function isNewer(token: AuthToken, other: AuthToken): boolean {
  return (token.createdAt ?? 0) > (other.createdAt ?? 0);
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

const HOW_TO_UNLOCK_KEYCHAIN =
  "Unlock the Keychain, then try again. Over SSH, run 'security unlock-keychain' first.";

export class MacOSKeychainStore implements TokenStore {
  async save(token: AuthToken): Promise<void> {
    const hexValue = toHex(JSON.stringify(token));
    // -U updates an existing entry; creates a new one if absent
    const command = `add-generic-password -s ${KEYCHAIN_SERVICE} -a ${KEYCHAIN_ACCOUNT} -U -X ${hexValue}\n`;
    if (command.length > MAX_SECURITY_COMMAND_LENGTH) {
      throw new Error("Keychain save failed: the token is too long");
    }

    // Other programs can read a command's arguments, so send the token as input.
    const result = await runProcess("security", ["-i"], { input: command });

    if (!result.success) {
      throw new Error(
        `Keychain save failed (${failureReason(result)}). ${HOW_TO_UNLOCK_KEYCHAIN}`,
      );
    }
  }

  /** Throws if the Keychain cannot be read, for example while it is locked. */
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
    const result = await runProcess("security", [
      "find-generic-password",
      "-s",
      service,
      "-a",
      KEYCHAIN_ACCOUNT,
      "-w",
    ]);

    if (result.code === SECURITY_NOT_FOUND) return null;
    if (!result.success) {
      throw new Error(
        `The Keychain did not give it to modmux (${failureReason(result)}). ${HOW_TO_UNLOCK_KEYCHAIN}`,
      );
    }
    return parseToken(result.stdout);
  }
}

// ---------------------------------------------------------------------------
// Windows  (Credential Manager, file fallback)
// ---------------------------------------------------------------------------

/** Tests set another name to keep away from the user's saved sign-in. */
function credentialTarget(): string {
  return getEnv("MODMUX_CREDENTIAL_TARGET") || "modmux";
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

const SECRET_SERVICE_NAME = "org.freedesktop.secrets";

/** Asks the message bus to start the system's keyring if it is not running. */
const START_KEYRING_ARGS = [
  "--user",
  "call",
  "org.freedesktop.DBus",
  "/org/freedesktop/DBus",
  "org.freedesktop.DBus",
  "StartServiceByName",
  "su",
  SECRET_SERVICE_NAME,
  "0",
] as const;

type KeyringEntry =
  | { state: "readable"; token: AuthToken }
  | { state: "absent" }
  | { state: "locked" }
  | { state: "unreachable"; reason: string };

export interface SecretToolLimits {
  /** For commands that never wait for a person. */
  answerMs: number;
  /** For saving, which can open a window that asks for the keyring's password. */
  unlockMs: number;
}

const DEFAULT_SECRET_TOOL_LIMITS: SecretToolLimits = {
  answerMs: 5_000,
  unlockMs: 60_000,
};

/**
 * The only keyring known to answer a search without opening a window. KeePassXC
 * opens one for every search while locked, and later hides what modmux saved.
 * Linux shortens process names to 15 characters.
 */
const GNOME_KEYRING_PROCESS = "gnome-keyring-d";

/**
 * Parses `secret-tool search --all`, which lists a locked entry without its
 * secret. Returns the newest token it can read.
 */
function parseSearchOutput(output: string): KeyringEntry {
  const tokens = Array.from(
    output.matchAll(/^secret = (.*)$/gm),
    ([, secret]) => parseToken(secret),
  ).filter((token) => token !== null);
  if (tokens.length > 0) {
    const token = tokens.reduce((a, b) => (isNewer(b, a) ? b : a));
    return { state: "readable", token };
  }
  const entries = output.match(/^\[/gm) ?? [];
  const secrets = output.match(/^secret = /gm) ?? [];
  return { state: entries.length > secrets.length ? "locked" : "absent" };
}

/**
 * Keeps the token in GNOME Keyring, or in a file when the keyring cannot save
 * it or the system uses another one. Only `save` can open a window that asks to unlock the keyring.
 */
export class SecretServiceStore implements TokenStore {
  private readonly fallback: FileTokenStore;
  private readonly limits: SecretToolLimits;

  constructor(
    fallback: FileTokenStore,
    limits: SecretToolLimits = DEFAULT_SECRET_TOOL_LIMITS,
  ) {
    this.fallback = fallback;
    this.limits = limits;
  }

  async save(token: AuthToken): Promise<void> {
    if (!(await this.saveToKeyring(token))) return this.fallback.save(token);
    await clearOlderToken(this.fallback);
    await this.fallback.recordKeyringUse(true);
  }

  /**
   * Throws if there is no token file, and the keyring does not answer or has a
   * token that cannot be read. Never moves a token from the file, because saving
   * can open a window.
   */
  async load(): Promise<AuthToken | null> {
    // First, so that a sign-in that moves the token meanwhile is not missed.
    const fileToken = await this.fallback.load();
    let entry: KeyringEntry;
    try {
      entry = await this.findEntry();
    } catch (error) {
      if (fileToken) return fileToken;
      throw error;
    }

    if (entry.state === "readable") {
      // The file is newer if the last sign-in could not use the keyring.
      return fileToken && isNewer(fileToken, entry.token)
        ? fileToken
        : entry.token;
    }
    if (fileToken) return fileToken;
    if (entry.state === "locked") {
      throw new Error(
        "Your keyring is locked. Unlock it, for example by logging in to your desktop, then try again.",
      );
    }
    if (entry.state === "unreachable" && (await this.fallback.usesKeyring())) {
      throw new Error(
        `It is in GNOME Keyring, which modmux cannot read here (${entry.reason}).`,
      );
    }
    return null;
  }

  async clear(): Promise<void> {
    // Both change the token file, so one waits for the other.
    const file = this.fallback.clear();
    const keyring = file.catch(() => {}).then(() => this.clearKeyring());
    await finishAll([keyring, file]);
  }

  isValid(token: AuthToken | null): boolean {
    return !!token && token.expiresAt > Date.now();
  }

  private async saveToKeyring(token: AuthToken): Promise<boolean> {
    try {
      if (!(await this.findGnomeKeyring()).found) return false;
      const { success } = await runProcess(
        "secret-tool",
        ["store", "--label=Modmux Copilot Token", ...KEYRING_ATTRIBUTES],
        {
          input: JSON.stringify(token),
          output: "ignore",
          timeoutMs: this.limits.unlockMs,
        },
      );
      if (!success) return false;
      const entry = await this.findEntry();
      return (
        entry.state === "readable" &&
        entry.token.accessToken === token.accessToken
      );
    } catch {
      return false;
    }
  }

  private async clearKeyring(): Promise<void> {
    if ((await this.findGnomeKeyring()).found) {
      // Its exit code is the same for a locked entry and for no entry.
      await this.runIfInstalled("secret-tool", [
        "clear",
        ...KEYRING_ATTRIBUTES,
      ]);
    }
    const entry = await this.findEntry();
    if (entry.state === "readable") {
      throw new Error(
        `Secret Service kept it. Delete "Modmux Copilot Token" in your keyring app, then try again.`,
      );
    }
    if (entry.state === "locked") {
      throw new Error(
        "Your keyring is locked and still has it. Unlock the keyring, then try again.",
      );
    }
    if (entry.state === "unreachable") {
      if (!(await this.fallback.usesKeyring())) return;
      throw new Error(
        `It is in GNOME Keyring, which modmux cannot reach here (${entry.reason}). Log out from your desktop session, with secret-tool installed.`,
      );
    }
    await this.fallback.recordKeyringUse(false);
  }

  /** Throws if Secret Service does not answer in time. */
  private async findEntry(): Promise<KeyringEntry> {
    const keyring = await this.findGnomeKeyring();
    if (!keyring.found) return { state: "unreachable", reason: keyring.reason };
    // `secret-tool lookup` would open a window if the keyring is locked.
    const result = await this.runIfInstalled("secret-tool", [
      "search",
      "--all",
      ...KEYRING_ATTRIBUTES,
    ]);
    if (!result) {
      return { state: "unreachable", reason: "secret-tool is not installed" };
    }
    if (result.success) return parseSearchOutput(result.stdout);
    return { state: "unreachable", reason: failureReason(result) };
  }

  /** Asks the message bus, which never opens a window. */
  private async findGnomeKeyring(): Promise<
    { found: true } | { found: false; reason: string }
  > {
    // Fails if another program already runs as the keyring, which is fine.
    await this.runIfInstalled("busctl", START_KEYRING_ARGS);
    const status = await this.runIfInstalled("busctl", [
      "--user",
      "status",
      SECRET_SERVICE_NAME,
    ]);
    if (!status) return { found: false, reason: "busctl is not installed" };
    if (!status.success) return { found: false, reason: failureReason(status) };
    const processName = /^Comm=(.*)$/m.exec(status.stdout)?.[1];
    return processName === GNOME_KEYRING_PROCESS
      ? { found: true }
      : { found: false, reason: `the system uses ${processName}` };
  }

  /** Returns null if the program is not installed. */
  private async runIfInstalled(
    program: "busctl" | "secret-tool",
    args: readonly string[],
  ): Promise<ProcessResult | null> {
    try {
      return await runProcess(program, args, {
        timeoutMs: this.limits.answerMs,
      });
    } catch (error) {
      if (isNotFoundError(error)) return null;
      throw error;
    }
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

  /** Whether the last known place of a token is the keyring. */
  async usesKeyring(): Promise<boolean> {
    const entries = await readTextFile(this.path).then(
      parseEntries,
      () => null,
    );
    return entries?.[KEYRING_MARKER] === true;
  }

  /** Never throws, because the sign-in or sign-out itself has worked. */
  async recordKeyringUse(used: boolean): Promise<void> {
    if (used === (await this.usesKeyring())) return;
    try {
      const contents = await readTextFile(this.path).catch(() => "{}");
      const { [KEYRING_MARKER]: _marker, ...others } =
        parseEntries(contents) ?? {};
      const entries = used ? { ...others, [KEYRING_MARKER]: true } : others;
      await createDirectory(this.dir);
      await writeFile(this.path, JSON.stringify(entries, null, 2), {
        mode: 0o600,
      });
    } catch (error) {
      await log("warn", `Could not update ${this.path}. ${messageOf(error)}`);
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
