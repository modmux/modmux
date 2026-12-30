import { handleRequest } from "@modmux/gateway";
import { type HttpServer, serveHttp } from "@modmux/platform";
import { onTestFinished } from "vitest";

/**
 * Serves the gateway on a free port until the current test ends. Calls
 * `onDisconnect` when it notices that a client left before its answer ended.
 */
export async function startGateway({
  onDisconnect = () => {},
}: { onDisconnect?: () => void } = {}): Promise<HttpServer> {
  const server = await serveHttp({
    hostname: "127.0.0.1",
    port: 0,
    handler: (request) => {
      request.signal.addEventListener("abort", onDisconnect);
      return handleRequest(request);
    },
  });
  onTestFinished(server.stop);
  return server;
}
