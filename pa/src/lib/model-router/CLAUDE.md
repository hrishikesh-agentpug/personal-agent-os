# model-router — module brain

Scoped gotchas proven by the 2026-11-11 router cost+capability wave (RC1–RC4; evidence in
`plans/2026-11-11-router-cost-capability-briefs/`).

**Profile-research ingest evidence rule (operator directive 2026-11-28, vi-1113539c5971)**: `ingestResearchOutput` accepts any researched field backed by ONE dated https source, whatever the delta — the §2.9 two-source/two-site rule and `BIG_CHANGE_THRESHOLD` are gone. Shape validation, https+date validation and rejection counting for sourceless fields remain. The `merged` argument is retained for call-site compatibility but no gate consults it.

**Model-arrival autopilot (operator directive 2026-11-28, vi-1113539c5971)**: `model-arrival-autopilot` is the ONE machine writer of `~/.pa/model-capabilities.json` — it adds a family-prior baseline for live ids with no overlay/seed/researched entry and never touches an existing entry, so operator facts win. The same tick born-enables missing `model-prefs.json` toggles and self-heals retired `model_router.table` rows onto a live successor through the comment-preserving `yaml-splice` path (the value is rendered there; only that scalar plus one `# auto-healed <date>` comment line lands, verified by `firstCollateralOffset`). No LLM, no card, no question. The job runs whenever a `model_router` block exists. An unhealable row surfaces only as a job-detail alert line, never a prompt.

A routing row is healed only when exactly one level-matched next-generation candidate is live, or when none exists and the worker carries an EXPLICIT catalog default; an ambiguous row is reported in the job detail, never guessed, and a worker without an explicit default leaves the row to be reported (verification 2026-11-28, vi-8c1531333eda). The job's deps are all-or-nothing: a probe that injects the read seams but not `writeCapabilitiesFn`/`writePrefsFn`/`writeConfigRawFn` writes the LIVE `PA_HOME` — on 2026-11-28 14:55Z an independent verifier's in-memory probe replaced the 1,323-entry overlay with a one-entry fixture (restored from an orchestrator snapshot). Probe the compiled job only with `PA_HOME` pointing at a temp dir.

**Stored cost is not the published cost (verification 2026-11-28, vi-8c1531333eda)**: hop choices and the scoring tiebreak read a model's cost from the overlay entry, else the shipped profile — never from the live `model-catalog.json` — and `relativeCost` is read by no decision path. The autopilot writes a catalog cost only when it first provisions an id; a family-prior entry otherwise keeps its relative's price, and existing entries are never refreshed, while the overlay is keyed by id alone and cannot hold a per-worker price. That day 593 per-token overlay entries held two prices (569 at the shipped adaptive price, 24 at a false $0) and 654 priced ids were stored flat, so Devin's unpinned row served `gpt-6-2-astra-high`/`-max` (published $8/$40 per M) as free. Diff the overlay against the catalog before trusting any cost-based pick; the fix is tracked in the routing backlog and must land together with the OpenCode/Kilo list-order item (a plain read-through sends deep turns to whatever free model sorts cheapest on guessed strengths).

- **Scoped tests compile from `dist`** — run `npm run build` first or the scoped test run
  fails ENOENT (`PA_BUILD_LOCK=0 PA_NO_AUTOBUILD=1` skips the auto-build).
- **`SHIPPED_PROFILES.models` insertion order is load-bearing**: tests asserting
  `Object.entries` order or "first N ids" break on reordering; renames move entries in place.
- **`ProfileLookup.cost?: CostBasis` exists** (profiles.ts): mergeProfiles passes the shipped
  cost basis through so the scoring tiebreak can read it. Keep it additive — lookups without
  cost must stay byte-identical.
- **`deterministicJudge` (scoring.ts) is THE selection seam**: one typed judgment point
  (min-fit floor → weighted score → 0.02-band cost tiebreak → demotion partition). A TypeSafe
  Jev judgment replaces/augments it later without touching callers. Exclusions are data
  (profile strengths + cost), never model names or provider strings in code.
