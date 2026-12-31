// measure-program.mjs: measures a compiled modmux from the outside, whatever it is written in.
//
//   docker run --rm --init --network none --cpuset-cpus 0-3 \
//     -v "$PWD/scripts:/scripts:ro" -v /folder/of/program:/program:ro \
//     node:26.15.1 node /scripts/measure-program.mjs /program/modmux-linux-arm64 [rounds]
//
// Linux only. Run it with no network, so that the program cannot reach the real
// GitHub or Copilot, and with nothing else running. The program must use
// HTTPS_PROXY, and trust the certificate in NODE_EXTRA_CA_CERTS or SSL_CERT_FILE.
// specs/033-go-exploration/baseline.md explains the numbers.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import {
  Agent as HttpAgent,
  createServer as createHttp,
  request as httpRequest,
} from "node:http";
import {
  Agent as HttpsAgent,
  createServer as createHttps,
  request as httpsRequest,
} from "node:https";
import { connect } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

const program = process.argv[2];
const rounds = Number(process.argv[3] ?? 3);
const SITE = 9911,
  PROXY = 9912,
  IDLE_MS = 4_000,
  TIME_LIMIT_MS = 30_000,
  CONCURRENT = 8;
const HOSTS = ["github.com", "api.github.com", "api.githubcopilot.com"];
const EVENTS = { paced: 6, burst: 5000 };
const now = () => performance.now();
async function withTimeLimit(what, work) {
  let timer;
  const tooLate = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${what}: no end after ${TIME_LIMIT_MS} ms`)),
      TIME_LIMIT_MS,
    );
  });
  try {
    return await Promise.race([work, tooLate]);
  } finally {
    clearTimeout(timer);
  }
}
const dir = mkdtempSync("/tmp/measure-");
const cert = `${dir}/cert.pem`,
  key = `${dir}/key.pem`;
execFileSync(
  "openssl",
  [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "2",
    "-subj",
    "/CN=measure",
    "-addext",
    `subjectAltName=${HOSTS.map((h) => `DNS:${h}`).join(",")}`,
    "-keyout",
    key,
    "-out",
    cert,
  ],
  { stdio: "ignore" },
);

const fakeTimes = new Map(); // request id -> the fake's own times
const event = (body) => `data: ${JSON.stringify(body)}\n\n`;
const choice = (delta, finish_reason = null) =>
  event({ choices: [{ index: 0, delta, finish_reason }] });
async function streamAnswer(response, body, received) {
  const id = /id=(\d+)/.exec(body)[1];
  const pace = body.includes("pace=burst") ? "burst" : "paced";
  const times = {};
  fakeTimes.set(id, times);
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.flushHeaders();
  for (let i = 0; i < EVENTS[pace]; i++) {
    if (pace === "paced") await sleep(i === 0 ? 100 : 20);
    if (i === 0) times.first = now() - received;
    if (!response.write(choice({ content: `@${now()};` })))
      await once(response, "drain");
  }
  times.total = now() - received;
  response.end(
    choice({}, "stop") +
      event({
        choices: [],
        usage: { prompt_tokens: 9, completion_tokens: 9, total_tokens: 18 },
      }) +
      "data: [DONE]\n\n",
  );
}
const json = (r, b) => {
  r.setHeader("content-type", "application/json");
  r.end(JSON.stringify(b));
};
const site = createHttps(
  { cert: readFileSync(cert), key: readFileSync(key) },
  async (request, response) => {
    const parts = [];
    for await (const p of request) parts.push(p);
    // Not when the headers arrive: a program that sends those before the body
    // would hide the time it takes to send the body.
    const received = now();
    const body = Buffer.concat(parts).toString();
    if (request.url === "/copilot_internal/v2/token")
      return json(response, {
        token: "tid=made-up",
        expires_at: new Date(Date.now() + 3.6e6).toISOString(),
        refresh_in: 3000,
      });
    if (request.url === "/models")
      return json(response, { data: [{ id: "gpt-4o" }] });
    if (request.url === "/chat/completions")
      return streamAnswer(response, body, received);
    console.error("Unexpected request", request.headers.host, request.url);
    response.writeHead(404).end();
  },
).listen(SITE, "127.0.0.1");
await once(site, "listening");
const proxy = createHttp()
  .on("connect", (request, client, head) => {
    if (!HOSTS.some((h) => request.url === `${h}:443`)) {
      console.error("Unexpected host", request.url);
      return client.destroy();
    }
    const up = connect(SITE, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 OK\r\n\r\n");
      up.write(head);
      up.pipe(client).pipe(up);
    });
    up.setNoDelay(true);
    client.setNoDelay(true);
    up.on("error", () => client.destroy());
    client.on("error", () => up.destroy());
    client.on("close", () => up.destroy());
  })
  .listen(PROXY, "127.0.0.1");
await once(proxy, "listening");

let nextId = 0;
const plain = new HttpAgent({ keepAlive: true }),
  tls = new HttpsAgent({
    keepAlive: true,
    ca: readFileSync(cert),
    servername: HOSTS[2],
  });
const history = Array.from({ length: 200 }, (_, i) => ({
  role: i % 2 ? "assistant" : "user",
  content: `${i} ` + "Some code or tool output. ".repeat(80),
}));
const ask = (port, options = {}) =>
  withTimeLimit(
    `${port === SITE ? "Direct" : "Program"}, request ${JSON.stringify(options)}`,
    timeRequest(port, options),
  );
async function timeRequest(port, { pace = "paced", large = false }) {
  const id = nextId++;
  const path = port === SITE ? "/chat/completions" : "/v1/messages";
  const messages = [
    ...(large ? history : []),
    { role: "user", content: `id=${id}, pace=${pace}` },
  ];
  const body = JSON.stringify({
    model: "gpt-4o",
    max_tokens: 50,
    stream: true,
    messages,
  });
  const started = now();
  const options = {
    host: "127.0.0.1",
    port,
    path,
    method: "POST",
    headers: {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(body),
    },
  };
  const request =
    port === SITE
      ? httpsRequest({ ...options, agent: tls })
      : httpRequest({ ...options, agent: plain });
  request.end(body);
  const [response] = await once(request, "response");
  let first = 0,
    text = "",
    unread = "";
  const delays = [];
  response.setEncoding("utf8").on("data", (part) => {
    const at = now();
    first ||= 0;
    text += part;
    unread += part;
    for (const [, sent] of unread.matchAll(/@([\d.]+);/g)) {
      first ||= at - started;
      delays.push(at - Number(sent));
    }
    unread = unread.slice(unread.lastIndexOf(";") + 1);
  });
  await once(response, "end");
  const total = now() - started,
    fake = fakeTimes.get(String(id));
  fakeTimes.delete(String(id));
  if (
    response.statusCode !== 200 ||
    delays.length !== EVENTS[pace] ||
    !text.includes(port === SITE ? "[DONE]" : "message_stop")
  )
    throw new Error(
      `Bad answer: ${response.statusCode}, ${delays.length} events: ${text.slice(0, 300)}`,
    );
  return {
    first: first - fake.first,
    added: total - fake.total,
    total,
    delays,
    bytes: body.length,
  };
}

const env = (home, port) => ({
  HOME: home,
  PATH: "/no-programs",
  MODMUX_PORT: String(port),
  MODMUX_GITHUB_TOKEN: "ghp_made_up",
  MODMUX_UPDATE_CHECK_ENABLED: "false",
  HTTPS_PROXY: `http://127.0.0.1:${PROXY}`,
  NODE_EXTRA_CA_CERTS: cert,
  SSL_CERT_FILE: cert,
});
const memory = (pid, f) =>
  Number(
    new RegExp(`${f}:\\s+(\\d+)`).exec(
      readFileSync(`/proc/${pid}/status`, "utf8"),
    )[1],
  ) / 1024;
