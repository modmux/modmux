# Modmux Development Guidelines

See [CONTRIBUTING.md](CONTRIBUTING.md) for project structure, design principles,
contribution workflow, code style, and commands.

## Tech Stack

- **Language**: TypeScript in strict mode
- **Tools**: pnpm and Node for development; Bun compiles the released programs.
  `.mise.toml` pins the versions
- **Tests**: Vitest, under both Node and Bun
- **Key deps**: `@std/path`, `@std/toml`, `@cliffy/ansi`, `@cliffy/keypress`
- **Auth**: GitHub OAuth 2.0 Device Flow, or a token in `MODMUX_GITHUB_TOKEN`
- **Architecture**: pnpm workspace (cli, gateway, platform, providers);
  background daemon via self-spawn (`--daemon` flag); Anthropic + OpenAI proxy
  translation

In `cli`, `gateway` and `providers`, use web standards or `@modmux/platform`,
not `node:*` or `Bun`. The only exception is `cli/src/bun/`.

## Quality Gate

```bash
pnpm quality    # lint, format check, type check and tests under Node
pnpm test:bun   # the same tests under Bun
```

Both must pass before merging. Full command reference in
[CONTRIBUTING.md](CONTRIBUTING.md#commands).
