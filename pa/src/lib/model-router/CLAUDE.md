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
- **The candidate pool is bench-aware (devin quota hotfix, 2026-11-12)**: `resolveHopModel`
  R1 drops candidates whose CLI carries an ACTIVE rate-limit bench (whole pool → the R2
  ineligible return) or whose own `modelTag(cli, id)` is benched; `loadModelResolutionDeps`
  wires it from `lib/availability-store.ts`'s `peekActiveBenches` — the availability STORE
  owns the bench snapshot wiring; model-resolution imports the owner directly (2026-11-14
  availability-unification; the old rate-limits re-export is compat only). Sync, fail-open —
  absent/corrupt state =
  empty sets = no filtering. The bench WRITER is `recordRateLimit` (ONE writer), which
  since 2026-11-12 records a second `<cli>::<model>` key beside the worker key from the
  dispatch's claimed cap tag. `::` keys must never be read by worker-name readers; the bot's
  expiry evictor sweeps them with everything else. Evidence:
  plans/2026-11-12-devin-quota-REPORT.md (archived in the old runtime tree)
  (the WP-S paid-refusal `benchExempt` — classify-but-never-bench — was the incident's root
  cause; retired).
- **The 06:35 devin hop (vi-e34c912f8038) did NOT die at the first-output deadline** — the
  report's line "died at the first-output deadline" is wrong on mechanism. WP-16 exempts
  plain-text workers by construction (`worker-exec.ts`: `firstOutputDeadlineMs = 0` unless
  `output_format === 'stream-json'` or agy-stream; the comment names devin), and no
  `first-output deadline exceeded` warn exists in `~/.pa/app.log.jsonl` for that window.
  Devin self-exited on the quota refusal on stderr (account-exhausted classified
  06:37:29.940Z); the ~126s wall time merely resembles the 120s default. Verify the kill
  mechanism against the app log, never against wall-clock resemblance. (refute pass 2026-11-12)
- **`applyManualSelect` is THE one resolver for the operator model pick (2026-11-13 wave) with
  EXACTLY two call sites**: `routeTurn` (router.ts — the CHAIN path, applied at the RETURN only;
  the shadow record stays the brain's counterfactual, `stickBreakReason:'manual-select'` stamps
  only when the pick differs from the incumbent, and the hop override touches ONLY the pinned
  levels) and `decideLaneDispatch` (dispatch-decision.ts — the PIN/FLOOR path; the pick overrides
  a surviving lane pin and reorders the rung-3 floor bag AFTER `pinLaunchedByHead`). A third call
  site is a defect, and the pick NEVER rides BrainCarry or the route-queue line.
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

## Reader rung gotchas (SPEC-B WP-B1, 2026-11-30)

- **`--restricted` is the fence layer.** The live negative control (no `--restricted`, with bypass) leaks the outside canary; `--tools Read,Grep,Glob` alone is not the fence. `--json-schema` adds the CLI's own `StructuredOutput` tool to the init tool list (answer object only; the live L4 filters it).
- **`readerArgs` is pinned and its hash keys the fence cache** (`<paHome>/quick-ask/reader-fence.json`, key = command + CLI version + argv hash), so any flag change re-probes; a cached failure is re-probed after 6 h; the version is re-read at most every 10 min.
- **The CLI exits 1 with the JSON on stdout for the rounds and budget caps** (`error_max_turns`, `error_max_budget_usd`); `createClaudeLabelerRunner` now returns that stdout on a failed exit and `readOnlyModelCall` maps it to `max-rounds` / `max-budget`.
- **Deny globs ride `--settings` and also hide files from Grep.** Option B never adds the repo or PA home as a root; `sanitizeReadRoots` drops `/`, home, PA home and their ancestors, and for a member keeps only her own `<key>.t-<id>` lane folders.
- Live gate: `PA_LIVE_READER=1 PA_LIVE_READER_CLAUDE_CONFIG_DIR=<dir> node scripts/run-tests.mjs quick-ask-reader-live` (about $0.02).
- Follow-up classify, widened criteria (2026-11-30, turn parts slice C): FollowupEvidence.widened (set by the vi engine only with the reading agent) swaps in followupCriteriaWidened()/FOLLOWUP_INSTRUCTIONS_WIDENED and drops the 0.75 ask gate; absent = the earlier request byte for byte (hash-pinned in followups-v2-core.test.ts). Live regression gate over the stored corrections set: tests/followup-classify-live.test.ts (PA_LIVE_CLASSIFY=1).
