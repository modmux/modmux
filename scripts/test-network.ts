// test-network.ts — which proxy settings and certificates a compiled modmux uses.
//
//   node scripts/test-network.ts <program> [--install-certificate]
//
// Runs `<program> models` in many environments, against a fake GitHub and
// Copilot, and prints a Markdown table. It makes no pass or fail decision, so
// that two programs can be compared.
//
// Only for computers that can be thrown away: the names in HOSTS must lead to
// 127.0.0.1, and --install-certificate changes the system's certificate store.
// Needs `openssl`.

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { type AddressInfo, connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

const HOSTS = ["api.github.com", "api.githubcopilot.com"];
const EXACT_HOSTS = HOSTS.join(",");
const GITHUB_TOKEN = "ghp_made_up_for_network_tests";

const isDisposable =
  process.env.GITHUB_ACTIONS === "true" || existsSync("/.dockerenv");
if (!isDisposable) {
  throw new Error("Run this only in a container or on GitHub's runners.");
}

const [program, option] = process.argv.slice(2);
if (!program) throw new Error("Name the program to test.");

const dir = await mkdtemp(join(tmpdir(), "modmux-network-"));
const ca = createCertificates();

/** What happened to the connections of the program that runs now. */
let events: string[] = [];

const tls = {
  key: readFileSync(join(dir, "site.key")),
  cert: readFileSync(join(dir, "site.pem")),
};
const directPort = await startSite("direct", 443);
const proxiedPort = await startSite("through the proxy", 0);
const proxyPort = await listen(addTunnels(createHttpServer(), "proxy"), 0);
const tlsProxyPort = await listen(
  addTunnels(createHttpsServer(tls), "TLS proxy"),
  0,
);
const socksPort = await listen(
  createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", ([version]) => {
      if (version === 5) events.push("asked the SOCKS proxy");
      socket.destroy();
    });
  }),
  0,
);
console.error(`Direct site on port ${directPort}`);

const proxy = `http://127.0.0.1:${proxyPort}`;
const trusted = { NODE_EXTRA_CA_CERTS: ca };
const proxied = { ...trusted, HTTPS_PROXY: proxy };

await printTable("Proxy settings", {
  "No variables": trusted,
  HTTPS_PROXY: proxied,
  https_proxy: { ...trusted, https_proxy: proxy },
  "HTTP_PROXY only": { ...trusted, HTTP_PROXY: proxy },
  "ALL_PROXY only": { ...trusted, ALL_PROXY: proxy },
  "HTTPS_PROXY without http://": {
    ...trusted,
    HTTPS_PROXY: `127.0.0.1:${proxyPort}`,
  },
  "HTTPS_PROXY with a name and password": {
    ...trusted,
    HTTPS_PROXY: `http://made-up:p%40ss@127.0.0.1:${proxyPort}`,
  },
  "HTTPS_PROXY=https://…": {
    ...trusted,
    HTTPS_PROXY: `https://127.0.0.1:${tlsProxyPort}`,
  },
  "HTTPS_PROXY=socks5://…": {
    ...trusted,
    HTTPS_PROXY: `socks5://127.0.0.1:${socksPort}`,
  },
  "NO_PROXY=api.github.com,…": { ...proxied, NO_PROXY: EXACT_HOSTS },
  "no_proxy=api.github.com,…": { ...proxied, no_proxy: EXACT_HOSTS },
  "NO_PROXY with spaces": { ...proxied, NO_PROXY: HOSTS.join(" , ") },
  "NO_PROXY with only spaces": { ...proxied, NO_PROXY: HOSTS.join(" ") },
  "NO_PROXY=api.github.com:443,…": {
    ...proxied,
    NO_PROXY: HOSTS.map((host) => `${host}:443`).join(","),
  },
  "NO_PROXY=github.com,…": {
    ...proxied,
    NO_PROXY: "github.com,githubcopilot.com",
  },
  "NO_PROXY=.github.com,…": {
    ...proxied,
    NO_PROXY: ".github.com,.githubcopilot.com",
  },
  "NO_PROXY=*.github.com,…": {
    ...proxied,
    NO_PROXY: "*.github.com,*.githubcopilot.com",
  },
  "NO_PROXY=*": { ...proxied, NO_PROXY: "*" },
});

