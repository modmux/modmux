import { execFileSync } from "node:child_process";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  beforeAll,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from "vitest";
import {
  addToUnixProfile,
  addToWindowsUserPath,
} from "../../scripts/add-to-path.ts";
import { useTempHome } from "../support/temp-dir.ts";

const onWindows = process.platform === "win32";

// For each call to PowerShell, and each test that makes them. The calls need a
// limit of their own because Vitest cannot interrupt a synchronous call.
const TIME_LIMIT = { timeout: 20_000 };

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return {
    ...original,
    spawnSync: (command: string, args: string[], options: object) =>
      original.spawnSync(command, args, { ...options, ...TIME_LIMIT }),
  };
});

describe("addToUnixProfile", () => {
  let profile: string;
  beforeEach(async () => {
    profile = join(await useTempHome(), ".profile");
  });

  test("keeps the rest of the file, whatever its encoding", async () => {
    const original = Buffer.from([0x23, 0x20, 0xe9, 0x0a]); // Latin-1 "# é"
    await writeFile(profile, original);
    expect(await addToUnixProfile("/opt/modmux")).toBe("added");
    const updated = await readFile(profile);
    expect(updated.subarray(0, original.length)).toEqual(original);
    expect(updated.subarray(original.length).toString()).toBe(
      '\n# modmux-path-begin\nexport PATH="/opt/modmux:$PATH"\n# modmux-path-end\n',
    );
  });

  test("adds a folder only once", async () => {
    expect(await addToUnixProfile("/opt/modmux")).toBe("added");
    const once = await readFile(profile, "utf8");
    expect(await addToUnixProfile("/opt/modmux")).toBe("present");
    expect(await readFile(profile, "utf8")).toBe(once);
  });

  test("says so when an earlier install added another folder", async () => {
    await addToUnixProfile("/opt/first");
    await expect(addToUnixProfile("/opt/second")).rejects.toThrow(
      "already adds another folder",
    );
  });

  test("refuses a folder that PATH cannot hold", async () => {
    await expect(addToUnixProfile("/opt/a:b")).rejects.toThrow("colon");
  });

  test.skipIf(onWindows)("accepts any other folder name", async () => {
    const folder = '/opt/O\'Brien "x" $HOME `id` \\ é;b';
    await addToUnixProfile(folder);
    const path = execFileSync(
      "sh",
      ["-c", '. "$HOME/.profile"; echo "$PATH"'],
      {
        encoding: "utf8",
      },
    );
    expect(path.startsWith(`${folder}:`)).toBe(true);
  });

  test.skipIf(onWindows || process.getuid?.() === 0)(
    "does not replace a file that it cannot read",
    async () => {
      await writeFile(profile, "export A=1\n", { mode: 0o200 });
      await expect(addToUnixProfile("/opt/modmux")).rejects.toThrow("EACCES");
      await chmod(profile, 0o600);
      expect(await readFile(profile, "utf8")).toBe("export A=1\n");
    },
  );
});

describe.runIf(onWindows)("addToWindowsUserPath", TIME_LIMIT, () => {
  const KEY = `Software\\modmux-test-${process.pid}`;
  const LONG_PATH = Array.from(
    { length: 400 },
    (_, i) => `C:\\Program Files\\A rather long folder name ${i}`,
  ).join(";");

  function powershell(script: string, env: Record<string, string> = {}) {
    return execFileSync("powershell", ["-NoProfile", "-Command", script], {
      encoding: "utf8",
      env: { ...process.env, KEY: `HKCU:\\${KEY}`, ...env },
      ...TIME_LIMIT,
    }).trim();
  }

  // The first start on a new CI runner can take several seconds. If PowerShell
  // hangs, the run fails here instead of in one test after another.
  beforeAll(() => {
    powershell("exit");
  }, TIME_LIMIT.timeout);

  /** Creates the key, with `path` as its PATH if given. */
  function setPath(path?: string, type = "ExpandString"): void {
    powershell(
      "New-Item $env:KEY -Force | Out-Null; if ($env:TYPE) { New-ItemProperty $env:KEY Path -Value $env:VALUE -PropertyType $env:TYPE | Out-Null }",
      path === undefined ? {} : { VALUE: path, TYPE: type },
    );
    onTestFinished(() => {
      powershell("Remove-Item $env:KEY");
    }, TIME_LIMIT.timeout);
  }

  /** Returns PATH without replacing its variables. */
  function readPath(): { path: string; type: string } {
    const [type, base64] = powershell(
      "$k = Get-Item $env:KEY; $k.GetValueKind('Path'); [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($k.GetValue('Path', '', 'DoNotExpandEnvironmentNames')))",
    ).split(/\s+/);
    return { type, path: Buffer.from(base64, "base64").toString("utf16le") };
  }

  test.each([
    ["ExpandString", "%USERPROFILE%\\tools;C:\\O'Brien\\bin;;C:\\Exträ"],
    ["String", "%USERPROFILE%\\tools; C:\\Extra "],
    ["ExpandString", LONG_PATH],
  ])("keeps the other entries of a PATH of type %s", (type, path) => {
    setPath(path, type);
    expect(addToWindowsUserPath("C:\\modmux", KEY)).toBe("added");
    expect(readPath()).toEqual({ type, path: `${path};C:\\modmux` });
  });

  test("starts a PATH that does not exist or is empty", () => {
    setPath();
    expect(addToWindowsUserPath("C:\\modmux", KEY)).toBe("added");
    expect(readPath()).toEqual({ type: "ExpandString", path: "C:\\modmux" });
  });

  test("does not add another separator", () => {
    setPath("C:\\Extra;");
    addToWindowsUserPath("C:\\modmux", KEY);
    expect(readPath().path).toBe("C:\\Extra;C:\\modmux");
  });

  test.each(["%USERPROFILE%\\MODMUX\\", '"%USERPROFILE%\\modmux"'])(
    "recognizes the folder when it is written as %s",
    (entry) => {
      const path = `C:\\Extra;${entry};C:\\Other`;
      setPath(path);
      const folder = `${process.env.USERPROFILE}\\modmux`;
      expect(addToWindowsUserPath(folder, KEY)).toBe("present");
      expect(readPath().path).toBe(path);
    },
  );

  test("accepts any folder name, and adds it only once", () => {
    setPath("C:\\Extra");
    const folder = "C:\\O'Brien & Søn; $env:TEMP 100% [1] `日本";
    expect(addToWindowsUserPath(folder, KEY)).toBe("added");
    expect(addToWindowsUserPath(folder, KEY)).toBe("present");
    expect(readPath().path).toBe(`C:\\Extra;"${folder}"`);
  });

  test("refuses a name that Windows would read as a variable", () => {
    setPath("C:\\Extra");
    expect(() => addToWindowsUserPath("C:\\%TEMP%", KEY)).toThrow("% signs");
    expect(readPath().path).toBe("C:\\Extra");
  });

  test("says so when it cannot open the registry", () => {
    expect(() => addToWindowsUserPath("C:\\modmux", `${KEY}-none`)).toThrow();
  });
});
