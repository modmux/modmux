// measure-streaming.ts — compares the time modmux builds add to a streamed answer.
//
//   node scripts/measure-streaming.ts [--rounds 10] [--runs 40] label=/path/to/binary ...
//
// It answers as Copilot itself. Compile each build from a copy of the source in
// which these addresses are replaced by http://127.0.0.1:9911:
//
//   https://api.githubcopilot.com, https://api.github.com
//
// Linux only. Run it in a container with no network (`docker run --network none`),
// so that no build can reach a real sign-in or Copilot. Results are recorded in
// specs/032-deno-migration/baseline.md.

import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import {
  Agent,
  createServer,
  request as httpRequest,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const COPILOT_PORT = 9911;
const FIRST_BUILD_PORT = 12000;
const FIRST_EVENT_MS = 100;
const EVENT_GAP_MS = 20;
const WARM_UPS = 20;
const BURSTS_PER_ROUND = 5;
const EVENTS = { paced: 6, burst: 5000 };
type Pace = keyof typeof EVENTS;

const DIRECT = "direct";
/** Each event's text is the time it was sent. */
const SENT_AT = /@([\d.]+);/g;

interface Target {
  label: string;
  port: number;
  path: string;
  daemon?: ChildProcess;
}

interface Answer {
  headers: number;
  addedToFirst: number;
  addedToTotal: number;
  total: number;
  eventDelays: number[];
}

const now = () => performance.now();

/** How long the fake Copilot took over the last request. */
const copilotTime = { first: 0, total: 0 };

function sendJson(response: ServerResponse, body: unknown): void {
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(body));
}

const toEvent = (body: unknown) => `data: ${JSON.stringify(body)}\n\n`;
const toChoice = (delta: unknown, finish_reason: string | null = null) =>
  toEvent({ choices: [{ index: 0, delta, finish_reason }] });

async function streamAnswer(
  response: ServerResponse,
  pace: Pace,
  received: number,
): Promise<void> {
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.flushHeaders();
  for (let i = 0; i < EVENTS[pace]; i++) {
    if (pace === "paced") await sleep(i === 0 ? FIRST_EVENT_MS : EVENT_GAP_MS);
    if (i === 0) copilotTime.first = now() - received;
    if (!response.write(toChoice({ content: `@${now()};` }))) {
      await once(response, "drain");
    }
  }
  copilotTime.total = now() - received;
  const usage = { prompt_tokens: 9, completion_tokens: 9, total_tokens: 18 };
  response.end(
    `${toChoice({}, "stop")}${toEvent({ choices: [], usage })}data: [DONE]\n\n`,
  );
}

async function startCopilot(): Promise<void> {
  const inAnHour = new Date(Date.now() + 3_600_000).toISOString();
  const server = createServer(async (request, response) => {
    const received = now();
    let body = "";
    for await (const part of request) body += part;
    switch (request.url) {
      case "/copilot_internal/v2/token":
        return sendJson(response, {
          token: "tid=made-up",
          expires_at: inAnHour,
          refresh_in: 3000,
        });
      case "/models":
        return sendJson(response, { data: [{ id: "gpt-4o" }] });
      case "/chat/completions":
        return streamAnswer(
          response,
          body.includes('"burst"') ? "burst" : "paced",
          received,
        );
      default:
        console.error(`Unexpected request to Copilot: ${request.url}`);
        response.writeHead(404).end();
    }
  });
  server.listen(COPILOT_PORT, "127.0.0.1");
  await once(server, "listening");
}

const agent = new Agent({ keepAlive: true });

/** Streams one answer. Throws if it is not complete. */
async function ask({ port, path }: Target, pace: Pace): Promise<Answer> {
  const started = now();
  const request = httpRequest({
    host: "127.0.0.1",
    port,
    path,
    method: "POST",
    agent,
    headers: { "content-type": "application/json" },
  });
  request.end(
    JSON.stringify({
      model: "gpt-4o",
      max_tokens: 50,
      stream: true,
      messages: [{ role: "user", content: pace }],
    }),
  );
  const [response] = await once(request, "response");
  const headers = now() - started;

  let first = 0;
  let text = "";
  let unread = "";
  const eventDelays: number[] = [];
  response.setEncoding("utf8");
  response.on("data", (part: string) => {
    const received = now();
    first ||= received - started;
    text += part;
    unread += part;
    for (const [, sentAt] of unread.matchAll(SENT_AT)) {
      eventDelays.push(received - Number(sentAt));
    }
    // A time can be split between two parts.
    unread = unread.slice(unread.lastIndexOf(";") + 1);
  });
  await once(response, "end");
  const total = now() - started;

  const lastEvent = path === "/v1/messages" ? "message_stop" : "[DONE]";
  if (
    response.statusCode !== 200 ||
    eventDelays.length !== EVENTS[pace] ||
    !text.includes(lastEvent)
  ) {
    throw new Error(
      `Bad answer: HTTP ${response.statusCode}, ${eventDelays.length} events: ${text.slice(0, 300)}`,
    );
  }
  return {
    headers,
    addedToFirst: first - copilotTime.first,
    addedToTotal: total - copilotTime.total,
    total,
    eventDelays,
  };
}