await printTable("Certificates, not installed in the system", {
  "No variables": {},
  "NODE_TLS_REJECT_UNAUTHORIZED=0": { NODE_TLS_REJECT_UNAUTHORIZED: "0" },
  NODE_EXTRA_CA_CERTS: trusted,
  "NODE_EXTRA_CA_CERTS, no such file": {
    NODE_EXTRA_CA_CERTS: join(dir, "missing.pem"),
  },
  SSL_CERT_FILE: { SSL_CERT_FILE: ca },
  SSL_CERT_DIR: { SSL_CERT_DIR: join(dir, "certs") },
});

if (option === "--install-certificate") {
  installCertificate();
  const other = join(dir, "other.pem");
  await printTable("Certificates, installed in the system", {
    "No variables": {},
    "SSL_CERT_FILE names another certificate": { SSL_CERT_FILE: other },
    "SSL_CERT_DIR names an empty folder": { SSL_CERT_DIR: join(dir, "empty") },
    "NODE_EXTRA_CA_CERTS names another certificate": {
      NODE_EXTRA_CA_CERTS: other,
    },
    "NODE_USE_SYSTEM_CA=0": { NODE_USE_SYSTEM_CA: "0" },
    "Through a proxy": { HTTPS_PROXY: proxy },
  });
}
process.exit();

type Variables = Record<string, string>;

async function printTable(
  title: string,
  cases: Record<string, Variables>,
): Promise<void> {
  console.log(`\n### ${title}\n\n| Setting | Works | Route |\n| - | - | - |`);
  for (const [name, variables] of Object.entries(cases)) {
    const { worked, message } = await runModels(variables);
    const route = [...new Set(events)].join(", ") || "none";
    const cells = [name, worked ? "yes" : `no: ${message}`, route];
    console.log(`| ${cells.join(" | ").replaceAll("\n", " ")} |`);
  }
}

/** Runs the program with only these variables and those it needs to start. */
async function runModels(
  variables: Variables,
): Promise<{ worked: boolean; message: string }> {
  events = [];
  const home = await mkdtemp(join(dir, "home-"));
  const { PATH = "", SystemRoot = "", TEMP = tmpdir() } = process.env;
  const child = spawn(program, ["models"], {
    env: {
      ...{ PATH, SystemRoot, TEMP, HOME: home, USERPROFILE: home },
      ...{ MODMUX_GITHUB_TOKEN: GITHUB_TOKEN },
      ...{ MODMUX_UPDATE_CHECK_ENABLED: "false" },
      ...variables,
    },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
  });
  let output = "";
  child.stdout.on("data", (part) => (output += part));
  child.stderr.on("data", (part) => (output += part));
  const code = await new Promise((resolve, reject) => {
    child.on("close", resolve);
    child.on("error", reject);
  });
  return {
    worked: code === 0 && output.includes("made-up-model"),
    message: output.trim() || `exit code ${code}`,
  };
}

async function startSite(route: string, port: number): Promise<number> {
  const site = createHttpsServer(
    { ...tls, ALPNProtocols: ["h2", "http/1.1"] },
    (request, response) => {
      events.push(route);
      response.setHeader("content-type", "application/json");
      const isToken = request.url === "/copilot_internal/v2/token";
      const answer = isToken
        ? {
            token: "tid=made-up",
            expires_at: Math.floor(Date.now() / 1000) + 3600,
            refresh_in: 3540,
          }
        : { data: [{ id: "made-up-model" }] };
      response.end(JSON.stringify(answer));
    },
  );
  site.on("tlsClientError", () => events.push(`refused the site (${route})`));
  return await listen(site, port);
}

