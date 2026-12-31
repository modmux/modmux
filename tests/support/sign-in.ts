import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FAKE_GITHUB_TOKEN } from "./copilot.ts";

const ONE_HOUR_MS = 60 * 60 * 1000;

/**
 * Saves a made-up sign-in as modmux does on Linux without a keyring, in the home
 * directory from `useTempHome`. Returns the file's path.
 */
export async function saveMadeUpSignIn(): Promise<string> {
  const now = Date.now();
  const copilot = {
    accessToken: FAKE_GITHUB_TOKEN,
    createdAt: now,
    expiresAt: now + ONE_HOUR_MS,
  };
  const dir = join(process.env.HOME!, ".modmux");
  await mkdir(dir, { recursive: true });
  const file = join(dir, "tokens.json");
  await writeFile(file, JSON.stringify({ copilot }));
  return file;
}
