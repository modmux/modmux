import { basename, join } from "node:path";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { _test, upgrade } from "../../cli/src/upgrade.ts";
import {
  addMiseVersion,
  linkMiseVersion,
  makeMiseToolDir,
  MISE_NAME,
} from "../support/mise.ts";

const PROGRAM = "/opt/modmux/modmux";
const ASSET = "modmux-linux-arm64";
const NEW_PROGRAM = new Uint8Array([1, 2, 3]);
const NEW_PROGRAM_SHA256 =
  "039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81";

const mocks = vi.hoisted(() => ({
  version: "",
  execPath: "",
  sourceArgs: [] as string[],
  runProcess: vi.fn(),
  replaceExecutable: vi.fn(),
  daemonIsRunning: vi.fn(),
  checkService: vi.fn(),
  serviceIsInstalled: vi.fn(),
  readServiceVersion: vi.fn(),
}));

vi.mock("@modmux/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@modmux/platform")>()),
  arch: "aarch64",
  os: "linux",
  get execPath() {
    return mocks.execPath;
  },
  get sourceArgs() {
    return mocks.sourceArgs;
  },
  runProcess: mocks.runProcess,
  exit: (code: number) => {
    throw new Error(`exit ${code}`);
  },
}));
vi.mock("../../cli/src/version.ts", () => ({
  get VERSION() {
    return mocks.version;
  },
}));
vi.mock("../../cli/src/replace-executable.ts", () => ({
  replaceExecutable: mocks.replaceExecutable,
}));
vi.mock("../../gateway/src/managers/mod.ts", () => ({
  getDaemonManager: () => ({ isRunning: mocks.daemonIsRunning }),
  getServiceManager: () => ({
    checkRunning: mocks.checkService,
    isInstalled: mocks.serviceIsInstalled,
  }),
}));
vi.mock("../../gateway/src/wait-for-service.ts", () => ({
  readServiceVersion: mocks.readServiceVersion,
}));

interface Release {
  tag?: string;
  program?: Response;
  manifest?: Response;
  assetNames?: string[];
}

function manifestWith(...binaries: unknown[]): Response {
  return Response.json({ version: "999.0.0", binaries });
}

function publishRelease({
  tag = "v999.0.0",
  program = new Response(NEW_PROGRAM),
  manifest = manifestWith(
    { filename: "modmux-linux-x64", sha256: "0".repeat(64) },
    { filename: ASSET, sha256: NEW_PROGRAM_SHA256 },
  ),
  assetNames = [ASSET, "release-manifest.json"],
}: Release = {}): void {
  const responses: Record<string, Response> = {
    "https://api.github.com/repos/modmux/modmux/releases/latest": Response.json(
      {
        tag_name: tag,
        assets: assetNames.map((name) => ({
          name,
          browser_download_url: `https://dl.test/${name}`,
        })),
      },
    ),
    [`https://dl.test/${ASSET}`]: program,
    "https://dl.test/release-manifest.json": manifest,
  };
  vi.stubGlobal("fetch", (url: string) => Promise.resolve(responses[url]));
}

const output = {
  log: vi.spyOn(console, "log"),
  error: vi.spyOn(console, "error"),
};

beforeEach(() => {
  vi.resetAllMocks();
  output.log.mockImplementation(() => {});
  output.error.mockImplementation(() => {});
  mocks.version = "0.8.0";
  mocks.execPath = PROGRAM;
  mocks.sourceArgs = [];
  mocks.daemonIsRunning.mockResolvedValue(false);
  mocks.checkService.mockResolvedValue(false);
  mocks.serviceIsInstalled.mockResolvedValue(false);
  mocks.runProcess.mockResolvedValue({ success: true, code: 0 });
  publishRelease();
});

