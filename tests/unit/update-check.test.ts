import * as fs from "node:fs/promises";
import { beforeEach, expect, test, vi } from "vitest";
import { useTempHome } from "../support/temp-dir.ts";
import { join } from "@std/path";
import { exists } from "@modmux/platform";
import {
  isNewerVersion,
  maybeNotifyUpdate,
} from "../../cli/src/update-check.ts";

const HOUR_MS = 60 * 60 * 1000;

const consoleError = vi.spyOn(console, "error");
const fetchRelease = vi.fn();

let modmuxDir: string;
let stateFile: string;

beforeEach(async () => {
  modmuxDir = join(await useTempHome(), ".modmux");
  stateFile = join(modmuxDir, "update-check.json");
  vi.stubEnv("MODMUX_UPDATE_CHECK_ENABLED", undefined);
  vi.stubGlobal("fetch", fetchRelease);
  consoleError.mockReset().mockImplementation(() => {});
  fetchRelease
    .mockReset()
    .mockImplementation(() =>
      Promise.resolve(Response.json({ tag_name: "v0.7.1" })),
    );
});

async function writeState(content: string): Promise<void> {
  await fs.mkdir(modmuxDir, { recursive: true });
  await fs.writeFile(stateFile, content);
}

function checkedAgo(ms: number, latestVersion: string): string {
  const lastChecked = new Date(Date.now() - ms).toISOString();
  return JSON.stringify({ lastChecked, latestVersion });
}

const printedErrors = () => consoleError.mock.calls.flat().join("\n");

test("maybeNotifyUpdate — writes state file on first run", async () => {
  expect(await exists(stateFile)).toBe(false);
  await maybeNotifyUpdate();
  expect(await exists(stateFile)).toBe(true);
});

test("maybeNotifyUpdate — silent on network failure", async () => {
  fetchRelease.mockRejectedValue(new Error("no network"));
  await maybeNotifyUpdate();
  expect(fetchRelease.mock.calls.length).toBe(1);
  expect(printedErrors()).toBe("");
});

test("maybeNotifyUpdate — silent on malformed state file", async () => {
  await writeState("not json{{");
  await maybeNotifyUpdate();
  expect(printedErrors()).toBe("");
});

test("maybeNotifyUpdate — skips network when checked within 24h, shows cached newer version", async () => {
  await writeState(checkedAgo(HOUR_MS, "9.9.9"));
  await maybeNotifyUpdate();
  expect(fetchRelease.mock.calls.length).toBe(0);
  expect(printedErrors().includes("9.9.9")).toBe(true);
  expect(printedErrors().includes("new version")).toBe(true);
});

test("maybeNotifyUpdate — skips cached older version within 24h", async () => {
  await writeState(checkedAgo(HOUR_MS, "0.4.1"));
  await maybeNotifyUpdate();
  expect(fetchRelease.mock.calls.length).toBe(0);
  expect(printedErrors()).toBe("");
});

test("isNewerVersion compares semantic versions correctly", () => {
  const cases: Array<[string, string, boolean]> = [
    ["0.6.0", "0.6.0", false],
    ["0.4.1", "0.6.0", false],
    ["1.0.0", "0.9.9", true],
    ["0.5", "0.6.0", false],
    ["0.5.1-beta.2", "0.5.1-beta.1", true],
    ["0.5.1", "0.5.1-beta.2", true],
    ["0.5.1-beta.1", "0.5.1", false],
    ["invalid", "0.6.0", false],
  ];

  for (const [candidate, current, expected] of cases) {
    expect(
      isNewerVersion(candidate, current),
      `${candidate} and ${current}`,
    ).toStrictEqual(expected);
  }
});

test("maybeNotifyUpdate — re-checks after 24h and updates state", async () => {
  await writeState(checkedAgo(25 * HOUR_MS, "0.3.0"));
  await maybeNotifyUpdate();
  const state = JSON.parse(await fs.readFile(stateFile, "utf8"));
  expect(state.latestVersion).toBe("0.7.1");
  const lastChecked = new Date(state.lastChecked).getTime();
  expect(Date.now() - lastChecked < 60_000).toBe(true);
});
