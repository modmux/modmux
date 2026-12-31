# Findings: Providers and Tokens (#52)

What `providers/src/client.ts`, `token.ts` and the choice of a model in
`models.ts` do, written in Go: `go/internal/copilot` on the branch
`go-exploration` ([#196](https://github.com/modmux/modmux/pull/196) and
[#203](https://github.com/modmux/modmux/pull/203)). It is compared with the
released 0.9.0. This is evidence for criteria 1, 3, 7 and 8, not a decision.

## Summary

- Apart from the [differences below](#differences-from-090), the Go client did
  the same as the TypeScript code in every test.
- HTTPS proxies and certificates installed in the system work on Linux, macOS
  and Windows without cgo.
- Three things in 0.9.0 are missing: `ALL_PROXY`, a `NO_PROXY` list without
  commas, and connections from a Linux system that has no list of certificates.
  A package fixes the last one, and probably the others.
- The macOS program for Intel is not signed unless it is signed on a Mac, as
  today.
- The Go code is about as long as the TypeScript code it replaces.

## Same Behaviour (Criterion 1)

- **Tests**: Go tests cover headers, addresses, retries, choosing another model,
  error messages, renewing a token a minute before it expires, cancelling, and
  streams that break.
- **Generated cases**: the TypeScript source and Go got the same made-up input,
  about 10,000 model choices and 9,000 streamed answers. They found one
  difference, which was fixed. Reviews found others that the generated cases did
  not contain, such as messages with the role `system`. After the fixes there
  were none. These scripts were not kept.
- **0.9.0 itself**: the released linux-arm64 program was run against a fake
  GitHub and Copilot to see what it sends and when it gives up.

The HTTP and smoke tests were not run, because there is no Go gateway yet.

### Differences From 0.9.0

| Difference | Who notices |
| ---------- | ----------- |
| `ALL_PROXY` alone is ignored. 0.9.0 uses it | Users who set only that variable |
| `NO_PROXY` with spaces and no commas is not understood, so the proxy is used. 0.9.0 connects directly | Users who write it like that |
| On Linux without a list of certificates, such as `debian:stable-slim`, no connection to GitHub works. Bun contains its own list | Users of small containers |
| Go tries `socks5://` in `HTTPS_PROXY`, which 0.9.0 refuses. Only the attempt was tested | Nobody loses anything |
| Connection errors have other texts, such as `Get "https://…": EOF` instead of `ECONNRESET: The socket connection was closed unexpectedly` | Users who read or search for them |
| Go accepts compressed answers only as gzip, not as br or zstd | Nobody should |
| The first estimate of a stream's input tokens counts the text of a `system` list. 0.9.0 counts `[object Object]` | Nobody should, because the real number follows |
| Where 0.9.0 fails with a JavaScript error, Go answers or gives a readable error. See [the next section](#places-where-090-is-not-ideal) | Users, for the better |

### Places Where 0.9.0 Is Not Ideal

Seen on the released program, against made-up answers.

Go does the same as 0.9.0:

- **Tokens are renewed before every message if `expires_at` is a number.** 0.9.0
  expects a date as text and reads a number as milliseconds. LiteLLM, which uses
  the same address, compares it with seconds. What GitHub really sends was not
  tested, because that needs a sign-in.
- **Simultaneous requests do not share a renewal.** Four at once make four token
  requests.
- **One HTTP error for the list of models lasts until a restart.** Until then,
  `/v1/messages` and `/v1/chat/completions` use `claude-sonnet-4-6` for every
  model, also for `gpt-4o`. A failed connection is tried again.
- **`stop_reason` is always `end_turn`** if a stream ends without `[DONE]`.
- `Retry-After` and `refresh_in` are ignored.

Go does it better, because copying a JavaScript error made no sense:

- **`/v1/responses` after three answers of 429**: 0.9.0 says 503, "Body is
  disturbed or locked". Go passes the 429 on, without its text.
- **A `tool_result` without `content`**, which Anthropic's API allows: 0.9.0
  says 503, "undefined is not an object". Go sends an empty result.
- **An error in the middle of a stream**: both stop with an error, and neither
  says what Copilot wrote.

A limit that is not in modmux's code: Bun ends a request after 5 minutes without
any data. Go has no such limit, so it was added (60 lines). Go's
own limit of 10 seconds for a TLS handshake is now also 5 minutes, because 0.9.0
waits longer.

## Proxies and Certificates (Criterion 3)

`scripts/test-network.ts` runs `modmux models` in 30 environments against a fake
GitHub and Copilot with a made-up certificate. The `Go` workflow did that with
both programs, on the same runner.

| Setting | 0.9.0 | Go |
| ------- | ----- | -- |
| `HTTPS_PROXY`, `https_proxy`, also without `http://`, with a name and password, or as `https://…` | Used | Used |
| `NO_PROXY`, `no_proxy`: names, domains, `.domain`, `*.domain`, ports, spaces after commas, `*` | Used | Used |
| `NO_PROXY` with spaces and no commas | Used | **Not used** |
| `HTTP_PROXY` alone | Not used | Not used |
| `ALL_PROXY` alone | Used | **Not used** |
| Certificate in the system's store | Trusted | Trusted |
| `NODE_EXTRA_CA_CERTS` | Trusted | Trusted, with code for it |
| `SSL_CERT_FILE`, `SSL_CERT_DIR` | Trusted, next to the system's | The same, with code for it on macOS and Windows |
| `NODE_TLS_REJECT_UNAUTHORIZED=0` | Ignored | Ignored |
| No certificate for the site | Same message | Same message |

The results were the same on linux-x64, darwin-arm64 and windows-x64
([run](https://github.com/modmux/modmux/actions/runs/53004316358)). On macOS the
certificate was in the System keychain, on Windows in the computer's "Root" store.

- **`NODE_EXTRA_CA_CERTS`** is a Node setting that Go ignores. The client reads
  it itself, so nobody loses it. The smoke tests set it too, so they should not
  need another way to pass their certificate.
- **`SSL_CERT_FILE` on macOS and Windows**: since Go 1.27, it replaces the
  system's certificates. A test on Windows failed because of that. A line in
  `go.mod` (`godebug x509sslcertoverrideplatform=0`) turns it off.
- **Both `SSL_CERT_FILE` and `SSL_CERT_DIR`** on Linux: both programs then stop
  using the system's certificates. Go reads the two variables only once per
  program. A test that changed them failed at random until it allowed for that.
- **No list of certificates**: with `golang.org/x/crypto/x509roots/fallback`, a
  small Go program could connect from `debian:stable-slim`. It adds 139 kB, and
  needs updates as Bun does. It is not in the client yet.
- **`ALL_PROXY` and `NO_PROXY` without commas** would need
  `golang.org/x/net/http/httpproxy` or own code. Not tried.
- **All six platforms** build with `CGO_ENABLED=0`. The linux-arm64 program also
  starts on Alpine 3.24, where 0.9.0 does not.
- **Signatures**: `go build` gives the darwin-arm64 program an ad-hoc signature
  that `codesign --verify --strict` accepts. The darwin-x64 program has none, so
  it must still be signed on a Mac, as `scripts/compile-bun.ts` does.

## Upkeep (Criterion 7)

| | TypeScript | Go |
| - | ---------- | -- |
| Lines of source | 1,721 | 1,547 |
| Without comments and empty lines | 1,358 | 1,317 |
| Lines of tests | 1,116 in the five closest files | 1,078 |
| Packages | None for this part | None. One for the list of certificates and one for the proxy variables, if they are added |
| Workarounds | `--use-system-ca` when compiling | The line in `go.mod`, and signing darwin-x64 on a Mac |
| Tools | Node, pnpm, Bun | Go, which includes formatter, checks, tests and builds for other platforms |

The TypeScript number is all of `client.ts`, `token.ts`, `models.ts`,
`model-family.ts` and `types.ts`. About 25 lines of `model-family.ts` have no Go
version yet. The Go number includes error types and the time limit, which are
elsewhere in TypeScript or in Bun.

**Easier in Go**

- Tests with a made-up clock (`testing/synctest`) check a wait of 5 or 30
  minutes at once, without changing the code under test.
- Cancelling works the same way everywhere, and `for … range` over a stream
  stops the request to Copilot when the loop ends.
- Reading lines from a stream needs no care for characters that are split.
- `go build` makes all six programs on one computer, apart from the signature.

**Harder in Go**

- JSON whose shape varies. `content` can be text or a list, and unknown blocks can
  hold anything, so types need their own reading code. A review found two requests
  that the first version refused and 0.9.0 accepts: a block with an object as
  `content`, and `"max_tokens": 4096.0`.
- "Missing", "null" and "zero" need pointers or special tags to tell them apart.
- Defaults that Bun brings must be found and added: time limits, certificates and
  proxy variables. Nothing in the TypeScript code mentions them.
- Regular expressions have no lookahead, so two had to be written differently.
- Error handling takes more lines.

## Remaining Work (Criterion 8)

The code, tests, comparison and these findings took Claude about 75 minutes on
2026-12-31, from 16:40 to 17:55 UTC, including waiting for reviews and GitHub's
checks. The maintainer's time to read them is not included.

Missing:

- The proxy variables and the list of certificates, if the maintainer wants them.
- Saved sign-ins (#55). The client takes a function that returns the GitHub token.
- `modmux models` does not start a sign-in or look for updates.
- Two functions of `model-family.ts` that only the gateway uses (#53).

## Not Tested

- Real GitHub, Copilot or a real company proxy, and proxies that need Kerberos
  or NTLM.
- Proxy settings of the operating system. Neither program was checked for them.
- A complete connection through a SOCKS proxy.
- A server that does not accept a connection at all. Go gives up after 30
  seconds.
- Certificates installed only for one user on macOS or Windows.
- The Go program on darwin-x64, linux-arm64 outside Docker, and windows-arm64.
  These only build.
- The [oldest systems](baseline.md#oldest-systems).
- Speed, memory, and size of a complete program (#53, #56).