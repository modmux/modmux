# JSR Dependency Compatibility Report

- Issue: #16
- Date: 2026-12-28

Goal: decide which `jsr:` dependencies can stay as-is under pnpm (which resolves
`jsr:` specifiers through JSR's npm-compatible registry) on Node and Bun, and
which must be replaced.

## Method and Limits

The initial source review used the default branches of `denoland/std`,
`c4spar/deno-cliffy`, and `cross-org/service`. On 2026-12-28, a follow-up
checked JSR's package metadata and ran the import tests below on macOS arm64.
Package-level compatibility declarations and import smoke tests do not establish
full runtime or platform compatibility.

Remaining verification:

- [x] Exercise Cliffy's TTY and raw-mode behavior on Node and Bun (macOS;
      one Bun defect found, see [TTY and Raw Mode](#tty-and-raw-mode)).
- [x] Check `@std/assert` behavior under Vitest on Node and Bun.
- [x] Check TTY behavior on Linux.
- [x] Check TTY behavior on Windows.
- [ ] Verify the Windows service replacement (#31).
- [x] Resolve Cliffy's Deno type references. `tsconfig.base.json` sets
      `skipLibCheck`, and the files that import Cliffy (`gateway/src/input.ts`
      and `render.ts`) type-check with TypeScript 7.
- [ ] Type-check the whole migrated application, once M2 removes `Deno.*`.

## JSR Metadata and Runtime Checks

JSR package metadata reported the following Node and Bun compatibility. A dash
means the metadata did not specify the runtime, not that it is incompatible.

| Package | Node | Bun |
| ------- | ---- | --- |
| `@std/path` | yes | no |
| `@std/toml` | yes | yes |
| `@std/cli` | no | - |
| `@std/assert` | yes | yes |
| `@std/fmt` | yes | yes |
| `@std/yaml` | yes | yes |
| `@cliffy/ansi` | yes | yes |
| `@cliffy/keypress` | yes | yes |
| `@cross/service` | - | - |

In a scratch workspace, pnpm 12.31.0 installed all nine declared `jsr:`
dependencies at the versions specified by `deno.json`. Node 26.15.1 and
Bun 1.5.0 imported every used entry point: `@std/path`, `@std/toml`,
`@std/cli/parse-args`, `@std/assert`, `@cliffy/ansi/tty`,
`@cliffy/ansi/colors`, `@cliffy/keypress`, and `@cross/service`. Basic path,
TOML, argument parsing, and assertion operations passed on both runtimes.
`@std/fmt/colors` and `@std/yaml` also imported. `@std/fmt` has no root export;
the failed root import does not affect the colors subpath used by Cliffy.

These are smoke tests only: in particular, `@std/path` on Bun and
`@std/cli/parse-args` on Node passed despite their package-level metadata.
Cliffy is exercised on terminals under [TTY and Raw Mode](#tty-and-raw-mode); the
service functions were loaded but not run.

TypeScript 7.1.2 checked the installed declaration entry points without Deno
ambient types. Without `skipLibCheck`, `@cliffy/ansi`'s `tty` and
`cursor_position` declarations failed with missing `Deno` namespace errors.
With `skipLibCheck`, the declaration-root check passed, but that option skips
declaration validation and does not prove a migrated application type-checks.

## TTY and Raw Mode

Checked on 2026-12-28 on macOS arm64 with Cliffy 1.3.1, Node 26.15.1 and
Bun 1.5.0, using Deno 2.9.10 as the reference. A loop mirroring `runTUI`, using
the real `gateway/src/input.ts` and `render.ts`, ran on a pseudo-terminal. It
also ran as a `bun build --compile` binary, which behaved the same as `bun`.

| Check                                                     | Deno | Node | Bun |
| --------------------------------------------------------- | ---- | ---- | --- |
| Every key modmux maps is delivered, one at a time          | pass | pass | pass |
| Raw mode on while waiting, terminal restored on exit       | pass | pass | pass |
| Ctrl+C and Escape exit with code 0 and show the cursor     | pass | pass | pass |
| Arrow held: 20 presses at 30 ms, handler taking 0 or 5 ms  | pass | pass | pass |
| Arrow held: 20 presses at 30 ms, handler taking 40 ms      | pass | pass | **fail** |

- **Bun defect.** A key that arrives while the previous key's handler is still
  running is not delivered until another key is pressed. In the 40 ms case only
  14 presses were handled, and four further Ctrl+C presses did not exit. A
  script without Cliffy also merged such keys on Bun, but not when raw mode
  stayed on between reads. Cliffy turns raw mode off and on around every read.
- **Impact.** Modmux redraws synchronously and only awaits a small config write,
  so its handlers should stay in the range that passed. Slow work must not be
  awaited inside the key loop on Bun.
- **Existing Cliffy limits, same on Deno.** Several keys arriving in one chunk
  are handled one keypress late, and a chunk over 8 bytes can be cut inside an
  escape sequence, producing a false Escape. Node and Bun also drop the bytes
  past the eighth, by reading of `runtime/read.js`; Deno leaves them queued.
- With piped stdin, Node and Bun throw because `setRawMode` is missing. Deno
  throws as well.

On 2026-12-29 the checks in the table were repeated on Linux (Debian 13, arm64,
in a container) with the same versions. All of them passed on Deno, Node, Bun
and the compiled Bun binary, including the 40 ms case.

### Windows

Also on 2026-12-29, the loop ran in a Windows 11 24H2 (arm64) virtual machine.
A driver opened a Windows console, wrote key events to it and read its input
mode. Deno ran as an x64 binary, Node natively, and Bun as compiled arm64 and x64
binaries, which gave the same results.

| Check                                                    | Deno    | Node     | Bun (compiled) |
| -------------------------------------------------------- | ------- | -------- | -------------- |
| Every key modmux maps is delivered, one at a time         | pass    | pass     | pass           |
| Raw mode on while waiting, console mode restored on exit  | pass    | pass     | pass           |
| Ctrl+C and Escape exit with code 0 and show the cursor    | pass    | pass     | pass           |
| Arrow held: 20 presses at 30 ms, handler taking 0 or 5 ms | pass (one key lost in one of four runs) | pass | pass |
| Arrow held: 20 presses at 30 ms, handler taking 40 ms     | 10 of 20 handled, exits | **18 of 20, Ctrl+C does not exit** | 10 of 20 handled, exits |

- The compiled Bun binary, which is what modmux will ship, matches Deno. Both
  lose keys pressed during a slow handler. The hang seen with Bun on macOS did
  not appear.
- On Node, a slow handler leaves the loop unable to exit. This is one more reason
  not to await slow work in the key loop.
- Not covered: Windows Terminal, and a signed-in user typing. The driver ran as a
  service account in a classic console.

## Vitest

Vitest 5.1.2 ran under Node 26.15.1 and Bun 1.5.0 (`bun --bun`). The seven
`@std/assert` functions modmux uses passed and failed as expected, and failures
were reported as `AssertionError` with a readable diff and exit code 1.

Of 16 modmux test files whose only direct Deno use is `Deno.test`, 5 (24 tests)
passed on both runtimes after replacing it with Vitest's `test`. The other 11
did not load because the source they import uses `Deno.*`; they need M2 first.

## Usage in modmux

| Package            | Declared in      | Files importing it                       |
| ------------------ | ---------------- | ---------------------------------------- |
| `@std/assert`      | root, packages   | 35 (tests)                               |
| `@std/path`        | root, packages   | 18                                       |
| `@std/toml`        | root, packages   | 2                                        |
| `@std/cli`         | root, packages   | 1 (`@std/cli/parse-args`)                |
| `@cliffy/ansi`     | root, packages   | 1 (`tty`, `colors`; `gateway/src/render.ts`) |
| `@cliffy/keypress` | root, packages   | 1 (`gateway/src/input.ts`)               |
| `@cross/service`   | root, gateway    | 1 (`gateway/src/managers/windows.ts`)    |
| `@std/fmt`         | root, packages   | **0**                                    |
| `@std/yaml`        | root, packages   | **0**                                    |

## Findings

| Package            | Verdict          | Evidence                                                                                   |
| ------------------ | ---------------- | ------------------------------------------------------------------------------------------ |
| `@std/path`        | Keep             | No direct `Deno.*` use in the entry points modmux imports. Relative-path resolution reaches `_common/env.ts`, which calls `process.cwd` and falls back to `Deno.cwd` only if `process` is absent, so it works on Node and Bun. |
| `@std/toml`        | Keep             | No `Deno.*` use in source.                                                                 |
| `@std/cli`         | Keep             | `parse-args` has no `Deno.*` use. Deno-only code (prompts) is in other entry points that modmux does not import. |
| `@std/assert`      | Keep             | Failure messages use `@std/internal/format`, which prefers `Deno.inspect` and otherwise falls back to `node:util`'s `inspect` via `process.getBuiltinModule`. That is a guarded Deno API use with a Node fallback. Verified under Vitest on Node and Bun; migrating to `expect` later is optional. |
| `@cliffy/ansi`     | Keep, verify     | README lists Deno, Node, Bun. Runtime helpers fall back to `node:` when `Deno` is absent. Its `TtyOptions` type references `Deno.SetRawOptions`, which needs `skipLibCheck` or a type shim. |
| `@cliffy/keypress` | Keep, verify     | README lists Deno, Node, Bun; no direct `Deno.*` use in its entry point. Raw mode works on macOS, Linux and Windows under Node and Bun, with the slow-handler defects described above. |
| `@cross/service`   | **Replace**      | Marketed as cross-runtime, but its Windows manager generates a batch file that runs `deno run ... windows_service@1.0.11/run.ts` and adds `Deno.execPath()` to `PATH` when on Deno. The Windows service would still depend on Deno. |
| `@std/fmt`         | **Drop direct declaration; still a transitive dependency** | Modmux never imports it, but `deno.lock` shows `@cliffy/ansi` depends on it and `@cliffy/ansi/colors` (used in `gateway/src/render.ts`) imports it. It remains a runtime dependency through cliffy and needs the same compatibility verification. |
| `@std/yaml`        | **Remove**       | Declared but never imported, and no kept package depends on it per `deno.lock`.            |

## `@cross/service` Detail

Modmux uses only `installService`, `uninstallService`, and `generateConfig`,
and only on Windows. The other platform managers (launchd, systemd) are
modmux's own code. On Windows, modmux already calls `sc.exe` directly for
start/stop/query.

A replacement must register the service without Deno. Candidates to evaluate in
#31:

1. Own implementation using `sc.exe` with the compiled modmux binary as the
   service command (requires the binary to speak the Windows service protocol).
2. Task Scheduler (`schtasks`) at logon, which avoids the service protocol.
3. A small maintained service wrapper executable shipped alongside the binary.

## Recommendations

1. Remove the unused direct declarations of `@std/fmt` and `@std/yaml` from all
   `deno.json` files now. This drops two declarations, not two dependencies:
   `@std/fmt` stays in the graph through `@cliffy/ansi` and is covered by the
   verification checklist. `@std/yaml` leaves the graph entirely.
2. Keep `@std/path`, `@std/toml`, `@std/cli`, `@std/assert`, `@cliffy/ansi`,
   `@cliffy/keypress` as `jsr:` dependencies, pending the verification
   checklist above. Transitive packages (`@std/internal`, `@std/fmt`,
   `@std/encoding`, `@std/io`, `@cliffy/internal`, `@cliffy/keycode`) must be
   exercised by the same import tests.
3. Replace `@cross/service` as part of #31.
4. Complete the Windows service (#31) and migrated-code type checks before
   treating the provisional verdicts as fully verified.
5. When porting the TUI, keep slow work out of the key loop, and rerun the
   held-arrow check against the compiled Bun binary.
