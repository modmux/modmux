# Go or No-Go: Findings

Copy this file to `findings.md` and replace everything in _italics_. The
criteria and limits are in the [README](README.md). Do not change a limit after
seeing a result. If one turns out to be wrong, say so here and ask the
maintainer.

## Answer

_Full Go, hybrid, or stay on TypeScript._

_The two or three results that decided it._

- Decided by: _maintainer_
- Date: _YYYY-MM-DD_
- Compared: _commit of the Go code, Go version_ with modmux _version_

## Results

Link each result to its evidence: a test run, a measurement or a commit. Write
"not measured" where there is none. It then counts as not passed.

| # | Criterion | Limit | modmux _version_ | Full Go | Hybrid |
| - | --------- | ----- | ---------------- | ------- | ------ |
| 1 | Same behaviour | Tests pass, except for accepted differences | | | |
| 2 | Nothing lost when upgrading | Works after upgrading and after going back | | | |
| 3 | Same reach | Six platforms, signed as now, no system dropped, proxies and system certificates work | | | |
| 4 | Not noticeably slower | At most 2 ms more before the first text, start-up under 50 ms, peak memory no higher, on linux-arm64 in Docker | | | |
| 5 | Size | 25 MiB or less on every platform | | | |
| 6 | Memory after a minute | 30 MiB or less | | | |
| 7 | Upkeep | The maintainer would rather maintain it | | | |
| 8 | Remaining work | At most 10 working days | | | |

## Differences in Behaviour

| Difference | Who notices | Accepted by the maintainer? |
| ---------- | ----------- | --------------------------- |
| _What changes_ | _Users, agents or contributors_ | _Yes or no_ |

_What covers the behaviour that only TypeScript module tests check today._

## Upkeep

| | TypeScript | Go | Hybrid |
| - | ---------- | -- | ------ |
| Lines of source | | | |
| Packages in the program, direct and total | | | |
| Build workarounds | | | |
| Tools a contributor installs | | | |

_The maintainer's judgement, and the reasons for it._

## Remaining Work

| Part | TypeScript lines | Replaced in the experiments | Time taken | Estimated days left |
| ---- | ---------------: | --------------------------: | ---------- | ------------------: |
| `providers` | | | | |
| `gateway`: translation and routing | | | | |
| `gateway`: sign-in and services | | | | |
| `cli` and `platform` | | | | |
| Tests, build and release | | | | |

_What could make this estimate wrong._

## Decision

Keep the outcome that applies and delete the other two.

### Full Go

Needs 1 to 4 and 8 to pass, 7 to count for Go, and 5 or 6 to count for Go.

- _Order of the work, and the release that replaces the TypeScript program._
- _What happens to fixes and features until then._
- _How users go back if the first Go release fails._

### Hybrid

Needs full Go to fail, and leaving the CLI, sign-in or service part in TypeScript
to fix it. For the hybrid, 1 to 4 and 8 must pass, and 6 and 7 must count for it.

- _Which part made full Go fail._
- _How the two programs are installed, upgraded and kept at the same version._
- _Whether this is the final state or a step towards full Go._

### Stay on TypeScript

Applies in every other case, including a tie.

- _Which criteria were not met._
- _What the experiments found that is worth fixing in the TypeScript program._
- _What happens to the `go-exploration` branch._

## When to Look at This Again

_The facts that would change the answer, such as a limit that a newer Go or Bun
version meets, or the end of support for Bun._
