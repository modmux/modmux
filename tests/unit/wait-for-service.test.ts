import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pid, serveHttp } from "@modmux/platform";
import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import type { ServiceProcess } from "../../gateway/src/managers/interfaces.ts";
import {
  findRunningService,
  waitForService,
} from "../../gateway/src/wait-for-service.ts";
import { startGateway } from "../support/gateway.ts";
import { useTempHome } from "../support/temp-dir.ts";

const LIMITS = { timeoutMs: 400, stoppedMs: 150, unknownPidMs: 150 };
const OTHER_PID = pid + 1;

let modmuxDir: string;

beforeEach(async () => {
  modmuxDir = join(await useTempHome(), ".modmux");
  await mkdir(modmuxDir);
});

const usePort = (port: number) =>
  writeFile(join(modmuxDir, "config.json"), JSON.stringify({ port }));

const writeLog = (...entries: object[]) =>
  writeFile(
    join(modmuxDir, "modmux.log"),
    entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""),
  );

const serviceWith = (process: ServiceProcess) => ({
  readProcess: vi.fn(() => Promise.resolve(process)),
});

const uncheckable = {
  readProcess: () => Promise.reject(new Error("No systemd")),
};

/** Answers every request with `body`, as another program could. */
async function serve(body: string): Promise<number> {
  const { port, stop } = await serveHttp({
    hostname: "127.0.0.1",
    port: 0,
    handler: () => new Response(body),
  });
  onTestFinished(stop);
  return port;
}

/** A port that nothing listens on. */
async function closedPort(): Promise<number> {
  const { port, stop } = await serveHttp({
    hostname: "127.0.0.1",
    port: 0,
    handler: () => new Response(),
  });
  await stop();
  return port;
}

const wait = (service: Parameters<typeof waitForService>[0]) =>
  waitForService(service, Date.now(), LIMITS);

test("the service runs once its own process answers", async () => {
  const { port } = await startGateway();
  await usePort(port);
  const service = serviceWith({ state: "running", pid });
  expect(await wait(service)).toEqual({ state: "running", port });
  expect(await findRunningService(service)).toBe(port);
});

test("ignores the port in MODMUX_PORT, which the service does not get", async () => {
  const { port } = await startGateway();
  await usePort(port);
  vi.stubEnv("MODMUX_PORT", String(await closedPort()));
  const service = serviceWith({ state: "running", pid });
  expect(await wait(service)).toEqual({ state: "running", port });
});

test("accepts an answer if the service keeps running without a known process ID", async () => {
  const { port } = await startGateway();
  await usePort(port);
  const service = serviceWith({ state: "running", pid: null });
  expect(await wait(service)).toEqual({ state: "running", port });
  expect(service.readProcess.mock.calls.length).toBeGreaterThan(1);
});

test("another modmux does not count while the service is only starting", async () => {
  const { port } = await startGateway();
  await usePort(port);
  const service = serviceWith({ state: "retrying" });
  service.readProcess.mockResolvedValueOnce({ state: "running", pid: null });
  expect((await wait(service)).state).toBe("retrying");
});

test("another modmux on the port does not count", async () => {
  const { port } = await startGateway();
  await usePort(port);
  const service = serviceWith({ state: "running", pid: OTHER_PID });
  expect(await wait(service)).toMatchObject({ state: "silent", port });
  expect(await findRunningService(service)).toBeNull();
});

test.each(["not JSON", "null", '{"status":"busy"}'])(
  "another program that answers %s does not count",
  async (body) => {
    await usePort(await serve(body));
    const service = serviceWith({ state: "running", pid });
    expect((await wait(service)).state).toBe("silent");
  },
);

test("accepts an older modmux, which does not tell its process ID", async () => {
  const port = await serve('{"status":"ok"}');
  await usePort(port);
  const service = serviceWith({ state: "running", pid });
  expect(await wait(service)).toEqual({ state: "running", port });
});

test("waits for a service that takes a moment to stop reporting nothing", async () => {
  const { port } = await startGateway();
  await usePort(port);
  const service = serviceWith({ state: "running", pid });
  service.readProcess.mockResolvedValueOnce({ state: "stopped" });
  expect(await wait(service)).toEqual({ state: "running", port });
});

test.each<ServiceProcess>([{ state: "stopped" }, { state: "retrying" }])(
  "gives the last error since the start when the service is $state",
  async (process) => {
    await usePort(await closedPort());
    const now = Date.now();
    const at = (ms: number) => new Date(now + ms).toISOString();
    await writeLog(
      { ts: at(-60_000), level: "error", msg: "old" },
      { ts: at(1), level: "error", msg: "the reason" },
      { ts: at(2), level: "info", msg: "not an error" },
    );
    expect(
      await waitForService(serviceWith(process), now, LIMITS),
    ).toMatchObject({ ...process, error: "the reason" });
  },
);

test("gives no error from before the start", async () => {
  await usePort(await closedPort());
  await writeLog({ ts: new Date(0).toISOString(), level: "error", msg: "old" });
  expect(await wait(serviceWith({ state: "stopped" }))).toMatchObject({
    state: "stopped",
    error: null,
  });
});

test("accepts any modmux that answers when the service cannot be checked", async () => {
  const { port } = await startGateway();
  await usePort(port);
  expect(await wait(uncheckable)).toEqual({ state: "running", port });
  expect(await findRunningService(uncheckable)).toBeNull();
});

test("does not say that a service it cannot check has stopped", async () => {
  await usePort(await closedPort());
  expect((await wait(uncheckable)).state).toBe("silent");
});
