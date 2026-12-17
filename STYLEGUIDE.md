# xrouter CLI style guide

How we design, build, and review xrouter's command-line interface. This is a
distillation written for xrouter specifically — every rule below is stated with
real xrouter examples, and the [audit](#known-gaps-audit) at the end lists the
rules xrouter does **not** follow yet, with evidence.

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
xrouter. Where they diverge, we pick one and record the tradeoff in this file.

## Basics

**Exit codes.** `0` on success, `1` on any failure, `130` when interrupted by
Ctrl-C. Nothing else — a usage-vs-runtime split (gcloud exits `2` on bad input)
is not worth the complexity for xrouter. Set `process.exitCode` rather than
calling `process.exit` where possible, so stdout drains.

**Streams.** Results go to `stdout`, diagnostics go to `stderr`. In xrouter,
`log.ts` (`info`/`success`/`warn`/`error`) writes to stderr and is the only
 sanctioned way to print diagnostics; command output (tables, detail blocks,
plain values) goes to stdout via `console.log`. A user should be able to run
`xrouter wallet transactions > txns.txt` and get *only* data in the file.

**Responsiveness.** Print something within 100ms. Anything that hits the network
gets a spinner (`spinner.ts`, which already renders only when stderr is a TTY)
or a one-line "doing X" message before the request. Silence looks like a hang.

## Subcommands

**Noun-first, then verb** — the command names the object, the subcommand names
the operation, and the object's id is the positional argument:

```bash
xrouter wallet transactions describe uwt-jdzem58pej7pk9z150f6kapq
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
a default action. (Xrouter currently violates this at the top level — see the
audit.)

## Help

- `-h`/`--help` works at every level and exits `0`, for every command.
- Long help leads with **examples**, then options. Users copy examples more
  than they read prose.
- When a command requires arguments and gets none, print a short usage line and
  the command's `--help` hint instead of a stack of flags.
- Every command's help text is where the corresponding `README.md` section
  should link from — the README stays the full documentation.
- Caveats and column explanations that live in `--help` render as a
  `Notes:` section after the options (`.addHelpText("after", …)`), with
  numbered entries and a hanging indent. An inline `[N]` marker appears on
  the specific option only when the note pins to that option (e.g. "this
  flag skips health checks"); notes that describe the output's columns
  carry no inline markers. See `models list --help`.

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
what changed: `xrouter wallet reload` prints the pack, the card charged, and the
credits granted. A read-only command prints just the data.

**Suggest the next command** when commands form a workflow:

```
Run `xrouter wallet transactions describe <txn-id>` for full details.
```

**Color.** Restrict to the basic 8 ANSI colors, used to *enhance*, never to be
the sole carrier of meaning (red debits / green credits also carry a sign).
Disable color when: stdout is not a TTY, `NO_COLOR` is set, `TERM=dumb`, or
`--no-color` is passed. (All stdout goes through the shared palette in
`src/ui/color.ts`; `log.ts` gates stderr the same way.)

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
  promptable must also be passable as a flag or argument. The confirmation
  prompt's flag form is the global `--yes`.
- **Confirm before spending money or destroying anything** — `src/ui/confirm.ts`
  guards `xrouter wallet reload`'s saved-card charge. Local read-only commands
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

- Follow XDG: credentials live at `~/.config/xrouter/credentials.json`; caches
  under `~/.config/xrouter/` or `~/.xrouter/` with a documented TTL
  (`catalog-cache.json` is 15 minutes).
- **Never read secrets from flags or environment variables** — they leak into
  `ps`, shell history, and debug logs. xrouter's token is read from the
  credentials file by the CLI and injected by the proxy, never printed.
- Honor the general-purpose variables: `NO_COLOR` (and check `TERM=dumb`),
  `DEBUG` for verbose output, `HTTP(S)_PROXY`/`NO_PROXY` for network calls.
- **User-facing settings always have a validated setter.** Every key in
  `config.json` that a user may change is writable through `xrouter config set`
  (validating against the agent registry, catalog cache, or enum before
  writing). Error messages never direct users to hand-edit the file — they
  name the command that fixes it. The read path still tolerates hand edits:
  malformed JSON produces an actionable error naming the file, unknown keys
  are dropped with a did-you-mean warning, and out-of-enum values are
  rejected with the valid choices.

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
  `~/.xrouter/bin/xrouter` (install to `~/.xrouter/dist`), README, PR.

## Empirical notes on gh and gcloud

Probed against the locally installed binaries (gh 2.63.2, gcloud 590.0.1) on
2026-12-14, so the guide cites observed behavior, not lore:

- **gh** — unknown subcommand: `unknown command "lst" for "gh pr"` + `Did you
  mean this? list`, exit `1`. `gh pr list` piped: tab-separated columns, no
  header, ISO-8601 dates, no color, no truncation — the exact target shape for
  xrouter's future piped output. `--json` returns camelCase fields, `--template`
  renders them.
- **gcloud** — unknown command: exit `2`, `Maybe you meant: gcloud projects
  list` (good suggestion, then a wall of every command name — bad
  signal-to-noise). Help pages emit ANSI escapes even when piped — a live
  demonstration of why the TTY check matters. Worth stealing: universal
  `--format`/`--filter`/`--limit` and global `--quiet`; worth avoiding: its
  scope, startup latency, and sprawling flag surface.

## Known gaps (audit)

What xrouter already gets right: exit codes `0`/`1`/`130`, `--help` exit `0` at
every level, results-on-stdout vs diagnostics-on-stderr (`log.ts`), friendly
errors that echo the bad input, untruncated ids in tables, next-command hints,
TTY+`NO_COLOR` gating for stdout and stderr (`ui/color.ts`, `log.ts`),
TTY-gated spinner, confirmation before spending.

Previously open, now closed:

1. ~~**Color is not disabled when piped.**~~ Closed: the shared palette in
   `src/ui/color.ts` (TTY + `NO_COLOR`) drives all stdout output; piped output
   is plain text.
2. ~~**Unknown top-level subcommands are absorbed.**~~ Closed: `main()` in
   `bin.ts` pre-scans argv and rejects unknown first words before the
   bare-launch default action can absorb them.
3. ~~**No "did you mean" suggestions.**~~ Closed: the pre-scan pairs the
   rejection with a suggestion from `src/ui/suggest.ts` (prefix match, then
   edit distance ≤ 2).
4. ~~**No machine output.**~~ Closed: program-level `--json` (before the
   subcommand) covers `models list`/`search`, `agent list`, `history`,
   `wallet balance`, `wallet transactions`.
5. ~~**No `--quiet`.**~~ Closed: program-level `--quiet` suppresses hint
   lines and the spinner; data still prints.
6. ~~**`confirm()` has no `--yes`.**~~ Closed: program-level `--yes` answers
   confirmations affirmatively (it deliberately does not gate on a TTY, so
   it also works under the test harness's piped stdin).
7. ~~**Bare `xrouter` launches interactive.**~~ Closed: interactive
   terminals still launch the default agent (the clig.dev
   interactive-by-default exception, like `npm init`), but non-interactive
   shells (no TTY on stdin) now print the top-level help to stdout and exit
   0 — gh's bare-launch convention — instead of hanging silently.
   Documented in the README under Agents.
8. ~~**Config changes require hand-editing `config.json`.**~~ Closed: the
   `xrouter config` group (`list`/`get`/`set`/`unset`/`path`) validates every
   write, and the read path tolerates hand edits — malformed JSON gives an
   actionable error, unknown keys are dropped with a did-you-mean,
   out-of-enum values are rejected with the valid choices. Error messages
   now name the command, never the file to hand-edit.

Closed (see the "Closed" entries above): evidence for every item came
from probing the installed build, and each fix ships in a tagged
release.

1. ~~**`--version` leaks build-tree state**: `0.3.28+20261215041022
   (5646a78-dirty)`~~ Closed: the mechanism, not just the symptom.
   `src/build-info.json` is gitignored, so a build writing it cannot
   dirty the tree (`git status --porcelain` never lists ignored files —
   pinned by test/release.test.ts against a fixture repo), and
   `release.mjs` preflights a clean, pushed tree before building.
   Verified against the v0.4.3 tarball's build-info.json: `"dirty":
   false`. Dev builds may still show `-dirty` — that is intentional.
