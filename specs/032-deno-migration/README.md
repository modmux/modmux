---
status: in-progress
created: 2026-12-28
priority: high
tags:
  - migration
  - tooling
  - deno
  - pnpm
  - bun
created_at: 2026-12-28T00:00:00.000000Z
updated_at: 2026-12-28T00:00:00.000000Z
---

# Migrate Off the Deno Runtime

## Overview

Deno's runtime is being wound down following its acquisition by Cloudflare: the
Deno team announced the end of runtime development, with a limited period of
bug-fix and security releases continuing afterward (see the
[announcement](https://deno.com/blog/cloudflare) for the exact dates). Deno is
not unsupported today, but it has no long-term future, so Modmux should be off
it before maintenance ends. Up to 0.8.0, Modmux
depended on Deno for its runtime, test runner, linter, formatter, type checker,
workspace management, and single-binary compilation (`deno compile`). This spec
tracks the migration to a runtime-neutral TypeScript codebase, with Bun used
only to compile the CLI binary, and records the decisions and evidence behind
it.

Tracking lives in GitHub milestones M0-M6 and their epics; this spec holds the
durable decisions and measurements.

## Status

- Done: nothing in the repository runs on Deno any more. Its configuration and
  the last code that needed it were deleted on 2026-12-30.
- Still open: 0.9.0, the first release without Deno. Until then, the latest
  release (0.8.0) is still a Deno program. This spec is complete once 0.9.0 is
  out.

## Target Stack

| Concern         | Target                                                    |
| --------------- | --------------------------------------------------------- |
| Package manager | pnpm workspaces (`jsr:` dependencies kept where compatible) |
| Lint / format   | oxlint, oxfmt                                             |
| Type checking   | TypeScript 7                                              |
| Tests           | Vitest                                                    |
| CLI binary      | Bun (`bun build --compile`) for the CLI only              |
| Portability     | Web standards (WinterTC) first; `node:*`, then Bun, only as a last resort and isolated |

## Documents

- [baseline.md](baseline.md): pre-migration metrics (M0).
- [adr-001-target-stack.md](adr-001-target-stack.md): target toolchain.
- [adr-002-portability-rule.md](adr-002-portability-rule.md): runtime
  portability rule.
- [jsr-compatibility.md](jsr-compatibility.md): JSR dependency compatibility.
- [toolchain-verification.md](toolchain-verification.md): TypeScript 7, oxc
  versions and Deno rule parity.

## Later Exploration

After Deno is fully removed, evaluate a partial or full Go migration against the
baseline metrics (milestone M6).
