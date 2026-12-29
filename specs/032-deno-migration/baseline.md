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

## Startup and Memory (darwin-arm64 release binary)

`modmux --version`, 15 runs:

| Metric               | Value      |
| -------------------- | ---------- |
| Wall time, median    | 31 ms      |
| Wall time, min / max | 29 / 33 ms |
| Peak RSS             | 41.8 MiB   |

Environment for this and the sections below: 2026-12-29, Apple M5 Pro (18
cores), macOS 27.3.1, Deno 2.9.10.

## Quality Gate

`deno task quality` on commit `57cd83b` passed in 18.7 s: 247 passed, 0 failed,
10 ignored. Each suite was then run alone with `deno test --allow-all <dir>`:

| Suite                | Passed | Ignored | Wall time |
| -------------------- | -----: | ------: | --------: |
| `tests/auth`         |      5 |       0 |     0.4 s |
| `tests/contract`     |    105 |       0 |    11.6 s |
| `tests/integration`  |     15 |       5 |     0.5 s |
| `tests/unit`         |    122 |       5 |     6.5 s |

Behind an HTTP proxy, set `NO_PROXY=127.0.0.1,localhost`. Otherwise the graceful
shutdown test fails, because the proxy answers for the stopped server.

## Streaming

The darwin-arm64 release binary, running as a daemon and signed in to Copilot,
answered 10 requests in sequence after one discarded warm-up. Each was
`POST /v1/messages` with `"stream": true`, `max_tokens: 50`, model
`claude-3-5-sonnet-20241022` and the prompt "Say 'Hello' and then count to 5
slowly."

A run counts only if it returns HTTP 200, contains model text, has no `error`
event or synthetic upstream error text, and ends with `message_stop`. All 10
runs counted.

| Metric                         | Median |  Min |   Max |
| ------------------------------ | -----: | ---: | ----: |
| Response headers               |   5 ms | 4 ms |  6 ms |
| First chunk (and first text)   | 816 ms | 734 ms | 876 ms |
| Total time                     | 926 ms | 863 ms | 1,019 ms |
| Chunks read                    |      5 |    3 |     6 |

The daemon used 59 MiB RSS afterwards.

- First-chunk and total time are mostly network and model time. When comparing
  runtimes, measure both builds in the same session instead of against these
  numbers.
- Modmux reports the requested model name, so the upstream model that answered
  is not known.
- `streaming-performance_test.ts` is not a substitute. Its empty temporary `HOME`
  hides the stored sign-in, so it normally skips the measurement. If a GitHub
  token is available another way, such as `GH_TOKEN` or `gh auth token`, it calls
  Copilot and prints figures for a single request.
