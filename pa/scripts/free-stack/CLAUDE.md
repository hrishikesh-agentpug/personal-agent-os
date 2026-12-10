# pa/scripts/free-stack — lane runner + chain generation

Auto-loads on any read under `free-stack/`. The operational contract for briefs,
quiet windows and Mac/Windows lane launching lives in `pa/scripts/CLAUDE.md`
(§ free-stack lane operations), which auto-loads with this file's parent.

## § lanes — free-stack lanes under `pa hop` + the per-model governor (cli-fleet wave, 2026-10-30)

- `pa hop` cannot exec extensionless npm shims on Windows (ENOENT): `lane.sh`/`lane-v2.sh` prefix `bash <resolved shim path>` (`command -v <cli>`, else the npm global prefix) after `--` for opencode/kilo. Lanes pass `--log "$4"`; the model-slot tag is `dclaude-swe2`, `kgzclaude|kgqclaude-default`, else `<cli>-<model>` (`/` `:` become `_`).
- **Penalize the CLAIM tag `$mtag`, never the verdict key `$tag`, and only on rate-limit evidence** (deep-recheck 2026-10-30): `verdict_write_dead`'s 4th arg is the claimed tag; absent/empty ⇒ NO governor write (pass 2 — a plain probe failure sheds nothing, and pass 1's `${4:-$key}` default-to-key learned into rows nothing claims). `lane.sh` passes `"$mtag"` only when `ratelimited` matches; `lane-v2.sh` (no verdicts) penalizes `$mtag` directly on `ratelimited` evidence. The `ratelimited()` regex twins (lane.sh, lane-v2.sh, doctor.sh) also match the hyphenated "temporarily rate-limited upstream" (OpenRouter) phrasing. Pinned by `test-model-concurrency.sh` cases 6–8 + `test-model-verdicts.sh` case 13.
- **`test-model-verdicts.sh` exports a scratch `PA_HOME`** (Windows-form path — `pa` is native node): before 2026-10-30 it penalized/claimed in the operator's real `~/.pa`. Its case-12 E2E runs a REAL free kilo model and fails `E2E-A: run 2 did not END` when OpenRouter answers "temporarily rate-limited upstream" — environmental; the twins' `ratelimited()` regex matches that hyphenated phrasing (pinned by `test-model-concurrency.sh` cases 7–8, harness ok 8), so the lane logs RATELIMIT, not INCOMPLETE.
- Bash tests that put a fake CLI on PATH must use the MSYS form (`/d/...`); a `D:/` entry splits at the colon. A quoted Windows-form `C:/...` entry inside the colon list is worse — MSYS prefixes the Git install root (`D:\Program Files\Git\Users\...`), the fake is never found, and the spawn silently resolves to the REAL CLI (hit 2026-12-04 testing the opencode-free-models catalogue switch: two "free-model-attempt" lines came from the real `opencode` rejecting the fake ids; the temp `PA_HOME` still kept the real `~/.pa` untouched). MSYS forms only. A `.cmd` fake that runs git under `pa hop --guard` must `call git` (the guard `git.cmd` shim never returns control otherwise).
- A one-shot command (`pa model-cap --release`) must AWAIT slot release before `exit`; a fire-and-forget rm is killed by the exit and leaves the slot dir (`releaseModelSlotAsync`).
- **`ratelimited()` is byte-identical across all three files** (lane.sh, lane-v2.sh, doctor.sh — doctor.sh synced to the single-line form 2026-11-03). Editing the regex in any ONE file is a defect; sync all three or the twin-equality check fails. Pinned by `test-model-concurrency.sh` case 7b (rx equality via the `rx_of` awk extractor) + 7c/7d (OpenCode "Free usage limit reached", AGY "Individual quota reached").
- `test-model-concurrency.sh` is the lane-side gate (scratch `PA_HOME`, fake `kgzclaude.cmd`, no real model). `sync_cli_parity.py` also reads `<PA_HOME>/cli-parity-targets.json` (`register_data_targets`); code targets win.
- **Run progress is a sub-worker (failover-worker-attribution D13, 2026-10-30)**: every `emit_step` call passes `--sub-worker-run=$ASYNC_LANE_ID`, and lines about one running candidate add `--sub-worker-cli`/`--sub-worker-model` (the model only for opencode/kilo, which get it as `-m`). `task_telemetry.py` then ignores the launcher's inherited `PA_WORKER_*` env, so a run never re-stamps the served turn's worker row, and the app nests the lines under a `free stack` subheading. A new progress line goes through `emit_step`, never a bare `task_telemetry.py` call. Never edit `lane.sh`/`lane-v2.sh` while a run executes: bash reads the script as it runs, so check `readLiveAsyncWork` first. Gate: `test-model-concurrency.sh` case 9. **Run-level lines carry model context too (uniform lane lines WP-H, 2026-11-05)**: a lane line with NO current candidate (started/finished/Waiting/Stuck) gets the run's LAST candidate that held work (tracked from START), or — when no candidate ever won — the compact `--sub-worker-skipped=cli/model,...` summary (the writer caps the payload at the LAST 3, dedupes, refuses it alongside `--sub-worker-cli`); no candidate evidence at all stays run-only, never fabricated. Gate: cases 9 (last-candidate terminal) + 10 (all-skips terminal).
- **Unbound runs are RECORDED, never delivered to the inbox (uniform lane lines WP-I, 2026-11-05; silent bookkeeper since 2026-11-11)**: the async-escalation-router's unbound arm records a lane run with NO task binding ONCE per run in `${PA_HOME:-$HOME/.pa}/lane-adoption.jsonl` — append-only JSONL, `laneId` the FIRST key on every line, `taskId` EMPTY (`''`), LATEST line per laneId wins (a relaunched run records again via a newer line) — and makes NO operator delivery of any kind: the 2026-11-05..10 card into inbox `0_0` was operator-rejected machine-speak (born `done`, it also rejected the lane's own progress posts), and the System surface's Activity feed already lists every lane run, its Attention feed the failures. A `''` entry supersedes any stale card-era `vi-<12hex>` binding. The ENRICHMENT SITE still routes progress for an entry that carries a real turn id (LIVE 2026-11-05, wave recheck F1: both lanes' `emit_step` resolves `LANE_TASK_ID`, else `adopted_task_id()` reads the store — one `grep -F "\"laneId\":\"$ASYNC_LANE_ID\""` + `tail -n 1` + a `vi-<12hex>` sed extraction, one read per emit, fail-safe empty on ANY read error — no binding and no usable adoption ⇒ the line dropped as before, never a fabricated destination; the terminal OUTCOME still routes via the escalation arm's `originTask`, whose own-binding-wins guard (`async-escalation-router.ts:660`) is untouched). Gate: `test-model-concurrency.sh` case 11 (adopted lane.sh + lane-v2.sh lines carry the adopted id; latest-line-wins decoy; no store entry stays silent). pa-side gates: the `async-escalation-router` suite (record-once-silently, relaunch, legacy adopted-turn outcome routing).
- **Dead windows are split by error class (QD1, 2026-11-11, operator call)**: `verdict_write_dead` picks the bench advertised-reset-first, then by class — hard-quota texts with NO time in the message (`quota_exhausted_log()` in `model-verdicts.sh`: `free usage limit`, `usage limit reached`, `quota exceeded/reached`, `individual quota`, `resource_exhausted`, `insufficient credits/balance`) bench **4 h** (`VERDICT_QUOTA_DEFAULT=14400`, deliberately ABOVE the 7200 advertised-reset cap — the cap bounds provider-advertised resets, not class defaults); 'temporarily rate-limited upstream / retry shortly' matches none of them and keeps the 1800 s default. Three consecutive INCOMPLETE runs (no final verdict) demote the model 4 h (`nooutput_strike`, counter at `strikes-<key>`, `nooutput_clear` on any END; a demotion is NOT governor evidence). `lane-v2.sh` now sources `model-verdicts.sh` and honors ALL fresh dead verdicts cross-session — a lane.sh plain-probe failure (reset-null, 1800 s) now also benches the model for lane-v2 for 30 min: intended, know it when diagnosing cross-lane `SKIP ... shared verdict` lines. Gates: `test-model-verdicts.sh` cases 14c/25/26 + E2E, `test-model-concurrency.sh` 14/14.
- **Free-stack test gotchas (QD1, 2026-11-11)**: `model-verdicts.sh` sets `set -u` and the test scripts source it — a new test case must pre-declare every variable or the whole run dies on "unbound variable" (cost: case 26c's `$k26x` aborted a run). `test-model-concurrency.sh` must run from the repo root (its usage line) — case 5i's `pa hop -- git status` passthrough fails in a non-repo cwd, environmental.
- **Lane tokens carry the binding; one runner per queue (WP-5, 2026-11-08)**: `async_emit` stamps a `vi-` `LANE_TASK_ID` on the brief-less `started`/`done`/`escalated` tokens (`started:vi-…`; a `tt-` id stays off them, the strict note grammar would read it as a brief), so a bound lane never reads unbound at its first token. Both lanes also take a per-queue mkdir lock (`scratch/lane-queue-<cksum of the queue path>.lock/pid`, `LANE_QUEUE_LOCK_DIR` overrides; EXIT trap releases, dead-pid locks are moved aside): a second runner of the SAME queue appends `REFUSED` to its `lane.status`, writes no observation, exits 4. Gate: `test-lane-queue-lock.sh` (8 checks, ~5 min).
- **Manual-only runners + per-brief/env pick (`80341b3`, operator 2026-11-25; supersedes the same morning's "zclaude first")**: MANUAL_ONLY tokens come from ONE source — whichever chain source `load_chains` ran (floor `chains.sh`, gen-chains output, or an explicit `LANE_CHAINS`); `mpick_filter` drops them from the AUTOMATIC chain. A brief `Runner:` line (first 15 lines) > `LANE_PICK` env > automatic; a bare cli pick expands (`zclaude` pins glm-5.3-flash); an unknown runner escalates, never guesses. Gate: `test-lane-manual-pick.sh`.
- **POSIX/Mac lanes (P1-6 `ce2331e`)**: the lane runner is POSIX; the `cmd //c` hop forms are the Windows branch.
- **Lane diagnostics (2026-12-07)**: a lane run whose final verdict is not in the EXACT shape lane.sh parses is logged INCOMPLETE and the brief RE-RUN on the next candidate — a finished brief whose log ended `Status: PASS` was retried 90 min on a stalled model, then escalated as exhausted. Before concluding a brief failed, read its run log in `~/.pa-work/scratch/lane-logs/` for a PASS; write verdicts in the exact parsed shape. The runner survives its launching shell because the LAUNCHER detaches it (lane.sh:8): an empty `.out` with no child process seconds after launch is NOT a failure — check `$PA_HOME/lane-launches.json` (state healthy/done; with no PA_HOME the run logs default to `~/.pa-work` but the registry to `~/.pa`) and the run-tracked processes. A plain `nohup … &` started from an agent's shell tool may die with that shell — launch long runners detached (the harness's `run_in_background` on the Mac).

## § gen-chains — gen-chains.mjs (no-defaults wave, 2026-10-29)

- THE chain source for lane.sh/lane-v2.sh/doctor.sh: generation is primary, the
  frozen `chains.sh` is only the fail-open floor, and an EXPLICIT `LANE_CHAINS`
  env override wins over BOTH (test-model-verdicts.sh case 12 pins its E2E
  chain that way — never "simplify" the wiring back to a single `||` chain,
  that silently defeats the pin).
- Inputs are PA_HOME's model-catalog.json (strict: unreadable => non-zero, no
  stdout => floor), model-prefs.json + model-capabilities.json (tolerant), and
  model-profiles.json (tolerant; the measured layer, keys `cli|id` — demote a
  token at n >= 15 with successRate < 0.40 to the non-kg tail, promote an
  unranked token at n >= 15 with successRate >= 0.90 to just after the ranked
  block; ranked tokens never move up, kg stays last; absent/corrupt store
  fails open to the seed/catalog order). The
  pool is FREE ids only (`:free`/`-free`/`/free` suffix, team-lead decision B
  2026-10-29) — the literal "all live" spec text was refuted live: paid ids
  like `google-vertex/...@default` both cost regress free lanes AND fail the
  token charset guard, refusing every run. Upgrade the filter to explicit
  catalog free/paid metadata when the catalog grows it.
