# quack CLI style guide

How we design, build, and review quack's command-line interface. This is a
distillation written for quack specifically — every rule below is stated with
real quack examples, and the [audit](#known-gaps-audit) at the end lists the
rules quack does **not** follow yet, with evidence.

## Influences

- **[clig.dev](https://clig.dev/)** — the canonical modern reference. When this
  guide is silent, clig.dev is the tiebreaker.
- **gh's design primer** (the `cli/cli` repo's `docs/primer/`) — closest to our
  shape: a multi-tool command with noun-first subcommands and a per-command
  `--json`.
- **gcloud** — the reference for *uniform scripting flags* (`--format`,
  `--filter`, `--limit`, `--quiet` on everything). Also the poster child for
  over-engineering: take the scripting conventions, not the scope.

Synthesis rule: where clig.dev, gh, and gcloud converge, it is a hard rule for
quack. Where they diverge, we pick one and record the tradeoff in this file.

## Basics

**Exit codes.** `0` on success, `1` on any failure, `130` when interrupted by
Ctrl-C. Nothing else — a usage-vs-runtime split (gcloud exits `2` on bad input)
is not worth the complexity for quack. Set `process.exitCode` rather than
calling `process.exit` where possible, so stdout drains.

**Streams.** Results go to `stdout`, diagnostics go to `stderr`. In quack,
`log.ts` (`info`/`success`/`warn`/`error`) writes to stderr and is the only
 sanctioned way to print diagnostics; command output (tables, detail blocks,
plain values) goes to stdout via `console.log`. A user should be able to run
`quack wallet transactions > txns.txt` and get *only* data in the file.

**Responsiveness.** Print something within 100ms. Anything that hits the network
gets a spinner (`spinner.ts`, which already renders only when stderr is a TTY)
or a one-line "doing X" message before the request. Silence looks like a hang.

## Subcommands

**Noun-first, then verb** — the command names the object, the subcommand names
the operation, and the object's id is the positional argument:

```bash
quack wallet transactions describe uwt-jdzem58pej7pk9z150f6kapq
```

This matches `gh pr view 234`. Modifiers are flags, never extra commands
(`gh pr review --approve`, not `gh pr approve`).

**One namespace per module.** Each command group registers itself:
`registerWalletCommand(program)` in `src/wallet.ts`, wired from `src/bin.ts`.
Keep `bin.ts` thin — new commands live in their module or a new one, and shared
UI helpers go in `src/ui/` (importing `bin.ts` from a module creates a cycle;
that's why `src/ui/table.ts` and `src/ui/confirm.ts` exist).

**Consistent verbs.** `describe` for detail views, `list` for collections,
`login`/`logout` for auth. Don't introduce `show`, `inspect`, or `get` for an
existing noun — pick from the verbs already in the tree first.

**No catch-all.** An unrecognized subcommand must be an error, not absorbed by
a default action. (Quack currently violates this at the top level — see the
audit.)

## Help

- `-h`/`--help` works at every level and exits `0`, for every command.
- Long help leads with **examples**, then options. Users copy examples more
  than they read prose.
- When a command requires arguments and gets none, print a short usage line and
  the command's `--help` hint instead of a stack of flags.
- Every command's help text is where the corresponding `README.md` section
  should link from — the README stays the full documentation.

## Output

**Human-readable by default.** Tables go through `printTable`
(`src/ui/table.ts`): dynamic widths that fit the terminal, two-space gutters,
`─` separator.

**Never truncate a copy-pasteable id.** `printTable` columns opt in to
truncation with `truncatable: true`; anything a user will retype or pipe back —
`uwt-…` transaction ids, `cv-…` versions, `cr-…` runs — keeps its natural
width. The transactions table exists in its current slim form (`Date | Txn Id |
Type | Credits`) precisely so the uid column never truncates.

**Brief on success; narrate state changes.** A command that changes state says
what changed: `quack wallet reload` prints the pack, the card charged, and the
credits granted. A read-only command prints just the data.

**Suggest the next command** when commands form a workflow:

```
Run `quack wallet transactions describe <txn-id>` for full details.
```

**Color.** Restrict to the basic 8 ANSI colors, used to *enhance*, never to be
the sole carrier of meaning (red debits / green credits also carry a sign).
Disable color when: stdout is not a TTY, `NO_COLOR` is set, `TERM=dumb`, or
`--no-color` is passed. (Only `log.ts` complies today — see the audit.)

**Machine output.** When a command's output is likely to be scripted, offer
`--json` (gh's model — per-command, with stable camelCase field names). Human
output may change between versions; machine output is an interface and only
changes additively. Keep piped output clean: no color, no header, one record
per line, ISO-8601 timestamps — exactly what `gh pr list` does when piped.

## Errors

**Catch expected errors and rewrite them for humans.** Echo the offending
input, say what's wrong, suggest the fix, exit `1`, all on stderr:

```
No transaction found for "uwt-bogus" — it may not exist, or belong to
another account.
```

**No stack traces** in normal mode. Unexpected failures get a one-line
message plus where the debug log went; agents write full diagnostics to their
debug file (see `src/agents/opencode.ts`), not to the user's terminal.

**Signal-to-noise.** The most important information goes last or in red — one
red thing, not five. Group repeated errors under one header rather than
printing N near-identical lines (gcloud's wall-of-usage on a bad command is
the anti-example).

## Interactivity

- **Prompt only if stdin is a TTY.** Never require a prompt — everything
  promptable must also be passable as a flag or argument.
- **Confirm before spending money or destroying anything** — `src/ui/confirm.ts`
  guards `quack wallet reload`'s saved-card charge. Local read-only commands
  don't ask.
- **Ctrl-C always works** and exits `130`.

## Naming and flags

- Program and command names: lowercase words, no capitals, dashes if needed.
- Every flag has a full-length form; short forms only for the ultra-common
  (`-h`, `-v`). Don't spend single letters.
- Use standard flag names where a standard exists: `--help`, `--version`,
  `--limit`, `--page`, `--json`, `--no-color`, `--quiet`.
- All list commands take the same pagination flags (`--limit`, `--page`),
  gcloud-style uniformity: same names, same defaults, everywhere.

## Configuration and credentials

- Follow XDG: credentials live at `~/.config/quack/credentials.json`; caches
  under `~/.config/quack/` or `~/.quack/` with a documented TTL
  (`catalog-cache.json` is 15 minutes).
- **Never read secrets from flags or environment variables** — they leak into
  `ps`, shell history, and debug logs. quack's token is read from the
  credentials file by the CLI and injected by the proxy, never printed.
- Honor the general-purpose variables: `NO_COLOR` (and check `TERM=dumb`),
  `DEBUG` for verbose output, `HTTP(S)_PROXY`/`NO_PROXY` for network calls.

## House conventions

- **`fmtCredits`** (`src/wallet.ts`) keeps up to 6 decimals for sub-cent
  amounts so per-run debits like `0.000468` don't render as `-0`.
- **Detail blocks** (e.g. `wallet transactions describe`) are `Label Value`
  rows, flush left, separated from the header line by a blank line. Rows that
  don't apply (e.g. `Circuit version` on a top-up) are omitted, not printed
  empty.
- **Tests:** `mockFetch` is keyed by `"METHOD /path"` strings — add one entry
  per endpoint the command hits. Reset `process.exitCode = 0` in test cleanup,
  or an exit code leaks into the next test.
- **Commander gotcha:** `exitOverride` on the top-level program does NOT reach
  nested subcommands — a missing-required-argument error fires on the
  subcommand and calls the real `process.exit`. In tests, arm the override
  recursively over the whole command tree (see `walletProgram` in
  `test/wallet.test.ts`).
- **Adding a command** (adapted from gh's primer):
  1. What does it do — one sentence.
  2. What is it called — noun verb; reuse existing verbs; check no collision.
  3. What does it output — table, detail block, or single value? Truncatable
     columns flagged, ids never truncatable.
  4. How does it fail — write the human error message first, then the code.
  5. How do people discover it — parent command's help text, README section,
     and a next-command hint in the output of the related command.
  Then: tests via `mockFetch`, `npm run build && npm test`, live-test through
  `~/.quack/bin/quack` (install to `~/.quack/dist`), README, PR.

## Empirical notes on gh and gcloud

Probed against the locally installed binaries (gh 2.63.2, gcloud 590.0.1) on
2026-12-14, so the guide cites observed behavior, not lore:

- **gh** — unknown subcommand: `unknown command "lst" for "gh pr"` + `Did you
  mean this? list`, exit `1`. `gh pr list` piped: tab-separated columns, no
  header, ISO-8601 dates, no color, no truncation — the exact target shape for
  quack's future piped output. `--json` returns camelCase fields, `--template`
  renders them.
- **gcloud** — unknown command: exit `2`, `Maybe you meant: gcloud projects
  list` (good suggestion, then a wall of every command name — bad
  signal-to-noise). Help pages emit ANSI escapes even when piped — a live
  demonstration of why the TTY check matters. Worth stealing: universal
  `--format`/`--filter`/`--limit` and global `--quiet`; worth avoiding: its
  scope, startup latency, and sprawling flag surface.

## Known gaps (audit)

What quack already gets right: exit codes `0`/`1`/`130`, `--help` exit `0` at
every level, results-on-stdout vs diagnostics-on-stderr (`log.ts`), friendly
errors that echo the bad input, untruncated ids in tables, next-command hints,
TTY+`NO_COLOR` gating in `log.ts`, TTY-gated spinner, confirmation before
spending.

What it doesn't follow yet, in priority order (evidence from probing the
installed build 0.3.28 on 2026-12-14 unless noted):

1. **Color is not disabled when piped.** `quack wallet transactions --limit 2
   | cat -v` shows raw `^[[31m` around the credits column. `src/wallet.ts` and
   `src/bin.ts` color stdout unconditionally; only `log.ts` gates on
   `process.stderr.isTTY` and `NO_COLOR`. Fix: a shared `shouldColor()` for
   stdout (TTY + `NO_COLOR` + `TERM=dumb`), plus a `--no-color` flag.
2. **Unknown top-level subcommands are absorbed.** `quack nonexistent-command`
   prints `error: too many arguments. Expected 0 arguments but got 1` — the
   top-level default action (interactive launch) treats the unknown word as
   its argument, the catch-all pattern clig.dev explicitly warns against, and
   it precludes typo suggestions.
3. **No "did you mean" suggestions.** Both gh and gcloud suggest; Commander
   supports it, but the catch-all above swallows the unknown-command path
   before suggestions can fire.
4. **No machine output.** No `--json` on any command, and no `--plain` —
   piped output still has the `─` separator, color, and the dim hint lines,
   none of which survive `awk`/`grep` cleanly.
5. **No `--quiet`.** Scripts can't suppress the hint lines and spinner.
6. **`confirm()` doesn't check for a TTY, and there is no `--yes`** (from code
   reading, not probed). With non-interactive stdin, `quack wallet reload`
   would silently answer "no" and abort — correct-ish by accident, but a
   script should be able to pass the confirmation explicitly.
7. **`--version` leaks build-tree state**: `0.3.28+20261215041022
   (5646a78-dirty)` — fine for dev builds, but the `-dirty` suffix shouldn't
   ship in tagged releases.
8. **Bare `quack` launches interactive.** Allowed (clig.dev's
   interactive-by-default exception, like `npm init`), but worth keeping
   documented in the README so it reads as a feature, not a bug.
