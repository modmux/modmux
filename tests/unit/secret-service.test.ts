import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  type AuthToken,
  FileTokenStore,
  SecretServiceStore,
} from "../../gateway/src/token.ts";
import { useTempHome } from "../support/temp-dir.ts";

const older: AuthToken = {
  accessToken: "made-up-older",
  expiresAt: 4102444800000,
  createdAt: 1,
};
const newer: AuthToken = {
  ...older,
  accessToken: "made-up-newer",
  createdAt: 2,
};

type KeyringState = "unlocked" | "locked" | "unreachable" | "hanging";

let home: string;
let file: FileTokenStore;
let store: SecretServiceStore;

beforeEach(async () => {
  home = await useTempHome();
  file = new FileTokenStore(join(home, ".modmux"));
  store = new SecretServiceStore(file);
});

/** Puts a `busctl` on PATH that says which program provides the keyring. */
async function installBusctl(provider: string): Promise<void> {
  const program = join(home, "busctl");
  await writeFile(program, `#!/bin/sh\necho PID=1\necho Comm=${provider}\n`);
  await chmod(program, 0o755);
  vi.stubEnv("PATH", `${home}${delimiter}${process.env.PATH}`);
}

/**
 * Puts a `secret-tool` on PATH that answers like version 0.21.7 with GNOME
 * Keyring, and records what it was asked to do.
 */
async function installKeyring(
  state: KeyringState,
  saved?: AuthToken,
): Promise<void> {
  await installBusctl("gnome-keyring-d");
  if (state === "hanging") {
    store = new SecretServiceStore(file, { answerMs: 300, unlockMs: 300 });
  }
  const entry = join(home, "entry");
  if (saved) await writeFile(entry, JSON.stringify(saved));
  const stateScripts: Record<KeyringState, string> = {
    unlocked: "",
    locked: `case "$1" in
search) [ -f "${entry}" ] || exit 0
  echo "secret-tool: Cannot get secret of a locked object" >&2
  printf '[/1]\\nlabel = \\ncreated = \\n'; exit 0;;
store) echo "secret-tool: Cannot create an item in a locked collection" >&2; exit 1;;
*) exit 1;; esac`,
    unreachable: `echo "secret-tool: Cannot autolaunch D-Bus" >&2; exit 1`,
    hanging: "exec sleep 5",
  };
  const program = join(home, "secret-tool");
  await writeFile(
    program,
    `#!/bin/sh
echo "$@" >> "${home}/calls"
${stateScripts[state]}
case "$1" in
search) [ -f "${entry}" ] || exit 0
  echo "attribute.account = copilot" >&2
  printf '[/1]\\nlabel = Modmux Copilot Token\\nsecret = '; cat "${entry}"
  printf '\\ncreated = 2026-12-30 21:03:18\\n';;
store) cat > "${entry}";;
clear) rm "${entry}" 2>/dev/null || exit 1;;
*) echo "usage: secret-tool store" >&2; exit 2;;
esac
`,
  );
  await chmod(program, 0o755);
  vi.stubEnv("PATH", `${home}${delimiter}${process.env.PATH}`);
}

function calls(): Promise<string> {
  return readFile(join(home, "calls"), "utf8");
}

