import { beforeEach, describe, expect, test, vi } from "vitest";
import { _test, upgrade } from "../../cli/src/upgrade.ts";

const PROGRAM = "/opt/modmux/modmux";
const NEW_PROGRAM = new Uint8Array([1, 2, 3]);

const mocks = vi.hoisted(() => ({
  sourceArgs: [] as string[],
  runProcess: vi.fn(),
  replaceExecutable: vi.fn(),
  daemonIsRunning: vi.fn(),
  serviceIsRunning: vi.fn(),
}));

vi.mock("@modmux/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@modmux/platform")>()),
  arch: "aarch64",
  os: "linux",
  execPath: "/opt/modmux/modmux",
  get sourceArgs() {
    return mocks.sourceArgs;
  },
  runProcess: mocks.runProcess,
  exit: (code: number) => {
    throw new Error(`exit ${code}`);
  },
}));
vi.mock("../../cli/src/replace-executable.ts", () => ({
  replaceExecutable: mocks.replaceExecutable,
}));
vi.mock("../../gateway/src/managers/mod.ts", () => ({
  getDaemonManager: () => ({ isRunning: mocks.daemonIsRunning }),
  getServiceManager: () => ({ isRunning: mocks.serviceIsRunning }),
}));

function publishRelease(tag: string, download: Response): void {
  const release = {
    tag_name: tag,
    assets: [
      { name: "modmux-linux-arm64", browser_download_url: "https://dl.test/" },
    ],
  };
  vi.stubGlobal("fetch", (url: string) =>
    Promise.resolve(
      url === "https://dl.test/" ? download : Response.json(release),
    ),
  );
}

const output = {
  log: vi.spyOn(console, "log"),
  error: vi.spyOn(console, "error"),
};

beforeEach(() => {
  vi.resetAllMocks();
  output.log.mockImplementation(() => {});
  output.error.mockImplementation(() => {});
  mocks.sourceArgs = [];
  mocks.daemonIsRunning.mockResolvedValue(false);
  mocks.serviceIsRunning.mockResolvedValue(false);
  mocks.runProcess.mockResolvedValue({ success: true, code: 0 });
  publishRelease("v999.0.0", new Response(NEW_PROGRAM));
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

  test.each(["daemonIsRunning", "serviceIsRunning"] as const)(
    "has the new program restart modmux when %s",
    async (isRunning) => {
      mocks[isRunning].mockResolvedValue(true);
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

  test("says how to finish when the restart fails", async () => {
    mocks.daemonIsRunning.mockResolvedValue(true);
    mocks.runProcess.mockResolvedValue({ success: false, code: 1 });
    await expect(upgrade()).rejects.toThrow("exit 1");
    expect(output.error).toHaveBeenCalledWith(
      expect.stringContaining("modmux restart"),
    );
  });

  test("changes nothing when the download fails", async () => {
    mocks.daemonIsRunning.mockResolvedValue(true);
    publishRelease("v999.0.0", new Response(null, { status: 503 }));
    await expect(upgrade()).rejects.toThrow("exit 1");
    expect(mocks.replaceExecutable).not.toHaveBeenCalled();
    expect(mocks.runProcess).not.toHaveBeenCalled();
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

test("detectAssetNameFor includes windows arm64", () => {
  expect(_test.detectAssetNameFor("windows", "aarch64")).toBe(
    "modmux-windows-arm64.exe",
  );
  expect(_test.detectAssetNameFor("windows", "x86_64")).toBe(
    "modmux-windows-x64.exe",
  );
  expect(_test.detectAssetNameFor("windows", "unknown")).toBe(null);
});