- **Two floors with deliberately different missing-value semantics** (documented divergence,
  see the wave's DIVERGENCE-NOTE): router `profileFit` reads missing strengths as neutral 0.5;
  gen-chains `roleFloorEligible` (FLOOR 0.35) scores missing combo members as 0 for
  unattended builder/verifier chains. Fully-unscored cards are eligible in both.
- **Devin pricing**: `devin models list --format json` is the live source (rates, cost tiers,
  token limits); free variants are exact 0/0/0 per-token. A paid variant whose cost_summary
  cannot be parsed carries NO rate fields — never invent a number. Most unparsed summaries are
  Sidekick composites whose prefix is a parseable base triple (future ingestion opportunity).
- **Kilo publishes costs via `kilo models --verbose`** (per-model JSON: cost input/output,
  cache read/write, context/output limits, capabilities; models.dev-backed). Opencode's CLI
  publishes a bare model list only.
- **The candidate pool is bench-aware (devin quota scope corrected 2026-12-08)**: `resolveHopModel`
  R1 drops candidates whose CLI carries an ACTIVE rate-limit bench (whole pool → the R2
  ineligible return), whose own `modelTag(cli, id)` is benched, or — for devin's shared
  `devin-__paid__` pool bench — whose catalog row is positively paid (an all-paid alias
  included); Free rows survive that pool bench. `loadModelResolutionDeps`
  wires it from `lib/availability-store.ts`'s `peekActiveBenches` — the availability STORE
  owns the bench snapshot wiring; model-resolution imports the owner directly (2026-11-14
  availability-unification; the old rate-limits re-export is compat only). Sync, fail-open —
  absent/corrupt state =
  empty sets = no filtering. The bench WRITER is `recordRateLimit` (ONE writer), which
  records the claimed `<cli>::<model>` key; a positive devin paid refusal ALSO records
  `devin::__paid__` INSTEAD of the worker key, while every free/default/unknown refusal
  keeps the worker key. `::` keys must never be read by worker-name readers; the bot's
  expiry evictor sweeps them with everything else. Evidence:
  plans/2026-11-12-devin-quota-REPORT.md (archived in the old runtime tree)
  (the WP-S paid-refusal `benchExempt` — classify-but-never-bench — stays retired: the
  paid-pool bench is what stops re-picking exhausted paid rows).
- **The 06:35 devin hop (vi-e34c912f8038) did NOT die at the first-output deadline** — the
  report's line "died at the first-output deadline" is wrong on mechanism. WP-16 exempts
  plain-text workers by construction (`worker-exec.ts`: `firstOutputDeadlineMs = 0` unless
  `output_format === 'stream-json'` or agy-stream; the comment names devin), and no
  `first-output deadline exceeded` warn exists in `~/.pa/app.log.jsonl` for that window.
  Devin self-exited on the quota refusal on stderr (account-exhausted classified
  06:37:29.940Z); the ~126s wall time merely resembles the 120s default. Verify the kill
  mechanism against the app log, never against wall-clock resemblance. (refute pass 2026-11-12)
- **`applyManualSelect` is THE one resolver for the operator model pick (2026-11-13 wave); call
  sites are enumerated, never open (superseded count, A4 2026-12-07)**: `routeTurn` (router.ts —
  the CHAIN path, applied at the RETURN only; the shadow record stays the brain's counterfactual,
  `stickBreakReason:'manual-select'` stamps only when the pick differs from the incumbent, and the
  hop override touches ONLY the pinned levels), `decideLaneDispatch` (dispatch-decision.ts — the
  PIN/FLOOR path; the pick overrides a surviving lane pin and reorders the rung-3 floor bag AFTER
  `pinLaunchedByHead`), and — decision A4 (2026-12-07) — `decideSkillDispatch` (skill-dispatch.ts:
  resolves ONCE when a raw pick exists, hands routeTurn the raw ENVELOPE, and re-orders the
  rung-3 skill floor bag with hops left `[]`; explicit `commandWorker`/hard-pin arms still
  outrank the pick, and the no-block arm does NOT apply it — a spec gap to close if the operator
  wants pick-as-pin there). The pick NEVER rides BrainCarry or the route-queue line.
  `decideLaneDispatch` resolves once per decision but passes TWO shapes deliberately: row 7 hands
  routeTurn the raw ENVELOPE while the decision carries the RESOLVED pick.
- **Suffix-resolution contract (Ruling 7)**: an (model, effort) pick on a SUFFIX_EFFORT_WORKERS
  worker (agy, devin) resolves `model` to the SUFFIXED id — `resolveManualSelect` returns the
  suffixed id with the effort word kept, `applyManualSelect`'s hop carries the suffixed id and NO
  effort field, and `operatorSelectEnv` compares actual ids against that resolved shape. A
  hand-built pick carrying the BASE model reads `overridden` by design.
- **Floor-live carrier shapes (Rulings 1-2, 2026-11-14)**: the rung-3 floor-live arm CARRIES
  `manualSelect` (the resolved pick) on its return so the executor can stamp the honor word —
  provenance silence on an honored pick is a lie by omission; row 4 is the other shape
  (executor rides `preferredWorker` + the honest stamp). Pins never gate the pick
  (it is the escape class, not a pin); a not-resolvable pick stamps no word at all — 'overridden'
  means resolved-but-drifted, and the resolver's fail-open silence is load-bearing.
- **The apply-site count is now FOUR across THREE functions (2026-12-06 prompt-model-steering
  wave, SPEC §3.1 edit 1; skill seam = decision A4, 2026-12-07)**: routeTurn (chain path), the
  rung-3/floor arm, AND a row-4
  re-apply AFTER `pinLaunchedByHead` in `decideLaneDispatch` — the G1 fix. A CARRIED row-4
  turn never reaches routeTurn, so the re-apply is the ONLY application there; on the ask
  path it is a no-op reorder of what routeTurn already applied. The fourth is the skill floor
  re-apply in `decideSkillDispatch`; its CALLER wiring is still OPEN — no `pa run` caller can
  supply `manualSelect` yet (vi's run_skill spawns `pa run` bare; run.ts reads no pick), so the
  input field is fail-open inert until a transport lands (returned WP2b item). No staging gate — it landed
  LIVE (the spec's §2.1 `prompt_steering` key was ruled out late; the retired builder's
  uncommitted config/classifier test edits blocked the shared build for a day — check
  `git status` on foreign files before trusting a build failure).
- **`firstManualSelect` is newest-PICK-wins, decided by the LEDGER created_at clock — never
  by list position (2026-12-06 §3.1 edit 2 + verifier fix F1, anomaly A repro (i))**: list
  order is provably NON-CANONICAL across producers — the steer-join path files task ids
  NEWEST-FIRST (`pwa-thread-steer.ts` `appendVoiceTaskIds` `newFirst:true`,
  `thread-store.ts` prepends) while conversation joins file oldest-first — so the original
  reverse-scan "newest" was INVERTED on steer folds (it governed by the OLDEST pick). The
  governing pick now comes from the optional `taskCreatedAt` clock input (ISO string or
  epoch ms; any real timestamp outranks an unclocked task; ties keep the later position).
  Fail-open with NO clock: the landed reverse position heuristic (correct for joins, wrong
  for steer folds) — a steer fold without a clock is the CALLER'S wiring gap (WP2 must
  supply `taskCreatedAt` from the ledger), never a pa-side guess. Single-pick and all-NULL
  folds are byte-identical under every rule; NULL-pick tasks never compete regardless of
  how new their clock says they are.
- **Alias picks come in TWO pool shapes (2026-12-06 §3.1 edit 3, anomaly A repro (ii))**:
  claude-shaped catalogs carry alias ids INSIDE `live` (in the candidate pool — verbatim
  fallback when translation fails); zclaude-shaped catalogs carry only concrete `[1m]` ids
  in `live`, so the bare alias word is OUTSIDE the pool and is accepted ONLY when it
  translates (aliasTargets first-target-in-candidates, else the unique live id the alias
  prefixes). An untranslatable out-of-pool alias is NOT resolvable. Live-catalog check
  before assuming alias membership: `~/.pa-work/model-catalog.json` on the operator host.
- **Fill-when-missing + `modelSource` (2026-12-06 §2.6)**: a BARE pick resolves the worker's
  own default (via `resolveHopModel`, always run now) into `resolved.model` and stamps
  `modelSource: 'prefs-row' | 'worker-default'` (the word rides ONLY bare picks);
  `applyManualSelect` fills a hop's model ONLY when it would carry none — an existing hop
  model is never re-pinned. `operatorSelectEnv` therefore treats a model with modelSource
  set as NOT pinned (no comparison) — comparing the filled default would stamp `overridden`
  on honored worker picks (the judgment call; flag if the panel disagrees). The prefs-key
  builder (`modelPrefKey`) currently lives in manual-select.ts because model-prefs.ts is
  outside the wave's ownership — its `isModelEnabled` builds the same `${cli}/${model}`
  inline; consolidate onto one exported builder when that file's owner lands it.
- **`'unavailable'` osel word (2026-12-06 §2.5)**: `operatorSelectEnv(pick, actual, picked?)`
  stamps it when the raw envelope existed but nothing resolved (ban/bench/prefs/
  catalog-less model) — previously an honest why-not was impossible. `ROUTING_MODEL_SOURCE_WORDS`
  + `modelSourceEnv` (PA_ROUTING_MODEL_SOURCE) are new single producers in
  routing-provenance.ts; the ledger column `router_model_source` (schema v31) is WP2's.
- **Resolved-but-unservable pick ⇒ the marker, not `overridden` (2026-12-07 item 1)**: both
  decision seams consult the cascade's own availability for a RESOLVED pick's worker
  (`decideLaneDispatch` via `pickAvailabilityFn`, default inverted `isWorkerCoolingDown`;
  `decideSkillDispatch` via the same health snapshot the rung-3 floor reads) plus the
  constraint-ban set, and set `manualSelectUnavailable: true` — the realizer then clears
  the stamp carrier so `operatorSelectEnv(_, actual, raw)` says `unavailable`, never the
  lying `overridden`. Dispatch behavior is untouched (the pick still heads the bag; the
  cascade skips it as before) and the marker rides every row that carries the carrier.
  Skill runs get the pick via `PA_MANUAL_SELECT` (raw envelope JSON; run.ts parses with
  THE one parser, stamps only on bag rows — command/hard-pin rows keep their silence),
  and the vi `run_skill` spawn supplies it, DELETING the key from the child env when no
  pick applies (stale-outer-pick rule).
- **The unavailable marker loses to a SERVED pick (follow-up, 2026-12-07)**: the marker is
  DECISION-time truth; a cooldown expiring before the cascade attempt serves the pick's
  worker legitimately. Both realizers' per-hop stamps (`lane-executor` getEnv, run.ts
  `routeStampFor`) clear the carrier ONLY on a hop that is NOT the pick's cli — the hop
  that IS the pick's worker prefers the honor comparison (actual == pick ⇒ `operator`),
  and the bare-pick model-source word rides that hop again.
