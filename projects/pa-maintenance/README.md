# pa-maintenance

Deterministic helper scripts for the skills that audit the PA system itself.

These exist because of the rule in `CLAUDE.md`:

> Deterministic decisions (dates, thresholds) belong in a committed script the
> prompt invokes by absolute path, never in LLM arithmetic.

The first two scripts below replace LLM arithmetic that was verifiably wrong in
production during the 2026-07-16..21 performance audit. The third exists for the
same reason one step further out: a script cannot hallucinate a CLI flag into
existence, and an LLM asked "does agy accept `--yolo`?" will answer from priors.

## `scripts/brain_recheck_scan.py`

Backs two skills: `update-brain`'s Step 9 audit (nightly, 16:00 UTC,
folded in so the recheck never fires without the auto-fix step next to
it — see `~/.pa/skills/update-brain/skill.md`) and `brain-recheck` itself,
now on-demand/manual only (its standalone nightly cron was removed
2026-08-28). Walks `CLAUDE.md`, `FILE_INVENTORY.md`, `plans/INDEX.md`,
`BACKLOG.md`, the Claude Code memory directory and the skills directory, and
emits a JSON findings document on stdout. Both skills' only remaining job is
to format that JSON into the operator card (the Telegram block died with the
telegram-elimination wave, 2026-11-15).

Replaces: the LLM counting `plans/INDEX.md` by eye, which mis-counted in all
four gemini runs of the audit window (reported 43 completed vs 62 actual on
2026-07-17). It also removes the sandbox dependency — a plain Python process has
no gemini `--yolo` workspace restriction, so `~/.claude` and `~/.pa` are simply
readable.

```
python "<repo>/projects/pa-maintenance/scripts/brain_recheck_scan.py"
```

Exit code is always 0 (findings are data, not failure). Overrides for tests:
`--repo-root`, `--memory-dir`, `--skills-dir`, `--today`.

## `scripts/rate_limit_digest.py` and `scripts/rate_limit_parser_heal.py`

The rate-limit retrospective, run daily by the `rate-limit-interpreter` maintenance job, its only consumer. It reads the lines of `$PA_HOME/rate-limit-unparseable.jsonl` added since its line-index cursor (`$PA_HOME/rate-limit-retrospective-cursor.json`), at most 150 a run. Each new miss is replayed through the current compiled classifier at its own timestamp, with its session evidence, inside a throwaway PA_HOME. A miss the classifier now handles, and noise such as proxy banners, is consumed silently.

A real gap is grouped by signature (worker, reason and normalized text) under the cursor's `retrospective` key. One fix request per signature lands in `$PA_HOME/logs/rate-limit-retrospective/`, and `rate_limit_parser_heal.py fix` runs detached. A templated time-hint shape is healed in place; anything else goes to the code-fixer (`attemptCodeFix`) with a generated brief. The next run replays each pending signature again: a fixed one is dropped and a broken one is retried. The script prints `NO_OUTPUT` unless a signature's fix or the replay itself has failed on two consecutive runs; then it prints one plain line.

```
python "<repo>/projects/pa-maintenance/scripts/rate_limit_digest.py"
```

Overrides for tests: `--file`, `--cursor`, `--now`, `--no-advance` (a dry run: verdict counts on stderr, nothing written), `--first-run-window-hours`.

## `scripts/worker_capability_scan.py`