- Capabilities KEY SCHEME is mixed: opencode keys are `cli/model`
  (`opencode/opencode/deepseek-v4.1-flash-free`), kilo keys are the bare model
  (`kilo/poolside/laguna-s-2.1:free` — the vendor prefix is part of the
  catalog live id), zclaude keys are bare (`glm-5.3`). Lookups try
  `${cli}/${id}` then bare `id`. The runtime overlay file may legitimately be
  ABSENT (seed-only ranking).
- kg tokens (`kgzclaude`/`kgqclaude`) are LABELS (lane passes no `-m`): value =
  prefs-allowed `live[0]`, the free-suffix heuristic does NOT apply to them,
  and they are always appended LAST.

## § refresh_promo_models — refresh_promo_models.py — RETIRED (no-defaults wave, 2026-10-29)

- The `promo-catalog-refresh` maintenance job that ran this script weekly was
  REMOVED from `pa/src/lib/maintenance/registry.ts` (2026-10-29): chain
  generation is now `pa/scripts/free-stack/gen-chains.mjs` from the model
  catalog + prefs (the frozen `chains.sh` is only the fail-open floor).
  `refresh_promo_models.py` itself remains on disk as an orphaned sample but
  nothing invokes it — do not re-arm the job.
- Kept for history: the script's splice/dedupe/charset rules (normalized-token
  dedupe; `assert_safe_tokens` charset guard `[A-Za-z0-9._/:-]` before any
  splice — chains.sh is sourced/eval'd, so `$(`, backticks or quotes must never
  reach a token) LIVE ON in `gen-chains.mjs` + `pa/tests/gen-chains.test.ts`.
- chains.sh's comment blocks were aligned to this story (2026-12-04, comments
  only): the retired weekly-refresh prose and the `opencode models | grep -i
  free` re-probe instruction are gone; the header now points new candidates to
  gen-chains.mjs's derivation under the catalogue-SOT ruling. The
  `# Stale opencode:opencode/minimax-m3.1-flash-free …` sentence and the
  ESCALATE-semantics lines are part of the surviving record — do not delete or
  reflow them in later comment sweeps.
