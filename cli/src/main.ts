import {
  args,
  createDirectory,
  execPath,
  exit,
  os,
  pid,
  readTextFile,
  requireTrustedCertificates,
  stdoutIsTerminal,
  writeFile,
} from "@modmux/platform";
import {
  authenticate,
  getGitHubUsername,
  getStoredToken,
  isTokenValid,
  logout,
} from "./auth.ts";
import { dirname } from "@std/path";
import { VERSION } from "./version.ts";
import {
  confirmServiceStarted,
  reportRetryingService,
  startService,
} from "./start-service.ts";
import { upgrade } from "./upgrade.ts";
import { checkForNewerVersion, maybeNotifyUpdate } from "./update-check.ts";
import { removeMiseRestartHook } from "./mise-hook.ts";
import { removeReplacedExecutables } from "./replace-executable.ts";
import { formatStatus, getServiceState } from "../../gateway/src/status.ts";
import {
  getDaemonManager,
  getServiceManager,
} from "../../gateway/src/managers/mod.ts";
import { detectAll } from "../../gateway/src/detector.ts";
import { AGENT_REGISTRY, getAgent } from "../../gateway/src/registry.ts";
import { loadConfig, saveConfig } from "../../gateway/src/store.ts";
import type { ModmuxConfig } from "../../gateway/src/store.ts";
import {
  configureAgent,
  isAgentConfigured,
  replaceRefusedAuto,
  unconfigureAgent,
  verifyAgentConfig,
} from "../../gateway/src/config.ts";
import {
  buildSettingsRows,
  buildTUIState,
  clearScreen,
  renderFull,
  showCursor,
} from "../../gateway/src/render.ts";
import { keypress, mapKey } from "../../gateway/src/input.ts";
import { fetchModelList } from "../../providers/src/models.ts";
import { getLogPath, log } from "../../gateway/src/log.ts";
import {
  forgetSignInInRunningModmux,
  type RunningModmux,
  startServer,
  tokenFromVariable,
} from "@modmux/gateway";

export { authenticate, getStoredToken, isTokenValid } from "./auth.ts";
export type { AuthToken } from "../../gateway/src/token.ts";
export { VERSION };

const APP_NAME = "Modmux";
const CANONICAL_CLI_NAME = "modmux";
const HOW_CODEX_CHOOSES_A_MODEL =
  "Codex uses the model you choose with /model in Codex, or else its own default. Prices differ between models.";
const HOW_TO_SIGN_IN_AND_START = `Run '${CANONICAL_CLI_NAME} auth login', then '${CANONICAL_CLI_NAME} start'.`;

function showHelp() {
  console.log(
    `
${APP_NAME} - GitHub Copilot gateway

Usage: ${CANONICAL_CLI_NAME} [COMMAND] [OPTIONS]

Commands:
  (none)               Open the interactive TUI
  start                Start the background proxy service
  stop                 Stop the background proxy service
  restart              Restart the background proxy service
  status               Show service and auth status
  auth                 Show authentication status
  auth login           Authenticate (or re-authenticate) with GitHub
  auth logout          Remove stored credentials
  configure <agent>    Configure an agent to use ${APP_NAME}
  unconfigure <agent>  Revert agent configuration
  doctor               Scan and report all agent states
  models               List available Copilot model IDs
  model-policy [mode]  Show or set model mapping policy (compatible|strict)
  install-service      Register daemon with OS login service manager
  uninstall-service    Remove daemon from OS login service manager
  upgrade              Upgrade modmux to the latest release

Options:
  --help, -h           Show this help message
  --version, -v        Show version
`.trim(),
  );
}

function showVersion() {
  console.log(`${APP_NAME} v${VERSION}`);
}

