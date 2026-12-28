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

## Quality Gate Attempts

Two runs of `deno task quality` were made on 2026-12-28 against release commit
`57cd83b` on macOS arm64 with Deno 2.9.10. Lint, formatting, and checking
completed in both runs, but the test stage failed both times with 246 passed,
1 failed, and 10 ignored. The failing test was
`Server - graceful shutdown stops accepting new connections`; it also failed
when run alone. The sandbox proxy reported an upstream connection-refused error,
while the test expected `fetch` itself to throw, so these runs do not establish
a failure outside the sandbox. The second full run took 17 seconds; the earlier
run took 33 seconds. A successful quality run is still needed.

## Streaming Test Attempt

`deno test --allow-all tests/contract/streaming-performance_test.ts` passed all
5 tests in about 1 second. The performance test printed 348 ms to first chunk,
1 chunk, and 348 ms total. Inspection of the actual stream showed that the
HTTP 200 response contained one `error` event and no model text. These numbers
are not a valid performance baseline. The test currently accepts this
success-shaped error response, so its passing result must not be treated as
successful model output.

A valid latency baseline requires:

1. A valid Copilot token available to the test process inside its temporary
   `HOME` (for example by seeding the token store before the request).
2. An HTTP 200 response carrying model output.
3. No `error` events in the stream.

Discard runs that do not meet all three. If the test cannot be run this way,
capture the baseline with a dedicated script instead and record it here.

## Not Yet Captured

The following still need to be captured before the first runtime change merges:

- A successful `deno task quality` result.
- Authenticated streaming-performance output (first-chunk latency, chunk count,
  total time) with successful model output and no error events.
- Per-suite test wall time.

Reproduce:

```bash
time deno task quality
deno test --allow-all tests/contract/streaming-performance_test.ts
```

Append valid results to this document in a follow-up commit. Issue #13 stays
open until they are recorded.
