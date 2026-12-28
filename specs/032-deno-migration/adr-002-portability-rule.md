# ADR-002: Portability Rule

- Status: proposed
- Date: 2026-12-28
- Issue: #15

## Context

Modmux is currently coupled to Deno: roughly 250 `Deno.test` cases, 60+
`Deno.Command` calls, 140 `Deno.env` calls, file I/O, `Deno.serve`/`Deno.listen`,
and `Deno.dlopen` for Windows credentials. Coupling the code to Bun in the same
way would repeat the problem when the next runtime shift happens.

## Decision

1. **`node:*` and Web standards first.** Source code uses `node:` built-ins
   (`node:fs/promises`, `node:path`, `node:child_process`, `node:http`,
   `node:process`, `node:os`) and Web APIs (`fetch`, `Request`, `Response`,
   `URL`, `AbortController`, streams).
2. **Wrap when no portable API exists.** Runtime-specific behavior goes behind a
   small interface defined in the consuming package, with the implementation
   isolated in an adapter.
3. **Bun-specific code lives only in `cli/src/bun/`** (or an equivalent single
   adapter directory). `gateway` and `providers` never reference `Bun`,
   `bun:*`, or `Deno`.
4. **Bun is a build and packaging tool.** `bun build --compile` produces the
   release binaries; the code it compiles must also run on Node.

## Mapping

| Deno API in use                              | Portable replacement                           |
| -------------------------------------------- | ---------------------------------------------- |
| `Deno.env.*`                                 | `process.env`                                  |
| `Deno.readTextFile` / `writeTextFile` / etc. | `node:fs/promises`                             |
| `Deno.mkdir` / `remove` / `stat` / `rename`  | `node:fs/promises`                             |
| `Deno.makeTempDir`                           | `fs.mkdtemp` under `os.tmpdir()`               |
| `Deno.Command`                               | `node:child_process` (`spawn`, `execFile`)     |
| `Deno.exit`, `Deno.args`                     | `process.exit`, `process.argv`                 |
| `Deno.build.os` / `arch`                     | `process.platform` / `process.arch`            |
| `Deno.addSignalListener`, `Deno.kill`        | `process.on`, `process.kill`                   |
| `Deno.execPath`                              | `process.execPath`                             |
| `Deno.stdout.isTerminal`                     | `process.stdout.isTTY`                         |
| `Deno.serve`, `Deno.listen`                  | `node:http` plus a `Request`/`Response` adapter |
| `Deno.test`                                  | Vitest (`test`, `describe`, `afterEach`)       |
| `Deno.dlopen` (Windows credentials)          | `CredentialStore` interface, see below         |

## Known Exceptions

- **Windows credentials.** `Deno.dlopen` calls `kernel32`/`advapi32` directly.
  A `CredentialStore` interface is introduced. Prefer a Node-compatible
  implementation first (for example PowerShell or `cmdkey`); only fall back to
  `bun:ffi` inside the Bun adapter if that proves insufficient.
- **Windows service registration.** `@cross/service` generates a Windows batch
  file that launches the service through a `deno run` wrapper, so it cannot
  survive the migration as-is. See the JSR compatibility report.
- **HTTP server.** SSE backpressure and client-abort semantics differ between
  runtimes; the contract and streaming tests are the gate for the `node:http`
  adapter.

## Enforcement

- Lint: a restricted-globals/imports rule forbids `Deno`, `Bun`, and `bun:*`
  outside `cli/src/bun/`.
- CI runs the test suite on Node; only the compiled-binary smoke tests run on
  Bun, which catches accidental Bun-isms early.
- The rule is added to `CONTRIBUTING.md` when the first runtime change lands.

## Consequences

- Positive: switching the binary toolchain (for example to Node SEA) only
  touches one adapter; tests run on the most widely supported runtime.
- Negative: some indirection around subprocess, server, and credential code,
  and a slightly larger Node-compat surface to verify on Bun.
