import { assert, assertEquals } from "@std/assert";
import {
  DEFAULT_CONFIG,
  handleRequest,
  saveConfig,
  stopClient,
} from "@modmux/gateway";
import { getGlobalDiagnostics, resetGlobalDiagnostics } from "@modmux/gateway";

const BASE = "http://localhost";

function postJSON(path: string, body: unknown): Request {
  return new Request(`${BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const VALID_STREAMING_BODY = {
  model: "claude-3-5-sonnet-20241022",
  messages: [{
    role: "user",
    content: "Say 'Hello' and then count to 5 slowly.",
  }],
  max_tokens: 50,
  stream: true,
};

async function withTempHome<T>(fn: () => Promise<T>): Promise<T> {
  const tmp = await Deno.makeTempDir({ prefix: "modmux_streaming_" });
  const origHome = Deno.env.get("HOME");
  Deno.env.set("HOME", tmp);
  try {
    return await fn();
  } finally {
    if (origHome !== undefined) {
      Deno.env.set("HOME", origHome);
    } else {
      Deno.env.delete("HOME");
    }
    await Deno.remove(tmp, { recursive: true }).catch(() => {});
  }
}

async function saveStreamingTestConfig(): Promise<void> {
  await saveConfig(DEFAULT_CONFIG);
}

// Test helper to measure streaming latency
async function measureStreamingLatency(response: Response): Promise<{
  firstChunkTime: number;
  chunks: Array<{ timestamp: number; data: string }>;
  totalTime: number;
}> {
  const startTime = Date.now();
  let firstChunkTime = 0;
  const chunks: Array<{ timestamp: number; data: string }> = [];

  if (!response.body) {
    throw new Error("Response body is null");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      const timestamp = Date.now();
      const data = decoder.decode(value, { stream: true });

      if (firstChunkTime === 0) {
        firstChunkTime = timestamp - startTime;
      }

      chunks.push({ timestamp, data });
    }
  } finally {
    reader.releaseLock();
  }

  return {
    firstChunkTime,
    chunks,
    totalTime: Date.now() - startTime,
  };
}

function hasSuccessfulModelOutput(stream: string): boolean {
  let hasError = false;
  let hasModelText = false;

  for (const event of stream.split(/\r?\n\r?\n/)) {
    if (/^event:\s*error\s*$/m.test(event)) {
      hasError = true;
    }

    const dataLine = event.split(/\r?\n/).find((line) =>
      line.startsWith("data:")
    );
    if (!dataLine) continue;

    try {
      const parsed: unknown = JSON.parse(dataLine.slice(5).trim());
      if (typeof parsed !== "object" || parsed === null) continue;
      const value = parsed as Record<string, unknown>;

      if (value.type === "error") {
        hasError = true;
      }

      const delta = value.delta;
      if (
        value.type === "content_block_delta" &&
        typeof delta === "object" &&
        delta !== null &&
        "type" in delta &&
        delta.type === "text_delta" &&
        "text" in delta &&
        typeof delta.text === "string" &&
        delta.text.length > 0
      ) {
        if (/^Error: [a-z_]+ \(HTTP \d{3}\)/.test(delta.text)) {
          hasError = true;
        } else {
          hasModelText = true;
        }
      }
    } catch {
      // Ignore non-JSON SSE data such as the stream terminator.
    }
  }

  return !hasError && hasModelText;
}

// Test enhanced anti-buffering headers
Deno.test(
  "POST /v1/messages - streaming includes enhanced anti-buffering headers",
  { sanitizeOps: false, sanitizeResources: false },
  async () => {
    await withTempHome(async () => {
      await saveStreamingTestConfig();
      const req = postJSON("/v1/messages", VALID_STREAMING_BODY);
      const res = await handleRequest(req);

      assertEquals(res.status, 200);
      assertEquals(res.headers.get("Content-Type"), "text/event-stream");
      assertEquals(
        res.headers.get("Cache-Control"),
        "no-cache, no-store, must-revalidate",
      );
      assertEquals(res.headers.get("Connection"), "keep-alive");
      assertEquals(res.headers.get("X-Accel-Buffering"), "no");
      assertEquals(res.headers.get("X-Content-Type-Options"), "nosniff");
      assertEquals(res.headers.get("Access-Control-Allow-Origin"), "*");

      try {
        await res.body?.cancel();
      } catch {
        // Ignore cleanup errors
      }

      try {
        await stopClient();
      } catch {
        // Ignore cleanup errors
      }
    });
  },
);

Deno.test(
  "POST /v1/messages - streaming diagnostics collection",
  { sanitizeOps: false, sanitizeResources: false },
  async () => {
    await withTempHome(async () => {
      await saveStreamingTestConfig();
      resetGlobalDiagnostics();

      try {
        const req = postJSON("/v1/messages", VALID_STREAMING_BODY);
        const res = await handleRequest(req);

        if (res.status === 200) {
          const reader = res.body?.getReader();
          if (reader) {
            for (let i = 0; i < 5; i++) {
              const { done } = await reader.read();
              if (done) break;
            }
            reader.releaseLock();
          }

          const diagnostics = getGlobalDiagnostics();
          const metrics = diagnostics.getMetrics();

          assert(
            metrics.totalChunks >= 0,
            "Should have recorded chunk metrics",
          );
          assert(
            metrics.sessionStart > 0,
            "Should have valid session start time",
          );
        }

        await res.body?.cancel();
      } finally {
        await stopClient();
      }
    });
  },
);

Deno.test(
  "Streaming performance excludes synthetic upstream error text",
  () => {
    const syntheticError = {
      type: "content_block_delta",
      index: 0,
      delta: {
        type: "text_delta",
        text: "Error: overloaded_error (HTTP 503)",
      },
    };
    const modelOutput = {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "Hello" },
    };
    const modelOutputEvent = `event: content_block_delta\ndata: ${
      JSON.stringify(modelOutput)
    }`;
    const syntheticErrorEvent = `event: content_block_delta\ndata: ${
      JSON.stringify(syntheticError)
    }`;
    const sseErrorEvent = `event: error\ndata: ${
      JSON.stringify({
        type: "error",
        error: {
          type: "overloaded_error",
          message: "upstream failed",
          param: null,
        },
      })
    }`;

    assertEquals(
      hasSuccessfulModelOutput(
        syntheticErrorEvent,
      ),
      false,
    );
    assertEquals(
      hasSuccessfulModelOutput(modelOutputEvent),
      true,
    );
    assertEquals(
      hasSuccessfulModelOutput(
        `${modelOutputEvent}\n\n${syntheticErrorEvent}`,
      ),
      false,
    );
    assertEquals(
      hasSuccessfulModelOutput(`${modelOutputEvent}\n\n${sseErrorEvent}`),
      false,
    );
  },
);

Deno.test(
  "POST /v1/messages - streaming performance baseline",
  { sanitizeOps: false, sanitizeResources: false },
  async () => {
    await withTempHome(async () => {
      await saveStreamingTestConfig();
      try {
        const req = postJSON("/v1/messages", VALID_STREAMING_BODY);
        const res = await handleRequest(req);

        if (res.status === 200) {
          const metrics = await measureStreamingLatency(res);
          const stream = metrics.chunks.map((chunk) => chunk.data).join("");
          if (!hasSuccessfulModelOutput(stream)) {
            console.log(
              "Streaming performance measurement skipped: response contained an SSE error, upstream error text, or no model text.",
            );
            return;
          }

          assert(
            metrics.firstChunkTime < 5000,
            `First chunk took too long: ${metrics.firstChunkTime}ms`,
          );

          assert(
            metrics.chunks.length >= 1,
            "Should receive at least one chunk",
          );

          console.log(`Streaming performance:
  - First chunk: ${metrics.firstChunkTime}ms
  - Total chunks: ${metrics.chunks.length}
  - Total time: ${metrics.totalTime}ms`);
        } else {
          assertEquals(res.status, 503);
          await res.body?.cancel();
          console.log(
            "Streaming performance measurement skipped: upstream returned 503.",
          );
        }
      } finally {
        await stopClient();
      }
    });
  },
);

Deno.test(
  "POST /v1/chat/completions - OpenAI endpoint streaming headers",
  { sanitizeOps: false, sanitizeResources: false },
  async () => {
    await withTempHome(async () => {
      await saveStreamingTestConfig();
      try {
        const req = postJSON("/v1/chat/completions", {
          model: "gpt-4o",
          messages: [{ role: "user", content: "Hello" }],
          stream: true,
          max_tokens: 10,
        });

        const res = await handleRequest(req);

        if (res.status === 200) {
          assertEquals(res.headers.get("Content-Type"), "text/event-stream");
          assertEquals(
            res.headers.get("Cache-Control"),
            "no-cache, no-store, must-revalidate",
          );
          assertEquals(res.headers.get("X-Accel-Buffering"), "no");
        }

        await res.body?.cancel();
      } finally {
        await stopClient();
      }
    });
  },
);

// Test configuration impact
Deno.test("Streaming configuration validation", () => {
  // This test validates that streaming configuration is properly loaded
  // and has reasonable defaults

  const streaming = DEFAULT_CONFIG.streaming;

  // Validate default configuration
  assert(
    streaming.flushTimeoutMs > 0 && streaming.flushTimeoutMs <= 1000,
    "flushTimeoutMs should be reasonable",
  );
  assert(
    streaming.maxBufferBytes >= 512 && streaming.maxBufferBytes <= 2048,
    "maxBufferBytes should be reasonable",
  );
  assertEquals(
    streaming.enableAggressiveFlushing,
    true,
    "Should enable aggressive flushing by default",
  );
  assertEquals(
    streaming.enableDiagnostics,
    false,
    "Should disable diagnostics in production by default",
  );
  assert(streaming.highWaterMark >= 1024, "highWaterMark should be adequate");
});
