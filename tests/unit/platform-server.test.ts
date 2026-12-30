import http from "node:http";
import net from "node:net";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  type HttpServer,
  isPortFree,
  isPortListening,
  serveHttp,
} from "@modmux/platform";

const HOST = "127.0.0.1";
const encoder = new TextEncoder();
const servers: HttpServer[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((server) => server.stop()));
});

async function serve(
  handler: (request: Request) => Response | Promise<Response>,
): Promise<{ server: HttpServer; url: string }> {
  const server = await serveHttp({ hostname: HOST, port: 0, handler });
  servers.push(server);
  return { server, url: `http://${HOST}:${server.port}` };
}

/** A stream that sends one event, then stays open until it is cancelled. */
function openEventStream(onCancel: () => void): Response {
  const body = new ReadableStream({
    start: (controller) => controller.enqueue(encoder.encode("data: 0\n\n")),
    cancel: onCancel,
  });
  return new Response(body, {
    headers: { "content-type": "text/event-stream" },
  });
}

describe("serveHttp", () => {
  test("passes on the request and the response", async () => {
    const { url } = await serve(async (request) => {
      const headers = new Headers([
        ["set-cookie", "a=1"],
        ["set-cookie", "b=2"],
      ]);
      const body = [
        request.method,
        new URL(request.url).search,
        request.headers.get("x-test"),
        await request.text(),
      ].join(" ");
      return new Response(body, { status: 201, headers });
    });
    const response = await fetch(`${url}/path?q=1`, {
      method: "POST",
      headers: { "x-test": "value" },
      body: "héllo",
    });
    expect(response.status).toBe(201);
    expect(await response.text()).toBe("POST ?q=1 value héllo");
    expect(response.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
  });

  test("answers 500 when the handler throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { url } = await serve(() => {
      throw new Error("private detail");
    });
    const response = await fetch(url);
    expect(response.status).toBe(500);
    expect(await response.text()).toBe("Internal Server Error");
  });

  test("answers the next request after an unread body", async () => {
    const { server } = await serve(() => new Response("ok"));
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const post = () =>
      new Promise<number | undefined>((resolve, reject) => {
        const request = http.request(
          { host: HOST, port: server.port, method: "POST", agent },
          (response) =>
            response.resume().on("end", () => resolve(response.statusCode)),
        );
        request.on("error", reject).end("x".repeat(1_000_000));
      });
    expect(await post()).toBe(200);
    expect(await post()).toBe(200);
    agent.destroy();
  });

  test("sends each event when it is ready", async () => {
    let finish = () => {};
    const { url } = await serve(() => {
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode("first"));
          finish = () => {
            controller.enqueue(encoder.encode("second"));
            controller.close();
          };
        },
      });
      return new Response(body);
    });
    const response = await fetch(url);
    const reader = response
      .body!.pipeThrough(new TextDecoderStream())
      .getReader();
    expect((await reader.read()).value).toBe("first");
    finish();
    expect((await reader.read()).value).toBe("second");
    expect((await reader.read()).done).toBe(true);
  });

  test("cancels the response and aborts when the client disconnects", async () => {
    const cancelled = vi.fn();
    const aborted = vi.fn();
    const { url } = await serve((request) => {
      request.signal.addEventListener("abort", aborted);
      return openEventStream(cancelled);
    });
    const client = new AbortController();
    const response = await fetch(url, { signal: client.signal });
    await response.body!.getReader().read();
    expect(aborted).not.toHaveBeenCalled();
    client.abort();
    await vi.waitFor(() => {
      expect(cancelled).toHaveBeenCalledOnce();
      expect(aborted).toHaveBeenCalledOnce();
    });
  });

  test("stops reading the response while the client is not", async () => {
    let chunks = 0;
    const cancelled = vi.fn();
    const { server } = await serve(() => {
      const body = new ReadableStream({
        pull(controller) {
          chunks++;
          controller.enqueue(new Uint8Array(64 * 1024));
        },
        cancel: cancelled,
      });
      return new Response(body);
    });
    const socket = net.connect(server.port, HOST);
    socket.pause();
    socket.write("GET / HTTP/1.1\r\nHost: test\r\n\r\n");

    let previous = -1;
    await vi.waitFor(
      () => {
        const settled = chunks > 0 && chunks === previous;
        previous = chunks;
        expect(settled).toBe(true);
      },
      { interval: 200, timeout: 4_000 },
    );
    socket.destroy();
    await vi.waitFor(() => expect(cancelled).toHaveBeenCalledOnce());
  });

  test("breaks the connection when a started response fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { url } = await serve(() => {
      let sent = false;
      const body = new ReadableStream({
        pull(controller) {
          if (sent) throw new Error("upstream failed");
          sent = true;
          controller.enqueue(encoder.encode("partial"));
        },
      });
      return new Response(body);
    });
    await expect(fetch(url).then((r) => r.text())).rejects.toThrow();
  });

  test("lets an active response end before stopping", async () => {
    let finish = () => {};
    const { server, url } = await serve(() => {
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode("first "));
          finish = () => {
            controller.enqueue(encoder.encode("last"));
            controller.close();
          };
        },
      });
      return new Response(body);
    });
    const response = await fetch(url);
    const stopped = server.stop();
    finish();
    expect(await response.text()).toBe("first last");
    await stopped;
    expect(await isPortFree(HOST, server.port)).toBe(true);
    expect(await isPortListening(server.port)).toBe(false);
  });

  test("answers every request a connection sent before stopping", async () => {
    const finish: (() => void)[] = [];
    const { server } = await serve(async (request) => {
      await new Promise<void>((resolve) => finish.push(resolve));
      return new Response(`${new URL(request.url).pathname} done`);
    });
    const socket = net.connect(server.port, HOST);
    let received = "";
    socket.on("data", (data) => (received += data));
    const get = (path: string) => `GET ${path} HTTP/1.1\r\nHost: test\r\n\r\n`;
    socket.write(get("/one") + get("/two"));
    await vi.waitFor(() => expect(finish).toHaveLength(2));

    const stopped = server.stop();
    finish[0]();
    await vi.waitFor(() => expect(received).toContain("/one done"));
    finish[1]();
    await stopped;
    await vi.waitFor(() => expect(received).toContain("/two done"));
  });

  test("stops while a client is connected without sending a request", async () => {
    const { server } = await serve(() => new Response());
    const socket = net.connect(server.port, HOST);
    socket.on("error", () => {});
    await vi.waitFor(() => expect(socket.readyState).toBe("open"));
    await fetch(`http://${HOST}:${server.port}`);
    await server.stop();
    socket.destroy();
  });

  test("ignores a wrong Content-Length from the handler", async () => {
    const { url } = await serve(
      () => new Response("four", { headers: { "content-length": "5" } }),
    );
    const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
    expect(await response.text()).toBe("four");
  });

  test("accepts large headers", async () => {
    const { url } = await serve(
      (request) => new Response(String(request.headers.get("x-big")?.length)),
    );
    const headers = { "x-big": "x".repeat(100_000) };
    const response = await fetch(url, { headers });
    expect(await response.text()).toBe("100000");
  });

  test("cancels the body of a response to HEAD", async () => {
    const cancelled = vi.fn();
    const { url } = await serve(() => openEventStream(cancelled));
    const response = await fetch(url, { method: "HEAD" });
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    await vi.waitFor(() => expect(cancelled).toHaveBeenCalledOnce());
  });

  test("rejects when the port is in use", async () => {
    const { server } = await serve(() => new Response());
    expect(await isPortFree(HOST, server.port)).toBe(false);
    expect(await isPortListening(server.port)).toBe(true);
    await expect(
      serveHttp({
        hostname: HOST,
        port: server.port,
        handler: () => new Response(),
      }),
    ).rejects.toThrow("EADDRINUSE");
  });
});
