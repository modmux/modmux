# JSR Dependency Compatibility Report

- Issue: #16
- Date: 2026-12-28

Goal: decide which `jsr:` dependencies can stay as-is under pnpm (which resolves
`jsr:` specifiers through JSR's npm-compatible registry) on Node and Bun, and
which must be replaced.

## Method and Limits

`jsr.io` was unreachable in the authoring environment, so the per-package
compatibility badges on JSR could **not** be read. Instead each dependency was
checked from upstream source (`denoland/std`, `c4spar/deno-cliffy`,
`cross-org/service`, each at its default branch) for use of `Deno.*` APIs and
for documented runtime support, and usage in modmux was mapped with `grep`.
Source evidence shows what the code does; it is not the same as a passing
install and test on each runtime.

Remaining verification (needs network access to jsr.io):

- [ ] Confirm the JSR compatibility badge for each package below.
- [ ] `pnpm add jsr:<pkg>` in a scratch workspace and import each used entry
      point under Node and Bun.
- [ ] `tsc` 7 type-check with no Deno types, since some declarations mention
      `Deno.*` types (see `@cliffy/ansi`).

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
4. Re-run this report's verification once jsr.io is reachable, and update the
   verdicts.