- **Coverage: resolver-rejection ≠ marker (2026-12-07)**: a REAL bench/cooldown produces
  `unavailable` via the RESOLVER path (`resolveManualSelect` rejects — peekActiveBenches;
  A4-2 in skill-manual-select-e2e); a REAL constraint BAN is the only real-state producer
  of the MARKER path (the pick still resolves; A4-6 pins that end to end on a bare pick).
  Don't claim the marker is e2e-covered by a bench fixture — a bench never reaches it.


## glance.ts gotchas (GQ wave, 2026-11-16/17)

- **`asksNewQuestion` interrogative guard (vi-582f267d6d37)**: any text containing `?` with NO
  `STATUS_WORD_RE` vocabulary and not status-shaped dispatches BEFORE the judge. New test probes
  that need the judge/writer path must carry a status word ("still") or they silently take the
  guard and the test breaks or passes for the wrong reason (this bit 4 existing probes on landing).
- **Judge `criteria` strings are single-quoted TS** — an apostrophe ("work's") is a parse error,
  not a lint nit; escape `\'`. The build fails with confusing TS1005 cascade errors at that line.
- **`npm test -- <name>` filters by DIST basename** — there is no file named `chase*`; chase-twin
  coverage lives in glance-precheck.test.js (`isStatusChaseText`, MINOR-2, SD1–SD6). A filter that
  matches nothing prints "No test files matched" and is NOT a passing gate.
