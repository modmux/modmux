---
status: in-progress
created: 2026-12-31
priority: medium
tags:
  - go
  - exploration
  - decision
created_at: 2026-12-31T00:00:00.000000Z
updated_at: 2026-12-31T00:00:00.000000Z
---

# Go Exploration: Decision Criteria

## Overview

Should Modmux be rewritten in Go? The answer is one of:

- **Full Go**: the whole program is rewritten.
- **Hybrid**: the gateway is rewritten, and the CLI stays in TypeScript.
- **Stay on TypeScript.**

This spec says what the experiments (#52 to #55) must measure and how the result
is decided (#56). It was agreed before any Go code was written. Go is compared
with [0.9.0](baseline.md), the first release built without Deno.

## Must Pass

An option that fails one of these is ruled out.

| # | Criterion | How it is checked | 0.9.0 today | Passes if |
| - | --------- | ----------------- | ----------- | --------- |
| 1 | Same behaviour | Both [smoke tests](#tests-from-the-outside), and the HTTP and CLI tests, run against the program from the outside | All 13 general and 6 login service smoke tests pass | All pass, except for differences the maintainer accepts, listed in the findings |
| 2 | Nothing lost when upgrading | The [upgrade steps](#upgrade-steps), on macOS, Linux and Windows, with made-up sign-ins | Stores: macOS Keychain, Windows Credential Manager, GNOME Keyring, or a file | Sign-in, settings, agent configuration and login service work after each step |
| 3 | Same reach | Build and test each program on its own system, as `build.yml` does. Try an HTTPS proxy and a certificate installed in the system | Six platforms. macOS programs have an ad-hoc signature, Windows programs have none. [Oldest systems](baseline.md#oldest-systems) | All six pass, signed as now, no supported system is dropped, and proxies and system certificates work |
| 4 | Not noticeably slower | [Measuring script](baseline.md#method), with 0.9.0 measured in the same session | See the [baseline](baseline.md) | On linux-arm64 in Docker: at most 2 ms more than 0.9.0 before the first text, for the small and the 423 kB request; `--version` and service start-up each under 50 ms; peak memory no higher than the highest of the 0.9.0 runs |

Criterion 4 is judged only where 0.9.0 was measured. Report start-up on macOS and
Windows too, next to 0.9.0 on the same system.

Being faster does not count for Go. Copilot took about 800 ms to send its first
text in the [earlier baseline](../032-deno-migration/baseline.md#streaming), so
nobody would notice a few milliseconds.

### Upgrade Steps

1. With 0.9.0, sign in, configure an agent and install the login service.
2. Upgrade with 0.9.0's own `modmux upgrade`, from a made-up GitHub release as in
   `scripts/smoke-test.ts`. It downloads and replaces one file, so a hybrid must
   say how its second program arrives.
3. Go back by putting the 0.9.0 file in place and running `modmux restart`,
   because `modmux upgrade` does not install older versions.

mise can only install published releases, so the findings must say how it would
install the new program instead of testing it.

## Reasons to Switch

| # | Criterion | How it is measured | 0.9.0 today | Counts for Go if |
| - | --------- | ------------------ | ----------- | ---------------- |
| 5 | Size | Release files, uncompressed. For a hybrid, both programs together | 68.5 to 90.1 MiB | 25 MiB or less on every platform |
| 6 | Memory | RSS of the service, one minute after the measuring script's last request | 45 MiB | 30 MiB or less |
| 7 | Upkeep | The maintainer reads the experiments' code and the [evidence below](#evidence-for-upkeep) | | The maintainer would rather maintain the Go code |

Upkeep is a judgement, so the findings must record the reasons for it.

### Evidence for Upkeep

| | 0.9.0 today |
| - | ----------- |
| Lines of source | 13,288 |
| Packages in the program | 12, of which 4 are direct dependencies |
| Build workarounds | Bun's experimental `--trim`, the undocumented `--trim-without=CrashReport`, and signing darwin-x64 again on a Mac |
| Tools a contributor installs | Node, pnpm and Bun |
| Checks before merging | Tests under both Node and Bun |

Each experiment records the same for its Go code: lines compared with the
TypeScript it replaces, packages, workarounds, tools, and anything that was
harder or easier than in TypeScript. A hybrid needs the tools of both languages.

## Cost

| # | Criterion | How it is estimated | Passes if |
| - | --------- | ------------------- | --------- |
| 8 | Remaining work | Each experiment records the TypeScript lines it replaced, the time it took, and what is missing. #56 estimates the rest from that | At most 10 working days until a release can replace 0.9.0 |

For comparison, the Deno migration took 3 days, but it kept most of the code.

## Decision

| Outcome | When |
| ------- | ---- |
| **Full Go** | 1 to 4 and 8 pass, 7 counts for Go, and so does 5 or 6 |
| **Hybrid** | Full Go fails, and leaving the CLI, sign-in or service part in TypeScript is what fixes it, also if only the remaining work was too much. For the hybrid, 1 to 4 and 8 pass, and 6 and 7 count for it |
| **Stay on TypeScript** | Anything else, including a tie or a criterion without evidence, because the current product works |

A hybrid cannot win on size: its CLI still contains Bun, and the Go gateway is
added to that.

## What Each Experiment Must Bring

| Issue | Criteria | Notes |
| ----- | -------- | ----- |
| #52 Providers and tokens | 1, 3, 7, 8 | Include an HTTPS proxy and a certificate installed in the system |
| #53 Translation and streaming | 1, 4, 6, 7, 8 | Run the measuring script. It needs the token flow from #52 |
| #54 Tests from the outside | 1 | See [below](#tests-from-the-outside) |
| #55 Credentials and services | 2, 3, 7, 8 | Use made-up sign-ins, on systems that can be thrown away |
| #56 Findings | 5 and all others | Fill in the [template](go-no-go-template.md) |

Measure size on a program that contains every experiment, and say what is still
missing from it.

### Tests From the Outside

- `scripts/smoke-test.ts` (13 tests) and `scripts/smoke-test-login-service.ts`
  (6 tests) already test a finished program. The second one runs only on GitHub's
  own runners. They pass their certificate in `NODE_EXTRA_CA_CERTS`,
  which Go does not read, so a Go program needs it another way.
- 64 HTTP test cases in `tests/contract/` start the gateway inside the test
  process, and most replace `fetch` there. They must start a program instead,
  with a fake Copilot it can reach.
- 22 more, in `proxy.test.ts` and `error.test.ts`, give a request straight to
  `handleRequest`. They can be sent to a program over HTTP instead. So can those
  in `responses-stream.test.ts`, which call the handler of one endpoint.
- 23 CLI test cases run modmux from source. They need a way to run a program.
- The other contract tests check functions inside the program, so they cannot test
  Go. The findings must say what covers that behaviour instead.

## Where the Code Lives

- The Go code and the measuring script are on the branch `go-exploration`, which
  is never merged.
- Findings go to `main`, in this folder. So do test changes that also help the
  TypeScript program.
- GitHub does not close an issue when its pull request goes to another branch
  than `main`, so close #52 to #55 by hand.

## Documents

- [baseline.md](baseline.md): what 0.9.0 is today, and how it was measured.
- [go-no-go-template.md](go-no-go-template.md): what #56 fills in.
