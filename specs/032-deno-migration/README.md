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

Deno is end-of-life following its acquisition by Cloudflare. Modmux currently
depends on Deno for its runtime, test runner, linter, formatter, type checker,
workspace management, and single-binary compilation (`deno compile`). This spec
tracks the migration to a runtime-neutral TypeScript codebase, with Bun used
only to compile the CLI binary, and records the decisions and evidence behind
it.

Tracking lives in GitHub milestones M0-M6 and their epics; this spec holds the
durable decisions and measurements.

## Target Stack

| Concern         | Target                                                    |
| --------------- | --------------------------------------------------------- |
| Package manager | pnpm workspaces (`jsr:` dependencies kept where compatible) |
| Lint / format   | oxlint, oxfmt                                             |
| Type checking   | TypeScript 7                                              |
| Tests           | Vitest                                                    |
| CLI binary      | Bun (`bun build --compile`) for the CLI only              |
| Portability     | `node:*` and Web standards first; Bun-only code isolated  |

## Documents

- [baseline.md](baseline.md): pre-migration metrics (M0).

## Later Exploration

After Deno is fully removed, evaluate a partial or full Go migration against the
baseline metrics (milestone M6).
