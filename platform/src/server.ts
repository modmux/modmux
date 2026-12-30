import {
  createServer as createHttpServer,
  type IncomingMessage,
  request as httpRequest,
  type ServerResponse,
} from "node:http";
import {
  type AddressInfo,
  connect,
  createServer as createTcpServer,
  type Socket,
} from "node:net";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";

const NO_TIMEOUT = 0;
/** Windows retries a refused connection for seconds. */
const LOCAL_CONNECT_TIMEOUT_MS = 500;
const LOCAL_ANSWER_TIMEOUT_MS = 5_000;
/** Node allows 16 KiB, which long tokens and metadata headers can exceed. */
const MAX_HEADER_BYTES = 256 * 1024;

export interface ServeOptions {
  hostname: string;
  /** Use 0 to let the operating system choose a free port. */
  port: number;
  /**
   * Answers a request. If the client disconnects first, `request.signal` aborts
   * and the response body is cancelled. Throwing answers with a plain 500.
   */
  handler: (request: Request) => Response | Promise<Response>;
}

export interface HttpServer {
  /** The port the server listens on. */
  port: number;
  /** Resolves when the server has stopped. */
  finished: Promise<void>;
  /** Refuses new connections and resolves when active responses have ended. */
  stop: () => Promise<void>;
}

/** Starts an HTTP server. Rejects if it cannot listen, such as on a used port. */
export async function serveHttp({
  hostname,
  port,
  handler,
}: ServeOptions): Promise<HttpServer> {
  let stopping = false;
  // closeIdleConnections() misses connections that never sent a request.
  const activeResponses = new Map<Socket, number>();
  const server = createHttpServer(
    { maxHeaderSize: MAX_HEADER_BYTES },
    (incoming, outgoing) => {
      const { socket } = incoming;
      activeResponses.set(socket, (activeResponses.get(socket) ?? 0) + 1);
      outgoing.on("close", () => {
        const remaining = (activeResponses.get(socket) ?? 1) - 1;
        activeResponses.set(socket, remaining);
        if (stopping && remaining === 0) socket.end();
      });
      void respond(incoming, outgoing, handler);
    },
  );
  server.on("connection", (socket: Socket) => {
    activeResponses.set(socket, 0);
    socket.on("close", () => activeResponses.delete(socket));
  });
  // A client may reuse an idle connection just as a timeout closes it, and the
  // request would fail.
  server.keepAliveTimeout = NO_TIMEOUT;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, hostname, () => {
      server.off("error", reject);
      // Without a listener, failing to accept a connection would end the process.
      server.on("error", (error) => console.error(error));
      resolve();
    });
  });
  const finished = new Promise<void>((resolve) => {
    server.once("close", () => resolve());
  });

  return {
    port: (server.address() as AddressInfo).port,
    finished,
    stop: () => {
      stopping = true;
      server.close();
      for (const [socket, count] of activeResponses) {
        if (count === 0) socket.destroy();
      }
      return finished;
    },
  };
}

/** Whether a server could listen on `port` now. */
export function isPortFree(hostname: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createTcpServer();
    server.once("error", () => resolve(false));
    server.listen(port, hostname, () => server.close(() => resolve(true)));
  });
}

async function respond(
  incoming: IncomingMessage,
  outgoing: ServerResponse,
  handler: ServeOptions["handler"],
): Promise<void> {
  const disconnected = new AbortController();
  outgoing.on("close", () => {
    if (!outgoing.writableFinished) disconnected.abort();
  });

  let request: Request;
  try {
    request = toRequest(incoming, disconnected.signal);
  } catch {
    outgoing.writeHead(400).end();
    return;
  }

  let response: Response;
  try {
    response = await handler(request);
  } catch (error) {
    console.error(error);
    response = new Response("Internal Server Error", { status: 500 });
  }

  try {
    await send(response, outgoing, disconnected.signal);
    // An unread body would block the connection's next request.
    if (!request.bodyUsed) await request.body?.pipeTo(new WritableStream());
  } catch (error) {
    // The status is already sent, so a broken connection reports the failure.
    if (!disconnected.signal.aborted) console.error(error);
    outgoing.destroy();
  }
}