const running = new Set();
process.on("exit", () => {
  for (const daemon of running) daemon.kill("SIGKILL");
});
const results = new Map();
const record = (metric, ...v) =>
  results.set(metric, [...(results.get(metric) ?? []), ...v]);
function healthy(port) {
  return new Promise((resolve) =>
    httpRequest(
      { host: "127.0.0.1", port, path: "/health", agent: false },
      (r) => {
        r.resume();
        resolve(r.statusCode === 200);
      },
    )
      .on("error", () => resolve(false))
      .end(),
  );
}

for (let i = 0; i < 23; i++) {
  const started = now();
  const child = spawn(program, ["--version"], {
    env: env(dir, 1),
    stdio: "ignore",
  });
  const [code] = await withTimeLimit("--version", once(child, "exit"));
  if (code !== 0) throw new Error(`--version: exit ${code}`);
  if (i > 2) record("startup: --version, ms", now() - started);
}
async function startDaemon(port) {
  const home = mkdtempSync("/tmp/home-");
  mkdirSync(`${home}/.modmux`);
  writeFileSync(
    `${home}/.modmux/tokens.json`,
    JSON.stringify({
      copilot: {
        accessToken: "ghp_made_up",
        createdAt: Date.now(),
        expiresAt: Date.now() + 3.6e6,
      },
    }),
    { mode: 0o600 },
  );
  const started = now();
  const daemon = spawn(program, ["--daemon"], {
    env: env(home, port),
    stdio: ["ignore", "ignore", "inherit"],
  });
  running.add(daemon);
  daemon.once("exit", () => running.delete(daemon));
  while (!(await withTimeLimit("/health", healthy(port)))) {
    if (now() - started > 10_000) throw new Error("did not start");
    await sleep(1);
  }
  return { daemon, startup: now() - started };
}
async function stopDaemon(daemon) {
  const exited = once(daemon, "exit");
  daemon.kill();
  await withTimeLimit("Stopping", exited);
}

