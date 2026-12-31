# Baseline: 0.9.0

What a Go program is compared with. The numbers in
[spec 032](../032-deno-migration/baseline.md) are mostly from the Deno program,
so do not use them for this.

## Size

| Platform      |      Bytes |  MiB |
| ------------- | ---------: | ---: |
| darwin-arm64  | 71,863,506 | 68.5 |
| darwin-x64    | 78,690,480 | 75.0 |
| linux-arm64   | 81,580,080 | 77.8 |
| linux-x64     | 89,132,496 | 85.0 |
| windows-arm64 | 88,622,080 | 84.5 |
| windows-x64   | 94,439,424 | 90.1 |

Source: `gh release view v0.9.0 -R modmux/modmux --json assets`.

## Start-up, Delay and Memory

The published linux-arm64 program, measured on 2026-12-31. Times are medians in
milliseconds. "Setup alone" is the same request without modmux.

### Before the Script Was Fixed

Two runs, with the script as it was before
[#212](https://github.com/modmux/modmux/pull/212):

| Time, ms                                       | Run 1 | Run 2 | Setup alone |
| ---------------------------------------------- | ----: | ----: | ----------: |
| `modmux --version`                             |  16.1 |  16.0 |             |
| Service start until `/health` answers          |  24.8 |  24.6 |             |
| Added before the first text, small request     |   3.7 |   3.4 |  1.0 and 0.9 |
| Added before the first text, 423 kB request    |   5.7 |   4.6 |  1.7 and 1.4 |
| The same, 8 requests at once                   |  23.3 |  16.8 | 12.9 and 8.9 |
| Delay of each event                            |   0.7 |   0.7 |  0.3 and 0.3 |
| 5,000 events sent at once                      |  10.2 |  10.9 |  6.3 and 4.7 |

| Memory of the service (RSS), MiB               | Run 1 | Run 2 |
| ---------------------------------------------- | ----: | ----: |
| Just started                                   |  32.6 |  32.6 |
| After small requests                           |  41.9 |  43.3 |
| Peak                                           |  74.0 |  77.7 |

Memory falls after the last request, so the moment of reading matters. Three
separate one-round runs on 2026-12-31 gave:

| Seconds after the last request | RSS, MiB     |
| -----------------------------: | ------------ |
|                              4 | 61.5 to 62.6 |
|                             10 | 47.2 to 47.8 |
|                             30 | 45.2 to 45.7 |
|                             60 | 44.6 to 45.0 |

### With the Fixed Script

Four runs later that day, during [#53](findings-53.md#speed-and-memory-criteria-4-and-6).
The numbers are the lowest and highest median of the four:

| Time, ms                                       | 0.9.0        | Setup alone  |
| ---------------------------------------------- | -----------: | -----------: |
| `modmux --version`                             | 15.6 to 15.8 |              |
| Service start until `/health` answers          | 24.0 to 24.2 |              |
| Added before the first text, small request     |   3.3 to 3.6 |   0.8 to 0.9 |
| Added before the first text, 423 kB request    |   6.4 to 7.4 |   2.2 to 2.6 |
| The same, 8 requests at once                   | 22.6 to 23.4 | 12.3 to 12.9 |
| Delay of each event                            |          0.5 |          0.2 |
| 5,000 events sent at once                      | 10.3 to 12.2 |   5.8 to 6.1 |

| Memory of the service (RSS), MiB               | 0.9.0        |
| ---------------------------------------------- | -----------: |
| Just started                                   | 32.6 to 32.7 |
| After small requests                           | 42.7 to 43.4 |
| Peak                                           | 74.1 to 80.8 |
| A minute after the last request                | 44.8 to 45.5 |

The 423 kB request takes longer than in the first two runs. The fixed script also
counts the time for sending a request's body, which explains at least part of it.
Compare a program only with runs of the same version of the script.

### Other Systems

Start-up on macOS and Windows was not measured for 0.9.0. Spec 032 has numbers
for [earlier Bun builds](../032-deno-migration/baseline.md#compiled-with-bun-41).

### Method

`scripts/measure-program.mjs`, on the branch `go-exploration`, measures any
compiled modmux from the outside. It takes two to three minutes:

```bash
docker run --rm --init --network none --cpuset-cpus 0-3 \
  -v "$PWD/scripts:/scripts:ro" -v /folder/of/program:/program:ro \
  node:26.15.1 node /scripts/measure-program.mjs /program/modmux-linux-arm64
```

- **No changes to the program.** `scripts/measure-streaming.ts` needs builds with
  other addresses. This script sends the program's requests to a fake Copilot
  through `HTTPS_PROXY`, so TLS is included.
- **Nothing real is used.** The container has no network, the token is made up,
  and each service gets a new home folder.
- **Start-up**: 20 runs of `--version` after 3 that are discarded, and 15 starts
  of `--daemon`, asking `/health` about every millisecond.
- **Requests**: 3 rounds, each with a new service. After 15 discarded requests
  come 20 small ones, 10 of 423 kB after 2 discarded, 5 times 8 of 423 kB at once,
  and 5 answers of 5,000 events.
- **Answers**: the fake waits 100 ms, then sends 6 events 20 ms apart. "Added" is
  the client's time minus the fake's own time. An answer counts only with HTTP
  200, every event, and the event that ends it.
- **Memory** comes from `/proc/<pid>/status`: `VmRSS`, and `VmHWM` for the peak.
  The last round then waits a minute and reads `VmRSS` again. That line, "idle, a
  minute after all requests: RSS", is the one for criterion 6. A full run gave
  45.4 MiB.

To compare two programs, measure both in the same session with nothing else
running, and each at least twice. A difference as small as that between two runs
of the same program is not a result. For one large request, 0.9.0 took between
4.6 and 6.3 ms in three runs before the script was fixed, and between 6.4 and 7.4 ms
in four runs after.

Environment: Docker 29.10.2 on an Apple silicon Mac, Linux 7.0.14, 4 processor
cores, image `node:26.15.1`.

## Oldest Systems

| System  | Oldest that works                                    |
| ------- | ---------------------------------------------------- |
| macOS   | 13                                                   |
| Linux   | glibc 2.17, kernel 3.10                              |
| Windows | 10 version 1809                                      |
| x64     | Processors with SSE4.2                               |

These are from [spec 032](../032-deno-migration/baseline.md#compiled-with-bun-41).
The linux-arm64 program does not start on Alpine 3.24, which has no glibc.

## Tests

| What                                             | Cases |
| ------------------------------------------------ | ----: |
| `scripts/smoke-test.ts`, on the finished program |    13 |
| `scripts/smoke-test-login-service.ts`, the same  |     6 |
| HTTP tests in `tests/contract/`                  |    64 |
| Tests there that call `handleRequest` directly   |    22 |
| CLI tests in `tests/contract/` and `tests/integration/` | 23 |

The first passed on the published linux-arm64 program in 3 seconds, in
`node:26.15.1` with no network. The second passed on all six platforms when 0.9.0
was built. The others are counts of `it` and `test` calls.
