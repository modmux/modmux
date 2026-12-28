# Pre-Migration Baseline (v0.8.0)

Measurements taken from the v0.8.0 release (commit `57cd83b`) so the migrated
build and any Go prototype can be compared against concrete numbers.

## Release Binaries (`deno compile`)

| Platform          |      Bytes |   MiB |
| ----------------- | ---------: | ----: |
| darwin-arm64      | 70,273,634 |  67.0 |
| darwin-x64        | 83,294,768 |  79.4 |
| linux-arm64       | 107,977,712 | 103.0 |
| linux-x64         | 107,076,592 | 102.1 |
| windows-arm64.exe | 75,646,538 |  72.1 |
| windows-x64.exe   | 82,512,968 |  78.7 |

Source: `gh release view v0.8.0 -R modmux/modmux --json assets`.

## Startup and Memory (linux-x64 release binary)

`modmux --version`, 15 runs, cold process each time:

| Metric                | Value  |
| --------------------- | ------ |
| Wall time, median     | 89 ms  |
| Wall time, min / max  | 86 / 95 ms |
| Peak RSS              | ~52 MB |

Environment: Linux 6.12, 2 vCPU AMD EPYC 9V74, release binary downloaded from
GitHub Releases. Numbers are for relative comparison, not absolute claims.

## Codebase Size

| Area                                | Lines | Notes                       |
| ----------------------------------- | ----: | --------------------------- |
| `cli/`, `gateway/`, `providers/` src | 11,329 | TypeScript                  |
| `tests/`                            | 7,188 | 37 files, 255 `Deno.test` cases |

## Quality Gate Attempt

On 2026-12-28, `deno task quality` ran against release commit `57cd83b` on
macOS arm64 with Deno 2.9.10. Lint, formatting, and checking completed, but
the test stage failed: 246 passed, 1 failed, and 10 were ignored in 33 seconds.
The failing test was `Server - graceful shutdown stops accepting new
connections`; it also failed when run alone. The sandbox proxy reported a
connection-refused upstream error, while the test expected `fetch` itself to
throw, so this result does not establish a failure outside the sandbox.

The overall quality-gate wall time was not recorded. A successful run and its
timing are still needed.

## Not Yet Captured

The following could not be measured in the authoring environment, so they must
be captured on a machine where the quality gate and authenticated streaming
request can complete before the first runtime change merges:

- A successful `deno task quality` result and wall time (lint, fmt, check, test).
- Streaming-performance output (first-chunk latency, chunk count, total time)
  from `tests/contract/streaming-performance_test.ts`. See the prerequisites
  below before trusting the numbers.
- Per-suite test wall time.

### Streaming-performance prerequisites

As written, the test runs with a temporary `HOME`, so it does not see a stored
Copilot token. Without credentials it either passes on a `503` response or, on a
`200` response, times an SSE stream that may only contain an error event; the
test counts any chunk. A latency number is only a valid baseline when:

1. A valid Copilot token is available to the test process inside the temporary
   `HOME` (for example by seeding the token store before the request).
2. The response is `200` and the stream carries model output.
3. The stream contains no `error` events.

Discard runs that do not meet all three. If the test cannot be run this way,
capture the baseline with a dedicated script instead and record it here.

Reproduce:

```bash
time deno task quality
deno test --allow-all tests/contract/streaming-performance_test.ts
```

Append the results to this document in a follow-up commit. This issue stays
open until they are recorded.
