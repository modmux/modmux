# ADR-001: Target Stack

- Status: accepted
- Date: 2026-12-28
- Issue: #14

## Context

Cloudflare acquired Deno and the Deno team announced the end of runtime
development, with a limited period of maintenance releases afterward (see the
[spec overview](README.md)). Modmux uses Deno for the runtime, test runner, linter, formatter, type checker, workspaces, and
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
| Portability         | Web standards (WinterTC) first, then `node:*`, then Bun, as a last resort; see [ADR-002](adr-002-portability-rule.md) |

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

## Rule Parity With Deno

The new toolchain must enforce rules as close as possible to what Deno enforced
and what the codebase already conforms to, so the migration does not silently
loosen or tighten standards. This applies to type checking, linting, and
formatting.

- **Type checking.** `deno.json` only sets `strict: true` and
  `lib: ["deno.window"]`, but Deno's documented defaults add more (for example
  `noImplicitOverride: true`, which `tsc` leaves off even under `strict`). The
  shared `tsconfig` states every Deno default explicitly rather than relying on
  `tsc` defaults, and keeps the ones Deno leaves off (`noUnusedLocals`,
  `noUnusedParameters`, `noImplicitReturns`, `noUncheckedIndexedAccess`,
  `noFallthroughCasesInSwitch`) off as well. Only the Deno-specific `lib` goes
  away.
- **Linting.** `deno lint` ran the `recommended` rule set (87 rules, 76 excluding
  JSX). oxlint gets an explicit config that enables the equivalent rules, and
  existing `deno-lint-ignore` comments are converted. Recommended rules with no
  oxlint equivalent are listed as known gaps and either covered another way or
  accepted explicitly.
- **Formatting.** `deno fmt` used its defaults (80 columns, 2-space indent,
  double quotes, semicolons). oxfmt is configured to the same values. The two
  formatters do not produce identical output, so a one-time reformat is
  expected and lands as its own commit.

The measured mapping and gaps are recorded in the toolchain verification
report (#17); the resulting configs are implemented in #20 and #21.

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

The [toolchain verification report](toolchain-verification.md) records tool
versions and rule-parity measurements. The
[JSR compatibility report](jsr-compatibility.md) records package metadata,
pnpm installation, Node/Bun import smoke tests, Vitest, and terminal behavior on
macOS, Linux and Windows.

Two checks depend on later work and do not block acceptance:

- **Windows service.** `@cross/service` cannot be kept, so #31 replaces it
  whatever the toolchain is.
- **Type-checking the migrated application.** This is only possible once M2
  removes `Deno.*`. The code already type-checks with TypeScript 7 when the Deno
  types are supplied.
