import { EVENT_STREAM_HEADERS } from "./response-utils.ts";
import { DEFAULT_CONFIG, loadConfig } from "./store.ts";

/**
 * Answers with server-sent events. It asks `events` for more only when the client
 * is ready, apart from the `streaming.highWaterMark` bytes it reads ahead. If the
 * client disconnects, it calls `events.return()`.
 */
export async function eventStreamResponse(
  events: AsyncGenerator<string, void>,
): Promise<Response> {
  const { highWaterMark } = (await loadConfig().catch(() => DEFAULT_CONFIG))
    .streaming;
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { done, value } = await events.next();
        if (done) controller.close();
        else controller.enqueue(encoder.encode(value));
      },
      async cancel() {
        await events.return();
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark }),
  );
  return new Response(body, { status: 200, headers: EVENT_STREAM_HEADERS });
}