async function cmdAuth(sub: string | undefined): Promise<void> {
  if (sub === "login") {
    // Do NOT logout() before authenticate() — if auth fails, the existing
    // token must remain intact. authenticate() calls store.save() on success,
    // which overwrites the stored token atomically.
    try {
      await signIn();
      console.log("Authenticated successfully.");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Error: Authentication failed: ${message}`);
      exit(1);
    }
    if (await daemonTokenFromVariable()) {
      console.log(
        "MODMUX_GITHUB_TOKEN is set, so modmux uses that token instead of this sign-in.",
      );
    }
    return;
  }

  if (sub === "logout") {
    await cmdLogout();
    return;
  }

  if (sub !== undefined && sub !== "status") {
    console.error(`Error: Unknown auth subcommand '${sub}'.`);
    console.error(`Usage: ${CANONICAL_CLI_NAME} auth [login|logout|status]`);
    exit(1);
  }

  // status (default)
  const variableToken = await daemonTokenFromVariable();
  if (variableToken) {
    console.log("Auth status: using the token in MODMUX_GITHUB_TOKEN");
    const username = await getGitHubUsername(variableToken);
    if (username) console.log(`  Account : ${username}`);
    return;
  }

  const token = await readStoredToken();
  if (token === "unreadable") exit(1);
  if (!token || !isTokenValid(token)) {
    console.log("Auth status: not authenticated");
    console.log(`\nRun '${CANONICAL_CLI_NAME} auth login' to authenticate.`);
    return;
  }

  const expiresDate = new Date(token.expiresAt);
  const daysLeft = Math.floor(
    (token.expiresAt - Date.now()) / (1000 * 60 * 60 * 24),
  );
  const expiresStr = expiresDate.toISOString().slice(0, 10);

  const username = await getGitHubUsername(token.accessToken);

  console.log("Auth status: authenticated");
  if (username) console.log(`  Account : ${username}`);
  console.log(
    `  Expires : ${expiresStr} (${daysLeft} day${daysLeft !== 1 ? "s" : ""})`,
  );
}

/** Signs in, and makes a running modmux use the new account. */
async function signIn(): Promise<void> {
  await authenticate();
  try {
    if ((await forgetSignInInRunningModmux()) !== "uses-token-variable") return;
    console.log(
      `The running ${APP_NAME} still uses the token in MODMUX_GITHUB_TOKEN. To use this sign-in, remove that variable, then run '${CANONICAL_CLI_NAME} restart'.`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.log(
      `${message} Then run '${CANONICAL_CLI_NAME} start' to use this sign-in.`,
    );
  }
}

async function cmdLogout(): Promise<void> {
  const problems: string[] = [];
  try {
    await logout();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    problems.push(`Could not delete your saved sign-in: ${message}`);
  }

  // Even if the sign-in stays: when it cannot be read, this still ends access.
  let runningModmux: RunningModmux | undefined;
  try {
    runningModmux = await forgetSignInInRunningModmux();
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }

  if (problems.length > 0) {
    for (const problem of problems) console.error(`Error: ${problem}`);
    exit(1);
  }
  console.log(
    `Logged out. Run '${CANONICAL_CLI_NAME} auth login' to re-authenticate.`,
  );
  if (runningModmux === "uses-token-variable") {
    console.log(
      `${APP_NAME} is still running with the token in MODMUX_GITHUB_TOKEN. Run '${CANONICAL_CLI_NAME} stop' to end that.`,
    );
  } else if (runningModmux === "forgot") {
    console.log(
      `${APP_NAME} is still running, but agents cannot use it until you sign in again.`,
    );
  }
}

async function readStoredToken(): Promise<
  Awaited<ReturnType<typeof getStoredToken>> | "unreadable"
> {
  try {
    return await getStoredToken();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Error: Could not read your saved sign-in: ${message}`);
    await log("error", `Could not read your saved sign-in: ${message}`);
    // On macOS, a new sign-in could not be saved either.
    if (os !== "darwin") {
      console.error(`Run '${CANONICAL_CLI_NAME} auth login' to sign in again.`);
    }
    return "unreadable";
  }
}

/** Returns false if there is no GitHub token to use, and none was added. */
export async function ensureAuthenticated(): Promise<boolean> {
  return tokenFromVariable() !== undefined || (await ensureSignedIn());
}

