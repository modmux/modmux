# Toolchain Verification Report

- Issue: #17
- Date: 2026-12-28

Verifies that the stack in [ADR-001](adr-001-target-stack.md) is available and
usable, and measures **rule parity** with what Deno enforced (type checking,
linting, formatting).

## Versions (npm, 2026-12-28)

| Tool       | Version  | Notes                                                       |
| ---------- | -------- | ----------------------------------------------------------- |
| TypeScript | 7.1.2    | `latest` (stable). `@typescript/native-preview` is superseded. |
| oxlint     | 1.100.0  | 889 rules, 111 enabled by default.                          |
| oxfmt      | 0.85.0   | Pre-1.0. Requires Node `^20.19.0 \|\| >=22.12.0`. Pin exactly. |
| Vitest     | 5.1.2    | `latest`.                                                   |
| pnpm       | 12.31.0  | Installed the declared dependencies using `jsr:` specifiers. |
| Bun        | 1.5.0    | Used for `bun build --compile` only.                        |

`tsc -v` reports `Version 7.1.2`, `oxfmt --version` 0.85.0, and
`oxlint --version` 1.100.0 when installed from npm.

## 1. Type Checking Parity

`deno.json` sets only `strict: true` and `lib: ["deno.window"]`. Deno's
documented defaults add more, so the shared tsconfig must state them
explicitly.

| Option                         | Deno default | Setting in tsconfig |
| ------------------------------ | ------------ | ------------------- |
| `strict` (and sub-flags)       | true         | true                |
| `noImplicitOverride`           | true         | true (**not** implied by `strict`) |
| `isolatedModules`              | true         | true (**not** implied by `strict`) |
| `useUnknownInCatchVariables`   | true         | true                |
| `allowUnreachableCode`         | false        | false               |
| `allowUnusedLabels`            | false        | false               |
| `noImplicitReturns`            | false        | false               |
| `noFallthroughCasesInSwitch`   | false        | false               |
| `noUncheckedIndexedAccess`     | false        | false               |
| `noUnusedLocals`               | false        | false               |
| `noUnusedParameters`           | false        | false               |
| `module` / `moduleResolution`  | `nodenext`   | `nodenext`          |
| `lib`                          | `deno.window`| dropped             |

Also required because sources import `./x.ts`: `allowImportingTsExtensions`
with `noEmit`, and `"type": "module"` in each package (without it `nodenext`
treats `.ts` as CommonJS and rejects `import.meta` and top-level `await`).

Check performed: a tsconfig with exactly these options was accepted by tsc
7.1.2 (`tsc --showConfig`). Running it over the current sources produced
errors that are all explained by missing Deno and JSR type declarations
(`Deno` namespace, unresolved `jsr:` modules and the `undefined` values that
cascade from them). A real type-check result needs the `Deno.*` removal work
(M2) first, so that part is **not** yet verifiable.

### Result with the shared tsconfig (#20)

`pnpm typecheck` covers the same 98 files as `deno task check` and reports 790
errors: 774 name the missing `Deno` namespace, and 16 follow from it. With
Deno's own type declarations supplied temporarily, the same config reports
none, so M2 should bring the count to zero. Until then the script is
informational and is not a required check.

- The `lib` is `ESNext` plus `DOM`. `@types/node` alone left 37 errors that are
  unrelated to `Deno`, mostly because it types `Response.json()` as `unknown`.
- Deno documents `allowUnreachableCode: false` but does not report violations.
  tsc does, and found two redundant `return` statements after `Deno.exit`.
- tsc's `TextDecoderStream` accepts only `ArrayBuffer`-backed chunks, so
  `normalizeResponsesStream` now says so in its parameter type.

## 2. Lint Parity

`deno lint` runs the `recommended` set: 87 rules, 76 excluding JSX rules that do
not apply.

| Mapping to oxlint                               | Rules |
| ----------------------------------------------- | ----: |
| Same-named rule, enabled by oxlint default      |    44 |
| Same-named rule, must be enabled explicitly     |    17 |
| No same-named rule                              |    15 |

