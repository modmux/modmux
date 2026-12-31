# Settings

Modmux keeps its settings in `~/.modmux/config.json`. The first `modmux start`
creates the file. After you change it, run `modmux restart`.

You can change the version check, model policy and log level without editing the
file: run `modmux`, then press `s`.

| Setting                           | Default      | What it does                                                                            |
| --------------------------------- | ------------ | --------------------------------------------------------------------------------------- |
| `port`                            | `11435`      | Port to listen on, from 1024 to 65535                                                   |
| `logLevel`                        | `info`       | How much to log: `debug`, `info`, `warn` or `error`                                     |
| `modelMappingPolicy`              | `compatible` | `strict` refuses a model that Copilot does not have, instead of using a similar one     |
| `modelMap`                        | `{}`         | Your own model names, such as `{"fast": "gpt-4o-mini"}`                                 |
| `autoRouting.enabled`             | `false`      | Lets a request ask for the model `auto`. [Codex needs this](./getting-started.md#codex) |
| `updates.checkEnabled`            | `true`       | Looks for a new release once a day                                                      |
| `usageMetrics.persist`            | `false`      | Keeps the numbers of [`/v1/usage`](./api/usage-metrics.md) after a restart              |
| `usageMetrics.snapshotIntervalMs` | `60000`      | How often to save them, in milliseconds                                                 |
| `usageMetrics.filePath`           | `null`       | Where to save them. `null` means `~/.modmux/usage.json`                                 |
| `streaming.highWaterMark`         | `16384`      | How many bytes of a streamed answer to read ahead of the client                         |

`modelMappingPolicy` and `modelMap` apply only to the OpenAI-compatible
endpoints, not to `/v1/messages`. With the policy `strict`, `modelMap` has no
effect.

## Environment variables

| Variable                      | What it does                                                                             |
| ----------------------------- | ---------------------------------------------------------------------------------------- |
| `MODMUX_GITHUB_TOKEN`         | GitHub token to use [instead of a saved sign-in](./getting-started.md#without-a-sign-in) |
| `MODMUX_CONFIG_DIR`           | Folder for the settings and log, instead of `~/.modmux`                                  |
| `MODMUX_PORT`                 | Sets `port`                                                                              |
| `MODMUX_LOG_LEVEL`            | Sets `logLevel`                                                                          |
| `MODMUX_MODEL_MAPPING_POLICY` | Sets `modelMappingPolicy`                                                                |
| `MODMUX_AUTO_ROUTING_ENABLED` | Sets `autoRouting.enabled`, to `true` or `false`                                         |
| `MODMUX_UPDATE_CHECK_ENABLED` | Sets `updates.checkEnabled`, to `true` or `false`                                        |

`modmux start` saves the last five in `config.json`, so they still apply after
you remove the variable.

The login service from `modmux install-service` gets none of these variables.
Use `~/.modmux/config.json` and a saved sign-in with it.