/** The login service does not get the variables of the shell that starts it. */
async function daemonTokenFromVariable(): Promise<string | undefined> {
  const token = tokenFromVariable();
  if (!token || (await getServiceManager().isInstalled())) return undefined;
  return token;
}

async function ensureDaemonCanStart(): Promise<boolean> {
  return (
    (await daemonTokenFromVariable()) !== undefined || (await ensureSignedIn())
  );
}

async function exitUnlessDaemonCanStart(): Promise<void> {
  if (await ensureDaemonCanStart()) return;
  if (await getServiceManager().isInstalled()) await reportRetryingService();
  exit(1);
}

/** Starts a sign-in if no valid one is saved. */
async function ensureSignedIn(): Promise<boolean> {
  const stored = await readStoredToken();
  if (stored === "unreadable") return false;
  if (isTokenValid(stored)) {
    return true;
  }
  try {
    await signIn();
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Error: Authentication failed: ${message}`);
    return false;
  }
}

async function cmdStart(): Promise<void> {
  await exitUnlessDaemonCanStart();
  if (await getServiceManager().isInstalled()) {
    // A mistake in it would keep the service from starting.
    await loadConfig();
    await startService();
  } else {
    const result = await getDaemonManager().start();
    if (result.already) {
      console.log(
        `${APP_NAME} is already running on http://localhost:${result.port}`,
      );
    } else {
      console.log(`${APP_NAME} is running on http://localhost:${result.port}`);
    }
  }
}

/** Runs a command. If it throws, shows the message and exits with code 1. */
async function exitOnError(command: () => Promise<void>): Promise<void> {
  try {
    await command();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Error: ${message}`);
    exit(1);
  }
}

async function cmdStop(): Promise<void> {
  const svc = getServiceManager();
  const dm = getDaemonManager();
  const serviceInstalled = await svc.isInstalled();
  if (serviceInstalled) {
    await svc.stop();
    console.log(`${APP_NAME} stopped.`);
  } else {
    const stopped = await dm.stop();
    if (stopped) {
      console.log(`${APP_NAME} stopped.`);
    } else {
      console.log(`${APP_NAME} is not running.`);
    }
  }
}

async function cmdRestart(): Promise<void> {
  // A sign-in that cannot be read must not leave a working gateway stopped.
  await exitUnlessDaemonCanStart();
  const svc = getServiceManager();
  const daemonStopped = await getDaemonManager().stop();
  const serviceInstalled = await svc.isInstalled();
  const serviceStopped = serviceInstalled && (await svc.isRunning());
  if (serviceInstalled) await svc.stop();
  if (daemonStopped || serviceStopped) console.log(`${APP_NAME} stopped.`);
  await cmdStart();
}

/** Where agents should send requests: the running daemon, or else the config. */
async function activePort(config: { port: number }): Promise<number> {
  return (await getDaemonManager().getPort()) ?? config.port;
}

async function cmdStatus(): Promise<void> {
  const [state, config] = await Promise.all([
    getServiceState(),
    loadConfig().catch(() => null),
  ]);
  const agentNames = config?.agents.map((a) => a.agentName) ?? [];
  console.log(formatStatus(state, agentNames, VERSION));
  exit(state.running ? 0 : 1);
}

async function cmdConfigure(agentName: string | undefined): Promise<void> {
  if (!agentName) {
    console.error("Error: 'configure' requires an agent name.");
    console.error(`Usage: ${CANONICAL_CLI_NAME} configure <agent>`);
    exit(1);
  }

  if (agentName === "cline") {
    console.error(
      `Error: ${APP_NAME} no longer configures Cline. To connect it yourself, or to undo an earlier setup, see https://github.com/modmux/modmux/blob/main/docs/troubleshooting.md#cline`,
    );
    exit(1);
  }
  if (!getAgent(agentName)) {
    console.error(`Error: Unknown agent "${agentName}".`);
    console.error(
      `Valid agents: ${AGENT_REGISTRY.map(({ name }) => name).join(", ")}`,
    );
    exit(1);
  }

  let config = await loadConfig();

  const existingEntry = config.agents.find((a) => a.agentName === agentName);
  if (existingEntry) {
    const verified = await verifyAgentConfig(existingEntry);
    if (verified) {
      console.log(`${agentName} is already configured.`);
      if (agentName === "codex" && (await replaceRefusedAuto(config))) {
        console.log('It no longer asks for the model "auto", which is off.');
        console.log(HOW_CODEX_CHOOSES_A_MODEL);
      }
      exit(0);
    }
    // Config file is missing or broken — unconfigure and re-apply below
    await unconfigureAgent(agentName, config);
    config = await loadConfig();
  }

  let entry;
  try {
    entry = await configureAgent(agentName, await activePort(config), config);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Error: ${message}`);
    exit(1);
  }

  const isValid = entry.validatedAt !== null;
  console.log(
    isValid
      ? `${agentName} configured.`
      : `${agentName} configured, but validation failed: proxy may not be running.`,
  );
  if (agentName === "codex") console.log(HOW_CODEX_CHOOSES_A_MODEL);
  if (!isValid) exit(2);
}

async function cmdUnconfigure(agentName: string | undefined): Promise<void> {
  if (!agentName) {
    console.error("Error: 'unconfigure' requires an agent name.");
    console.error(`Usage: ${CANONICAL_CLI_NAME} unconfigure <agent>`);
    exit(1);
  }

  const config = await loadConfig();

  if (!isAgentConfigured(agentName, config)) {
    console.log(`${agentName} is not configured.`);
    exit(0);
  }

  try {
    await unconfigureAgent(agentName, config);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Error: ${message}`);
    exit(1);
  }

  console.log(`${agentName} unconfigured.`);
}