Default-enabled in oxlint 1.100.0 (44, qualified names): `eslint/constructor-super`, `eslint/for-direction`, `eslint/getter-return`, `eslint/no-async-promise-executor`, `eslint/no-class-assign`, `eslint/no-compare-neg-zero`, `eslint/no-cond-assign`, `eslint/no-const-assign`, `eslint/no-constant-condition`, `eslint/no-control-regex`, `eslint/no-debugger`, `eslint/no-delete-var`, `eslint/no-dupe-class-members`, `eslint/no-dupe-else-if`, `eslint/no-dupe-keys`, `eslint/no-duplicate-case`, `eslint/no-empty-character-class`, `eslint/no-empty-pattern`, `eslint/no-ex-assign`, `eslint/no-extra-boolean-cast`, `eslint/no-func-assign`, `eslint/no-global-assign`, `eslint/no-import-assign`, `eslint/no-invalid-regexp`, `eslint/no-irregular-whitespace`, `eslint/no-obj-calls`, `eslint/no-self-assign`, `eslint/no-setter-return`, `eslint/no-shadow-restricted-names`, `eslint/no-this-before-super`, `eslint/no-unreachable`, `eslint/no-unsafe-finally`, `eslint/no-unsafe-negation`, `eslint/no-unused-labels`, `eslint/no-unused-vars`, `eslint/no-with`, `eslint/require-yield`, `eslint/use-isnan`, `eslint/valid-typeof`, `typescript/no-extra-non-null-assertion`, `typescript/no-misused-new`, `typescript/no-this-alias`, `typescript/prefer-as-const`, `typescript/prefer-namespace-keyword`.

Must be enabled explicitly: `adjacent-overload-signatures`, `ban-ts-comment`,
`ban-types`, `no-array-constructor`, `no-case-declarations`, `no-empty`,
`no-empty-interface`, `no-explicit-any`, `no-fallthrough`,
`no-inner-declarations`, `no-namespace`, `no-prototype-builtins`,
`no-redeclare`, `no-regex-spaces`, `no-var`, `prefer-const`, `require-await`.
This is why the oxlint config must list rules explicitly instead of relying on
defaults.

No same-named rule (nearest option in brackets):

