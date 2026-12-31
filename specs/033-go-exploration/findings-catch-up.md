# Findings: Catching Up With 0.10.0

The Go code of [#52](findings-52.md), [#53](findings-53.md) and [#55](findings-55.md) behaved like 0.9.0. Since then the
TypeScript code changed in six pull requests. This is what the same changes took in Go, on the branch
`go-exploration`. It is evidence for the criterion "upkeep", not a decision.

## Summary

- The same behaviour took about as much code in Go as in TypeScript. The Go tests are fewer, because the
  outside tests cover both programs.
- The outside tests (`MODMUX_TEST_PROGRAM`) made this easy to check. Before, 123 of 308 failed for Go. Now 12
  fail, all because Go does not have the commands or texts that they need.
- No change needed a new package, cgo or a workaround.
- The review of the Go code found one real mistake, with three effects, that no test had found.

## What Each Change Took

Lines added and removed, with blank lines and comments. TypeScript is counted in `cli`, `gateway`,
`providers` and `platform`, and its tests in `tests`.

| Change | TypeScript code | TypeScript tests | Go code | Go tests | Go pull request |
| ------ | --------------- | ---------------- | ------- | -------- | --------------- |
| Token: `expires_at` as a number, `refresh_in`, one shared renewal, one retry after a 401 (#229) | +222 −85 | +374 −23 | +235 −72 | +218 −64 | #232 |
| A failed model list, and the choice of a model (#217, #220, #222) | +478 −633 | +592 −114 | +541 −448 | +357 −123 | #233 |
| Models that Copilot has only on `/responses` (#226, #227) | +920 −150 | +889 −18 | +900 −148 | +208 −3 | #234 |
| Three small mistakes in the Go code of #55 | | | +18 −6 | +40 −0 | #231 |

The Go program now has 8,721 lines of code and 3,689 of tests. Before, it had 7,701 and 3,056.

**Time.** A coding agent did all of this in one session on 2026-12-31, from 17:43 to 18:21, with the reviews
and checks. The token took about 20 minutes, the models about 10 and `/responses` about 10. The TypeScript
changes were written first and not timed. The Go code had their behaviour and tests to follow, so the times say
nothing about which language is faster to work in.

## Easier and Harder in Go

Easier:

- **Tests with time.** `testing/synctest` runs a test of a 10-second pause or a 15-second limit at once, with
  the real code and without replacing the clock by hand.
- **One shared request.** A helper of about 40 lines serves the token and the model list.
- **One list of models.** The client keeps it, and the gateway no longer has two copies of its own.

Harder:

- **The clock during sleep.** Go compares times with a clock that can stop while the computer sleeps. A token
  would then look fresh for too long. The code must remove that reading with `Round(0)`, which is easy to
  forget.
- **JSON with varying types**, such as `expires_at` as a number or a text. The fields need the type `any` and
  a check for each type.
- **Regular expressions** have no lookahead, and replacing only the first match needs a small helper.
- **Requests that wait for each other.** The renewal of a refused token was first inside the shared request for
  the list, and inside its time limit. A slow renewal then looked like a failed list, and a locked credential
  store could make other requests wait. TypeScript had this right. It is fixed, with tests.

## How It Was Checked

- **Outside tests** on linux-arm64 in Docker, without a network. The 12 that fail are 11 in the `cli-*` files and one
  in `daemon.test.ts`. They need `configure`, `doctor`, `model-policy` or the help text.
- **Generated cases**, through the TypeScript functions and the Go functions:
  - 60,000 lists of models with a requested name: the same choice.
  - 20,000 requests, 20,000 answers and 20,000 streams for `/responses`: the same translation.
  - The scripts were not kept.
- `gofmt`, `go vet`, `go test -race`, and builds for all six platforms with `CGO_ENABLED=0`.

### Copied, Although Not Ideal

A second review of the Go code had four more remarks. TypeScript does the same in each case, so Go was not
changed:

- For a model on `/responses`, a tool whose schema has no `properties` is sent unchanged. OpenAI may refuse it.
  Not tried with Copilot.
- `claude-opus-41` would count as version 41, and so as the newest Opus. Whether Copilot still has such an ID is
  not known.
- Without a list of models, a model that is only on `/responses` is asked for at `/chat/completions`.
- Without a list of models, names such as `sonnet` go to Copilot unchanged. #217 did this on purpose.

## Differences That Remain

The [differences found in #53](findings-53.md#differences-from-090) remain, except the row about #205. #210 and
#211 are now fixed in Go too. New ones:

| Difference | Who notices |
| ---------- | ----------- |
| Go asks for the list of models less often, because all requests share one list | Nobody should |
| If Copilot's list has the same model twice, TypeScript can try it twice after a refusal. Go does not | Nobody |
| `max_completion_tokens` or `reasoning_effort` of a wrong type gets a 400 | Clients that send that |
| On Windows, a recorded process ID can now belong to another program that runs on Node, Bun or Deno and whose command line Windows hides. If the recorded start command does not name that runtime, Go starts normally. TypeScript says that it could not check. Read from the code, not tried on Windows | Users of the compiled program, for the better |

## For the Measurements

`scripts/test-network.ts` and `scripts/measure-program.mjs` on `go-exploration` now send `expires_at` as a number,
as GitHub does. 0.9.0 cannot read that, so it asks for a new token before every message. That adds a request to
each of its measurements. Compare Go with 0.10.0 instead, or say so with the results. The numbers in the earlier
findings were measured with `expires_at` as text and do not have this problem.

## Not Tested

- Real requests to GitHub or Copilot.
- Speed and memory of the new code.
- A computer that really sleeps, or a clock that is really set back. Go's tests only simulate the clock.
- The new behaviour on macOS and Windows, beyond Go's own tests on GitHub's runners.

## Still Missing in Go

This work added nothing to the lists of what is missing, and removed nothing from them:
[#53](findings-53.md#remaining-work-criterion-8) and
[#55](findings-55.md#criterion-8-remaining-work). Only the gateway, which is in the second list, exists now.
The largest parts are signing in with GitHub's device code, `configure`, `unconfigure`, `doctor`,
`model-policy`, `upgrade` and the interactive screen.
