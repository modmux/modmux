// fake-github.ts — stands in for GitHub and Copilot in tests of a compiled modmux.
//
// The compiled program always calls their real addresses. The variables in `env`
// send those calls to this proxy instead, and make only the programs that get
// them trust its certificate. Needs `openssl`, which Git for Windows includes.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import {
  createServer as createHttpServer,
  type ServerResponse,
} from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { type AddressInfo, connect, type Server } from "node:net";
import { join } from "node:path";

export const GITHUB_TOKEN = "ghp_made_up_for_smoke_tests";
export const ANSWER = ["Hello", " from Copilot"] as const;
const COPILOT_TOKEN = "tid=made-up-for-smoke-tests";
const HOSTS = ["github.com", "api.github.com", "api.githubcopilot.com"];
const HOUR_MS = 3_600_000;

export interface FakeRelease {
  tag: string;
  assetName: string;
  program: Uint8Array;
  /** What the release says the program's SHA-256 value is. */
  sha256: string;
}

export interface FakeGitHub {
  /** Variables for the programs that must use it. */
  env: Record<string, string>;
  /** While false, every connection fails, as without internet access. */
  online: boolean;
  /** The latest release. Null if there is none. */
  release: FakeRelease | null;
  /** What GitHub calls each account, by its token. */
  accounts: Record<string, string>;
  /** The token that a sign-in with a device code gives. */
  signInToken: string;
  /** A streamed answer waits for this before it sends its second part. */
  secondPartAllowed: Promise<void>;
}

export const sha256Of = (contents: Uint8Array) =>
  createHash("sha256").update(contents).digest("hex");

/** Starts it on free ports. Writes its certificate and key to `dir`. */
export async function startFakeGitHub(dir: string): Promise<FakeGitHub> {
  const certificate = join(dir, "certificate.pem");
  const key = join(dir, "key.pem");
  createCertificate(certificate, key);

  const site = createHttpsServer(
    { cert: readFileSync(certificate), key: readFileSync(key) },
    async (request, response) => {
      let body = "";
      for await (const part of request) body += part;
      const url = `https://${request.headers.host}${request.url}`;
      await answer(url, request.headers.authorization, body, response);
    },
  );
  const sitePort = await listen(site);

  const proxy = createHttpServer();
  proxy.on("connect", (request, client, head) => {
    client.on("error", () => {});
    const isKnown = HOSTS.some((host) => request.url === `${host}:443`);
    if (!isKnown) console.error(`Unexpected connection to ${request.url}`);
    if (!github.online || !isKnown) {
      client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      return;
    }
    const upstream = connect(sitePort, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(client).pipe(upstream);
    });
    upstream.on("error", () => client.destroy());
    client.on("close", () => upstream.destroy());
  });
  const proxyPort = await listen(proxy);

  const github: FakeGitHub = {
    env: {
      HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
      NODE_EXTRA_CA_CERTS: certificate,
    },
    online: true,
    release: null,
    accounts: {},
    signInToken: GITHUB_TOKEN,
    secondPartAllowed: Promise.resolve(),
  };
  return github;

  async function answer(
    url: string,
    authorization: string | undefined,
    body: string,
    response: ServerResponse,
  ): Promise<void> {
    switch (url) {
      case "https://github.com/login/device/code":
        return sendJson(response, {
          device_code: "made-up",
          user_code: "MADE-UP",
          // A person would open this. It must not lead to GitHub.
          verification_uri: "http://127.0.0.1:1/",
          expires_in: 60,
          interval: 0,
        });
      case "https://github.com/login/oauth/access_token":
        return sendJson(response, { access_token: github.signInToken });
      case "https://api.github.com/user": {
        const token = authorization?.replace(/^token /, "") ?? "";
        const login = github.accounts[token];
        if (!login) break;
        return sendJson(response, { login });
      }
      case "https://api.github.com/copilot_internal/v2/token": {
        const known = [GITHUB_TOKEN, ...Object.keys(github.accounts)];
        if (!known.some((token) => authorization === `token ${token}`)) break;
        return sendJson(response, {
          token: COPILOT_TOKEN,
          expires_at: new Date(Date.now() + HOUR_MS).toISOString(),
          refresh_in: 3000,
        });
      }
      case "https://api.githubcopilot.com/models":
        return sendJson(response, { data: [{ id: "gpt-4o" }] });
      case "https://api.githubcopilot.com/chat/completions":
        if (authorization !== `Bearer ${COPILOT_TOKEN}`) break;
        return JSON.parse(body).stream
          ? sendStream(response, github)
          : sendJson(response, {
              id: "made-up",
              model: "gpt-4o",
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: ANSWER.join("") },
                  finish_reason: "stop",
                },
              ],
              usage: {
                prompt_tokens: 9,
                completion_tokens: 9,
                total_tokens: 18,
              },
            });
      case "https://api.github.com/repos/modmux/modmux/releases/latest":
        if (!github.release) break;
        return sendJson(response, describeRelease(github.release));
    }
    const { release } = github;
    if (release && url === downloadUrl(release.assetName)) {
      response.end(release.program);
      return;
    }
    if (release && url === downloadUrl("release-manifest.json")) {
      const { assetName: filename, sha256 } = release;
      return sendJson(response, { binaries: [{ filename, sha256 }] });
    }
    // Also for a wrong token, so that the program under test fails.
    response.writeHead(404).end();
  }
}

function createCertificate(certificate: string, key: string): void {
  const names = HOSTS.map((host) => `DNS:${host}`).join(",");
  execFileSync(
    "openssl",
    [
      ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2"],
      ...["-subj", "/CN=modmux smoke test"],
      ...["-addext", `subjectAltName=${names}`],
      ...["-keyout", key, "-out", certificate],
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
}

async function listen(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  // The test ends when it is done, even if a program is still connected.
  server.unref();
  return (server.address() as AddressInfo).port;
}

function sendJson(response: ServerResponse, body: unknown): void {
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(body));
}

const downloadUrl = (name: string) => `https://github.com/downloads/${name}`;

function describeRelease({ tag, assetName }: FakeRelease): unknown {
  return {
    tag_name: tag,
    assets: [assetName, "release-manifest.json"].map((name) => ({
      name,
      browser_download_url: downloadUrl(name),
    })),
  };
}

async function sendStream(
  response: ServerResponse,
  github: FakeGitHub,
): Promise<void> {
  const send = (delta: unknown, finish_reason: string | null = null) =>
    response.write(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
    );
  response.writeHead(200, { "content-type": "text/event-stream" });
  send({ content: ANSWER[0] });
  await github.secondPartAllowed;
  send({ content: ANSWER[1] });
  send({}, "stop");
  response.end("data: [DONE]\n\n");
}