describe("upgrade", () => {
  test("replaces the running program", async () => {
    await upgrade();
    expect(mocks.replaceExecutable).toHaveBeenCalledExactlyOnceWith(
      PROGRAM,
      NEW_PROGRAM,
    );
    expect(mocks.runProcess).not.toHaveBeenCalled();
  });

  test.each(["daemonIsRunning", "checkService"] as const)(
    "has the new program restart modmux when %s returns true",
    async (check) => {
      mocks[check].mockResolvedValue(true);
      mocks.runProcess.mockImplementation(() => {
        expect(mocks.replaceExecutable).toHaveBeenCalled();
        return Promise.resolve({ success: true, code: 0 });
      });
      await upgrade();
      expect(mocks.runProcess).toHaveBeenCalledExactlyOnceWith(
        PROGRAM,
        ["restart"],
        { output: "terminal" },
      );
    },
  );

  test.each([
    ["an older version", "0.8.0"],
    ["a version that does not tell which one it is", null],
  ])("fails when the login service still starts %s", async (_, version) => {
    mocks.checkService.mockResolvedValue(true);
    mocks.serviceIsInstalled.mockResolvedValue(true);
    mocks.readServiceVersion.mockResolvedValue(version);
    await expect(upgrade()).rejects.toThrow("exit 1");
    expect(output.error).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("modmux install-service"),
    );
  });

  test("accepts a login service that starts the new version", async () => {
    mocks.checkService.mockResolvedValue(true);
    mocks.serviceIsInstalled.mockResolvedValue(true);
    mocks.readServiceVersion.mockResolvedValue("999.0.0");
    await upgrade();
    expect(output.error).not.toHaveBeenCalled();
  });

  test("says how to finish when the restart fails", async () => {
    mocks.daemonIsRunning.mockResolvedValue(true);
    mocks.runProcess.mockResolvedValue({ success: false, code: 1 });
    await expect(upgrade()).rejects.toThrow("exit 1");
    expect(output.error).toHaveBeenCalledWith(
      "Error: Could not confirm that modmux restarted, so the old version may still be running. Run 'modmux restart' to use the new version.",
    );
  });

  test("does not say the old version runs when the restart ended it", async () => {
    mocks.daemonIsRunning.mockResolvedValueOnce(true);
    mocks.runProcess.mockResolvedValue({ success: false, code: 1 });
    await expect(upgrade()).rejects.toThrow("exit 1");
    expect(output.error).toHaveBeenCalledWith(
      "Error: Could not restart modmux. Run 'modmux restart' to use the new version.",
    );
  });

  test("says that the old version may run when the service cannot be checked", async () => {
    mocks.checkService.mockRejectedValue(new Error("No systemd"));
    await expect(upgrade()).rejects.toThrow("exit 1");
    expect(mocks.replaceExecutable).toHaveBeenCalledOnce();
    expect(mocks.runProcess).not.toHaveBeenCalled();
    expect(output.error).toHaveBeenCalledExactlyOnceWith(
      "Error: Modmux was not restarted, so the old version may still be running.\nNo systemd\nTo use the new version, run 'modmux restart'.",
    );
  });

  test("does not claim to know what runs after a failed restart", async () => {
    mocks.daemonIsRunning.mockResolvedValueOnce(true);
    mocks.checkService.mockRejectedValue(new Error("No systemd"));
    mocks.runProcess.mockResolvedValue({ success: false, code: 1 });
    await expect(upgrade()).rejects.toThrow("exit 1");
    expect(output.error).toHaveBeenCalledExactlyOnceWith(
      "Error: Could not confirm that modmux restarted, so the old version may still be running. Run 'modmux restart' to use the new version.",
    );
  });

  test.each<[string, Release, string]>([
    [
      "the download fails",
      { program: new Response(null, { status: 503 }) },
      "HTTP 503",
    ],
    [
      "the download is a web page",
      { program: new Response("<html>Sign in</html>") },
      "SHA-256",
    ],
    [
      "the download is cut off",
      { program: new Response(NEW_PROGRAM.slice(0, 2)) },
      "SHA-256",
    ],
    [
      "the release has no manifest",
      { assetNames: [ASSET] },
      "release-manifest.json",
    ],
    [
      "the manifest cannot be downloaded",
      { manifest: new Response(null, { status: 404 }) },
      "HTTP 404",
    ],
    [
      "the manifest is a web page",
      { manifest: new Response("<html>Sign in</html>") },
      "release-manifest.json",
    ],
    [
      "the manifest lists no programs",
      { manifest: Response.json({ version: "999.0.0" }) },
      "release-manifest.json",
    ],
    [
      "the manifest lists only other programs",
      {
        manifest: manifestWith({
          filename: "modmux-linux-x64",
          sha256: NEW_PROGRAM_SHA256,
        }),
      },
      "release-manifest.json",
    ],
    [
      "the manifest has no value for the program",
      { manifest: manifestWith({ filename: ASSET }) },
      "release-manifest.json",
    ],
    [
      "the manifest has a malformed value",
      { manifest: manifestWith({ filename: ASSET, sha256: "039058c6" }) },
      "release-manifest.json",
    ],
  ])("changes nothing when %s", async (_problem, release, message) => {
    mocks.daemonIsRunning.mockResolvedValue(true);
    publishRelease(release);
    await expect(upgrade()).rejects.toThrow("exit 1");
    expect(mocks.replaceExecutable).not.toHaveBeenCalled();
    expect(mocks.runProcess).not.toHaveBeenCalled();
    const errors = output.error.mock.calls.flat().join("\n");
    expect(errors).toContain(message);
    expect(errors).toContain("was not changed");
  });

  test.each([
    ["0.9.0-rc.1", "v0.8.0"],
    ["0.9.0", "v0.9.0-rc.1"],
    ["0.9.0", "v0.9.0"],
  ])("does not move %s to %s", async (version, tag) => {
    mocks.version = version;
    publishRelease({ tag });
    await upgrade();
    expect(mocks.replaceExecutable).not.toHaveBeenCalled();
  });

  test("moves a pre-release to its final release", async () => {
    mocks.version = "0.9.0-rc.1";
    publishRelease({ tag: "v0.9.0" });
    await upgrade();
    expect(mocks.replaceExecutable).toHaveBeenCalledOnce();
  });

  test("reports a program it cannot replace", async () => {
    mocks.daemonIsRunning.mockResolvedValue(true);
    mocks.replaceExecutable.mockRejectedValue(new Error("Permission denied"));
    await expect(upgrade()).rejects.toThrow("exit 1");
    expect(output.error).toHaveBeenCalledWith(
      expect.stringContaining("Permission denied"),
    );
    expect(mocks.runProcess).not.toHaveBeenCalled();
  });

  test("does not replace the runtime when modmux runs from source", async () => {
    mocks.sourceArgs = ["cli/src/main.ts"];
    await expect(upgrade()).rejects.toThrow("exit 1");
    expect(mocks.replaceExecutable).not.toHaveBeenCalled();
  });
});