function addTunnels(server: Server, name: string): Server {
  server.on("connect", (request, client) => {
    client.on("error", () => {});
    const login = request.headers["proxy-authorization"];
    events.push(`${name}${login ? ` with ${decodeLogin(login)}` : ""}`);
    const site = connect(proxiedPort, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      site.pipe(client).pipe(site);
    });
    site.on("error", () => client.destroy());
    client.on("close", () => site.destroy());
  });
  return server;
}

function decodeLogin(header: string): string {
  return Buffer.from(header.replace("Basic ", ""), "base64").toString();
}

function listen(server: ReturnType<typeof createServer>, port: number) {
  return new Promise<number>((resolve, reject) => {
    server.on("error", reject);
    // macOS lets only root use 127.0.0.1:443, but everyone use all addresses. On
    // Linux, GitHub's runners can have their own program on 127.0.0.2:443.
    const address = process.platform === "darwin" ? undefined : "127.0.0.1";
    server.listen(port, address, () =>
      resolve((server.address() as AddressInfo).port),
    );
  });
}

/** Creates an authority, a site certificate from it, and an unrelated authority. */
function createCertificates(): string {
  const names = HOSTS.map((host) => `DNS:${host}`).join(",");
  createAuthority("ca", "modmux network test");
  createAuthority("other", "modmux unrelated test");
  writeFileSync(
    join(dir, "site.ext"),
    `subjectAltName=${names},IP:127.0.0.1\nextendedKeyUsage=serverAuth\n`,
  );
  openssl("req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=modmux site", {
    keyout: "site.key",
    out: "site.csr",
  });
  openssl("x509", "-req", "-days", "2", "-CAcreateserial", {
    in: "site.csr",
    CA: "ca.pem",
    CAkey: "ca.key",
    extfile: "site.ext",
    out: "site.pem",
  });
  // OpenSSL finds a certificate in a folder by its hash.
  const hash = openssl("x509", "-hash", "-noout", { in: "ca.pem" }).trim();
  mkdirSync(join(dir, "certs"));
  mkdirSync(join(dir, "empty"));
  writeFileSync(
    join(dir, "certs", `${hash}.0`),
    readFileSync(join(dir, "ca.pem")),
  );
  return join(dir, "ca.pem");
}

function createAuthority(file: string, name: string): void {
  openssl(
    ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2"],
    ...["-subj", `/CN=${name}`],
    { keyout: `${file}.key`, out: `${file}.pem` },
  );
}

function openssl(...args: (string | Record<string, string>)[]): string {
  const words = args.flatMap((arg) =>
    typeof arg === "string"
      ? [arg]
      : Object.entries(arg).flatMap(([name, file]) => [
          `-${name}`,
          join(dir, file),
        ]),
  );
  return execFileSync("openssl", words, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    // Git for Windows would otherwise turn "/CN=…" into a path.
    env: { ...process.env, MSYS_NO_PATHCONV: "1" },
  });
}

function installCertificate(): void {
  const run = (...[command, ...args]: [string, ...string[]]) =>
    execFileSync(command, args, { stdio: ["ignore", "ignore", "inherit"] });
  if (process.platform === "darwin") {
    const keychain = "/Library/Keychains/System.keychain";
    const trust = ["add-trusted-cert", "-d", "-r", "trustRoot"];
    run("sudo", "security", ...trust, "-k", keychain, ca);
  } else if (process.platform === "win32") {
    run("certutil", "-addstore", "Root", ca);
  } else {
    const folder = "/usr/local/share/ca-certificates";
    const script = `cp "$1" ${folder}/modmux-$$.crt && update-ca-certificates`;
    const isRoot = process.getuid?.() === 0;
    run(isRoot ? "env" : "sudo", "sh", "-c", script, "sh", ca);
  }
}