const running = new Set<ChildProcess>();
process.on("exit", () => {
  for (const daemon of running) daemon.kill();
});

async function startBuild(
  label: string,
  binary: string,
  port: number,
): Promise<Target> {
  const home = await mkdtemp(join(tmpdir(), "measure-streaming-"));
  const accessToken = "ghp_made_up";
  await mkdir(join(home, ".modmux"));
  await writeFile(
    join(home, ".modmux", "tokens.json"),
    JSON.stringify({
      copilot: {
        accessToken,
        createdAt: Date.now(),
        expiresAt: Date.now() + 3_600_000,
      },
    }),
    { mode: 0o600 },
  );
  const daemon = spawn(binary, ["--daemon"], {
    env: {
      HOME: home,
      PATH: "/no-programs",
      MODMUX_PORT: String(port),
      MODMUX_GITHUB_TOKEN: accessToken,
      MODMUX_UPDATE_CHECK_ENABLED: "false",
    },
    stdio: ["ignore", "ignore", "inherit"],
  });
  running.add(daemon);
  daemon.once("exit", () => running.delete(daemon));
  for (let attempt = 0; attempt < 200; attempt++) {
    const healthy = await fetch(`http://127.0.0.1:${port}/health`).then(
      ({ ok }) => ok,
      () => false,
    );
    if (healthy) return { label, port, path: "/v1/messages", daemon };
    await sleep(50);
  }
  throw new Error(`${binary} did not start`);
}

async function stopBuild(daemon: ChildProcess): Promise<void> {
  const exited = once(daemon, "exit");
  daemon.kill();
  await exited;
}

/** Reads a memory field, such as VmRSS or VmHWM (its peak), in MiB. */
async function memory({ pid }: ChildProcess, field: string): Promise<number> {
  const status = await readFile(`/proc/${pid}/status`, "utf8");
  const kibibytes = status.match(new RegExp(`${field}:\\s+(\\d+)`))?.[1];
  return Number(kibibytes) / 1024;
}

function quantile(values: number[], fraction: number): number {
  const sorted = values.toSorted((a, b) => a - b);
  const position = (sorted.length - 1) * fraction;
  const below = sorted[Math.floor(position)];
  const above = sorted[Math.ceil(position)];
  return below + (above - below) * (position % 1);
}

const results = new Map<string, Map<string, number[]>>();

function record(metric: string, label: string, ...values: number[]): void {
  const byLabel = results.get(metric) ?? new Map<string, number[]>();
  results.set(metric, byLabel);
  byLabel.set(label, [...(byLabel.get(label) ?? []), ...values]);
}

/** Every request starts with a different target, so drift affects them equally. */
async function askInTurn(
  targets: Target[],
  pace: Pace,
  times: number,
  onAnswer: (target: Target, answer: Answer) => void,
): Promise<void> {
  for (let run = 0; run < times; run++) {
    for (let i = 0; i < targets.length; i++) {
      const target = targets[(i + run) % targets.length];
      onAnswer(target, await ask(target, pace));
    }
  }
}

async function measureRound(targets: Target[], runs: number): Promise<void> {
  await askInTurn(targets, "paced", WARM_UPS, () => {});
  await askInTurn(targets, "paced", runs, ({ label }, answer) => {
    record("Response headers, ms", label, answer.headers);
    record("Added before the first chunk, ms", label, answer.addedToFirst);
    record("Added to the total time, ms", label, answer.addedToTotal);
    record("Delay of each event, ms", label, ...answer.eventDelays);
  });
  for (const { label, daemon } of targets) {
    if (daemon) {
      record("RSS after paced, MiB", label, await memory(daemon, "VmRSS"));
    }
  }
  await askInTurn(targets, "burst", BURSTS_PER_ROUND, ({ label }, answer) =>
    record(`${EVENTS.burst} events at once, ms`, label, answer.total),
  );
  for (const { label, daemon } of targets) {
    if (daemon) record("Peak RSS, MiB", label, await memory(daemon, "VmHWM"));
  }
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    rounds: { type: "string", default: "10" },
    runs: { type: "string", default: "40" },
  },
});
const builds = positionals.map((argument) => argument.split("="));
if (builds.length === 0 || builds.some((build) => build.length !== 2)) {
  throw new Error("Name each build as label=/path/to/binary");
}

await startCopilot();
for (let round = 0; round < Number(values.rounds); round++) {
  const targets: Target[] = [
    { label: DIRECT, port: COPILOT_PORT, path: "/chat/completions" },
  ];
  for (const [label, binary] of builds) {
    const port = FIRST_BUILD_PORT + round * builds.length + targets.length;
    targets.push(await startBuild(label, binary, port));
  }
  await measureRound(targets, Number(values.runs));
  for (const { daemon } of targets) if (daemon) await stopBuild(daemon);
}

for (const [metric, byLabel] of results) {
  console.log(metric);
  for (const [label, samples] of byLabel) {
    const [p10, median, p90] = [0.1, 0.5, 0.9].map((fraction) =>
      quantile(samples, fraction).toFixed(2),
    );
    console.log(
      `  ${label.padEnd(10)} median ${median}  p10 ${p10}  p90 ${p90}  n=${samples.length}`,
    );
  }
}
process.exit(0);