async function cmdDoctor(): Promise<void> {
  const divider = "──────────────────────────────────────────────";
  console.log(`${APP_NAME} Doctor`);
  console.log(divider);

  const config = await loadConfig();

  const verifications = await Promise.all(
    config.agents.map(async (a) => ({
      name: a.agentName,
      verified: await verifyAgentConfig(a),
    })),
  );
  const configuredAgents = new Set(
    verifications.filter((v) => v.verified).map((v) => v.name),
  );
  const misconfiguredAgents = new Set(
    verifications.filter((v) => !v.verified).map((v) => v.name),
  );

  const results = await detectAll();
  for (const { agent, state } of results) {
    const stateLabel = state.padEnd(12);
    let configStatus: string;
    if (configuredAgents.has(agent.name)) {
      configStatus = "configured ✓";
    } else if (misconfiguredAgents.has(agent.name)) {
      configStatus = "misconfigured !";
    } else {
      configStatus = "not configured";
    }
    console.log(`${agent.name.padEnd(16)}${stateLabel} ${configStatus}`);
  }
  for (const { agentName } of config.agents) {
    if (getAgent(agentName)) continue;
    console.log(
      `${agentName.padEnd(16)}no longer supported; undo its setup with: ${CANONICAL_CLI_NAME} unconfigure ${agentName}`,
    );
  }

  console.log(divider);

  // Show last 5 error-level lines from the log file
  const logPath = getLogPath();
  let lastErrors = "(none)";
  try {
    const raw = await readTextFile(logPath);
    const errorLines = raw
      .split("\n")
      .filter(Boolean)
      .filter((line) => {
        try {
          return JSON.parse(line).level === "error";
        } catch {
          return false;
        }
      })
      .slice(-5);
    if (errorLines.length > 0) lastErrors = errorLines.join("\n");
  } catch {
    // log file doesn't exist yet — that's fine
  }

  console.log(`Log: ${logPath}`);
  console.log(`Last 5 errors: ${lastErrors}`);
}

type StoredToken = Awaited<ReturnType<typeof readStoredToken>>;

/** The service ends by itself when it has no sign-in to use. */
async function reportInstalledServiceState(
  token: StoredToken,
  startedAt: number,
): Promise<void> {
  if (token === "unreadable") return;
  if (!isTokenValid(token)) {
    console.log(
      `${APP_NAME} is not running, because you are not signed in. ${HOW_TO_SIGN_IN_AND_START}`,
    );
    return;
  }
  await confirmServiceStarted(startedAt);
}

