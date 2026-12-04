# Agentic Brain — pa-maintenance (`projects/pa-maintenance/`)

Auto-loads when touching this directory. Extracted from root CLAUDE.md's
Project Layer 2026-08-15 (size budget); the watchdog detail here is scoped to
these scripts.

## What this project is

Deterministic helper scripts backing the self-auditing skills:
`brain_recheck_scan.py`, `rate_limit_digest.py`,
`rate_limit_parser_heal.py`, `worker_capability_scan.py`,
`human_gated_blocker_watch.py`.

- **`rate_limit_parser_heal.py` — retrospective parser self-heal (2026-09-13,
  "make the fix automatic")**: `rate_limit_digest.py` invokes it when ≥2 NEW
  `time-hint-unparsed` entries share a shape. Order of decisions is
  load-bearing: the pre-parse probe (specimen through the repo's compiled
  `pa/dist` via `node -e require`) runs BEFORE the template gate — a covered
  shape whose specimen parses is consumed quietly, so implemented templates
  never regenerate; only a shape the parser cannot read reaches the
  generator. Generator edits are byte-preserving on line endings (the
  parser file is CRLF; `insert_parser_case`'s anchor regex is EOL-agnostic
  and bounded to extractMinutesFromText's own body) and REFUSED when either
  target file carries an uncommitted diff (another session's work). The
  fixture lands in `pa/tests/rate-limits-auto-healed.test.ts` (append-only —
  hand-edit the parser, never that file). Gates before its commit: pa build
  + scoped suites under the machine testlock; red ⇒ both edits reverted,
  reported through the digest. Heal records live in the retrospective
  cursor's `healedClusters` key — `save_cursor` merges sibling keys, so the
  two scripts' writes compose. Tests: `pa/scripts/tests/test_rate_limit_parser_heal.py`
  (CI-covered dir; the healer project itself has no pytest file).

Provenance references in comments/alert strings stay generic (A16 scrub,
2026-09-04): no `plans/`/`backlog/`/`inventory/` paths — "the TOPIC
note/design (DATE, internal)". These scripts are re-copied (re-scrubbed) into
`examples/skills/` templates, so an unscrubbed string here resurrects private
paths there; conversely the test suites assert message SUBSTRINGS
(`assertIn("agy-restore", ...)`), so keep the topic words when rewording.

## The two watchdogs (load-bearing detail)

- **`human_gated_blocker_watch.py` — escalating human-gated-blocker watchdog**
  (skill `human-gated-blocker-watch`, 04:30 UTC): tracks how long each worker
  has been stuck in a terminal fault (`account-exhausted`/`auth-error`) via
  its own ledger `~/.pa/human-gated-blockers.json` (rate-limit-state.json's
  timestamps get rewritten on every retry, hence the separate ledger); silent
  days 0-2 (the existing `alertAccountExhausted()` one-shot covers that),
  `warn` days 3-6, `error` day 7+ (once/day); never writes config.yaml.
  Third alert family since 2026-08-23: `scan_google_auth` — Google OAuth
  blocked, driven by the marker `~/.pa/google-auth-blocked.json` that
  `pa/scripts/google_reauth_kick.py` writes on `invalid_grant` (consumers:
  zoomcrate, secrets-backup, fitness-backup) and `finish_google_reauth.py`
  clears; active only while `~/.pa/google-token.json` is older than the marker;
  same 3/6/7-day ladder. Its daily dedup stamp is a TOP-LEVEL sibling key of
  `blockers` in the ledger file — `evaluate()` silently drops any non
  `<worker>:<classification>` key placed inside `blockers` (regression-pinned).
- **`worker_capability_scan.py` — daily worker-capability drift watchdog**:
  runs each CLI's `--version`/`--help`, diffs the real flag list against what
  `~/.pa/config.yaml` declares (worker `args:` + every `tunables.<name>.args`),
  pages pa-alerts only on BREAKING (a declared flag the CLI lacks — fails
  every dispatch). Never writes config.yaml, never auto-removes a flag;
  observed reality goes to the additive cache `~/.pa/worker-capabilities.json`,
  which also refreshes model/effort vocabularies.
- **Two parser subtleties, do not "fix"**: `--help` may document a flag only
  as a bracketed family (`--append-system-prompt[-file]`, `--[no-]x`) which
  must be expanded or it false-pages; and the BREAKING check deliberately uses
  a LOOSE superset scan so it errs toward silence (a watchdog that cries wolf
  daily gets muted).
- **Generation paging (2026-10-17)**: a model whose family+major
  (`model_generation()`) was never seen for that worker (prev cache + declared
  `values:` + `STATIC_VALUE_DEFAULTS`) is a BREAKING page (`new-model-generation`);
  a new minor inside a known generation stays INFO; empty baseline ⇒ INFO
  `first-values-baseline`. The check reads only freshly-probed values, never the
  carry-forward merge, so a soft probe failure cannot page. Known blind spot
  (fail-closed, accepts it): ids with the major FUSED into the family token —
  `o3`, `o3-mini`, `o4-mini`, `qwen3.8-27b` (real fleet ids) — tokenize to None
  and can never trigger a page; only a `-<digits>` junction (gemini-3.8-…,
  glm-5.3, claude-sonnet-4-6) tokenizes.
- **Router-profile coverage (2026-10-17, INFO)**: observed model ids are
  checked against `pa/src/lib/model-router/profiles-shipped.ts` with a
  `'<id>'` single-quoted-token search (that file is single-quoted — do not
  reformat to double quotes or every id false-flags); the quoted form is what
  stops `'opus'` matching `'opusplan'`. Missing file ⇒ silent skip. Known real
  gaps as of 2026-10-17 (will emit INFO until profiles/aliases are added by
  hand): opusplan, claude-haiku-4-5, haiku, gpt-4o, o3, o3-mini, o4-mini.

## inventory_seed.py — markerless destinations (pa-lib split, 2026-10-16)

`OWNERSHIP` maps `pa/src/lib/*.ts` to the MARKER-FREE companion
inventory/pa-lib-auto.md (archived in the old runtime tree) (`MARKERLESS_DESTS`);
inventory/pa-lib.md (archived in the old runtime tree) is hand-maintained from that date and is NEVER seeded again — new lib modules
append stubs to the companion (entry recognition is the same path-anchored
`    -   <path>:` line shape, over the WHOLE file; seed appends at end, prune
anywhere, floor gate still applies). Never re-add an `AUTO:FILE-INVENTORY`
marker pair to pa-lib.md — a marker-bearing file no OWNERSHIP row owns is the
nightly `orphaned_marker_file` finding. The companion is exempt from every
docs-lint budget by exact filename (`BUDGET_EXEMPT_INVENTORY_FILES` in
`pa/src/lib/docs-lint.ts`); its size is bounded by the glob set. Tests:
`test_inventory_sweep.py` `TestMarkerlessCompanion` (each gate has a known-bad
case; the round-trip test runs seed twice and pins byte-stability).

## inventory_seed.py — splits and `--migrate` (test-inventory split, 2026-10-23)

An OWNERSHIP edit only changes where NEW rows seed. The sweep never moves an existing row: prune fires only on paths gone from git and disk, and finding (iii) `duplicate_entry` matches only the exact `    -   <path>:` shape. So a split is: OWNERSHIP rows (specific before general); each new destination created with its header and `AUTO:FILE-INVENTORY-<NAME>` marker pair (name = filename without `.md`, uppercased); then `inventory_seed.py --migrate --apply --repo-root <repo>`. `--migrate` moves every row whose route is another destination, verbatim, with marker and conservation gates and no 0.8 floor; a second run moves nothing. Add each destination's router row in FILE_INVENTORY.md (archived in the old runtime tree) (finding iv) and land the shrunk files plus the created companions in ONE commit — the new `.md` A-rows make docs-lint's same-file-trim counter read it as a split. Finding (v) `misrouted_entry` reports any row outside its route nightly, so a stale brief that re-adds a moved row surfaces. Seed recognition (2026-10-23): the add check matches prune's — an annotated rich row `path (note):` counts as the path's entry, so no sparse twin is seeded beside it and a deleted twin stays deleted. Tests: `test_inventory_sweep.py` `TestSplitRouting20261023`, `TestMisroutedFinding`, `TestMigrate`.
