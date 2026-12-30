import {
  createDirectory,
  getEnv,
  pid as ownPid,
  processExists,
  type ProcessResult,
  readTextFile,
  remove,
  runProcess,
  sendSignal,
  writeFile,
} from "@modmux/platform";
import { join } from "@std/path";
import { isWindowsDaemon } from "../daemon-process.ts";
import { findServiceProgram } from "./service-program.ts";
import type {
  ServiceInstallOptions,
  ServiceInstallResult,
  ServiceUninstallResult,
} from "../autostart.ts";
import type { ServiceManager, ServiceProcess } from "./interfaces.ts";
import { waitUntilStopped } from "./wait-until-stopped.ts";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** SCHED_S_TASK_RUNNING. The status text is translated, but this code is not. */
const TASK_RUNNING = "267009";
/** ERROR_FILE_NOT_FOUND. schtasks uses it for a task that does not exist. */
const NOT_FOUND = 2;
/** An HRESULT, such as 0x80070002, holds the Windows error in these bits. */
const WINDOWS_ERROR_BITS = 0xffff;
/** Versions up to 0.8.0 registered a Windows service, which needed Deno. */
const OLDER_SERVICE_NAME = "modmux";
/** How long a daemon that just started can take to write its PID file. */
const PID_FILE_TIMEOUT_MS = 10_000;

// ---------------------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------------------

function homeDir(override?: string): string {
  return override ?? getEnv("USERPROFILE") ?? getEnv("HOME") ?? ".";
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
  const sc = (action: string) =>
    runProcess("sc.exe", [action, OLDER_SERVICE_NAME]);
  const isStopped = async () => (await sc("query")).stdout.includes("STOPPED");

  if (!(await sc("query")).success) return false;
  let stopped = await isStopped();
  if (!stopped && (await sc("stop")).success) {
    await waitUntilStopped(isStopped);
    stopped = true;
  }
  if (!stopped || !(await sc("delete")).success) {
    throw new Error(
      "The Windows service from an older version is still installed. Run these " +
        "as an administrator, then try again: " +
        `sc.exe stop ${OLDER_SERVICE_NAME}, then sc.exe delete ${OLDER_SERVICE_NAME}`,
    );
  }
  return true;
}

type TaskState = "running" | "stopped" | "not installed";

function schtasksError(action: string, result: ProcessResult): Error {
  return new Error(
    `schtasks /${action} failed (exit ${result.code}): ${result.stderr.trim()}`,
  );
}

// ---------------------------------------------------------------------------
// WindowsServiceManager
// ---------------------------------------------------------------------------

export class WindowsServiceManager implements ServiceManager {
  readonly #home: string;
  #taskName: Promise<string> | null = null;

  constructor(home?: string) {
    this.#home = homeDir(home);
  }

  #pidFile(): string {
    return join(this.#home, ".modmux", "service.pid");
  }

