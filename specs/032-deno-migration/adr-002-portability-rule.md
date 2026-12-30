# ADR-002: Portability Rule

- Status: accepted
- Date: 2026-12-28
- Issue: #15

## Context

Modmux is currently coupled to Deno: roughly 250 `Deno.test` cases, 60+
`Deno.Command` calls, 140 `Deno.env` calls, file I/O, `Deno.serve`/`Deno.listen`,
and `Deno.dlopen` for Windows credentials. Coupling the code to Bun in the same
way would repeat the problem when the next runtime shift happens.

## Decision

Pick the most portable API that does the job, in this order:

1. **Web standards first, including the WinterTC Minimum Common API.** Use
   `fetch`, `Request`, `Response`, `Headers`, `URL`, streams, `TextEncoder` /
   `TextDecoder`, `AbortController`, `crypto`, `structuredClone`, timers, and
   `EventTarget`. Request handling is written as a standard
   `(Request) => Response | Promise<Response>` function, which is what
   `handleRequest` already is.
2. **Node built-ins (`node:*`) as a last resort**, only where no web standard
   exists (file system, child processes, environment, process lifecycle, OS
   information, an HTTP listener). These are available on Node and Bun, so they
   are preferred over Bun-only APIs.
3. **Bun-specific APIs (`Bun.*`, `bun:*`) only when neither of the above can do
   the job**, and only inside `cli/src/bun/`. Bun is a build and packaging tool
   (`bun build --compile`); code it compiles must also run on Node.

Two structural rules back this up:

- **Runtime access goes through wrappers.** Every use of a tier 2 or tier 3 API
  lives in a small `platform` module (or the Bun adapter) that exposes a
  runtime-neutral interface. Application code in `gateway`, `providers`, and
  the rest of `cli` imports the wrapper, never `node:*`, `Bun`, or `Deno`
  directly. Replacing a runtime then means replacing wrappers, not call sites.
- **Wrappers preserve current semantics.** A wrapper returns the same values the
  Deno API did (see the identifier and argument notes below), so migrating a
  call site is a mechanical swap rather than a behavior change.

## Mapping

| Deno API in use                              | Replacement                                         | Tier |
| -------------------------------------------- | --------------------------------------------------- | ---- |
| `Deno.serve`, `Deno.listen`                  | Standard `(Request) => Response` handler, served by a thin `node:http` adapter | 1 + 2 |
| `fetch`, `Request`, `Response`, timers       | Unchanged (already standard)                        | 1    |
| `Deno.env.*`                                 | Wrapper over `process.env`                          | 2    |
| `Deno.readTextFile` / `writeTextFile` / etc. | Wrapper over `node:fs/promises`                     | 2    |
| `Deno.mkdir` / `remove` / `stat` / `rename`  | Wrapper over `node:fs/promises`                     | 2    |
| `Deno.makeTempDir`                           | `fs.mkdtemp` under `os.tmpdir()`                    | 2    |
| `Deno.Command`                               | Wrapper over `node:child_process` (`spawn`, `execFile`) | 2 |
| `Deno.exit`                                  | Wrapper over `process.exit`                         | 2    |
| `Deno.args`                                  | `process.argv.slice(2)` (see below)                 | 2    |
| `Deno.build.os` / `arch`                     | Normalized `process.platform` / `process.arch` (see below) | 2 |
| `Deno.addSignalListener`, `Deno.kill`        | Wrapper over `process.on`, `process.kill`           | 2    |
| `Deno.execPath`                              | Wrapper over `process.execPath`                     | 2    |
| `Deno.mainModule`                            | Wrapper over `process.argv[1]`                      | 2    |
| `Deno.stdout.isTerminal`                     | Wrapper over `process.stdout.isTTY`                 | 2    |
| `Deno.test`                                  | Vitest (`test`, `describe`, `afterEach`)            | n/a  |
| `Deno.dlopen` (Windows credentials)          | PowerShell, then `bun:ffi` in M4; see Known Exceptions | 2 + 3 |

### Behavior differences wrappers must preserve

- **Arguments.** `Deno.args` holds only application arguments, but
  `process.argv` also contains the executable and script paths. The wrapper
  returns `process.argv.slice(2)`, because the CLI dispatches on `args[0]`
  (`cli/src/main.ts`). The offset is the same inside a `bun build
  --compile` binary, where Bun puts a virtual path in `process.argv[1]`.
- **Platform and architecture identifiers.** Node reports `win32`, `x64`, and
  `arm64`; Deno reported `windows`, `x86_64`, and `aarch64`. Code that compares
  these values includes service-manager selection
  (`gateway/src/managers/factory.ts`) and upgrade asset selection
  (`cli/src/upgrade.ts`, which returns `null` for an unrecognized pair). The
  platform wrapper returns the existing Deno-style identifiers so those
  comparisons keep working, and a unit test covers every supported pair.

## Known Exceptions

- **Windows credentials.** `gateway/src/windows-credential.ts` already has two
  implementations: `Deno.dlopen` calls to `advapi32` (primary) and PowerShell
  with inline C# P/Invoke (fallback) for read, write, and delete. Drop the Deno
  FFI path and keep the PowerShell P/Invoke implementation, ported off
  `Deno.Command` to the process wrapper. `cmdkey` is **not** an option: it can
  create, list, and delete credentials but cannot return the secret blob, so it
  cannot implement `WindowsCredentialManagerStore.load()`. Deleting does use it,
  because it is quicker and works where PowerShell is restricted. Measured in a
  Windows 11 ARM virtual machine, a read takes 2 to 3 seconds, or about 10 when
  PowerShell runs under x64 emulation; the FFI calls took under 0.2 seconds.
  Starting PowerShell is most of that, so the script cannot be made fast. Reads
  are therefore cached in memory for 30 seconds.
  That is still too slow to ship, so the Bun build calls `advapi32` directly
  through `bun:ffi` and keeps PowerShell as the fallback. A read takes a few
  milliseconds. `cli/src/bun/main.ts`, where the Bun build starts, passes the
  calls to the gateway, which never imports them. The direct calls also cover
  machines whose policy blocks inline C# in PowerShell, and those where Microsoft
  Defender ends the PowerShell script (#103). Defender can do so with a successful
  exit code, so each script must print a result to count as finished.
- **Windows service registration.** `@cross/service` launched the service
  through a `deno run` wrapper, so #31 replaced it with a Task Scheduler task
  that starts modmux when the user signs in. Unlike a Windows service, a task
  needs no administrator rights and can read the user's saved GitHub token.
- **HTTP server.** SSE backpressure and client-abort semantics differ between
  runtimes; the contract and streaming tests are the gate for the `node:http`
  adapter.

## Enforcement

- Lint: restricted-imports and restricted-globals rules forbid `node:*`
  imports outside the `platform` module, and `Deno`, `Bun`, and `bun:*`
  everywhere except the Bun adapter.
- CI runs the test suite on Node; only the compiled-binary smoke tests run on
  Bun, which catches accidental Bun-isms early.
- The rule is added to `CONTRIBUTING.md` when the first runtime change lands.

## Consequences

- Positive: switching the binary toolchain (for example to Node SEA) only
  touches the wrappers; most code depends only on web standards and the wrapper
  interfaces; tests run on the most widely supported runtime.
- Negative: some indirection around file, process, server, and credential code,
  and a slightly larger Node-compat surface to verify on Bun.
