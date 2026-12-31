# Modmux

Local gateway that routes requests between coding agents and GitHub Copilot.
OpenAI and Anthropic compatible endpoints, reversible configuration, zero
external dependencies.

Website: https://modmux.dev/

## What it does

- Exposes one local endpoint for supported coding agents
- Supports Anthropic-compatible and OpenAI-compatible APIs
- Supports Claude Code and Codex
- Keeps configuration reversible with `modmux unconfigure`
- Tracks GitHub Copilot quota usage out of the box
- Exposes status, health, usage, and model discovery endpoints

## Install

> These pages are for Modmux 0.9.0 and for installs from source. For the 0.8.0
> release, see
> [its own docs](https://github.com/modmux/modmux/tree/v0.8.0/docs).

<details>
<summary>📖 Recommended: from source</summary>

You need [pnpm](https://pnpm.io/installation) and
[Bun](https://bun.com/docs/installation) 1.5.0 or later.

```bash
git clone https://github.com/modmux/modmux.git && cd modmux
pnpm install-from-source
```

If your terminal then cannot find `modmux`, see
[Check the install](./docs/getting-started.md#check-the-install).

</details>

<details>
<summary>📖 Direct binary</summary>

Download a file from
[GitHub Releases](https://github.com/modmux/modmux/releases). See
[which file to use and where to put it](./docs/getting-started.md#direct-binary).

</details>

<details>
<summary>📖 Via Mise</summary>

```bash
mise use -g github:modmux/modmux@latest
```

</details>

## Quick start

```bash
# Start the local proxy and complete GitHub auth on first run
modmux start

# Point an agent at Modmux (Codex needs one more step, see below)
modmux configure claude-code

# Check service state, auth, and configured agents
modmux status
modmux doctor
```

Codex works only after you
[turn on the model `auto`](./docs/getting-started.md#codex).

Modmux binds to localhost and starts at port `11435`. If that port is already in
use, it scans upward for an available port. Use `modmux status` to confirm the
active endpoint.

## Core commands

| Command                      | Purpose                                             |
| ---------------------------- | --------------------------------------------------- |
| `modmux`                     | Open the TUI on a TTY, or print status on a non-TTY |
| `modmux start`               | Start the background proxy service                  |
| `modmux stop`                | Stop the background proxy service                   |
| `modmux restart`             | Restart it, for example after changing a setting    |
| `modmux status`              | Show service, auth and quota state                  |
| `modmux auth login`          | Sign in to GitHub, or change the account            |
| `modmux auth logout`         | Delete the saved sign-in                            |
| `modmux doctor`              | Scan supported agents and show recent errors        |
| `modmux configure <agent>`   | Configure a supported agent                         |
| `modmux unconfigure <agent>` | Restore a supported agent's previous config         |
| `modmux models`              | List available Copilot-backed models                |
| `modmux install-service`     | Start Modmux at login                               |
| `modmux upgrade`             | Install the latest release                          |
| `modmux --help`              | Show the full command list                          |

## Local endpoints

```text
POST /v1/messages
POST /v1/messages/count_tokens
POST /v1/chat/completions
POST /v1/responses
GET  /v1/models
GET  /v1/usage
GET  /health
```

## Roadmap

Modmux is under active development. Below are completed and planned features:

<details>
<summary>📖 Foundation (Complete)</summary>

Core infrastructure that powers the local gateway:

| Feature                            | Specs         | Impact                                    |
| ---------------------------------- | ------------- | ----------------------------------------- |
| **Copilot Authentication & Setup** | 001, 008      | GitHub OAuth, daemon autostart            |
| **Protocol Translation**           | 002, 003, 010 | Anthropic & OpenAI compatible APIs        |
| **Multi-Agent Support**            | 004, 006, 019 | Claude Code, Codex integration            |
| **Usage & Observability**          | 011, 023      | Status commands, real-time quota tracking |
| **Cross-Platform Support**         | 012           | Windows, macOS, Linux service abstraction |

</details>

<details>
<summary>📖 Current (Complete)</summary>

Recently shipped features and improvements:

| Feature                | Specs         | Impact                                 |
| ---------------------- | ------------- | -------------------------------------- |
| **Documentation & UX** | 009, 021, 022 | Editorial pass, clarity improvements   |
| **Tool Passthrough**   | 026           | Fixed OpenAI tool compatibility        |
| **Release Workflow**   | 025           | Conventional commits for release notes |

</details>

<details>
<summary>📖 Upcoming (Planned)</summary>

Next phase of development:

| Feature                  | Specs | Impact                                                  |
| ------------------------ | ----- | ------------------------------------------------------- |
| **Ollama Fallback**      | 027   | Graceful degradation when Copilot is down               |
| **Auto Model Selection** | 028   | Request `auto` and Modmux chooses; off by default today |
| **Smart Classification** | 029   | Use local models to refine Auto tier selection          |
| **Cost Visibility**      | 030   | Estimate usage and cost in `modmux status`              |

For more detail, see the [specs folder](./specs) and
[contribution guide](./CONTRIBUTING.md).

</details>

## Docs

- [Getting started](./docs/getting-started.md) — shortest path from install to
  first request
- [Custom LLM guide](./docs/custom-llm.md) — connect SDKs and tools to Modmux's
  local endpoint
- [Settings](./docs/settings.md) — the settings file and environment variables
- [Mise integration](./docs/mise-integration.md) — install and update with Mise
- [Troubleshooting](./docs/troubleshooting.md) — common fixes and diagnostic
  commands
- [API reference](./docs/api/README.md) — endpoint reference
- [Documentation style](./docs/documentation-style.md) — writing rules for this
  docs set
- [Contributing](./CONTRIBUTING.md) — contributor workflow and codebase
  conventions

## Development

Run the full quality gate before you commit:

```bash
pnpm install
pnpm quality
```

Common development commands:

```bash
pnpm dev
pnpm compile:bun
```

See [CONTRIBUTING.md](./CONTRIBUTING.md) for project structure, commands, and
code style.

## License

MIT License.
