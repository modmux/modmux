import { expect, test, vi } from "vitest";
import { LinuxServiceManager } from "../../gateway/src/managers/linux.ts";
import { MacOSServiceManager } from "../../gateway/src/managers/macos.ts";
import { WindowsServiceManager } from "../../gateway/src/managers/windows.ts";
import { makeTempDir } from "../support/temp-dir.ts";

vi.mock("@modmux/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@modmux/platform")>()),
  runProcess: () =>
    Promise.resolve({ success: true, code: 0, stdout: "", stderr: "" }),
}));

vi.mock(
  "../../gateway/src/managers/service-program.ts",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("../../gateway/src/managers/service-program.ts")
    >()),
    findServiceProgram: () => Promise.resolve(null),
  }),
);

test.each([
  ["Linux", LinuxServiceManager],
  ["macOS", MacOSServiceManager],
  ["Windows", WindowsServiceManager],
])("install on %s says that modmux must be on PATH", async (_, Manager) => {
  const manager = new Manager(await makeTempDir());
  await expect(manager.install()).rejects.toThrow("not on your PATH");
});