  /** Task names are shared by all users of the computer, so add the user. */
  #getTaskName(): Promise<string> {
    this.#taskName ??= currentUserSid().then((sid) => `modmux-${sid}`);
    return this.#taskName;
  }

  async #schtasks(action: string, ...args: string[]): Promise<ProcessResult> {
    const name = await this.#getTaskName();
    return runProcess("schtasks.exe", [`/${action}`, "/tn", name, ...args]);
  }

  async #runSchtasks(action: string, ...args: string[]): Promise<void> {
    const result = await this.#schtasks(action, ...args);
    if (!result.success) throw schtasksError(action, result);
  }

  /**
   * Returns null if the task does not exist. Throws if Windows does not tell, as
   * some managed computers block schtasks.
   */
  async #queryTask(): Promise<string | null> {
    try {
      const query = ["/v", "/fo", "csv", "/nh", "/hresult"];
      const result = await this.#schtasks("query", ...query);
      if ((result.code & WINDOWS_ERROR_BITS) === NOT_FOUND) return null;
      if (!result.success) throw schtasksError("query", result);
      return result.stdout;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Could not check the Modmux service: ${message}`);
    }
  }

  /** Throws if Windows does not tell. */
  async #readTaskState(): Promise<TaskState> {
    const task = await this.#queryTask();
    if (task === null) return "not installed";
    if (task.includes(`"${TASK_RUNNING}"`)) return "running";
    // The code can change while the task runs, for example at a second start.
    return (await this.#isDaemonRunning()) ? "running" : "stopped";
  }

  /** Whether the daemon that the task started runs. Throws if unknown. */
  async #isDaemonRunning(): Promise<boolean> {
    const pid = await this.#readDaemonPid();
    if (pid === null) return false;
    try {
      return await isWindowsDaemon(pid);
    } catch {
      if (!processExists(pid)) return false;
      throw new Error(
        `Could not check whether process ${pid} is the Modmux service. If it is, end it in Task Manager. Then delete ${this.#pidFile()} and try again.`,
      );
    }
  }

  async isInstalled(): Promise<boolean> {
    try {
      return (await this.#queryTask()) !== null;
    } catch {
      return this.#isDaemonRunning().catch(() => false);
    }
  }

  isRunning(): Promise<boolean> {
    return this.checkRunning().catch(() => false);
  }

  async checkRunning(): Promise<boolean> {
    try {
      return (await this.#readTaskState()) === "running";
    } catch {
      // Without a PID file, there is no service or it has stopped.
      return this.#isDaemonRunning();
    }
  }

  async readProcess(): Promise<ServiceProcess> {
    if (!(await this.checkRunning())) return { state: "stopped" };
    // The daemon may not have been able to write its PID.
    const pid = await this.#readDaemonPid();
    const isCurrent = pid !== null && processExists(pid);
    return { state: "running", pid: isCurrent ? pid : null };
  }

  async install(
    opts: ServiceInstallOptions = {},
  ): Promise<ServiceInstallResult> {
    const modmuxPath = await findServiceProgram();
    if (!modmuxPath && !opts.dryRun) {
      throw new Error(
        "'modmux' is not installed globally. Run: deno task install",
      );
    }

    const binaryPath = modmuxPath ?? "modmux";
    const result = {
      installed: true,
      binaryPath,
      configPath: `Task Scheduler: ${await this.#getTaskName()}`,
      configContent: generateTask(
        await currentUserSid(),
        binaryPath,
        this.#pidFile(),
      ),
    };
    if (opts.dryRun) return result;

    await removeOlderService();
    await this.stop();

    const dir = join(this.#home, ".modmux");
    const taskFile = join(dir, "windows-task.xml");
    await createDirectory(dir);
    await writeFile(taskFile, result.configContent);
    try {
      await this.#runSchtasks("create", "/xml", taskFile, "/f");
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
      await this.#runSchtasks("delete", "/f");
    }
    const hadOlderService = await removeOlderService();
    // Throws if Windows did not tell whether the task exists.
    if (!installed && !hadOlderService) await this.#queryTask();
    return { removed: installed || hadOlderService };
  }

  async start(): Promise<void> {
    try {
      await this.#runSchtasks("run");
    } catch (error) {
      if (!(await this.isRunning())) throw error;
    }
  }

  async stop(): Promise<void> {
    if ((await this.#readTaskState()) !== "running") return;
    // Ending the task ends conhost, but leaves the daemon inside it running.
    await this.#endDaemon();
    // Fails if the task has already ended, which is not an error here.
    await this.#schtasks("end");
    await waitUntilStopped(
      async () => (await this.#readTaskState()) !== "running",
    );
    // Windows can give the PID to another program.
    await remove(this.#pidFile()).catch(() => {});
  }

  async #endDaemon(): Promise<void> {
    const deadline = Date.now() + PID_FILE_TIMEOUT_MS;
    while (await this.isRunning()) {
      const pid = await this.#readDaemonPid();
      if (pid !== null && (await isWindowsDaemon(pid))) {
        sendSignal(pid, "SIGTERM");
        await waitUntilStopped(async () => !(await isWindowsDaemon(pid)));
        return;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          "Could not find the running Modmux process. End modmux.exe in Task Manager, then try again.",
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  async #readDaemonPid(): Promise<number | null> {
    try {
      const pid = parseInt(await readTextFile(this.#pidFile()), 10);
      // A daemon that crashed leaves its PID, which this process can then get.
      return pid === ownPid ? null : pid || null;
    } catch {
      return null;
    }
  }
}