| Deno rule                          | Handling                                              |
| ---------------------------------- | ----------------------------------------------------- |
| `ban-unknown-rule-code`, `ban-untagged-ignore`, `ban-unused-ignore` | `oxlint --report-unused-disable-directives` covers unused; the other two have no equivalent (accept) |
| `no-new-symbol`                    | `eslint/no-new-native-nonconstructor`                 |
| `no-invalid-triple-slash-reference`| `typescript/triple-slash-reference` (different scope) |
| `no-window`, `no-window-prefix`    | `eslint/no-restricted-globals` if still wanted        |
| `no-await-in-sync-fn`              | No equivalent; tsc reports `await` in non-async code  |
| `no-dupe-args`, `no-octal`, `no-import-assertions` | Expected to be compile or strict-mode errors under tsc 7; confirm once the code type-checks |
| `no-empty-enum`                    | **Gap.** `enum E {}` is valid TypeScript, so tsc does not catch it. Needs a lint replacement or explicit acceptance (decide in #20) |
| `no-deprecated-deno-api`, `no-sloppy-imports`, `no-unversioned-import` | Deno-specific; obsolete after migration |

Current suppressions to convert: one `deno-lint-ignore no-explicit-any` and one
`deno-lint-ignore no-control-regex`.

For reference only, oxlint with default settings reports warnings that need
scope-matched comparison. Over `cli`, `gateway`, `providers`, and `tests` (the
scope `deno lint` checks; it excludes `scripts/` and `site/`) it reports 16
warnings: 8 `no-useless-escape`, 4 `unicorn/no-useless-fallback-in-spread`,
2 `unicorn/no-empty-file`, 1 `no-unused-vars`, and 1 `no-control-regex`. The
`no-control-regex` hit is already suppressed with `deno-lint-ignore`, and the
`no-unused-vars` hit comes from a rule Deno also enables, so the two tools
differ in detection there. The remaining 7 warnings are in `scripts/`, which
Deno lint does not check. Only the `no-useless-escape`, `unicorn/*` and
`scripts/` findings are new strictness, to be handled separately from the
parity config; the others are parity work (convert the suppression, compare
the `no-unused-vars` semantics).

### Result with the shared config (#21)

`.oxlintrc.json` turns oxlint's default category off and lists every rule. For
each Deno rule, a snippet that breaks it was run through `deno lint`, oxlint
1.99.0 and tsc 7.1.2 with the shared tsconfig, followed by 157 variants of the
rules most likely to differ. `no-delete-var` and `no-with` were not probed,
because modules reject that syntax anyway. Five rules need options to match
Deno: `no-unused-vars`, `valid-typeof`, `prefer-const`, `ban-ts-comment` and
`no-namespace`.

| Deno rules                                             | Now caught by |
| ------------------------------------------------------ | ------------- |
| 57 same-named rules                                    | oxlint        |
| `no-new-symbol`                                        | oxlint `no-new-native-nonconstructor`, and tsc |
| `no-window`, `no-window-prefix`                        | oxlint `no-restricted-globals` for `window` |
| `no-dupe-class-members`                                | tsc only; oxlint reports nothing for it in `.ts` files |
| `getter-return`                                        | partly: tsc reports getters with no `return` at all. Accepted: getters that return on only some paths, use a bare `return;`, or are defined with `Object.defineProperty` |
| `no-await-in-sync-fn`, `no-dupe-args`, `no-octal`, `no-import-assertions` | tsc |
| `no-empty-enum`                                        | nothing; accepted, as the code has no enums |
| `no-invalid-triple-slash-reference`                    | nothing; accepted, as the code has no such references |
| `ban-unknown-rule-code`, `ban-untagged-ignore`         | nothing; accepted |
| `ban-unused-ignore`                                    | oxlint `reportUnusedDisableDirectives` |
| `no-deprecated-deno-api`, `no-sloppy-imports`, `no-unversioned-import` | obsolete after migration |

Two smaller differences are accepted. oxlint misses self-assignment through an
index (`a[0] = a[0]`), and it is slightly stricter in a few cases, such as
unused type declarations and `do {} while (false)`.

The versions are the newest that were at least seven days old, so they are
slightly behind the table above.

## 3. Format Parity

`deno fmt` defaults: 80 columns, 2-space indent, double quotes, semicolons. The
repo only excludes `specs/` and `.agents/`. oxfmt was run on a copy of the
repository with `printWidth: 80` and `proseWrap: always`:

| File type | Files | Changed | Changed diff lines |
| --------- | ----: | ------: | -----------------: |
| `.ts`     |   104 |      67 |              4,143 |
| `.md`     |    18 |       2 |                  6 |
| `.json`   |    15 |       2 |                 15 |
| `.jsonc`  |     1 |       1 |                  4 |
| `.yml`    |     3 |       2 |                  8 |
| `.toml`   |     1 |       0 |                  0 |

(Diff lines count both removed and added lines.)

Takeaways:

- Every file type in the repo is formatted by oxfmt.
- Markdown is essentially at parity with `proseWrap: always`; the only changes
  escape a literal `*`.
- TypeScript is **not** at parity. The two printers differ structurally. From a
  sample, oxfmt collapses multi-line calls that fit in 80 columns, adds
  parentheses in `(await x) as T`, and wraps long `&&` chains differently. The
  options tried (`experimentalOperatorPosition`, `trailingComma`,
  `arrowParens`) did not reduce the difference.
- Therefore exact parity is not achievable. Plan for one reformat commit that
  changes formatting only, kept separate from behavior changes and listed in
  `.git-blame-ignore-revs`.

## Conclusions

1. All tools exist at usable versions; oxfmt's pre-1.0 status is the main risk,
   mitigated by exact pinning.
2. Type-check parity is achievable by writing Deno's defaults into tsconfig.
3. Lint parity is mostly achievable (61 of 76 same-named rules); the 15 gaps
   are Deno-specific, expected to be covered by tsc, accepted, or tracked as gaps (`no-empty-enum`).
4. Format parity is achievable for markdown and config files but not for
   TypeScript, which needs a one-time reformat.

## Still To Verify

- Linux and Windows TTY, Windows service, and full type-check coverage noted in the
  [JSR compatibility report](jsr-compatibility.md).
- tsc 7 type-check of the real code after Deno APIs are removed (M2).
- Confirm the "expected to be covered by tsc" rules once the code type-checks.
