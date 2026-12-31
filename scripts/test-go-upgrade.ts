// test-go-upgrade.ts — checks that nothing is lost when modmux 0.9.0 upgrades to
// another program, such as the Go one, and when the user goes back.
//
//   node scripts/test-go-upgrade.ts <0.9.0 program> <new program> <its version> <store>
//
// <store> is where the sign-in must be: keychain, credential-manager, keyring or
// file. The steps are those of specs/033-go-exploration/README.md.
//
// It replaces the sign-in and the login service of the user who runs it, so it
// refuses to run anywhere but on GitHub's own runners, or in a container that
// sets MODMUX_DISPOSABLE.

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import {
  isRunning,
  prepareCommands,
  runTests,
  waitForHealth,
} from "./compiled-modmux.ts";
import { sha256Of, startFakeGitHub } from "./fake-github.ts";

const OLD_VERSION = "0.9.0";
const PORT = 11435;
const FIRST_TOKEN = "ghp_made_up_first";
const SECOND_TOKEN = "ghp_made_up_second";
const isWindows = process.platform === "win32";
const modmuxDir = join(homedir(), ".modmux");
const configFile = join(modmuxDir, "config.json");
const tokenFile = join(modmuxDir, "tokens.json");

const { GITHUB_ACTIONS, RUNNER_ENVIRONMENT, MODMUX_DISPOSABLE } = process.env;
const isGitHubRunner =
  GITHUB_ACTIONS === "true" && RUNNER_ENVIRONMENT === "github-hosted";
const isContainer = existsSync("/.dockerenv") && MODMUX_DISPOSABLE === "true";
if (!isGitHubRunner && !isContainer) {
  throw new Error("This test only runs where everything can be thrown away.");
}
if (existsSync(modmuxDir)) throw new Error(`${modmuxDir} exists already.`);

const [oldProgram, newProgram, newVersion, store] = process.argv.slice(2);
if (!store) throw new Error("See the top of this file for the arguments");

/** What modmux must keep. The agents' files exist before modmux changes them. */
const SETTINGS = {
  logLevel: "debug",
  modelMap: { "my-alias": "gpt-4o" },
  updates: { checkEnabled: false },
  autoRouting: { enabled: true },
  settingOfAnotherVersion: { kept: true },
};
const AGENT_FILES = {
  "claude-code": {
    path: join(homedir(), ".claude", "settings.json"),
    contents: '{\n  "theme": "dark"\n}\n',
  },
  codex: {
    path: join(homedir(), ".codex", "config.toml"),
    contents: 'model = "gpt-4o"\n',
  },
};
const agents = Object.keys(AGENT_FILES);

const SERVICE_FILES: Partial<Record<NodeJS.Platform, string>> = {
  darwin: join(homedir(), "Library/LaunchAgents/com.modmux.modmux.plist"),
  linux: join(homedir(), ".config/systemd/user/modmux.service"),
};

const dir = await mkdtemp(join(tmpdir(), "modmux-upgrade-"));
const programDir = join(dir, "bin");
const program = join(programDir, isWindows ? "modmux.exe" : "modmux");
await mkdir(programDir);
await copyFile(oldProgram, program);
await mkdir(modmuxDir);
await writeFile(configFile, JSON.stringify(SETTINGS));
for (const { path, contents } of Object.values(AGENT_FILES)) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents);
}

const github = await startFakeGitHub(dir);
github.accounts = { [FIRST_TOKEN]: "first", [SECOND_TOKEN]: "second" };
const env = {
  ...(process.env as Record<string, string>),
  ...github.env,
  PATH: [await browserStandIns(), programDir, process.env.PATH].join(delimiter),
};
const { modmux, expectModmux } = prepareCommands(program, env);

/** Signing in opens a browser, which nothing here needs. */
async function browserStandIns(): Promise<string> {
  const standIns = join(dir, "stand-ins");
  await mkdir(standIns);
  for (const name of ["open", "xdg-open"]) {
    await writeFile(join(standIns, name), "#!/bin/sh\n");
    await chmod(join(standIns, name), 0o755);
  }
  return standIns;
}

/** Signs in with GitHub's device code in TypeScript, and with stdin in Go. */
async function signIn(token: string): Promise<void> {
  github.signInToken = token;
  const child = spawn(program, ["auth", "login", "--with-token"], {
    env,
    stdio: ["pipe", "inherit", "inherit"],
    // 0.9.0 starts PowerShell twice, which took 60 seconds on a Windows runner.
    timeout: 180_000,
  });
  child.stdin.end(`${token}\n`);
  const [code] = await once(child, "exit");
  assert.equal(code, 0, "Signing in failed");
}

