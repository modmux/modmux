import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, expect, test, vi } from "vitest";
import { getServiceLogPath } from "../../gateway/src/log.ts";
import { loadServicePort } from "../../gateway/src/store.ts";
import { makeTempDir } from "../support/temp-dir.ts";

vi.mock("@modmux/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@modmux/platform")>()),
  os: "windows",
}));

let profile: string;
let shellHome: string;

/** Git Bash can set a HOME that the login service does not get. */
beforeEach(async () => {
  profile = await makeTempDir();
  shellHome = await makeTempDir();
  vi.stubEnv("USERPROFILE", profile);
  vi.stubEnv("HOME", shellHome);
});

async function saveConfigIn(home: string, port: number): Promise<void> {
  await mkdir(join(home, ".modmux"));
  await writeFile(
    join(home, ".modmux", "config.json"),
    JSON.stringify({ port }),
  );
}

test("on Windows, the service's folder is in the user's profile", async () => {
  await saveConfigIn(profile, 12000);
  await saveConfigIn(shellHome, 13000);
  expect(await loadServicePort()).toBe(12000);
  expect(await getServiceLogPath()).toBe(
    join(profile, ".modmux", "modmux.log"),
  );
});

test("on Windows, the service can also get HOME", async () => {
  await saveConfigIn(shellHome, 13000);
  expect(await loadServicePort()).toBe(13000);
  expect(await getServiceLogPath()).toBe(
    join(shellHome, ".modmux", "modmux.log"),
  );
});
