# Findings of #55: Credentials and Services

What a Go version of Modmux's sign-in storage and service management did in
tests. It covers criteria 2, 3, 7 and 8 of the [README](README.md), for this part
only, and makes no recommendation. The code is on `go-exploration`, in
[#197](https://github.com/modmux/modmux/pull/197).

- Compared: Go 1.27.5 with the published Modmux 0.9.0, checked against its
  published SHA-256 value on linux-arm64
- Date: 2026-12-31

## In Short

- **Nothing was lost** in the [upgrade steps](README.md#upgrade-steps), on all
  six platforms and with all four stores, upgrading and going back.
- **The macOS Keychain did not ask for anything.** Its entry belongs to Apple's
  `security` program, not to Modmux, so a new signature does not matter. This
  holds only while Modmux keeps using `security`.
- **The Go code is not much shorter**: 3,728 lines for what takes about 4,480 lines
  and parts of two more files in TypeScript.
- Review found five mistakes in a version that had passed the upgrade steps on all
  six platforms. See [below](#found-in-review).

## Criterion 2: Nothing Lost When Upgrading

`scripts/test-go-upgrade.ts` does the following with a made-up GitHub and made-up
tokens:

1. 0.9.0 signs in with its own `auth login`, and configures Claude Code and Codex.
2. 0.9.0's `modmux upgrade` installs the Go program from a made-up release.
3. The 0.9.0 file is put back, followed by `modmux restart`.
4. Steps 2 and 3 are repeated with the login service that 0.9.0 installed.
5. The Go program saves another sign-in and installs the service itself. 0.9.0
   must then read and run both.
6. The Go program signs out and removes the service that 0.9.0 installed.
7. 0.9.0 gives the agents their original files back.

After each upgrade and each return it checks the running version, that the saved
token gets a model list from the made-up Copilot, the settings (including one that
neither program knows), both agents' files and their backups, and the installed
service.

Only the test needed changes for slow or quick systems: systemd refuses a sixth start
within 10 seconds, and starting PowerShell for the sign-in of 0.9.0 took up to a
minute on Windows arm64.

| Platform | Store | Result |
| -------- | ----- | ------ |
| macOS arm64, macOS x64 | Keychain | Passed |
| Windows x64, Windows arm64 | Credential Manager | Passed |
| Linux x64, Linux arm64 | GNOME Keyring | Passed |
| Linux x64, Linux arm64 | File | Passed |

All ran on GitHub's runners, with the code that was merged. Linux arm64 also ran in
Docker with systemd. On each runner, the Go program also passed the 6 tests of
`scripts/smoke-test-login-service.ts`.

### macOS Keychain

0.9.0 and the Go program both run `/usr/bin/security` to save and read. The entry
that 0.9.0 saved lists `/usr/bin/security` as the only program that may read it.

| Who saved it | Who reads it | Result |
| ------------ | ------------ | ------ |
| 0.9.0 | Go, other ad-hoc signature | Read, no question |
| Go | 0.9.0 | Read, no question |
| 0.9.0 | A newer TypeScript build, other ad-hoc signature | Read, no question |
| `security` | A program that calls the Keychain itself | Refused (-25293) |
| That program | A second build of it, other ad-hoc signature | Refused (-25293) |

So upgrading to Go is the same as upgrading between two TypeScript versions. The
last two rows used a small Swift program that forbade macOS to open a window;
without that, macOS would presumably ask the user. Calling the Keychain without
`security` would therefore need a real signing certificate, in either language.

With a locked Keychain, `modmux auth` behaves the same in both: it waits without a
time limit for `security`, which presumably asks for the password in a window. After
`security` was ended, both gave the same advice.

### Installing in Other Ways

- **mise**: not tested, because it installs only published releases. A Go program
  would be one file with the same name in the release, so nothing should change for
  `mise use -g github:modmux/modmux`.
- **Hybrid**: not built. 0.9.0 replaces one file and then runs `restart` with it, so
  the second program cannot come from 0.9.0. Two ways remain:
  - The CLI file contains the Go gateway and unpacks it during `restart`. This should work
    offline and with mise. The CLI must also replace the unpacked file after every
    upgrade, and when the user goes back.
  - The new CLI downloads the gateway during `restart`. Then an upgrade can stop
    halfway if the download fails, after 0.9.0 has already replaced itself.

  In both cases the installed service still runs `modmux --daemon`, so the CLI must
  start the gateway from there, or install the service again.

## Criterion 3: Same Reach

| Check | Result |
| ----- | ------ |
| All six programs | Built on one Mac with `CGO_ENABLED=0`. Each also built and ran on its own system |
| cgo | Not needed |
| Signature, macOS arm64 | Ad hoc, by Go's linker |
| Signature, macOS x64 | **None from Go.** `codesign` on a Mac adds it, as 0.9.0's build also does |
| Signature, Windows | None, as today |
| Alpine 3.24, arm64 | `--version` works. 0.9.0 does not start there |
| macOS 13 | Set as the minimum in both files. Not run there |

Not tested: Windows 10, old Linux kernels, and x64 processors with only SSE4.2.
Proxies and system certificates belong to #52. Nothing here uses the internet.

## Start-Up

Criterion 4 is not judged here, but asks for start-up on macOS and Windows. This is
the median of 20 runs of `--version` on the same runner. The Go program lacks most
of the gateway, so its times can still rise.

| Platform | 0.9.0 | Go |
| -------- | ----: | -: |
| macOS arm64 | 39.1 ms | 7.7 ms |
| macOS x64 | 97.3 ms | 18.9 ms |
| Windows x64 | 39.5 ms | 28.3 ms |
| Windows arm64 | 39.6 ms | 11.7 ms |
| Linux x64 | 27.3 ms | 2.6 ms |
| Linux arm64 | 28.9 ms | 3.5 ms |

## Criterion 7: Upkeep

| | TypeScript | Go |
| - | ---------- | -- |
| Lines of source | 4,484, plus the commands in `cli/src/main.ts` and `cli/src/auth.ts` | 3,728 |
| Lines of tests | 3,847 | 1,491, covering less |
| Packages | `@std/toml` and `@std/path` | `BurntSushi/toml`, and `golang.org/x/sys` on Windows |
| Build workarounds | See the [README](README.md#evidence-for-upkeep) | Signing darwin-x64 on a Mac |
| Tools | Node, pnpm and Bun | Go. The upgrade and smoke tests still need Node |

The TypeScript lines are whole files, some of which also do things that Go does not
do yet, so the difference is smaller than it looks.

Easier than in TypeScript:

- Windows' own functions can be called without an FFI layer. The Go code needs no
  PowerShell, `tasklist` or `whoami`.
- One command builds all six programs on any system.
- Tests run in one runtime.
- Defaults for settings, and time limits for other programs.

Harder than in TypeScript:

- Settings that Modmux does not know are lost unless the code keeps them on purpose.
- Go is stricter about JSON: it does not read `6e4` into a whole number, and writes an
  empty list as `null`, which 0.9.0 cannot read. Both needed extra code.
- A program that Go started stays as a "zombie" until Go collects it.
- The standard library has no TOML, which finding a mise installation needs.
- Error messages that match 0.9.0 break Go's convention of no capital and no full stop.

### Found in Review

The version with these mistakes passed the upgrade steps on all six platforms. They
were found by reading the code. Each is fixed or, for the first, only reported.

- When the port is taken, 0.9.0 changes the agents' files to the new port. The Go
  program only prints a warning.
- In a container whose first process does not collect ended processes, `stop` failed.
- Settings such as `6e4`, or a port in quotes, stopped the Go program from starting.
- A 0.8.0 process run by Deno from source was not recognised.
- `auth login` did not say that `MODMUX_GITHUB_TOKEN` was still in use.

## Criterion 8: Remaining Work

Time: 62 minutes by an AI agent, from the start (16:40 UTC) until the Go code was
merged (17:42), including tests, review and waiting for runners. That says little
about how long a person would need.

Missing from this part:

- Signing in with GitHub's device code. A stand-in reads a token from stdin.
- The account name and Copilot usage in `status` and `auth`.
- `upgrade` and the check for updates.
- `configure`, `unconfigure`, `doctor`, `model-policy` and the interactive screen.
- Changing the agents' files when the port changes.
- The gateway itself. The service runs a stand-in that answers `/health` and
  `/auth/forget`.

## Differences From 0.9.0

- On Windows there is no PowerShell or `cmdkey` fallback when the Credential Manager
  cannot be called directly.
- Unknown settings inside an agent's own entry are not kept. Others are.
- `status` shows no Copilot usage and no account.
- A setting of the wrong type, other than a port in quotes, stops the Go program from
  starting. 0.9.0 lets some of them through.

Copied from 0.9.0, although not ideal:

- A value from a `MODMUX_` variable, or a port chosen because the usual one was
  taken, is saved in `config.json`.
- The token file is always in `~/.modmux`, also with `MODMUX_CONFIG_DIR`.
- Files are overwritten in place, so a crash while saving can damage them.
- On Linux, a service that systemd is about to restart counts as stopped.
- Paths are not escaped in the systemd and launchd files.

## Not Tested

- A real GitHub sign-in or Copilot request.
- Logging out and in again, or restarting the computer.
- KDE Wallet or other keyrings, and a keyring that is locked during an upgrade. Reading
  and deleting with a locked GNOME Keyring gave the same messages in both programs.
- Upgrading from a version before 0.9.0.
- A Mac with a certificate-signed Modmux.
