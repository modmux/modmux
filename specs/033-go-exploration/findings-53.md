# Findings: The Gateway (#53)

The gateway of 0.9.0 written in Go: `go/internal/gateway` on the branch
`go-exploration` ([#213](https://github.com/modmux/modmux/pull/213)). It answers
`/v1/messages`, `/v1/messages/count_tokens`, `/v1/chat/completions`,
`/v1/responses`, `/v1/models`, `/v1/usage`, `/health` and `/auth/forget`. It is
compared with the released 0.9.0. This is evidence for criteria 1, 4, 5, 6, 7 and
8, not a decision.

## Summary

- Go gave the same answers as 0.9.0 to all well-formed requests that were tried.
  Many malformed requests get other errors, and some that 0.9.0 accepts are
  refused.
- Go is within the limits for delay, start-up and memory. For one 423 kB request
  it is slower than 0.9.0, by 0.8 to 1.7 ms where 2 ms is allowed. In longer
  series the difference was about 2 ms, so this limit is only just met.
- An answer of 5,000 events sent at once takes Go 5 to 8 ms longer. No limit
  covers that.
- The first version missed that limit. Reading messages in one
  pass instead of several fixed that.
- The Go code is shorter than the TypeScript code it replaces.

## Same Behaviour (Criterion 1)

All on linux-arm64 in Docker, without a network and with made-up tokens.

- **Outside tests** (`tests/contract` with `MODMUX_TEST_PROGRAM`, without the
  `cli-*` files): 156 passed and 4 were skipped. The full report is part of #54.
- **Generated requests**: 6,300 requests, about 5,000 of them different, went to
  0.9.0 and to Go with the same fake Copilot. The answers and the requests to
  Copilot were all the same, apart from IDs, times, `1.0` written as `1` in tool
  arguments, and the estimate for a `system` list that
  [#52](findings-52.md#differences-from-090) lists. The script was not kept.
- **Odd requests**: about 50 written by hand. They gave most of the list below.
- **Smoke test**: answering, streaming, starting once and restarting work. It
  stops at `upgrade`, which Go does not have.
- **Go tests** cover what the outside tests do not: the choice of a model, the
  `auto` model, the Copilot quota, `usage.json`, a list of models that fails, and
  event streams cut at any byte.

### Differences From 0.9.0

| Difference | Who notices |
| ---------- | ----------- |
| A field of the wrong type gets a 400 that names the field. 0.9.0 answers 500 or 503 with a JavaScript error, or accepts it | Clients that send what 0.9.0 accepts, such as `"stream": 1`. On `/v1/messages` also tools that are not a list, or `"temperature": "0.5"`. On `/v1/chat/completions` also a message or part that is plain text, or tool arguments as an object |
| `null` in the list of messages is ignored. 0.9.0 fails | Nobody should |
| `null` for `temperature` or `top_p` is left out. 0.9.0 sends it to Copilot | Nobody should |
| A tool without `function`, or an unknown `tool_choice`, on `/v1/chat/completions`: 400 instead of 500 | Users, for the better |
| `count_tokens` gives 0 instead of 2 for empty text, and 3 instead of 4 for one message with the role `system` and a list as `content` | Nobody should |
| #205, a failed list of models that makes every chat use `claude-sonnet-4-6`: in Go it ends when a later request fetches the list again, for example for `/v1/chat/completions` or `/v1/models`. With only `/v1/messages` it lasts until a restart, as in 0.9.0. Read from the code, not tested | Users, for the better |
| `streaming.highWaterMark` has no effect. Go reads from Copilot as fast as the client reads | Users who set it |
| With a `config.json` that cannot be read, requests use the default settings. 0.9.0 answers streams with 500 | Users with a damaged file |
| Texts of connection errors, such as `unexpected EOF` instead of `ECONNRESET…` | Users who read or search for them |
| `/v1/%6Dodels` works. 0.9.0 says 404 | Nobody |
| Headers of 900 kB are accepted. 0.9.0 says 431 | Nobody should |
| Fewer lines in the log, and `address` instead of the port and host | Users who read the log |

Go sends `Content-Length` where 0.9.0 sends chunks, and another body with a 400 for
a bad `Host`. Of the known bugs, #178, #206 and #208 behave differently, because a
copy made no sense.

### Copied, Although Not Ideal

#176, #177, #179, #184, #188, #207, #210 and #211 are also in the Go program.

## Speed and Memory (Criteria 4 and 6)

Measured as [the baseline](baseline.md#method) describes, on 2026-12-31, with the
script as fixed in [#212](https://github.com/modmux/modmux/pull/212). The four
runs were one after another, alternating the programs. Times are medians in
milliseconds, memory is RSS in MiB.

| | 0.9.0, run 1 | 0.9.0, run 2 | Go, run 1 | Go, run 2 | Limit for Go |
| - | -: | -: | -: | -: | - |
| `--version` | 15.6 | 15.6 | 3.0 | 2.9 | Under 50 |
| Service start until `/health` answers | 24.2 | 24.0 | 9.7 | 9.4 | Under 50 |
| Added before the first text, small request | 3.5 | 3.3 | 1.6 | 1.6 | 2 more than 0.9.0 |
| The same, 423 kB | 7.1 | 6.4 | 8.1 | 7.9 | 2 more than 0.9.0 |
| The same, 8 of 423 kB at once | 23.2 | 22.6 | 14.8 | 16.9 | |
| Delay of each event | 0.51 | 0.47 | 0.36 | 0.35 | |
| 5,000 events at once | 12.2 | 10.6 | 17.5 | 18.1 | |
| Memory just started | 32.7 | 32.7 | 15.4 | 15.3 | |
| Peak memory (median of 3 rounds) | 74.1 | 77.4 | 40.3 | 38.5 | No higher than 0.9.0 |
| Memory a minute after the last request | 44.8 | 45.4 | 18.2 | 18.5 | 30 |

"Added" includes the test setup itself: 0.8 to 0.9 ms for a small request and 2.2
to 2.4 ms for 423 kB.

- **The large request is the close one.** The table's difference is 0.8 to 1.7 ms.
  In two shorter comparisons with 60 large requests in a row, instead of 10 per
  round, 0.9.0 took 4.9 and 4.4 ms and Go 6.6 and 6.4 ms: 1.6 to 2.2 ms more.
  0.9.0 probably gets faster as it runs, because its JavaScript is compiled while
  running. The agreed method is the table.
- **Before the improvement**, Go took 9.7 and 9.6 ms, next to 7.4 and 6.5 ms for
  0.9.0 in the same session: 2.2 to 3.2 ms more. The body was read about seven
  times. `encoding/json/v2`, part of Go 1.27, reads messages in one pass.
  Reading blocks still takes more than one pass. The script sends messages that
  are plain text, so requests made of blocks, as agents send them, were not
  measured.
- **Memory settings** are left at Go's defaults. In one short run each, before the
  improvement, `GOGC=400` and `GOGC=off` gave 7.8 and 7.9 ms, with a peak of 71 and
  413 MiB. After it, `GOGC=200` gave 7.2 ms and 53 MiB, no faster than the default.
  `GOMEMLIMIT` was not tried.

### 0.9.0 Compared With the Baseline

Two earlier runs of 0.9.0 in the same session gave similar numbers to the two in
the table. Across all four, compared with [the first two runs](baseline.md#before-the-script-was-fixed):

- **423 kB**: 6.4 to 7.4 ms, where those have 5.7 and 4.6. The setup alone
  took 2.2 to 2.6 ms instead of 1.7 and 1.4. The script now also counts the time
  for sending a request's body, which explains at least part of it.
- **Everything else** is close: `--version` 15.6 to 15.8 ms, service start 24.0 to
  24.2 ms, small request 3.3 to 3.6 ms, peak 74 to 81 MiB, a minute later 44.8 to
  45.5 MiB.

[The baseline](baseline.md#with-the-fixed-script) now has both sets of numbers.

## Size (Criterion 5)

| Platform | Go so far, bytes | MiB |
| -------- | ---------------: | --: |
| darwin-arm64 | 7,727,618 | 7.4 |
| darwin-x64 | 8,331,632 | 7.9 |
| linux-arm64 | 7,536,800 | 7.2 |
| linux-x64 | 8,167,584 | 7.8 |
| windows-arm64 | 7,698,944 | 7.3 |
| windows-x64 | 8,485,376 | 8.1 |

Built with `-trimpath -ldflags "-s -w"` and `CGO_ENABLED=0`. The commands and the
interactive screen that [#55](findings-55.md#criterion-8-remaining-work) lists as
missing will add to this.

## Upkeep (Criterion 7)

| | TypeScript | Go |
| - | ---------- | -- |
| Lines of source | 3,575 in 21 files of `gateway/src` | 2,295 |
| Without comments and empty lines | 3,052 | 1,975 |
| Lines of tests | 1,444 in the eight closest files | 553 |
| Packages | None | None |
| Workarounds | None found | None |

The TypeScript number does not include `platform/src/server.ts` (266 lines), which Go's
standard library replaces. The Go tests are fewer because the outside tests in
TypeScript cover both programs. They would have to be kept, or written again.

**Easier in Go**

- A client that disconnects cancels the request to Copilot without own code.
- A slow client slows down reading from Copilot by itself.
- Streams are plain loops, and tests with a made-up clock need no waiting.

**Harder in Go**

- JavaScript accepts almost any type, so the first version refused requests that
  0.9.0 accepts, such as `include_usage` as text. The outside tests found that.
- Go's JSON package ignores capitals in names of fields, repeats work for nested
  types with their own reading code, and names internal types in its errors. All
  three needed code.
- Passing JSON on unchanged, while changing one field, takes care.
- Speed for large requests did not come by itself.
- The local review found five more mistakes. One let a request header reserve any
  amount of memory. They are fixed.

## Remaining Work (Criterion 8)

The script fix, the gateway, tests, measurements and these findings took Claude
about 50 minutes on 2026-12-31, from 18:30 to 19:20 UTC, including waiting.
The maintainer's time is not included.

Missing from this part:

- Repairing Codex's `auto` model when the service starts, and changing the agents'
  files when the port changes. Both need `configure`.
- Lines in the log for internal errors, as 0.9.0 has.

## Not Tested

- Real Copilot and real agents.
- The gateway on macOS and Windows, other than with the Go tests and the
  upgrade tests on GitHub.
- Speed and memory on anything but linux-arm64 in Docker.
- Requests over hours, or many clients for a long time.