/** Throws if the request line or `Host` header is not valid. */
function toRequest(incoming: IncomingMessage, signal: AbortSignal): Request {
  const { method = "GET", url = "/", rawHeaders } = incoming;
  const origin = `http://${incoming.headers.host ?? "localhost"}`;
  const headers = new Headers();
  for (let i = 0; i < rawHeaders.length; i += 2) {
    headers.append(rawHeaders[i], rawHeaders[i + 1]);
  }
  const hasBody = method !== "GET" && method !== "HEAD";
  const init: RequestInit & { duplex: "half" } = {
    method,
    headers,
    signal,
    body: hasBody ? toWebStream(incoming) : null,
    duplex: "half",
  };
  return new Request(url.startsWith("/") ? origin + url : url, init);
}

function toWebStream(incoming: IncomingMessage): ReadableStream<Uint8Array> {
  const stream: NodeReadableStream = Readable.toWeb(incoming);
  return stream as ReadableStream<Uint8Array>;
}

async function send(
  { status, headers, body }: Response,
  outgoing: ServerResponse,
  disconnected: AbortSignal,
): Promise<void> {
  outgoing.statusCode = status;
  for (const [name, value] of headers) {
    // A handler that edits a response it forwards can leave the old length, and
    // the client would wait for the missing bytes.
    if (name !== "content-length") outgoing.appendHeader(name, value);
  }
  if (!body || outgoing.req.method === "HEAD") {
    outgoing.end();
    await body?.cancel();
    return;
  }

  // Send the headers now: the first event of a stream may take a while.
  outgoing.flushHeaders();
  const reader = body.getReader();
  const cancel = () => {
    reader.cancel(disconnected.reason).catch(() => {});
  };
  if (disconnected.aborted) cancel();
  disconnected.addEventListener("abort", cancel);

  for (;;) {
    const { done, value } = await reader.read();
    if (done || disconnected.aborted) break;
    if (!outgoing.write(value)) await writable(outgoing);
  }
  outgoing.end();
}

/** Resolves when `outgoing` accepts more data or its client disconnected. */
function writable(outgoing: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      outgoing.off("drain", done);
      outgoing.off("close", done);
      resolve();
    };
    outgoing.on("drain", done);
    outgoing.on("close", done);
  });
}

/**
 * Whether a program on this computer accepts connections on `port`. Unlike
 * `isPortFree`, this never takes the port, so checks can run at the same time.
 */
export function isPortListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ port, host: "127.0.0.1" });
    const finish = (isListening: boolean) => {
      socket.destroy();
      resolve(isListening);
    };
    socket.setTimeout(LOCAL_CONNECT_TIMEOUT_MS, () => finish(false));
    socket.on("connect", () => finish(true));
    socket.on("error", () => finish(false));
  });
}

/**
 * Sends an empty POST request to a program on this computer. Returns null if it
 * does not answer within 5 seconds. Unlike `fetch`, this never goes through the
 * proxy in `HTTP_PROXY`.
 */
export async function postToLocalPort(
  port: number,
  path: string,
): Promise<{ status: number; body: string } | null> {
  if (!(await isPortListening(port))) return null;
  return new Promise((resolve) => {
    const request = httpRequest(
      { host: "127.0.0.1", port, path, method: "POST" },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => (body += chunk));
        response.on("end", () =>
          finish({ status: response.statusCode ?? 0, body }),
        );
        response.on("error", () => finish(null));
      },
    );
    const timeout = setTimeout(() => finish(null), LOCAL_ANSWER_TIMEOUT_MS);
    const finish = (answer: { status: number; body: string } | null) => {
      clearTimeout(timeout);
      request.destroy();
      resolve(answer);
    };
    request.on("error", () => finish(null));
    request.end();
  });
}
