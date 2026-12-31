# Getting Started with Modmux

Use this guide to go from install to a working local request as quickly as
possible.

> These pages are for Modmux 0.9.0 and for installs from source. For the 0.8.0
> release, see
> [its own docs](https://github.com/modmux/modmux/tree/v0.8.0/docs).

## Prerequisites

- GitHub account that can use Copilot
- Terminal access

## 1. Install

### From source

You need [pnpm](https://pnpm.io/installation) and
[Bun](https://bun.com/docs/installation) 1.5.0 or later.

```bash
git clone https://github.com/modmux/modmux.git && cd modmux
pnpm install-from-source
```

This puts Modmux in `~/.local/bin`, or in `%LOCALAPPDATA%\modmux\bin` on
Windows. To use another folder, set `MODMUX_INSTALL_DIR`.

### Direct binary

Find the file for your computer:

| System  | ARM64, such as Apple silicon | x64, such as Intel or AMD |
| ------- | ---------------------------- | ------------------------- |
| macOS   | `modmux-darwin-arm64`        | `modmux-darwin-x64`       |
| Linux   | `modmux-linux-arm64`         | `modmux-linux-x64`        |
| Windows | `modmux-windows-arm64.exe`   | `modmux-windows-x64.exe`  |

On macOS and Linux, put its name at the end of the address:

```bash
mkdir -p ~/.local/bin
curl -fL -o ~/.local/bin/modmux https://github.com/modmux/modmux/releases/latest/download/modmux-darwin-arm64
chmod +x ~/.local/bin/modmux
```

On Windows, download the file from
[GitHub Releases](https://github.com/modmux/modmux/releases), rename it to
`modmux.exe`, and put it in a folder that is in your `PATH`.

Releases after 0.8.0 need at least:

- macOS 13
- Windows 10 version 1809
- Linux with glibc 2.17 (not Alpine)
- on x64, a processor with SSE4.2 (most made since 2009)

### Via Mise

```bash
mise use -g github:modmux/modmux@latest
```

See [Mise integration](./mise-integration.md) for updates and pinned versions.

### Check the install

```bash
modmux --version
```

If this fails, open a new terminal and try again. If it still fails, the folder
is not in your `PATH`. On macOS, this adds `~/.local/bin` for new terminals:

```bash
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zprofile
```

On Linux, add the same `export` line to `~/.profile`, then log out and in again.

## 2. Start Modmux

```bash
modmux start
```

On first run, Modmux shows a code and opens GitHub in your browser. Enter the
code there, then return to the terminal. A sign-in lasts 30 days.

Modmux uses only the GitHub account that you sign in with here. It never uses
the GitHub CLI's account, `GH_TOKEN` or `GITHUB_TOKEN`. To change the account,
run `modmux auth login`. To see which one is in use, run `modmux auth status`.

Use this to confirm the service is running:

```bash
modmux status
```

If port `11435` is already in use, Modmux scans upward for another available
port. Use the port shown by `modmux status`.

### Without a sign-in

Where nobody can sign in, such as on a server or in a container, set
`MODMUX_GITHUB_TOKEN` to a GitHub token that can use Copilot. Modmux then uses
that token instead of a saved sign-in. Set it wherever you run `modmux`,
including for `modmux restart` and `modmux upgrade`.

### Where the sign-in is saved

Modmux keeps your sign-in in the macOS Keychain, Windows Credential Manager, or
GNOME Keyring on Linux. If Windows or Linux cannot save it there, or your Linux
system uses another keyring, Modmux uses `~/.modmux/tokens.json`. On Linux, only
you can read that file, and a sign-in already in it stays there until you sign
in again.

To use GNOME Keyring, Modmux needs systemd and `secret-tool` (`libsecret-tools`
on Debian and Ubuntu, `libsecret` on Fedora).

## 3. Configure an agent

Check which supported agents are installed:

```bash
modmux doctor
```

### Claude Code

```bash
modmux configure claude-code
```

This changes `~/.claude/settings.json`.

### Codex

```bash
modmux configure codex
```

This changes `~/.codex/config.toml`. Restart Codex if it is open.

Codex keeps the OpenAI model you chose, or uses its own default. That can be an
expensive one: see
[GitHub's prices](https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing).
To choose another, use `/model` in Codex.

If Copilot does not offer your account that model, Modmux uses a similar one.
`modmux models` lists what it offers.

### Undo it

```bash
modmux unconfigure claude-code
```

This puts back the agent's config file as it was before `modmux configure`, or
deletes the file if there was none. Other changes that you made to it since then
are lost, so copy those first.

## 4. Test the local endpoint

```bash
curl -X POST http://127.0.0.1:11435/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-4o",
    "messages": [{"role": "user", "content": "Say hello"}],
    "max_tokens": 50
  }'
```

If `modmux status` shows a different port, use that port instead.

`modmux status` also shows how much of your Copilot quota you have used.

## Start Modmux at login

```bash
modmux install-service
```

Sign in with `modmux auth login` first: the service needs a saved sign-in, and
does not get variables from your terminal. On Linux, it needs systemd. To remove
it, run `modmux uninstall-service`.

## Update

For a direct binary or a Mise install:

```bash
modmux upgrade
```

This also restarts Modmux if it was running. **From 0.8.0**, the old version
keeps running instead. Wait until `modmux --version` shows the new version, then
run `modmux restart`.

For an install from source, run this in the `modmux` folder:

```bash
git pull
pnpm install-from-source
```

## Next steps

- [Use Modmux as a custom LLM endpoint](./custom-llm.md) for SDK and custom
  provider setup patterns
- [Settings](./settings.md) for the port, log level and models
- [Troubleshooting](./troubleshooting.md) if setup fails
- [API reference](./api/README.md) for endpoint details
