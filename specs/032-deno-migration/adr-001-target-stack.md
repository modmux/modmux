# ADR-001: Target Stack

- Status: proposed
- Date: 2026-12-28
- Issue: #14

## Context

Deno is end-of-life after its acquisition by Cloudflare. Modmux uses Deno for
the runtime, test runner, linter, formatter, type checker, workspaces, and
`deno compile` binaries. All of that needs a replacement. The product is a
local, I/O-bound gateway (HTTP proxying and SSE streaming) shipped as one
self-contained binary per platform with a self-upgrade command.

## Decision

| Concern             | Choice                                                    |
| ------------------- | --------------------------------------------------------- |
| Package manager     | pnpm with pnpm workspaces (`cli`, `gateway`, `providers`) |
| Dependencies        | Keep `jsr:` dependencies where compatible (see below)     |
| Lint                | oxlint                                                    |
| Format              | oxfmt                                                     |
| Type checking       | TypeScript 7 (`tsc --noEmit`)                             |
| Tests               | Vitest                                                    |
| Runtime for CLI     | Bun, used to compile and run the CLI binary only          |
| Libraries           | Runtime-neutral; see [ADR-002](adr-002-portability-rule.md) |

### Notes per choice

- **pnpm** resolves `jsr:` specifiers through JSR's npm-compatible registry, so
  JSR-only packages do not have to be replaced by npm equivalents. Compatibility
  per package is tracked in the JSR compatibility report.
- **TypeScript 7** is the native compiler and is `latest` on npm (7.1.2 at the
  time of writing). It does not read `deno.json` and has no `deno.window` lib,
  so Deno globals disappear from type checking once ADR-002 work removes them.
- **oxlint / oxfmt** replace `deno lint` / `deno fmt`. oxfmt is pre-1.0, so the
  formatting config is pinned and the version is locked exactly.
- **Vitest** is preferred over `node:test` for its mocking, watch mode, and
  workspace support. It runs on Node, which keeps the libraries honest about
  portability.
- **Bun** is used where a Deno-style single binary is required
  (`bun build --compile`). Bun-specific code stays in the CLI package behind an
  adapter, so replacing Bun later means replacing that one adapter.

## Alternatives Considered

- **Bun for everything** (runtime, tests, package manager): smallest migration,
  but repeats the Deno mistake of coupling the whole codebase to one runtime.
- **Node SEA instead of Bun for binaries**: keeps one runtime, but binary
  tooling is less mature and cross-compilation is more work. Remains the
  fallback if Bun becomes unsuitable.
- **Biome instead of oxc**: viable, but oxc was the stated preference.
- **Go or Rust rewrite now**: deferred; evaluated separately in milestone M6
  once Deno is removed and the baseline is available.

## Consequences

- Positive: no single-runtime lock-in; tests run on Node and the shipped binary
  is verified under Bun; standard npm-ecosystem tooling.
- Negative: more tools to configure than `deno task`; oxfmt reformats most
  files on first run (see the toolchain verification report), so formatting
  lands as an isolated commit.
- Risk: pre-1.0 oxfmt. Mitigated by exact version pinning.

## Verification

Tool availability and versions are recorded in the toolchain verification
report (#17); JSR package compatibility in the JSR report (#16).