describe.skipIf(process.platform === "win32")("Secret Service", () => {
  describe("signing in", () => {
    test("uses a secret-tool without a --version option", async () => {
      await installKeyring("unlocked");
      await file.save(older);
      await store.save(newer);
      expect(await store.load()).toEqual(newer);
      expect(await file.load()).toBeNull();
    });

    test.each(["locked", "unreachable", "hanging"] as const)(
      "saves to the file when the keyring is %s",
      async (state) => {
        await installKeyring(state, older);
        await store.save(newer);
        expect(await file.load()).toEqual(newer);
        expect(await store.load()).toEqual(newer);
      },
    );

    test("saves to the file without secret-tool", async () => {
      vi.stubEnv("PATH", home);
      await store.save(newer);
      expect(await store.load()).toEqual(newer);
    });

    test("saves to the file when the keyring does not return the token", async () => {
      await installKeyring("unlocked", older);
      const program = join(home, "secret-tool");
      const script = await readFile(program, "utf8");
      await writeFile(program, script.replace("store) cat >", "store) : <"));
      await store.save(newer);
      expect(await store.load()).toEqual(newer);
    });

    test("never passes the token as an argument", async () => {
      await installKeyring("unlocked");
      await store.save(newer);
      await store.load();
      await store.clear();
      expect(await calls()).not.toContain(newer.accessToken);
    });
  });

  describe("reading the sign-in", () => {
    test("prefers a newer token in the file", async () => {
      await installKeyring("unlocked", older);
      await file.save(newer);
      expect(await store.load()).toEqual(newer);
    });

    test("prefers a newer token in the keyring", async () => {
      await installKeyring("unlocked", newer);
      await file.save(older);
      expect(await store.load()).toEqual(newer);
    });

    test("prefers the keyring to a file without a creation time", async () => {
      await installKeyring("unlocked", older);
      const { createdAt: _, ...withoutCreationTime } = newer;
      await file.save(withoutCreationTime as AuthToken);
      expect(await store.load()).toEqual(older);
    });

    test("only searches, because other commands can open an unlock window", async () => {
      await installKeyring("unlocked");
      await file.save(older);
      expect(await store.load()).toEqual(older);
      expect(await calls()).toBe(
        "search --all service modmux account copilot\n",
      );
    });

    test("reports a locked keyring instead of no sign-in", async () => {
      await installKeyring("locked", older);
      await expect(store.load()).rejects.toThrow("locked");
    });

    test("reports a keyring that does not answer", async () => {
      await installKeyring("hanging");
      await expect(store.load()).rejects.toThrow("did not finish");
    });

    test("finds no sign-in when the keyring cannot be reached", async () => {
      await installKeyring("unreachable");
      expect(await store.load()).toBeNull();
    });
  });

  test("leaves a keyring alone that is not GNOME Keyring", async () => {
    // KeePassXC opens an unlock window for every search.
    await installKeyring("unlocked");
    await installBusctl("keepassxc");
    await store.save(newer);
    expect(await store.load()).toEqual(newer);
    await store.clear();
    expect(await store.load()).toBeNull();
    await expect(calls()).rejects.toThrow("ENOENT");
  });

  test("uses the newest of several entries, including locked ones", async () => {
    await installKeyring("unlocked");
    const entry = (secret: string) => `[/1]\nlabel = T\n${secret}created = \n`;
    const saved = (token: AuthToken) => `secret = ${JSON.stringify(token)}\n`;
    const listing = [entry(saved(older)), entry(""), entry(saved(newer))];
    await writeFile(join(home, "listing"), listing.join(""));
    await writeFile(
      join(home, "secret-tool"),
      `#!/bin/sh\ncat "${home}/listing"\n`,
    );
    expect(await store.load()).toEqual(newer);
  });

  describe("a sign-in in a keyring that can no longer be checked", () => {
    beforeEach(async () => {
      await installKeyring("unlocked");
      await store.save(newer);
    });

    test.each([
      ["no session", () => installKeyring("unreachable"), "Cannot autolaunch"],
      ["another keyring", () => installBusctl("keepassxc"), "keepassxc"],
      [
        "no secret-tool",
        () => rm(join(home, "secret-tool")),
        "secret-tool is not installed",
      ],
    ] as const)(
      "is not reported as signed out with %s",
      async (_name, change, reason) => {
        await change();
        vi.stubEnv("PATH", `${home}${delimiter}/bin`);
        await expect(store.load()).rejects.toThrow(reason);
        await expect(store.clear()).rejects.toThrow(reason);
        await store.save(older);
        expect(await store.load()).toEqual(older);
      },
    );
  });

  describe("signing out", () => {
    test("deletes both copies", async () => {
      await installKeyring("unlocked", older);
      await file.save(newer);
      await store.clear();
      expect(await store.load()).toBeNull();
    });

    test.each([
      ["locked", "locked"],
      ["hanging", "did not finish"],
    ] as const)(
      "fails when the keyring is %s, and clears the file",
      async (state, message) => {
        await installKeyring(state, older);
        await file.save(newer);
        await expect(store.clear()).rejects.toThrow(message);
        expect(await file.load()).toBeNull();
      },
    );

    test("needs no secret-tool", async () => {
      vi.stubEnv("PATH", home);
      await store.clear();
    });

    test("forgets that the keyring was used", async () => {
      await installKeyring("unlocked");
      await store.save(newer);
      await store.clear();
      await installKeyring("unreachable");
      expect(await store.load()).toBeNull();
    });
  });
});