/** systemd refuses a sixth start within 10 seconds, which only a test is fast enough for. */
function forgetEarlierStarts(): void {
  if (process.platform !== "linux") return;
  try {
    const args = ["--user", "reset-failed", "modmux.service"];
    execFileSync("systemctl", args, { stdio: "ignore" });
  } catch {
    // The service is not installed.
  }
}

/** Has the installed modmux upgrade itself from a made-up release. */
async function upgrade(): Promise<void> {
  forgetEarlierStarts();
  const contents = await readFile(newProgram);
  const platform = isWindows ? "windows" : process.platform;
  const extension = isWindows ? ".exe" : "";
  github.release = {
    tag: `v${newVersion}`,
    assetName: `modmux-${platform}-${process.arch}${extension}`,
    program: contents,
    sha256: sha256Of(contents),
  };
  await expectModmux(["upgrade"], {
    code: 0,
    says: `Modmux upgraded to v${newVersion}`,
  });
  github.release = null;
}

/** Goes back as the spec says: put the old file in place, then restart. */
async function goBack(): Promise<void> {
  forgetEarlierStarts();
  if (isWindows) {
    // Windows does not overwrite a running program, but lets it be renamed.
    await rename(program, `${program}.upgrade-old-by-hand`);
  } else {
    await rm(program);
  }
  await copyFile(oldProgram, program);
  await expectModmux(["restart"], { code: 0, says: "Modmux is running on" });
}

async function expectVersion(version: string): Promise<number> {
  const health = await waitForHealth(PORT);
  assert.equal(health.version, version);
  await expectModmux(["--version"], { code: 0, says: `Modmux v${version}` });
  return health.pid;
}

async function expectSignedIn(account: "first" | "second"): Promise<void> {
  const { code, output } = await modmux(["auth"]);
  assert.equal(code, 0);
  assert.match(output, /Auth status: authenticated/);
  // Uses the saved token to ask the made-up Copilot.
  await expectModmux(["models"], { code: 0, says: "gpt-4o" });
  assert.match(output, /Expires : \d{4}-\d\d-\d\d \((29|30) days\)/);
  // The Go program does not ask GitHub for the name of the account.
  if (output.includes("Account")) assert.match(output, new RegExp(account));
  const inFile = await readFile(tokenFile, "utf8").catch(() => "{}");
  assert.equal(
    "copilot" in JSON.parse(inFile),
    store === "file",
    `The token file is ${inFile.replace(/ghp_\w+/, "...")}`,
  );
}

async function expectSettingsKept(): Promise<void> {
  const config = JSON.parse(await readFile(configFile, "utf8"));
  assert.equal(config.logLevel, SETTINGS.logLevel);
  assert.deepEqual(config.modelMap, SETTINGS.modelMap);
  assert.equal(config.updates.checkEnabled, false);
  assert.equal(config.autoRouting.enabled, true);
  assert.deepEqual(
    config.settingOfAnotherVersion,
    SETTINGS.settingOfAnotherVersion,
  );
  assert.deepEqual(
    config.agents.map(({ agentName }: { agentName: string }) => agentName),
    agents,
  );
}

let configuredFiles = "";
const readConfiguredFiles = async () =>
  JSON.stringify(
    await Promise.all(
      Object.values(AGENT_FILES).flatMap(({ path }) => [
        readFile(path, "utf8"),
        readFile(`${path}.modmux-backup`, "utf8"),
      ]),
    ),
  );

let serviceFile = "";
/** How the system starts the service: a file, or a scheduled task on Windows. */
const readServiceFile = async () => {
  const path = SERVICE_FILES[process.platform];
  if (path) return await readFile(path, "utf8");
  const system32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  const run = (name: string, ...args: string[]) =>
    execFileSync(join(system32, name), args, { encoding: "utf8" });
  const sid = /S-1-[\d-]+/.exec(run("whoami.exe", "/user"))?.[0];
  return run("schtasks.exe", "/query", "/tn", `modmux-${sid}`, "/xml");
};

/** Everything that an upgrade or going back must keep. */
async function expectNothingLost(
  version: string,
  account: "first" | "second",
  service: "Installed" | "Not installed",
): Promise<number> {
  const pid = await expectVersion(version);
  await expectSignedIn(account);
  await expectSettingsKept();
  assert.equal(await readConfiguredFiles(), configuredFiles);
  const { code, output } = await modmux(["status"]);
  assert.equal(code, 0);
  assert.match(output, new RegExp(`Service: +${service}\n`));
  assert.match(output, new RegExp(`Running at http://localhost:${PORT}\n`));
  assert.match(output, new RegExp(`Agents: +${agents.join(", ")}\n`));
  assert.match(output, /Copilot: +Authenticated/);
  if (service === "Installed") {
    assert.equal(await readServiceFile(), serviceFile);
  }
  return pid;
}

