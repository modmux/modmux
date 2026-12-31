# Contributing to Modmux

README.md covers installation and user-facing usage. This guide covers working
on the codebase.

## Project Structure

```text
modmux/
├── package.json           # pnpm workspace root, version number, scripts
├── pnpm-workspace.yaml    # pnpm workspace packages
├── cli/                   # Command-line interface
│   └── src/
│       ├── main.ts        # Entry point + all sub-command handlers
│       ├── auth.ts        # Authentication handling
│       ├── bun/           # Bun-only code, and where the Bun build starts
│       └── version.ts     # VERSION, read from package.json
├── gateway/               # HTTP proxy server
│   └── src/
│       ├── router.ts      # Request routing — /v1/messages, /v1/chat/completions, /v1/models, /health
│       ├── server.ts      # HTTP server + graceful shutdown
│       ├── openai-translate.ts  # OpenAI↔Anthropic bidirectional translation
│       ├── copilot.ts     # GitHub OAuth device flow
│       ├── store.ts       # loadConfig/saveConfig — ~/.modmux/config.json
│       ├── log.ts         # Structured JSON logger → ~/.modmux/modmux.log
│       ├── detector.ts    # detectOne/detectAll — PATH, VS Code extension, JetBrains scan
│       ├── daemon.ts      # startDaemon/stopDaemon/getDaemonPid
│       ├── render.ts      # TUI renderer
│       └── managers/      # Platform-specific daemon managers
├── platform/              # Runtime access (env, files, process, OS); the only place for node:*
│   └── src/
├── providers/             # GitHub Copilot API client
│   └── src/
│       ├── client.ts      # API client + fetchWithRetry (429 exponential backoff)
│       ├── model-choice.ts # Which model to use instead of a missing one
│       ├── responses-translate.ts # Chats for models that are only on /responses
│       ├── models.ts      # Model ID resolution + fetchModelList()
│       └── token.ts       # Token management
├── docs/                  # User documentation
├── scripts/               # Compiling, installing from source, release tests
├── specs/                 # Feature specifications (LeanSpec, README-first)
├── tests/
│   ├── auth/              # Sign-in and logout tests
│   ├── bun/               # Tests of the Bun-only code
│   ├── contract/          # External interface and API contract tests
│   ├── integration/       # Component interaction tests (file I/O, config round-trips)
│   ├── support/           # Shared Vitest helpers (temp directories, fake Copilot)
│   └── unit/              # Module tests (detector, translate, model-choice)
├── site/                  # The website, modmux.dev
└── site-redirect/         # Sends visitors of the old address to modmux.dev
```

## Design Principles

- **Focus** — does one thing: routes requests between coding agents and GitHub
  Copilot. Each module does only what its responsibility requires.
- **Predictability** — deterministic transforms per request. Model alias
  resolution, retry logic, and config writes produce identical outputs for
  identical inputs. No hidden behavior.
- **Separation of concerns** — the daemon proxies; the config manager writes;
  the TUI controls. The CLI dispatches and contains no business logic.
- **Reversibility** — before `modmux configure` changes an agent's config file,
  it saves a `.modmux-backup` copy. `modmux unconfigure` puts that copy back, or
  deletes the file if there was none before.
- **Security** — bind to `127.0.0.1` only. No external telemetry. Never log
  tokens, request bodies, or sensitive headers. No Copilot CLI or SDK
  dependency.
- **Contract testing** — tests verify external interfaces and API contracts, not
  implementation details. Every feature includes contract tests in
  `tests/contract/`.

## Getting Started

