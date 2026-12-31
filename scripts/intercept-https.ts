// intercept-https.ts — makes a program send its HTTPS requests to a server here.
//
// modmux always calls the real addresses of GitHub and Copilot. The variables
// that `interceptHttps` returns send those calls to a proxy instead, and make
// only the programs that get them trust its certificate. Needs `openssl`, which
// Git for Windows includes.

import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { type AddressInfo, connect, type Server } from "node:net";
import { join } from "node:path";
import { TLSSocket } from "node:tls";

export interface InterceptOptions {
  /** Where to write the certificate and its key. */
  dir: string;
  /** The hosts to stand in for. Connections to others fail. */
  hosts: string[];
  /** The port of the HTTP server on this computer that answers for them. */
  port: number;
  /** While it returns false, every connection fails. */
  isOnline?: () => boolean;
}

/** Starts the proxy, and returns the variables for the programs that must use it. */
export async function interceptHttps({
  dir,
  hosts,
  port,
  isOnline = () => true,
}: InterceptOptions): Promise<Record<string, string>> {
  const certificate = join(dir, "certificate.pem");
  const key = join(dir, "key.pem");
  createCertificate(hosts, certificate, key);
  const identity = { cert: readFileSync(certificate), key: readFileSync(key) };

  const proxy = createServer();
  proxy.on("connect", (request, client, head) => {
    client.on("error", () => {});
    const isKnown = hosts.some((host) => request.url === `${host}:443`);
    if (!isKnown) console.error(`Unexpected connection to ${request.url}`);
    if (!isOnline() || !isKnown) {
      client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      return;
    }
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    client.unshift(head);
    const decrypted = new TLSSocket(client, { isServer: true, ...identity });
    const server = connect(port, "127.0.0.1");
    decrypted.pipe(server).pipe(decrypted);
    decrypted.on("error", () => {});
    decrypted.on("close", () => server.destroy());
    server.on("error", () => {});
    // Not destroy(), which would lose what the server sent before it broke off.
    server.on("close", () => decrypted.end());
  });
  const proxyUrl = `http://127.0.0.1:${await listen(proxy)}`;

  return {
    HTTPS_PROXY: proxyUrl,
    https_proxy: proxyUrl,
    NO_PROXY: "",
    no_proxy: "",
    ...trustCertificate(certificate),
  };
}

/**
 * The variables that make a program trust `certificate`. Add a variable for a
 * language that does not read this one.
 */
function trustCertificate(certificate: string): Record<string, string> {
  return { NODE_EXTRA_CA_CERTS: certificate };
}

/** Listens on a free port, without keeping this process running. */
export async function listen(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  server.unref();
  return (server.address() as AddressInfo).port;
}

function createCertificate(
  hosts: string[],
  certificate: string,
  key: string,
): void {
  const names = hosts.map((host) => `DNS:${host}`).join(",");
  execFileSync(
    "openssl",
    [
      ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2"],
      ...["-subj", "/CN=modmux test"],
      ...["-addext", `subjectAltName=${names}`],
      ...["-keyout", key, "-out", certificate],
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
}