async function expectStopAndStart(): Promise<void> {
  forgetEarlierStarts();
  const { pid } = await waitForHealth(PORT);
  await expectModmux(["stop"], { code: 0, says: "Modmux stopped." });
  assert.ok(!isRunning(pid), "The process still runs");
  await expectModmux(["start"], { code: 0, says: "Modmux is running on" });
  await expectModmux(["start"], { code: 0, says: "already running" });
}

/** Shows which programs may read the Keychain entry without asking. */
function showKeychainAccess(): void {
  if (process.platform !== "darwin") return;
  const dump = execFileSync("security", ["dump-keychain", "-a"], {
    encoding: "utf8",
  });
  const entry = dump
    .split(/^keychain: /m)
    .find((text) => text.includes('"svce"<blob>="modmux"'));
  console.log(entry?.replace(/^/gm, "    | "));
}

const tests = {
  async "0.9.0: signs in, configures agents and starts in the background"() {
    await signIn(FIRST_TOKEN);
    showKeychainAccess();
    await expectModmux(["start"], { code: 0, says: "Modmux is running on" });
    await waitForHealth(PORT);
    for (const agent of agents) {
      await expectModmux(["configure", agent], {
        code: 0,
        says: "configured",
      });
    }
    configuredFiles = await readConfiguredFiles();
    await expectNothingLost(OLD_VERSION, "first", "Not installed");
  },

  async "upgrades the background process"() {
    const { pid } = await waitForHealth(PORT);
    await upgrade();
    const newPid = await expectNothingLost(
      newVersion,
      "first",
      "Not installed",
    );
    assert.notEqual(newPid, pid);
    assert.ok(!isRunning(pid), "0.9.0 still runs");
    await expectStopAndStart();
  },

  async "goes back with the background process"() {
    const { pid } = await waitForHealth(PORT);
    await goBack();
    await expectNothingLost(OLD_VERSION, "first", "Not installed");
    assert.ok(!isRunning(pid), "The new version still runs");
  },

  async "0.9.0: installs the login service"() {
    await expectModmux(["install-service"], {
      code: 0,
      says: "Modmux is running on",
    });
    serviceFile = await readServiceFile();
    await expectNothingLost(OLD_VERSION, "first", "Installed");
  },

  async "upgrades the login service"() {
    const { pid } = await waitForHealth(PORT);
    await upgrade();
    await expectNothingLost(newVersion, "first", "Installed");
    assert.ok(!isRunning(pid), "0.9.0 still runs");
    await expectStopAndStart();
    const leftovers = (await readdir(programDir)).filter(
      (name) => name !== basename(program),
    );
    assert.deepEqual(leftovers, []);
  },

  async "goes back with the login service"() {
    const { pid } = await waitForHealth(PORT);
    await goBack();
    await expectNothingLost(OLD_VERSION, "first", "Installed");
    assert.ok(!isRunning(pid), "The new version still runs");
    await expectModmux(["configure", "codex"], {
      code: 0,
      says: "already configured",
    });
  },

  async "0.9.0 reads what the new version saved and installed"() {
    await upgrade();
    await signIn(SECOND_TOKEN);
    showKeychainAccess();
    await expectNothingLost(newVersion, "second", "Installed");
    await expectModmux(["install-service"], {
      code: 0,
      says: "Modmux is running on",
    });
    // Also checks that both versions install the same service.
    await expectNothingLost(newVersion, "second", "Installed");
    await goBack();
    await expectNothingLost(OLD_VERSION, "second", "Installed");
    await expectStopAndStart();
  },

  async "the new version removes what 0.9.0 saved and installed"() {
    await signIn(FIRST_TOKEN);
    await upgrade();
    await expectModmux(["auth", "logout"], { code: 0, says: "Logged out." });
    const { pid } = await waitForHealth(PORT);
    await expectModmux(["uninstall-service"], { code: 0, says: "removed" });
    assert.ok(!isRunning(pid), "The process still runs");
    await rm(program);
    await copyFile(oldProgram, program);
    await expectModmux(["auth"], { code: 0, says: "not authenticated" });
    await expectModmux(["status"], { code: 1, says: "Not installed" });
  },

  async "0.9.0 gives the agents their own files back"() {
    for (const agent of agents) {
      await expectModmux(["unconfigure", agent], {
        code: 0,
        says: "unconfigured",
      });
    }
    for (const { path, contents } of Object.values(AGENT_FILES)) {
      assert.equal(await readFile(path, "utf8"), contents);
    }
  },
};

const passed = await runTests(tests, join(modmuxDir, "modmux.log"));
process.exit(passed ? 0 : 1);