for (let i = 0; i < 15; i++) {
  const { daemon, startup } = await startDaemon(11000 + i);
  record("startup: --daemon until /health answers, ms", startup);
  await stopDaemon(daemon);
}
for (let round = 0; round < rounds; round++) {
  const port = 12000 + round;
  const { daemon } = await startDaemon(port);
  const noteMemory = (when) => {
    for (const [f, n] of [
      ["VmRSS", "RSS"],
      ["RssAnon", "private"],
    ])
      record(`memory ${when}: ${n}, MiB`, memory(daemon.pid, f));
  };
  await sleep(IDLE_MS);
  noteMemory("idle, before any request");
  await ask(SITE);
  for (let i = 0; i < 15; i++) await ask(port);
  for (let i = 0; i < 20; i++)
    for (const [name, p] of [
      ["direct", SITE],
      ["program", port],
    ]) {
      const a = await ask(p);
      record(`small request, added before first text: ${name}, ms`, a.first);
      record(`small request, added to total: ${name}, ms`, a.added);
      record(`small request, delay of each event: ${name}, ms`, ...a.delays);
    }
  noteMemory("after small requests");
  for (let i = 0; i < 12; i++)
    for (const [name, p] of [
      ["direct", SITE],
      ["program", port],
    ]) {
      const a = await ask(p, { large: true });
      if (i > 1)
        record(
          `${Math.round(a.bytes / 1000)} kB request, added before first text: ${name}, ms`,
          a.first,
        );
    }
  for (let i = 0; i < 5; i++)
    for (const [name, p] of [
      ["direct", SITE],
      ["program", port],
    ])
      for (const a of await Promise.all(
        Array.from({ length: CONCURRENT }, () => ask(p, { large: true })),
      )) {
        record(
          `${CONCURRENT} large at once, added before first text: ${name}, ms`,
          a.first,
        );
      }
  record(
    "memory peak after large requests: RSS, MiB",
    memory(daemon.pid, "VmHWM"),
  );
  for (let i = 0; i < 5; i++)
    for (const [name, p] of [
      ["direct", SITE],
      ["program", port],
    ])
      record(
        `5000 events at once: ${name}, ms`,
        (await ask(p, { pace: "burst" })).total,
      );
  record("memory peak, whole round: RSS, MiB", memory(daemon.pid, "VmHWM"));
  // Runtimes give memory back slowly, so an earlier reading would be too high.
  if (round === rounds - 1) {
    await sleep(60_000);
    noteMemory("idle, a minute after all requests");
  }
  await stopDaemon(daemon);
}
const q = (v, f) => {
  const s = v.toSorted((a, b) => a - b),
    p = (s.length - 1) * f,
    l = Math.floor(p);
  return s[l] + (s[Math.ceil(p)] - s[l]) * (p - l);
};
for (const [m, v] of results)
  console.log(
    `${m.padEnd(66)} median ${q(v, 0.5).toFixed(2).padStart(7)}  p10 ${q(v, 0.1).toFixed(2).padStart(7)}  p90 ${q(v, 0.9).toFixed(2).padStart(7)}  n=${v.length}`,
  );
process.exit(0);