async function cmdInstallService(): Promise<void> {
  try {
    const token = await readStoredToken();
    const canServiceRun = token !== "unreadable" && isTokenValid(token);
    if (
      !canServiceRun &&
      ((await getDaemonManager().isRunning()) ||
        (await getServiceManager().isRunning()))
    ) {
      throw new Error(
        `${APP_NAME} is running, but to start again its login service needs a valid saved sign-in. Run '${CANONICAL_CLI_NAME} auth login', then try again. Nothing was changed.`,
      );
    }

    // Stop any running daemon before installing system service
    await getDaemonManager().stop();

    const startedAt = Date.now();
    const result = await getServiceManager().install();
    if (result.installed) {
      console.log(`${APP_NAME} service installed.`);
      console.log(`  Config: ${result.configPath}`);
      console.log(`  Binary: ${result.binaryPath}`);
      await reportInstalledServiceState(token, startedAt);
    } else {
      console.log(`${APP_NAME} service is already installed.`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Error: ${message}`);
    exit(1);
  }
}

async function cmdUninstallService(): Promise<void> {
  try {
    const result = await getServiceManager().uninstall();
    if (result.removed) {
      console.log(
        `${APP_NAME} service removed. The daemon will not start on next login.`,
      );
    } else {
      console.log(`${APP_NAME} service is not installed.`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Error: ${message}`);
    exit(1);
  }
}

async function cmdModels(): Promise<void> {
  const authenticated = await ensureAuthenticated();
  if (!authenticated) exit(1);

  const models = await fetchModelList();
  if (models.length === 0) {
    console.error("Error: Could not fetch model list from GitHub Copilot.");
    exit(1);
  }

  console.log("Available models (via GitHub Copilot):\n");
  for (const id of models) {
    console.log(`  ${id}`);
  }
  console.log(
    `\nRun '${CANONICAL_CLI_NAME} configure <agent>' to route an agent through ${APP_NAME}.`,
  );
}

async function cmdModelPolicy(policyArg: string | undefined): Promise<void> {
  const config = await loadConfig();

  if (!policyArg) {
    console.log(`Model mapping policy: ${config.modelMappingPolicy}`);
    return;
  }

  if (policyArg !== "compatible" && policyArg !== "strict") {
    console.error(
      `Error: Invalid model policy "${policyArg}". Use "compatible" or "strict".`,
    );
    exit(1);
  }

  if (config.modelMappingPolicy === policyArg) {
    console.log(`Model mapping policy already set to: ${policyArg}`);
    return;
  }

  await saveConfig({ ...config, modelMappingPolicy: policyArg });
  console.log(`Model mapping policy set to: ${policyArg}`);
}

async function runTUI(updateVersion: string | null): Promise<void> {
  const [serviceState, config, detectionResults] = await Promise.all([
    getServiceState(),
    loadConfig(),
    detectAll(),
  ]);

  const verifications = await Promise.all(
    config.agents.map(async (a) => ({
      name: a.agentName,
      verified: await verifyAgentConfig(a),
    })),
  );
  const configuredNames = new Set(
    verifications.filter((v) => v.verified).map((v) => v.name),
  );
  const misconfiguredNames = new Set(
    verifications.filter((v) => !v.verified).map((v) => v.name),
  );

  let state = buildTUIState(
    serviceState,
    detectionResults,
    configuredNames,
    misconfiguredNames,
    VERSION,
    updateVersion,
    config,
  );

  let currentConfig = config;

  renderFull(state);

  for await (const event of keypress()) {
    const key = mapKey(event);

    if (key === "CtrlC") {
      showCursor();
      break;
    }

    // --- Settings mode ---
    if (state.mode === "settings") {
      if (key === "Escape") {
        state = { ...state, mode: "agents" };
        renderFull(state);
        continue;
      }

      if (key === "Up") {
        if (state.settingsCursorIndex > 0) {
          state = {
            ...state,
            settingsCursorIndex: state.settingsCursorIndex - 1,
          };
          renderFull(state);
        }
        continue;
      }

      if (key === "Down") {
        if (state.settingsCursorIndex < state.settings.length - 1) {
          state = {
            ...state,
            settingsCursorIndex: state.settingsCursorIndex + 1,
          };
          renderFull(state);
        }
        continue;
      }

      if (key === "Left" || key === "Right") {
        const row = state.settings[state.settingsCursorIndex];
        const currentIdx = row.options.indexOf(row.value);
        const len = row.options.length;
        const nextIdx =
          key === "Right"
            ? (currentIdx + 1) % len
            : (currentIdx - 1 + len) % len;
        const newValue = row.options[nextIdx];

        const updatedSettings = state.settings.map((s, i) =>
          i === state.settingsCursorIndex ? { ...s, value: newValue } : s,
        );

        currentConfig = applySettingChange(row.id, newValue, currentConfig);
        await saveConfig(currentConfig).catch(() => {});

        state = { ...state, settings: updatedSettings };
        renderFull(state);
        continue;
      }

      continue;
    }

    // --- Agents mode ---
    if (key === "Escape") {
      showCursor();
      break;
    }

    if (key === "Settings") {
      state = {
        ...state,
        mode: "settings",
        settings: buildSettingsRows(currentConfig),
        settingsCursorIndex: 0,
      };
      renderFull(state);
      continue;
    }

    if (key === "Up") {
      if (state.cursorIndex > 0) {
        state = { ...state, cursorIndex: state.cursorIndex - 1 };
        renderFull(state);
      }
      continue;
    }

    if (key === "Down") {
      if (state.cursorIndex < state.agents.length - 1) {
        state = { ...state, cursorIndex: state.cursorIndex + 1 };
        renderFull(state);
      }
      continue;
    }

    if (key === "Space") {
      const row = state.agents[state.cursorIndex];
      if (row.state !== "not-installed") {
        const agents = state.agents.map((a, i) =>
          i === state.cursorIndex ? { ...a, selected: !a.selected } : a,
        );
        state = { ...state, agents };
        renderFull(state);
      }
      continue;
    }

    if (key === "Enter") {
      clearScreen();

      let applyError = false;
      const freshConfig = await loadConfig();
      for (const row of state.agents) {
        const existingEntry = freshConfig.agents.find(
          (a) => a.agentName === row.name,
        );
        const isMisconfigured = existingEntry
          ? !(await verifyAgentConfig(existingEntry))
          : false;
        const wasConfigured = existingEntry !== undefined && !isMisconfigured;
        const wantsConfigured = row.selected;

        if (wantsConfigured && (!wasConfigured || isMisconfigured)) {
          try {
            let updated = await loadConfig();
            if (isMisconfigured) {
              await unconfigureAgent(row.name, updated);
              updated = await loadConfig();
            }
            await configureAgent(row.name, await activePort(updated), updated);
            console.log(`${row.name} configured.`);
            if (row.name === "codex") console.log(HOW_CODEX_CHOOSES_A_MODEL);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            console.error(`Error configuring ${row.name}: ${msg}`);
            applyError = true;
          }
        } else if (!wantsConfigured && existingEntry !== undefined) {
          try {
            const updated = await loadConfig();
            await unconfigureAgent(row.name, updated);
            console.log(`${row.name} unconfigured.`);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            console.error(`Error unconfiguring ${row.name}: ${msg}`);
            applyError = true;
          }
        }
      }

      showCursor();
      exit(applyError ? 1 : 0);
    }
  }
}

/**
 * Apply a single setting change to a config object and return the updated config.
 */
function applySettingChange(
  id: string,
  value: string,
  config: ModmuxConfig,
): ModmuxConfig {
  switch (id) {
    case "checkEnabled":
      return {
        ...config,
        updates: { ...config.updates, checkEnabled: value === "enabled" },
      };
    case "modelMappingPolicy":
      return {
        ...config,
        modelMappingPolicy: value as "compatible" | "strict",
      };
    case "logLevel":
      return {
        ...config,
        logLevel: value as "debug" | "info" | "warn" | "error",
      };
    default:
      return config;
  }
}

/**
 * Ends the daemon if it has no GitHub token to use. It never starts a sign-in:
 * only a command that a person runs may do that.
 */
async function endUnlessSignedIn(): Promise<void> {
  if (tokenFromVariable()) return;
  const token = await readStoredToken();
  if (token === "unreadable") exit(1);
  if (isTokenValid(token)) return;
  await log(
    "error",
    `Nobody is signed in, or the sign-in has expired, so the daemon did not start. ${HOW_TO_SIGN_IN_AND_START}`,
  );
  // After any other code, systemd would start the service again and again.
  exit(0);
}

/** Codex setups from Modmux 0.8.0 and earlier ask for the model "auto". */
async function repairCodexModel(): Promise<void> {
  try {
    await replaceRefusedAuto(await loadConfig());
  } catch (error) {
    await log("warn", `Could not check the model of Codex: ${String(error)}`);
  }
}

/** Runs the command in `args`. */
export async function main(): Promise<void> {
  requireTrustedCertificates();

  if (args.includes("--help") || args.includes("-h")) {
    showHelp();
    exit(0);
  }

  if (args.includes("--version") || args.includes("-v")) {
    showVersion();
    exit(0);
  }

  // --daemon flag: run as background service
  if (args.includes("--daemon")) {
    // A service manager that cannot end its own processes needs the PID.
    const pidFile = args[args.indexOf("--pid-file") + 1];
    if (args.includes("--pid-file") && pidFile) {
      try {
        await createDirectory(dirname(pidFile));
        await writeFile(pidFile, `${pid}\n`);
      } catch (error) {
        await log("warn", `Could not write ${pidFile}: ${String(error)}`);
      }
    }
    await endUnlessSignedIn();
    await repairCodexModel();
    try {
      const srv = await startServer();
      // Daemon stays alive until the server stops (e.g. on SIGTERM / shutdown).
      await srv.finished;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Error: ${message}`);
      await log("error", `The daemon stopped: ${message}`);
      exit(1);
    }
    return;
  }

  const subcommand = args[0];

  await removeMiseRestartHook();

  // Windows cannot delete a program while the upgrade that replaced it runs.
  if (os === "windows") await removeReplacedExecutables(execPath);

  // For the TUI, get the update version to display inline.
  // For all other commands (except upgrade), print the notice to stderr.
  const isTUI = subcommand === undefined && stdoutIsTerminal();
  if (subcommand !== "upgrade") {
    if (!isTUI) {
      await maybeNotifyUpdate();
    }
  }

  switch (subcommand) {
    case "start":
      await exitOnError(cmdStart);
      break;
    case "stop":
      await exitOnError(cmdStop);
      break;
    case "restart":
      await exitOnError(cmdRestart);
      break;
    case "status":
      await cmdStatus();
      break;
    case "auth":
      await exitOnError(() => cmdAuth(args[1]));
      break;
    case "configure":
      await cmdConfigure(args[1]);
      break;
    case "unconfigure":
      await cmdUnconfigure(args[1]);
      break;
    case "doctor":
      await cmdDoctor();
      break;
    case "models":
      await exitOnError(cmdModels);
      break;
    case "model-policy":
      await cmdModelPolicy(args[1]);
      break;
    case "install-service":
      await cmdInstallService();
      break;
    case "uninstall-service":
      await cmdUninstallService();
      break;
    case "upgrade":
      await upgrade();
      break;
    default:
      // T038: non-TTY bare invocation → print status and exit 0
      if (!stdoutIsTerminal()) {
        const [state, config] = await Promise.all([
          getServiceState(),
          loadConfig().catch(() => null),
        ]);
        const agentNames = config?.agents.map((a) => a.agentName) ?? [];
        console.log(formatStatus(state, agentNames, VERSION));
        exit(0);
      }
      // T037: TTY bare invocation → open TUI
      await runTUI(await checkForNewerVersion());
  }
}

if (import.meta.main) {
  await main();
}