1. Fork and clone the repository
2. Create a feature branch: `git checkout -b feature/your-feature-name`
3. Install the pinned Node, pnpm and Bun versions with
   [mise](https://mise.jdx.dev/): `mise install`. Without mise, use the versions
   in `.mise.toml`.
4. Install dependencies: `pnpm install`
5. Verify your environment: `pnpm quality`

## Development Process

1. Write failing tests first (TDD) in the appropriate `tests/` subdirectory
   - Name the file `*.test.ts`
2. Implement the feature following the code style guidelines below
3. Update documentation if API or behavior changes
4. Run quality gates before committing: `pnpm quality`. CI also runs
   `pnpm test:bun`, and both test commands on Windows. The macOS tests are a
   separate workflow, which GitHub can cancel when it has no Mac runner.
5. Commit using [conventional commit](https://www.conventionalcommits.org/)
   format

### Vitest tests

- Change environment variables with `vi.stubEnv` and globals such as `fetch`
  with `vi.stubGlobal`. Vitest restores both before the next test, even after a
  failure. Do not assign to `process.env` or `globalThis`.
- `makeTempDir()` and `useTempHome()` in `tests/support/temp-dir.ts` clean up
  after the test. Call `useTempHome()` in any test that could read or write
  `~/.modmux`.
- `stubCopilot()` in `tests/support/copilot.ts` answers requests to Copilot.
  Call it, or `hideSavedSignIn()`, in any test that could need a GitHub token.
  Otherwise the test can use your real sign-in.
- Tests never use the Windows credential that holds your real sign-in:
  `vitest.config.ts` sets `MODMUX_CREDENTIAL_TARGET` to another name. A test
  that writes to the real Credential Manager needs its own made-up name, and
  must delete it.
- `runProcessFrom()` in `tests/support/programs.ts` answers calls to system
  programs such as `launchctl`. Use it instead of shell scripts on `PATH`, which
  are slow to start on a busy computer.
- `runModmux("--help")` in `tests/support/run-modmux.ts` runs the CLI. Set
  `MODMUX_UPDATE_CHECK_ENABLED` to `false` to keep it off the network.

### Testing a finished program

Some tests can also check a finished modmux from the outside, whichever language
it is written in. Set `MODMUX_TEST_PROGRAM` to its path, and `pnpm test` runs
only those tests, which `tests/support/tested-program.ts` lists:

```bash
pnpm compile:bun linux-x64
MODMUX_TEST_PROGRAM=bin/modmux-linux-x64 pnpm test
```

The program gets its answers from the same `stubCopilot()`, through a local
proxy that `scripts/intercept-https.ts` starts. A check that needs the source
belongs in `test.skipIf(testedProgram)`. CI does all this on Linux. Do it in a
container on your own computer: another program may not keep to the temporary
home folder, and could find your real sign-in.

## Commands

```bash
# Development
pnpm dev                             # Open the TUI from source
pnpm dev start                       # Pass a command to modmux

# Quality gate (run before committing)
pnpm quality                         # lint + fmt:check + typecheck + test

pnpm lint                            # oxlint
pnpm fmt                             # Format with oxfmt
pnpm fmt:check                       # Check formatting
pnpm typecheck                       # Type-check with tsc

# Testing
pnpm test                            # All tests
pnpm test:bun                        # All tests under Bun; CI runs both
pnpm test tests/unit/                # Unit tests
pnpm test tests/contract/            # Contract tests
pnpm test tests/integration/         # Integration tests

# Building
pnpm install-from-source             # Compile and install for yourself
pnpm compile:bun                     # Compile with Bun → bin/modmux-<platform>
pnpm compile:bun all                 # The same for every platform, on macOS
node scripts/smoke-test.ts bin/modmux-<platform>  # Test a compiled program
gh workflow run build.yml            # Build the release files without publishing

# Specs (npm install -g @leanspec/cli)
leanspec board                       # View spec status
```

## Releasing

1. Check that `version` in `package.json` matches the tag you will push, such as
   `0.9.0` for `v0.9.0`.
2. Push the tag. `release.yml` runs `Quality` and the Windows and macOS tests,
   builds the programs, tests each one on its own system and publishes them.
3. If a job fails because no runner was free, rerun only the failed jobs within
   7 days. Nothing is published until every build passes.

## Code Style

### TypeScript

- Strict mode required
- Explicit type annotations where clarity helps
- Interfaces for object shapes; types for unions/primitives
- `as const` for immutable data
- `import type { Foo }` for type-only imports (verbatim-module-syntax)

### Portability

Use web standards such as `fetch`, `URL` and streams first. For anything they
cannot do, import a wrapper from `@modmux/platform` instead of using `node:*` or
`Bun` directly in `cli`, `gateway` or `providers`. See
[ADR-002](specs/032-deno-migration/adr-002-portability-rule.md).

### Naming

- Files and directories: `kebab-case`
- Classes: `PascalCase`
- Functions and variables: `camelCase`
- Constants: `SCREAMING_SNAKE_CASE`
- Interfaces: `PascalCase`

### Organization

- Single responsibility per module
- Prefer explicit dependencies over global state
- Avoid throwing; prefer Result types or explicit error handling
- Immutable data structures and pure functions where practical
- `mod.ts` for clean module boundaries

### Specifications

All feature work starts with a spec under `specs/`. Each spec's `README.md` is
the canonical entrypoint. Run `leanspec board` to see current project state
before starting.

### Documentation

Keep user-facing docs short and direct. See
[`docs/documentation-style.md`](./docs/documentation-style.md) for documentation
roles and writing rules.
