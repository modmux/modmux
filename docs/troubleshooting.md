# Troubleshooting

Start here when Modmux is installed but not behaving as expected.

> These pages are for Modmux 0.9.0 and for installs from source. For the 0.8.0
> release, see
> [its own docs](https://github.com/modmux/modmux/tree/v0.8.0/docs).

## Quick diagnostics

These commands answer most first questions:

```bash
modmux status
modmux doctor
tail -20 ~/.modmux/modmux.log
```

## `modmux` command not found

Your install location is probably not in `PATH`.

```bash
which modmux
echo "$PATH"
```

If you downloaded a release, check that the file is named `modmux` (`modmux.exe`
on Windows), that you ran `chmod +x` on it on macOS or Linux, and that its
folder is in `PATH`.

To add the folder, see
[Check the install](./getting-started.md#check-the-install).

If you installed from source and the file is missing, install again:

```bash
git clone https://github.com/modmux/modmux.git && cd modmux
pnpm install-from-source
```

If the installer says that it could not add Modmux to `PATH`, add the folder
that it names yourself.

## `deno task install` does not work

Modmux no longer uses Deno. To install it from source, or to update an earlier
install from source, get [pnpm](https://pnpm.io/installation) and
[Bun](https://bun.com/docs/installation) 1.5.0 or later. Then run this in the
`modmux` folder:

```bash
git pull
pnpm install-from-source
```

## Modmux cannot write to your home folder

Modmux keeps its settings and log in `~/.modmux`. If it cannot create that
folder, for example in a container, set `MODMUX_CONFIG_DIR` to a folder that it
can write to:

```bash
export MODMUX_CONFIG_DIR=/data/modmux
modmux start
```

Set it wherever you run `modmux`, or `modmux status` and `modmux stop` look in
the wrong folder. The login service from `modmux install-service` does not get
this variable.

Set `MODMUX_GITHUB_TOKEN` too, unless your sign-in is kept in a system keyring:
Modmux can save it in a file only in `~/.modmux`. See
[Start Modmux](getting-started.md#2-start-modmux).

## Authentication failed

Check which GitHub account Modmux uses, and that it has Copilot access:

```bash
modmux auth status
```

To sign in again, or with another account, run:

```bash
modmux auth login
```

If `modmux auth status` says that it uses `MODMUX_GITHUB_TOKEN`, change or
remove that variable instead, then run `modmux restart`.

If the device flow still fails:

- verify your Copilot subscription at `github.com/settings/copilot`
- try the login in a fresh browser session
- check network or proxy restrictions

## Service is not running

Start with:

```bash
modmux status
modmux start
modmux doctor
```

If port `11435` is busy, Modmux scans upward for another available port. Use the
port shown by `modmux status`. Modmux then keeps that port. To go back, set
`port` in `~/.modmux/config.json` and run `modmux restart`.

The service from `modmux install-service` always uses the port in
`~/.modmux/config.json`. If another program has that port, `modmux start` says
that the address is already in use. End that program, or use another port:

1. Change `port` in the file, then run `modmux restart`.
2. For each agent, run `modmux unconfigure <agent>`, then
   `modmux configure <agent>`. Until then, the agent uses the old port.

If `modmux start` says that Modmux has not answered yet, it may still be
starting. Wait a moment, then check `modmux status`.

To inspect a local port conflict on macOS or Linux:

```bash
lsof -i :11435
```

## Agent configuration failed

Check detection first:

```bash
modmux doctor
```

Then re-run the agent setup. `modmux unconfigure` puts back the agent's config
file as it was before `modmux configure`, or deletes the file if there was none.
Copy any other changes that you made to it since then:

```bash
modmux unconfigure claude-code
modmux configure claude-code
```

If the agent is still missing or misconfigured:

- confirm the agent is installed
- close the agent before rewriting its config
- make sure Modmux is running before configuring the agent

## `"auto" model selection is not enabled`

Up to version 0.8.0, `modmux configure codex` made Codex ask for the model
`auto`, which is off by default. To correct that,
[update Modmux](./getting-started.md#update), run `modmux restart`, and open
Codex again.

In other programs, choose a model from `modmux models`. To use `auto` instead,
set [`autoRouting.enabled`](./settings.md) to `true`.

## Cline

Modmux no longer configures Cline. `modmux configure cline` in earlier versions
saved an address that Cline could not use.

To undo an earlier setup, run:

```bash
modmux unconfigure cline
```

This does not restore the API key of Cline's **OpenAI Compatible** provider,
which the setup replaced with `modmux`. If you use that provider for something
else, enter its key again.

Cline 3 keeps its own copy of the settings. If it still tries to use Modmux,
choose another provider in Cline.

To connect Cline to Modmux yourself, choose the **OpenAI Compatible** provider
in Cline and enter:

- Base URL: `http://127.0.0.1:11435/v1`. The `/v1` is required.
- API key: any text, such as `modmux`
- Model: a model from `http://127.0.0.1:11435/v1/models`

If Modmux starts on another port, change the address in Cline.

## API request failed

Confirm the local service first:

```bash
curl http://127.0.0.1:11435/health
modmux status
```

Then try a minimal request:

```bash
curl -X POST http://127.0.0.1:11435/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o","messages":[{"role":"user","content":"test"}],"max_tokens":10}'
```

If `modmux status` shows a different port, use that port instead.

If the answer is an `error`, its `message` says why. The HTTP status tells you
what to do:

- **400, 403 or 404:** Copilot refused the request, for example because your
  account cannot use the model.
- **401:** Copilot did not accept your sign-in. Run `modmux auth login`.
- **429:** too many requests. Wait before you try again.
- **503:** Copilot is not available, or Modmux could not use your sign-in.

## `Usage: Not available`

This is only about the quota display. The word in brackets says what is wrong:

- **`unauthenticated`:** you are not signed in, or GitHub refused your sign-in.
  Run `modmux auth login`.
- **`error`:** GitHub could not be reached or sent no quota for your account, or
  Modmux could not read your sign-in. For the reason, run
  `tail -50 ~/.modmux/modmux.log`.

## Modmux does not start at login

The service from `modmux install-service` ends when nobody is signed in or the
sign-in has expired. Sign in, then start it:

```bash
modmux auth login
modmux start
```

## Modmux still runs after logout

`modmux auth logout` keeps Modmux running, but it forgets your sign-in. Agents
get an error until you run `modmux auth login`. Answers already under way can
still finish. To end Modmux too, run `modmux stop`.

If Modmux was started with `MODMUX_GITHUB_TOKEN`, it keeps using that token, and
`modmux auth logout` says so.

## Modmux cannot read the Keychain on macOS

If Modmux says that the Keychain did not give it your sign-in, you are still
signed in, but the Keychain is locked or refused access.

- **On the Mac itself:** unlock the login Keychain in Keychain Access, and allow
  access if macOS asks. Then run `modmux start`.
- **Over SSH:** run `security unlock-keychain`, then `modmux start`.
- **Over SSH, with the service from `modmux install-service`:** run
  `security unlock-keychain`, and also unlock the Keychain on the Mac's desktop,
  where the service runs. Then run `modmux start`. While the Keychain is locked
  on the desktop, the service waits until someone enters the password in the
  dialog there.

## "Your keyring is locked" on Linux

Modmux cannot read your sign-in while your keyring is locked, for example after
a restart, before you log in to the desktop. If your computer logs you in
automatically, the keyring can stay locked until you unlock it.

- **On a desktop:** log in, or unlock the keyring in your keyring app. The
  service from `modmux install-service` then starts within a few seconds. If you
  don't use it, run `modmux start`.
- **Over SSH:** run `modmux auth login`. If the keyring cannot save the sign-in
  within a minute, Modmux saves it in `~/.modmux/tokens.json`.

`modmux auth logout` also needs the keyring unlocked to delete the sign-in.

If Modmux says that your sign-in is in GNOME Keyring but it cannot read it, run
the command from your desktop session, and check that `secret-tool` is
installed.

## Corporate network / TLS certificate errors

On networks with TLS inspection (e.g. Zscaler, corporate VPNs with MITM
proxies), Modmux may fail with certificate errors when contacting
`api.github.com` or `api.githubcopilot.com`.

Modmux trusts the certificates in your system's certificate store. Ask your IT
team for your organization's root certificate and install it there, then restart
Modmux.

### Versions up to 0.8.0, and installs with `deno task install`

These use Deno. After `modmux start`, Modmux already uses the system's
certificate store in the background, but the commands themselves need this
variable:

```bash
DENO_TLS_CA_STORE=system modmux auth login
DENO_TLS_CA_STORE=system modmux start
```

To set it permanently, export it in your shell profile:

```bash
export DENO_TLS_CA_STORE=system
```

The login service from `modmux install-service` does not get this variable. To
work without the service, run `modmux uninstall-service` and then
`modmux start`. Or install a release after 0.8.0, or install from source again.

See
[Deno's certificate store documentation](https://docs.deno.com/runtime/fundamentals/security/#certificate-stores)
for further details.

## Reset the local setup

If the state is unclear, restart from a clean local loop:

```bash
modmux stop
modmux unconfigure claude-code
modmux start
modmux configure claude-code
modmux doctor
```

## Logs

Main log file:

```bash
tail -50 ~/.modmux/modmux.log
```

If you still need more context, open an issue with:

- `modmux status`
- `modmux doctor`
- the relevant log lines
