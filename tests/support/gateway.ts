import { handleRequest } from "@modmux/gateway";
import { type HttpServer, serveHttp } from "@modmux/platform";
import { onTestFinished } from "vitest";

/** Serves the gateway on a free port until the current test ends. */
export async function startGateway(): Promise<HttpServer> {
  const server = await serveHttp({
    hostname: "127.0.0.1",
    port: 0,
    handler: handleRequest,
  });
  onTestFinished(server.stop);
  return server;
}