Backs the `worker-capability-watch` skill (daily, 04:00 UTC). For
every worker in `~/.pa/config.yaml` it resolves the CLI, runs `--version` and
`--help`, parses the real flag list, and diffs it against what config declares
(the worker's own `args:` plus every `tunables.<name>.args` template).

* **BREAKING** — a declared flag appears nowhere in `--help`. Pages the
  operator via `pa notify` (the card door, which mints the mandatory ref ID;
  the telegram_notify module died with the telegram-elimination wave,
  2026-11-15). This is
  the case where the failure is nasty: a flag the CLI does not have fails EVERY
  dispatch to that worker and reads as an outage rather than a settings error.
* **INFO** — CLI version changed, new flags appeared, or the CLI offers values
  config does not list. Reported, never paged. A CLI that will not answer
  `--help` is INFO too (`probe-failed`), never BREAKING — unverifiable is not
  the same as broken.
* Prints `NO_OUTPUT` when nothing drifted.

Replaces: nothing — it asserts what nothing asserted before. Four real drifts
landed within days (scaffolded `--yolo`/`--output-format` on an agy that has
neither, an `agy` self-update 1.0.13 → 1.1.5, a `state_pattern` of `*.pb` against
a directory of `*.db`, and a written claim that claude/zclaude lack `--effort`
when they have it).

Two invariants, both deliberate:

1. **`~/.pa/config.yaml` is never written.** It is hand-maintained human intent —
   its comments carry live-verified evidence and why-not rationale. The script
   writes `~/.pa/worker-capabilities.json` (observed reality, additive), which
   the bot merges with the declarations only for display.
2. **A declared flag is never auto-removed.** A vanished flag is a PAGE, not a
   fix; auto-removal would silently disable a setting the user depends on.

Windows specifics that are load-bearing: every subprocess call passes
`encoding="utf-8", errors="replace"` (cp1252 otherwise raises on help-text
box-drawing bytes). Every call is bounded and **process-tree**-killed on timeout
(a plain timeout orphans the grandchild behind `cmd /c`, which then busy-spins a
core). `agy models` is invoked through PowerShell because it hangs forever from
Git Bash but answers in 13-27s from PowerShell.

```
python "<repo>/projects/pa-maintenance/scripts/worker_capability_scan.py"
```

Overrides for tests / manual use: `--config`, `--cache`, `--worker`, `--timeout`,
`--subcommand-timeout`, `--no-send`, `--no-write`, `--json`.

## `scripts/inventory_seed.py`

Maintains the nine `inventory/*.md` files that carry `AUTO:FILE-INVENTORY-*`
marker pairs. The `OWNERSHIP` map in this script is the single mapping source:
each glob row routes tracked files to one destination, with scope-removing
exclusions (test trees; historically `projects/telegram-bot/`, removed with
the bot). The update-brain skill
carries no mapping lines of its own; the skill runs this script.

The recurring mode is a nightly sweep run by `update-brain`. It seeds a stub
entry for every tracked file its glob rows claim and no entry exists yet, and
prunes entries inside a marker region whose path matches a glob row but is gone
from both `git ls-files` and the filesystem. A file absent from git but present
on disk is in-flight session work — its entry survives. Entries matching no glob
row are hand-curated and are never pruned; content outside the markers is never
touched. New projects need zero manual steps — the `projects/*` wildcard rows
discover them.

Three gates run before any write, per destination file: the marker pair must be
present and unique, the rendered output must still contain both markers exactly
once, and a render may not shrink a file of 25+ lines below 80% of its old
line count. A gate failure aborts that one file and reports a finding; nothing
partial is written. Writes are atomic and EOL-preserving (a CRLF file stays
CRLF).

Integrity findings are computed every run and reported as data, never fatal:
orphaned marker files, OWNERSHIP destinations missing or badly marked, a path
with entries in more than one file, and router-table rows missing from
`FILE_INVENTORY.md`. Stdout is one JSON object (`files`, `findings`, `changed`,
`totals`). Exit code is 0 with findings; exit 1 means operational abort (git
failure, or every pending destination gate-aborted) so the skill can stop.

```
python "<repo>/projects/pa-maintenance/scripts/inventory_seed.py" --sweep --apply --repo-root "<repo>"
```

Without `--apply` the sweep is report-only: same JSON, nothing written. The
older one-time seeder flags (`--dry-run`, `--check`, `--apply`, `--verify-corpus`)
still work; `--validate-mapping` is legacy and kept only for its tests.

## Tests

```
python -m unittest discover -s "<repo>/projects/pa-maintenance/tests" -v
```
