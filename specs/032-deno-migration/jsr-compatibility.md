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

- [ ] Exercise Cliffy's TTY and raw-mode behavior on Node and Bun.
- [ ] Check assertion behavior under Vitest and the Windows service replacement.
- [ ] Resolve Cliffy's Deno type references and type-check actual migrated code.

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
Cliffy exports and service functions were loaded but not exercised on a TTY or
Windows.

TypeScript 7.1.2 checked the installed declaration entry points without Deno
ambient types. Without `skipLibCheck`, `@cliffy/ansi`'s `tty` and
`cursor_position` declarations failed with missing `Deno` namespace errors.
With `skipLibCheck`, the declaration-root check passed, but that option skips
declaration validation and does not prove a migrated application type-checks.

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
| `@std/assert`      | Keep, verify     | Failure messages use `@std/internal/format`, which prefers `Deno.inspect` and otherwise falls back to `node:util`'s `inspect` via `process.getBuiltinModule`. That is a guarded Deno API use with a Node fallback. Behavior under Vitest on Node and Bun is **unverified**; migrating to `expect` later is optional. |
| `@cliffy/ansi`     | Keep, verify     | README lists Deno, Node, Bun. Runtime helpers fall back to `node:` when `Deno` is absent. Its `TtyOptions` type references `Deno.SetRawOptions`, which needs `skipLibCheck` or a type shim. |
| `@cliffy/keypress` | Keep, verify     | README lists Deno, Node, Bun; no direct `Deno.*` use in its entry point. Raw-mode handling must be tested on a TTY under Node and Bun. |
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
4. Complete the remaining TTY, Vitest, Windows, and migrated-code checks before
   treating the provisional verdicts as fully verified.