- **Scratch mirrors under `scratch/` break `repoRootWith` walks**: a walk-up from any path under
  `scratch/` finds `scratch/projects/voice-inbox` (a scratch copy) and reads the WRONG python twin.
  Compile red-proof mirrors with the test file's real location semantics in mind, or expect root
  finders (N12/N13-style tests) to fail as mirror noise.
- **An E2E asserting only the dispatch verdict can pass for the wrong reason**: with no writer
  available, the no-writer fall-through also dispatches, so a guard bypass is invisible. A mutation
  proof must run the pure `asksNewQuestion` assertions or assert `lastJudgeRaw === ''` to prove the
  test actually discriminates. (GQ verify, 2026-11-17.)

## glance.ts tenant-fence gotchas (WP-3, member-tenant leak fence, 2026-11-18)

- **The glance cwd derivation suffixes ONLY lane-shaped routing keys** (`isLaneRoutingKey` gate before `laneStoreKeyFor`): a key from the legacy `topic-` resource regex is a telegram-era operator-only surface, and suffixing it both derives a garbage `mytopic.t-<id>` dir AND runs the fail-closed role read against legacy role-less ledger schemas (the glance-precheck wp2 fixture has no `role` column — any letter-exact ungated implementation reds that suite). Lane keys (`<chat>_<thread>`) are the only member-reachable shape. Contrast: `voice-inbox-typed-route-action.ts`'s carry-ask workdir is deliberately UNGATED (its failure mode is a leak, not a garbage dir) — the two seams fail in different safe directions.
- **A member glance never follows the lane BRAIN.md `## Project pointers` (code deep-recheck 2026-11-23, GK6/GK7)**: the pointer's project dir yields the NEWEST claude session there — for an operator project that is the operator's own terminal transcript, whose tail would ride her glance answer. `isMemberLaneStoreKey(storeKey)` gates the pointer read; operator glances still follow it (byte pin).
- **Placement candidates are tenant-scoped at the typed-route ask (code deep-recheck 2026-11-23, BI-T1/VT1-3)**: `voiceInboxPlacementCandidates(cap, current, tenantId)` — unscoped, a member's routing ask carried the operator's conversations and any ask could pick a cross-tenant JOIN that route_task.py refuses. Area candidates (the operator's topic registry) are still offered to member tasks and the placement reason names the area in her work log — escalated as a product decision, not fixed.
- **A fixture ledger without a `tenants.role` column fail-closes EVERY tenant to member** (`tenantRoleCached` throws on the missing column) — when a glance test pins lane-brain-cwd behavior, its ledger schema must carry `role`, or the derivation (for lane-shaped keys) reads a suffixed dir that does not exist.

## Quick-ask rung-2 gotchas (rung-2-dead wave, 2026-12-04)

- **`GLANCE_WRITER_FAMILIES` is `['claude', 'zclaude']`** — both speak the tool-less
  claude-CLI dialect (`glanceWriterArgs`). It was `['claude']` until 2026-12-04; with the
  claude CLI operator-reserved (prefs-off), rung 2 (`resolveCheapestToolLessModel`) was dead
  machine-wide (36 `notes-refresh: no answer` rows, 0 ok, one day). Do not narrow it back to
  claude-only without a replacement candidate.
- **zclaude is skipped during the z.ai peak window** (weekday 06:00-10:00 UTC, `isPeakWindow`
  from `lib/peak-window.ts` — the single source) inside `resolveCheapestToolLessModel` only;
  `resolveGlanceWriter` has NO window guard by design (it inherits the conversation's sticky
  incumbent CLI, which the router already window-demotes). The window is pinned in tests via
  the `ToolLessResolveDeps.nowFn` seam — never the real clock, never absolute-date wall reads.
- The claude CLI stays prefs-gated in rung 2 like everywhere else — adding zclaude changed
  nothing about that. Pinned: `thread-notes-quick-ask.test.ts` QA1/QA2, `glance-writer.test.ts`
  W1/W15.
- **The peak skip is name-pinned to `zclaude` and uses the DEFAULT window** (verifier
  2026-12-04): a THIRD z.ai-backed claude-dialect family would NOT be skipped — derive the
  skip from `config.zai_workers` (as `router.ts` does) if one is ever added; and the guard
  ignores a `cost_tier.peak_window_utc` override (`resolvePeakWindowUtc`), which the router
  and cooldown-recovery-probe DO honor — keep them in sync if that knob is ever set.
  `READER_FAMILIES` stays claude-only (fence-scoped), so the SPEC-B reader rung stays dead
  while claude is prefs-off — known, not part of this wave.

## Reader rung gotchas (SPEC-B WP-B1, 2026-11-30)

- **`--restricted` is the fence layer.** The live negative control (no `--restricted`, with bypass) leaks the outside canary; `--tools Read,Grep,Glob` alone is not the fence. `--json-schema` adds the CLI's own `StructuredOutput` tool to the init tool list (answer object only; the live L4 filters it).
- **`readerArgs` is pinned and its hash keys the fence cache** (`<paHome>/quick-ask/reader-fence.json`, key = command + CLI version + argv hash), so any flag change re-probes; a cached failure is re-probed after 6 h; the version is re-read at most every 10 min.
- **The CLI exits 1 with the JSON on stdout for the rounds and budget caps** (`error_max_turns`, `error_max_budget_usd`); `createClaudeLabelerRunner` now returns that stdout on a failed exit and `readOnlyModelCall` maps it to `max-rounds` / `max-budget`.
- **Deny globs ride `--settings` and also hide files from Grep.** Option B never adds the repo or PA home as a root; `sanitizeReadRoots` drops `/`, home, PA home and their ancestors, and for a member keeps only her own `<key>.t-<id>` lane folders.
- Live gate: `PA_LIVE_READER=1 PA_LIVE_READER_CLAUDE_CONFIG_DIR=<dir> node scripts/run-tests.mjs quick-ask-reader-live` (about $0.02).
- Follow-up classify, widened criteria (2026-11-30, turn parts slice C): FollowupEvidence.widened (set by the vi engine only with the reading agent) swaps in followupCriteriaWidened()/FOLLOWUP_INSTRUCTIONS_WIDENED and drops the 0.75 ask gate; absent = the earlier request byte for byte (hash-pinned in followups-v2-core.test.ts). Live regression gate over the stored corrections set: tests/followup-classify-live.test.ts (PA_LIVE_CLASSIFY=1).
- **No `TYPESAFE_API_KEY` in secrets.env ⇒ nothing classifies** (the 2026-12-06 Mac ran unclassified for a week): every routed turn logs `classify-failed` and lands on the floor worker. Verify with `pa typesafe check` and `tier` present in `model-router-shadow.jsonl` lines; the per-machine bootstrap list is docs/INSTALL.md § New-machine bootstrap.
- **Answer turns ask afresh; the ask can read the running turn's progress (2026-12-09)**: `LaneDispatchInput.leadText` (the operator's answer + its question, put BEFORE the classification text) and `progressLog` (newest work-step lines from `voiceInboxProgressLog`, the ONE reader in `lib/voice-inbox-ledger.ts`; ≤8 lines / 1,500 chars) ride a FRESH ask only — a carry ignores both. `STEER_WAIT_PROGRESS_RULE` joins the steer_wait instructions ONLY when a non-empty log rides the ask, so the C1c literal stays exact; shadow lines carry the COUNT (`progressLines`), never the text. Pins: `midturn-progress-log.test.ts` + `answer-reroute.test.ts` (vi), `model-router-classifier` P1.
