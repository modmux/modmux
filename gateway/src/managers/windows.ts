import {
  createDirectory,
  getEnv,
  type ProcessResult,
  readTextFile,
  remove,
  runProcess,
  sendSignal,
  writeFile,
} from "@modmux/platform";
import { join } from "@std/path";
import { findFirstBinary } from "../process.ts";
import type {
  ServiceInstallOptions,
  ServiceInstallResult,
  ServiceUninstallResult,
} from "../autostart.ts";
import type { ServiceManager } from "./interfaces.ts";
import { waitUntilStopped } from "./wait-until-stopped.ts";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const TASK_NAME = "modmux";
const TASK_LOCATION = `Task Scheduler: ${TASK_NAME}`;
/** SCHED_S_TASK_RUNNING. The status text is translated, but this code is not. */
const TASK_RUNNING = "267009";
/** Versions up to 0.8.0 registered a Windows service, which needed Deno. */
const OLDER_SERVICE_NAME = "modmux";

// ---------------------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------------------

function homeDir(override?: string): string {
  return override ?? getEnv("USERPROFILE") ?? getEnv("HOME") ?? ".";
}

function schtasks(action: string, ...args: string[]): Promise<ProcessResult> {
  return runProcess("schtasks.exe", [`/${action}`, "/tn", TASK_NAME, ...args]);
}

async function runSchtasks(action: string, ...args: string[]): Promise<void> {
  const { success, code, stderr } = await schtasks(action, ...args);
  if (!success) {
    throw new Error(
      `schtasks /${action} failed (exit ${code}): ${stderr.trim()}`,
    );
  }
}

/** The user's SID, which unlike their name is plain ASCII and never ambiguous. */
async function currentUserSid(): Promise<string> {
  // Git for Windows can put its own whoami on PATH.
  const whoami = join(
    getEnv("SystemRoot") ?? "C:\\Windows",
    "System32",
    "whoami.exe",
  );
  const { stdout } = await runProcess(whoami, ["/user", "/fo", "csv", "/nh"]);
  const sid = /S-1-[\d-]+/.exec(stdout)?.[0];
  if (!sid) throw new Error("Could not determine the current Windows user");
  return sid;
}

/** Also escapes non-ASCII text, so the encoding of the file does not matter. */
function escapeXml(text: string): string {
  return text.replace(
    /[^\x20-\x7e]|[&<>"]/gu,
    (char) => `&#${char.codePointAt(0)};`,
  );
}

/**
 * A task that starts the daemon when the user signs in. A Windows service would
 * need administrator rights, and could not read the user's saved GitHub token.
 *
 * `conhost --headless` keeps the daemon from opening a console window. Tasks
 * otherwise stop after 3 days or on battery power, and run at low priority.
 */
function generateTask(
  userSid: string,
  binaryPath: string,
  pidFile: string,
): string {
  const args = `--headless "${binaryPath}" --daemon --pid-file "${pidFile}"`;
  return `<?xml version="1.0"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Modmux: GitHub Copilot gateway for coding agents</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <UserId>${userSid}</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${userSid}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>5</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>conhost.exe</Command>
      <Arguments>${escapeXml(args)}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

/** Returns whether there was an older service. Throws if it cannot be removed. */
async function removeOlderService(): Promise<boolean> {
  const query = await runProcess("sc.exe", ["query", OLDER_SERVICE_NAME]);
  if (!query.success) return false;
  await runProcess("sc.exe", ["stop", OLDER_SERVICE_NAME]);
  const { success } = await runProcess("sc.exe", [
    "delete",
    OLDER_SERVICE_NAME,
  ]);
  if (!success) {
    throw new Error(
      "The Windows service from an older version is still installed. " +
        `Run this as an administrator, then try again: sc.exe delete ${OLDER_SERVICE_NAME}`,
    );
  }
  return true;
}

// ---------------------------------------------------------------------------
// WindowsServiceManager
// ---------------------------------------------------------------------------

export class WindowsServiceManager implements ServiceManager {
  readonly #home: string;

  constructor(home?: string) {
    this.#home = homeDir(home);
  }

  #pidFile(home = this.#home): string {
    return join(home, ".modmux", "service.pid");
  }

  async isInstalled(): Promise<boolean> {
    return (await schtasks("query")).success;
  }

  async isRunning(): Promise<boolean> {
    const { stdout } = await schtasks("query", "/v", "/fo", "csv", "/nh");
    return stdout.includes(`"${TASK_RUNNING}"`);
  }

  async install(
    opts: ServiceInstallOptions = {},
  ): Promise<ServiceInstallResult> {
    const modmuxPath = await findFirstBinary(["modmux"]);
    if (!modmuxPath && !opts.dryRun) {
      throw new Error(
        "'modmux' is not installed globally. Run: deno task install",
      );
    }

    const binaryPath = modmuxPath ?? "modmux";
    const result = {
      installed: true,
      binaryPath,
      configPath: TASK_LOCATION,
      configContent: generateTask(
        await currentUserSid(),
        binaryPath,
        this.#pidFile(opts.home),
      ),
    };
    if (opts.dryRun) return result;

    await removeOlderService();
    if (await this.isInstalled()) return { ...result, installed: false };

    const dir = join(opts.home ?? this.#home, ".modmux");
    const taskFile = join(dir, "windows-task.xml");
    await createDirectory(dir);
    await writeFile(taskFile, result.configContent);
    try {
      await runSchtasks("create", "/xml", taskFile);
    } finally {
      await remove(taskFile);
    }
    await this.start();
    return result;
  }

  async uninstall(
    opts: ServiceInstallOptions = {},
  ): Promise<ServiceUninstallResult> {
    const installed = await this.isInstalled();
    if (opts.dryRun) return { removed: installed };
    if (installed) {
      await this.stop();
      await runSchtasks("delete", "/f");
    }
    const hadOlderService = await removeOlderService();
    return { removed: installed || hadOlderService };
  }

  async start(): Promise<void> {
    await runSchtasks("run");
  }

  async stop(): Promise<void> {
    // Ending the task ends conhost, but leaves the daemon inside it running. The
    // PID is only trusted while the task runs: it could be reused after that.
    if (await this.isRunning()) await this.#endDaemon();
    // Fails if the task has already ended, which is not an error here.
    await schtasks("end");
    await waitUntilStopped(async () => !(await this.isRunning()));
  }

  async #endDaemon(): Promise<void> {
    try {
      const pid = parseInt(await readTextFile(this.#pidFile()), 10);
      if (!isNaN(pid)) sendSignal(pid, "SIGTERM");
      await remove(this.#pidFile());
    } catch {
      // The daemon has not started yet, or has already ended.
    }
  }
}
