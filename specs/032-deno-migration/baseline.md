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
- At v0.8.0, `streaming-performance_test.ts` was not a substitute. Its empty
  temporary `HOME` hid the stored sign-in, so it normally skipped the
  measurement. If a GitHub token was available another way, such as `GH_TOKEN` or
  `gh auth token`, it called Copilot and printed figures for a single request.
  Its replacement, `streaming-performance.test.ts`, uses a fake Copilot and checks
  the order of events, not their timing.

### After M2: Time Modmux Adds

Measured on 2026-12-29 to check that replacing the `Deno.*` calls (M2) did not
slow streaming down. No request went to Copilot, so these numbers cannot be
compared with the ones above.

| Median (10th to 90th percentile) | Without modmux | v0.8.0 (`57cd83b`) | M2 (`4c69009`) |
| -------------------------------- | -------------: | -----------------: | -------------: |
| Response headers                 | 0.5 ms (0.3–0.6) | 2.1 ms (1.3–2.4) | 2.6 ms (1.7–3.1) |
| Added before the first chunk     | 0.6 ms (0.4–0.8) | 3.2 ms (2.2–3.7) | 4.1 ms (2.6–4.7) |
| Added to the total time          | 0.6 ms (0.5–0.8) | 3.1 ms (2.2–3.6) | 3.8 ms (2.7–4.6) |
| Delay of each event              | 0.2 ms (0.1–0.4) | 0.6 ms (0.4–1.1) | 0.7 ms (0.4–1.2) |
| 5,000 events sent at once        | 5.1 ms (4.0–12.5) | 9.5 ms (7.4–17.8) | 10.6 ms (8.6–19.2) |
| RSS after the paced requests     | | 59.2 MiB (58.4–61.0) | 58.1 MiB (57.9–58.4) |
| Peak RSS                         | | 72.5 MiB (71.8–73.2) | 71.9 MiB (71.5–72.8) |

M2 adds 0.8 ms before the first chunk, about 0.1% of the 816 ms above. Memory did
not change.

Method, which `scripts/measure-streaming.ts` repeats for any two builds:

- Both versions were compiled for linux-arm64 with Deno 2.9.10, from copies whose
  Copilot and GitHub addresses were replaced by a fake Copilot on
  `http://127.0.0.1:9911`. This compares the source, not Deno with Bun.
- The builds, the fake and the client ran in one `node:26.15.1` container with no
  network, a made-up token, and a new home directory for each daemon.
- The fake waited 100 ms, then sent 6 events 20 ms apart. Each event held the time
  it was sent, and the fake recorded how long it waited. "Added" is the client's
  time minus the fake's own time.
- There were 10 rounds. Each started both builds afresh, sent each 20 discarded
  warm-up requests, then 40 paced requests and 5 of 5,000 events. The first build
  asked changed with every request. An answer counted only with HTTP 200, every
  event, and `message_stop`.
- The connection to the fake was plain HTTP, so TLS to Copilot is not included.

## Compiled With Bun (#41)

Measured on 2026-12-29 with Bun 1.5.0 and Deno 2.9.10. Both builds come from the
same source, so this compares the compilers. "Trimmed" adds Bun's experimental
`--trim`. Release builds use it since #42.

| Size, MiB     |  Deno |   Bun | Bun, trimmed |
| ------------- | ----: | ----: | -----------: |
| darwin-arm64  |  68.9 | 133.3 |         68.5 |
| darwin-x64    |       | 144.0 |              |
| linux-arm64   | 106.5 | 138.2 |         77.8 |
| linux-x64     |       | 154.0 |              |
| windows-arm64 |  74.4 | 142.5 |              |
| windows-x64   |  81.2 | 155.3 |              |

| `modmux --version`, median | Deno | Bun | Bun, trimmed |
| -------------------------- | ---: | --: | -----------: |
| darwin-arm64               | 50 ms | 25 ms | 25 ms |
| linux-arm64, in Docker     | 53 ms | 17 ms | 16 ms |
| windows-arm64, in a virtual machine | 420 ms | 103 ms | |
| Peak RSS, darwin-arm64     | 40.6 MiB | 27.8 MiB | 28.0 MiB |

| Streaming on linux-arm64, median | Deno | Bun | Bun, trimmed |
| -------------------------------- | ---: | --: | -----------: |
| Added before the first chunk     | 2.7 ms | 1.9 ms | 1.9 ms |
| Added to the total time          | 3.0 ms | 2.0 ms | 2.0 ms |
| Delay of each event              | 0.6 ms | 0.4 ms | 0.4 ms |
| 5,000 events sent at once        | 12.1 ms | 6.0 ms | 6.5 ms |
| RSS after the paced requests     | 58 MiB | 39 MiB | 39 MiB |
| Peak RSS                         | 79 MiB | 59 MiB | 59 MiB |

Start-up times are from 20 runs, or 8 on Windows. Streaming used
`scripts/measure-streaming.ts` with one round in each of four containers at once,
each on its own CPU cores. Memory is from a single round in one container,
because containers that run together share the program's memory pages.

| Minimum system | Deno         | Bun                      |
| -------------- | ------------ | ------------------------ |
| macOS          | 12           | 13                       |
| Linux          | glibc 2.27   | glibc 2.17, kernel 3.10  |
| Windows        | not measured | 10 version 1809          |
| x64 processor  | not measured | SSE4.2 (Nehalem or newer) |

The macOS and glibc versions were read from the programs. The others are from
Bun's documentation.

## Release Builds With Bun (#42)

Measured on 2026-12-30 with Bun 1.5.0, `--trim` and
`--trim-without=CrashReport`.

| Size, MiB     | v0.8.0 | Bun | Bun, trimmed |
| ------------- | -----: | --: | -----------: |
| darwin-arm64  |   67.0 | 133.0 | 68.5 |
| darwin-x64    |   79.4 | 143.7 | 75.0 |
| linux-arm64   |  103.0 | 136.2 | 77.7 |
| linux-x64     |  102.1 | 151.9 | 85.0 |
| windows-arm64 |   72.1 | 142.2 | 84.5 |
| windows-x64   |   78.7 | 155.1 | 90.0 |

Start-up time and streaming did not change. The exception is darwin-x64 on Apple
silicon, where Rosetta starts the trimmed program in 286 ms instead of 58 ms.

`--trim` without `--aot` removes only Bun's command line, `--watch` and `--hot`.
It keeps crash reporting, so both options are needed.