describe("upgrade of a mise install", () => {
  let toolDir: string;

  beforeEach(async () => {
    toolDir = await makeMiseToolDir();
    mocks.execPath = await addMiseVersion(toolDir, "0.8.0");
  });

  /**
   * Stands in for mise and for the programs that it installs. It selects
   * `selected`, or null if that is not installed, until `mise upgrade`.
   */
  function stubMise({
    selected = "0.8.0",
    upgradesTo,
  }: {
    selected?: string | null;
    upgradesTo: string;
  }): string[] {
    const calls: string[] = [];
    mocks.runProcess.mockImplementation((program, args) => {
      calls.push([program, ...args].join(" "));
      if (args[0] === "upgrade") selected = upgradesTo;
      if (selected === null) {
        return Promise.resolve({ success: false, code: 1, stdout: "" });
      }
      const stdout =
        args[0] === "where"
          ? `${join(toolDir, selected)}\n`
          : `Modmux v${selected}\n`;
      return Promise.resolve({ success: true, code: 0, stdout });
    });
    return calls;
  }

  const programOf = (version: string) =>
    join(toolDir, version, basename(mocks.execPath));

  test("asks mise by the tool's own name, and replaces no program", async () => {
    const calls = stubMise({ upgradesTo: "0.9.0" });
    await upgrade();
    expect(calls).toContain(`mise upgrade ${MISE_NAME}`);
    expect(calls).not.toContain(`${programOf("0.9.0")} restart`);
    expect(mocks.replaceExecutable).not.toHaveBeenCalled();
    expect(output.log).toHaveBeenLastCalledWith("Modmux upgraded to v0.9.0.");
  });

  test("restarts modmux with the new version if it was running", async () => {
    mocks.daemonIsRunning.mockResolvedValue(true);
    const calls = stubMise({ upgradesTo: "0.9.0" });
    await upgrade();
    expect(calls.at(-1)).toBe(`${programOf("0.9.0")} restart`);
  });

  test("does not say that it upgraded when mise changed nothing", async () => {
    mocks.daemonIsRunning.mockResolvedValue(true);
    // What mise's links lead to depends on the global config, not on this one.
    await addMiseVersion(toolDir, "0.7.0");
    await linkMiseVersion(toolDir, "global", "0.7.0");
    const calls = stubMise({ upgradesTo: "0.8.0" });
    await upgrade();
    expect(calls).not.toContainEqual(expect.stringContaining("restart"));
    const messages = output.log.mock.calls.flat().join("\n");
    expect(messages).toContain("mise installed no newer version of Modmux");
    expect(messages).not.toContain("upgraded to");
  });

  test("exits with mise's code when mise fails", async () => {
    mocks.runProcess.mockResolvedValue({ success: false, code: 3 });
    await expect(upgrade()).rejects.toThrow("exit 3");
  });

  test("restarts modmux if an earlier mise upgrade already installed the version", async () => {
    mocks.daemonIsRunning.mockResolvedValue(true);
    const calls = stubMise({ selected: "0.9.0", upgradesTo: "0.9.0" });
    await upgrade();
    expect(calls.at(-1)).toBe(`${programOf("0.9.0")} restart`);
  });

  test("does not call it an upgrade when mise installs an older version", async () => {
    mocks.daemonIsRunning.mockResolvedValue(true);
    const calls = stubMise({ selected: null, upgradesTo: "0.7.1" });
    await upgrade();
    expect(calls).not.toContainEqual(expect.stringContaining("restart"));
    expect(output.log).toHaveBeenLastCalledWith(
      expect.stringContaining("no newer version"),
    );
  });

  test("upgrades when the selected version is not installed yet", async () => {
    const calls = stubMise({ selected: null, upgradesTo: "0.9.0" });
    await upgrade();
    expect(calls).toContain(`mise upgrade ${MISE_NAME}`);
    expect(output.log).toHaveBeenLastCalledWith("Modmux upgraded to v0.9.0.");
  });

  test("fails when the installed program does not run", async () => {
    mocks.daemonIsRunning.mockResolvedValue(true);
    const calls = stubMise({ upgradesTo: "0.9.0" });
    const runProgram = mocks.runProcess.getMockImplementation();
    mocks.runProcess.mockImplementation((program, args) =>
      program === "mise"
        ? runProgram?.(program, args)
        : Promise.reject(new Error("not found")),
    );
    await expect(upgrade()).rejects.toThrow("exit 1");
    expect(output.error).toHaveBeenCalledWith(
      expect.stringContaining(programOf("0.9.0")),
    );
    expect(calls).not.toContainEqual(expect.stringContaining("restart"));
  });

  test("says what to run when it cannot start mise", async () => {
    mocks.runProcess.mockRejectedValue(new Error("not found"));
    await expect(upgrade()).rejects.toThrow("exit 1");
    expect(output.error).toHaveBeenCalledWith(
      expect.stringContaining(`mise upgrade ${MISE_NAME}`),
    );
  });
});

test("detectAssetNameFor includes windows arm64", () => {
  expect(_test.detectAssetNameFor("windows", "aarch64")).toBe(
    "modmux-windows-arm64.exe",
  );
  expect(_test.detectAssetNameFor("windows", "x86_64")).toBe(
    "modmux-windows-x64.exe",
  );
  expect(_test.detectAssetNameFor("windows", "unknown")).toBe(null);
});
