import { spawn } from "node:child_process";
import { once } from "node:events";
import { rm } from "node:fs/promises";
import { getUsageMetricsSnapshot, handleRequest } from "@modmux/gateway";
import { exists, isPortFree, readTextFile, serveHttp } from "@modmux/platform";
import { onTestFinished } from "vitest";
import { getLogPath } from "../../gateway/src/log.ts";
import type { UsageMetricsSnapshot } from "../../gateway/src/usage-metrics.ts";
import { FAKE_GITHUB_TOKEN, hideSavedSignIn } from "./copilot.ts";
import { copilotEnvironment } from "./copilot-server.ts";
import { saveMadeUpSignIn } from "./sign-in.ts";
import { testedProgram } from "./tested-program.ts";

const HOST = "127.0.0.1";
const START_TIMEOUT_MS = 10_000;
/** Below the ports that operating systems choose for connections. */
const PORTS = { first: 20_000, count: 12_000 };

export interface Gateway {
  port: number;
  /** The process that serves it. */
  pid: number;
  /** Ends it as the system does, and resolves when it has stopped. */
  stop: () => Promise<void>;
  usage: () => Promise<UsageMetricsSnapshot>;
  /**
   * What it reported as wrong, or an empty string. For the source, that is
   * everything in its log, but not what it wrote to the console.
   */
  problems: () => Promise<string>;
}

/**
 * Serves the gateway on a free port until the current test ends: the tested
 * program, or else the source in this process. Call `useTempHome` first.
 *
 * `onDisconnect` is called when it notices that a client left before its answer
 * ended. A tested program cannot tell, so there it is never called.
 */
export function startGateway({
  onDisconnect = () => {},
}: { onDisconnect?: () => void } = {}): Promise<Gateway> {
  return testedProgram
    ? startProgram(testedProgram, { MODMUX_GITHUB_TOKEN: FAKE_GITHUB_TOKEN })
    : startSource(onDisconnect);
}

/** Whether `startSignedOutGateway` works here. */
export const canSignOut = !testedProgram || process.platform === "linux";

/**
 * Like `startGateway`, but without a sign-in. A program does not start without
 * one, so its sign-in is deleted afterwards. Only on Linux can that be a file.
 */
export async function startSignedOutGateway(): Promise<Gateway> {
  hideSavedSignIn();
  if (!testedProgram) return startSource();
  const signInFile = await saveMadeUpSignIn();
  const gateway = await startProgram(testedProgram);
  await rm(signInFile);
  return gateway;
}

async function startSource(onDisconnect = () => {}): Promise<Gateway> {
  const { port, stop } = await serveHttp({
    hostname: HOST,
    port: 0,
    handler: (request) => {
      request.signal.addEventListener("abort", onDisconnect);
      return handleRequest(request);
    },
  });
  onTestFinished(stop);
  return {
    port,
    pid: process.pid,
    stop,
    usage: () => Promise.resolve(getUsageMetricsSnapshot()),
    problems: readLog,
  };
}

async function startProgram(
  program: string,
  signIn: Record<string, string> = {},
  attempts = 5,
): Promise<Gateway> {
  const port = await findFreePort();
  const child = spawn(program, ["--daemon"], {
    env: {
      ...process.env,
      ...copilotEnvironment,
      ...signIn,
      MODMUX_PORT: String(port),
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const exited = once(child, "exit");
  onTestFinished(async () => {
    child.kill("SIGKILL");
    await exited;
  });
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", (text) => (errors += text));

  const url = `http://${HOST}:${port}`;
  const deadline = Date.now() + START_TIMEOUT_MS;
  while ((await servingPid(url)) !== child.pid) {
    const ended = child.exitCode !== null || child.signalCode !== null;
    // Another test can take the port first.
    if (ended && attempts > 1) {
      return startProgram(program, signIn, attempts - 1);
    }
    if (ended || Date.now() > deadline) {
      throw new Error(`${program} did not start.\n${errors}${await readLog()}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return {
    port,
    pid: child.pid!,
    stop: async () => {
      child.kill("SIGTERM");
      await exited;
    },
    usage: async () => (await fetch(`${url}/v1/usage`)).json(),
    problems: async () => errors + (await readLog()).replace(ROUTINE_LINE, ""),
  };
}

const ROUTINE_LINE = /^.*"level":"(debug|info)".*\n/gm;

async function readLog(): Promise<string> {
  const path = getLogPath();
  return (await exists(path)) ? readTextFile(path) : "";
}

/** The process that serves modmux at `url`, or null if none answers. */
async function servingPid(url: string): Promise<number | null> {
  try {
    return (await (await fetch(`${url}/health`)).json()).pid;
  } catch {
    return null;
  }
}

/** Random, because other tests look for a port at the same time. */
async function findFreePort(): Promise<number> {
  const port = PORTS.first + Math.floor(Math.random() * PORTS.count);
  return (await isPortFree(HOST, port)) ? port : findFreePort();
}
