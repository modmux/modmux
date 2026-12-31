# Mise Integration

[Mise](https://mise.jdx.dev/) is a polyglot tool manager. Use it to install
modmux globally and keep it updated.

> These pages are for Modmux 0.9.0 and for installs from source. For the 0.8.0
> release, see
> [its own docs](https://github.com/modmux/modmux/tree/v0.8.0/docs).

## Install

```bash
mise use -g github:modmux/modmux@latest
```

Mise downloads the latest release binary for your platform and puts it in your
PATH. No manual download required.

To pin a version:

```bash
mise use -g github:modmux/modmux@0.8.0
```

## Update

```bash
modmux upgrade
```

This runs `mise upgrade` for modmux. If mise installed a newer version, it also
restarts modmux, but only if modmux was running. It then exits with code 1 if it
cannot restart modmux, or cannot check whether the login service runs, and says
what to do.

You can also run mise yourself. Use the full name: `mise upgrade modmux` finds
nothing to upgrade. If modmux is running, restart it afterwards:

```bash
mise upgrade github:modmux/modmux
modmux restart
```

Do not restart modmux from a mise `postinstall` hook. mise runs the hook before
the login service can see the new version.

The login service starts the version that mise's global config selects, also
when a project selects another one.

### The login service with mise 2026.8 or earlier

These versions make no `global` link beside the installed versions. Run
`modmux install-service` and then `modmux restart` after you pin another
version. On Windows, also do that after each upgrade. Otherwise the service can
start another version, or stop working when mise removes the old one.

### If mise installs no newer version

- **You pinned a version.** Choose another one with
  `mise use -g github:modmux/modmux@<version>`, then run `modmux restart`.
- **The release is new.** By default, mise waits 24 hours before it installs a
  release.

### After an upgrade from 0.8.0 or earlier

- `modmux upgrade` in 0.8.0 puts the new program in the folder of the old
  version, so mise shows the wrong version. Run
  `mise upgrade github:modmux/modmux` to correct that.
- The old version can keep running in the background. Run `modmux restart`.
- If you pinned a version and use the login service, run
  `modmux install-service` and then `modmux restart`. Otherwise the service
  stops working when mise removes the old version.

## Service management tasks

If you work inside the modmux project directory, Mise tasks wrap the common
service commands:

```bash
mise run start     # modmux start
mise run stop      # modmux stop
mise run restart   # modmux restart
mise run status    # modmux status
mise run dev       # run from source (pnpm dev)
```

Run `mise tasks` to see all available tasks.
