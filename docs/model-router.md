# Model router (`pa/src/lib/model-router/`, 2026-09-18)

The only per-turn router (the `routing_policy` judge ladder is retired). A single TypeSafe classification (typed judgments from the TypeSafe API — see [CONFIGURATION.md](CONFIGURATION.md#typesafe-typed-routing)) decides which fleet worker serves a bot turn, replacing worker choice with a config-ranked policy table when enabled. Everything here is OFF by default: no `model_router` block in config.yaml means zero behavior and zero logging. Full knobs live in `config.example.yaml` (commented scaffold); plans: `plans/2026-09-18-model-router-SPEC.md`, `plans/2026-09-19-router-as-orchestrator-SPEC.md`.

## Config block and staging gates

`model_router:` in `~/.pa/config.yaml` is configuration data, not a switch:

1. **Block absent** — no router. The deterministic floor (plus lane pins) serves, exactly what the router does on an empty table. Nothing logs.
2. **Block present** — the router DECIDES on every surface and channel: scoring is live, the backup judge is on, the effort ratchet is on and pins never steer a router-decided turn. One JSONL line per routed turn goes to `~/.pa/model-router-shadow.jsonl` (override: `shadow_path`), recording both the router's pick and the baseline so disagreement data accrues.

Model/effort selection, placement, steer/wait, resume/fresh, dispatch and skill runs are all live whenever the block exists. Worker pins (topic defaults, `/agent`, worker pins) never steer a router-decided turn (§ Pin deprecation). Router-sourced values never write topic state.

## Taxonomy and the classifier — the one-ask contract

One TypeSafe call (`needs-classifier.ts`) asks every question in ONE request — never sequential asks. The two phase-1 questions stay byte-stable:

- **Capability tier**: `quick_lookup` → `standard` → `deep_reasoning` → `rich_toolchain`.
- **Effort score**: 1 (trivial) → 5 (hardest).

The orchestrator questions ride the same request; each is included only when its input is supplied:

- **`placement`** (`direct`/`current`/`other`/`new`/`split2`/`split3`) — asked when placement candidates are passed, even empty; `target`/`target2`/`target3` join only with a non-empty candidate list and validate only for splits. The `new`/`other` semantics carry the 2026-09-23 area doctrine: when several candidates fit, prefer the BROADEST standing area, and `new` is for a genuinely new standing AREA, never an incident, follow-up or one-off.
- **`steer_wait`** (`steer`/`wait`) — asked only when an in-flight run exists for the topic.
- **`chain`** — one Choice question over the distinct table workers; the DECISION payload is its per-worker `probabilities` map, never the chosen option.

Parsing uses the lenient variant (`parseTypeSafeAnswersLenient`, `lenient: true`) so one missing or invalid answer cannot void the whole response — the strict all-or-nothing parse stays the default for every other caller (judge, evals). Fail-open binds at the PARSE boundary: placement absent or invalid → `current`; `steer_wait` absent or invalid → `wait`; chain absent or invalid → rank order (no chain). Only a tier/score failure fails the classification; a model omitting a NEW question is the expected case, and every new question has an absent-path test.

Egress caps bound what leaves the process: `state_max_chars` (default 4000) for the classified text, `context_max_chars` (2000) for the prior-turn digest, `topic_max_chars` (300) for topic name/description, plus at most `section_chars` (2400) of candidates and 360 chars of in-flight view. The classifier never throws — any failure fails open to the default worker. Command turns are pinned turns for the router: the turn keeps its default worker and the router runs shadow-only (`pinPresent: true`), still classifying the command text so the would-have-chosen line accrues.

## Context sources

`context-reader.ts` builds the digest from one of two stores, READ-ONLY and fail-open:

- `telegram` — `~/.pa/conversation-history.jsonl`, filtered by `thread_id` only (chat_id isn't in archive turns; the topic-scoped single-user precedent makes thread_id sufficient). Streamed in fixed-size chunks, never loaded whole. The incumbent: the `worker` field on the newest ASSISTANT-role row with a non-empty non-sentinel value (`local`/`worker` skipped); user/system rows never count. `incumbentWorkerAt` rides along; stickiness drops an incumbent older than 24 h (`LANE_SESSION_TTL_MS`). Thread lanes take the primary incumbent from the thread store's `session.worker` (`readTopicServingIncumbent`); archive is the fallback.
- `voice-inbox` — the ledger sqlite (`tasks` rows by `conversation_id`, schema v15). Opened `readonly`, `fileMustExist`, closed in `finally`. Schema v15 records the serving worker (`worker_cli`/`worker_model`/`worker_effort`), and the reader surfaces the newest non-empty `worker_cli` as the voice-inbox `incumbentWorker`.
- `skill` — no store: no prior turns, empty digest, incumbent = the caller's `incumbentWorker` (frontmatter `worker:`).

Amendment note (phase-2 overlap): continuation-before-destination context is read by THIS reader only — the TypeSafe phase-2 spec consumes `TurnContext` and must not build a second reader.

## Policy table semantics

`table:` rows in config.yaml — **config order IS the rank**. "Cheapest" means earliest rank, never a price number. `resolveFromTable` (pure, deterministic) keeps rows satisfying the need (`max_tier` >= tier, `max_score` >= score) AND available. The first such row wins. **z.ai-peak-last**: rows for workers listed under `zai_workers:` move to the END of the candidate order while inside the `cost_tier.peak_window_utc` window (stable within their group), so shared-quota workers are only picked when nothing cheaper is available at peak.

Availability (default predicate): fleet member, not `manual_only`, not cooling down — rate-limits semantics; no entry = available, never guessed.

### Ordered-candidates mode (the probability chain)

`orderCandidateChain` (pure export) orders ALL need-satisfying rows by the ask's per-worker probabilities (descending), table rank as tiebreak, then z.ai-workers-last grouping inside the peak window. The chain is never pre-filtered to one row. `resolveFromTable` gains an optional `orderedRows` parameter: present, it scans that order and returns the first available row (no re-sorting); absent, rank-order behavior is byte-identical.

The router builds `chain` from the ordered rows filtered by the resolve-time availability snapshot and sets `chosen` from the first entry. A sticky keep REORDERS the chain to put the incumbent first — it never drops the rest. `runWithFailover` consumes the chain via `RunOptions.candidateOrder` (stable reorder; unnamed workers keep static order behind) and `ignoreWorkerPin` skips the `worker_pin` reorder; `preferredWorker` still wins when a caller passes one, per-attempt availability re-checks are untouched, and under `quota_aware_failover` the demoted-tail regrouping runs after the reorder. Fail-open keeps the static config order. `candidateOrder` reaches the failover seam, thread/app-lane dispatch and skill runs (§ Skill dispatch).

Conversation stickiness (default ON; `sticky: false` opts out) keeps the incumbent worker while a table row for it satisfies the need and it is available. Escapes are capability-UP only: the need exceeds the incumbent's envelope (`unsatisfiable`), the incumbent is unavailable (`unavailable`), or a non-z.ai row satisfies inside the peak window (`peak-zai-last`).

One non-capability escape exists: an operator model-select pick displacing a different incumbent stamps `manual-select` (§ Operator model select). A pick OF the incumbent keeps the sticky keep with tunables overridden. The earliest satisfying incumbent row re-picks the model, and effort still re-projects per turn. Shadow lines record `sticky` and `stickBreakReason` so sticks versus escapes stay countable. An incumbent older than 24 h (`LANE_SESSION_TTL_MS`) drops before the keep check; unparseable stamps are never TTL'd.

### Capability and roster

Capability and roster are split (2026-10-27). Capabilities (strengths, latency, quotaBurn, cost, aliases, asOf, ranking) live in `~/.pa/model-capabilities.json` (operator-authored overlay, read fresh) OVER the shipped seed `SHIPPED_PROFILES.models` (public framework default). The overlay is per-model REPLACE — an entry there IS that model's capability truth. Worker attribution derives from the catalog via `workersForModel` (`model-catalog.ts`); neither the overlay nor the seed carries a `workers` field. `workerDefaults` remains the default-model fail-open fallback.

Since 2026-11-28 (operator directive vi-8c1531333eda), the daily `cli-model-catalog` job derives every roster from live sources. zclaude reads the launcher's resolver cache (`~/.local/share/zclaude/models-resolved.json`); claude reads Claude Code's own model catalog (`~/.claude/cache/model-catalog/*-cc.json`) and uses its current selection as the default. Codex takes its default from `config.toml` and its effort levels from its models cache. OpenCode, Kilo, Codex, Devin and Agy supply their lineups through live list commands — Kilo with `--verbose`, so its own per-token prices arrive with the lineup — while the Kaggle-backed workers keep their declared values. The old `STATIC_CATALOGS` table is gone; live ids with no capabilities entry are flagged in `detail.uncapabilityed`.

## Model resolution seam (2026-10-29, no-defaults wave)

One seam resolves every hop's model: `resolveHopModel` (`model-resolution.ts`, pure) reads three stores fresh per dispatch — `~/.pa/model-catalog.json` (live lineups), the operator's Model Settings toggles (`model-prefs.json`) and the capabilities overlay over `SHIPPED_PROFILES`. Rules R0–R4, verbatim from the spec: no catalog entry takes the table row unchanged (the fail-open floor); a prefs-emptied pool makes the worker ineligible (`allDisabled`). The pick follows the effort score — catalog `default`, then fast, then strong with speed-only excluded — and never throws or returns a retired id.

No hardcoded model default exists anywhere. Tables and the frozen `chains.sh` are floors consulted only when the catalog cannot answer. Free-stack chains derive at lane start from the same two sources (`pa/scripts/free-stack/gen-chains.mjs`); its free-suffix pool heuristic stands in until the catalog grows `details.free` metadata (TODO in that script). Capabilities seed keys are MIXED-spelling — opencode ids are `cli/model`, kilo/zclaude ids are bare models — and the generator dual-lookups (`${cli}/${id}`, then bare `id`).

Explicit escapes still win outright: `pa run --worker`, `worker_pin: hard`, `no_fallback` with `worker:`, and a session `/model`. Config pins elsewhere are inert provenance. The z.ai peak window survives as a brain constraint rule (operator directive 2026-09-16, § Dispatch surface and constraint rules).

## Operator model select (2026-11-13; per-prompt, fold and unavailable extended 2026-12-06)

An operator pick of worker/model/effort is an EXPLICIT PIN on dispatch — below a ban (§ Dispatch surface and constraint rules), above the brain's decision, the lane pin and the floor. It arrives on one of three surfaces. The conversation default is raw JSON-TEXT in `conversation_meta.manual_select` (voice-inbox ledger schema v24; NULL = Auto). A per-prompt override rides the optional `model_select` field on `POST /api/v1/tasks` (JSON body or multipart part); it attaches to that send only and leaves the conversation default untouched.

The new-conversation dialog's selector writes the same meta field through the PUT endpoint's writer function — one writer — and snapshots onto the first task. A per-prompt pick outranks the conversation default.

The envelope is prefix-only: `model` requires `cli`, and `effort` requires `model` — an effort without a model is invalid everywhere. `cli` is a fleet worker name, `model` a catalog id under it, and `effort` a word in that worker's effort vocabulary (`effortVocabularyFor` — the ONE vocabulary rule the picker, the PUT endpoint and the resolver all read). No config key and no env var trigger honoring; an absent pick leaves every path byte-identical. An invalid payload pick degrades to no pick by construction (`parseManualSelect` fail-open).

`manual-select.ts` owns pick semantics. `parseManualSelect` is the one parser every consumer shares, and `applyManualSelect` runs at exactly THREE applications across TWO functions, one per arm: `routeTurn` (`router.ts`, the chain path), plus `decideLaneDispatch` (`dispatch-decision.ts`) once on the rung-3 floor arm and once on the carried live arm — both after `pinLaunchedByHead`, so nothing built earlier can displace the pick. A call site in a third function is a defect. Resolvability checks run in order — roster member, prefs-enabled, not cli-benched, catalog candidates, effort vocabulary — and any miss or fault is not-resolvable, never a throw: the router's choice serves and the ledger word reads `unavailable`. A `manual_only` worker IS resolvable — an explicit pick is what releases it — and the Models page offers it as selectable (run-when-picked); retired and prefs-disabled rows stay unpickable.

Model resolution under a pick treats `model-prefs.json`'s `model` map as a BLOCK-LIST for every worker: an explicit `false` row (or all of an alias's targets false) never serves, fail-closed; absent rows serve, fail-open. An alias pick translates to the LIVE catalog id it aliases, so the serving hop and the honored comparison speak the same id. A bare pick (worker only) fills the worker's OWN default — catalog `default` when in the pool, else the first live candidate; a catalog-less worker keeps no model and the executor's config floor supplies it. The fill is fill-when-missing only: a default-filled model never re-pins a hop the brain already resolved, while an explicit model pick always overrides. The bare pick's model source rides `PA_ROUTING_MODEL_SOURCE` — `prefs-row` when an explicit non-false prefs row exists for the resolved id, else `worker-default`; a named model pick is its own source and stamps nothing.

- **Chain path (`routeTurn`)**: the pick reorders the RETURNED chain — picked worker at the head, added if absent — and overrides that worker's hop with only the pinned levels; the brain's unpinned tunables stay. The shadow record's `chain`/`chosen` keep the brain's order, so shadow stays the counterfactual. A pick displacing a different sticky incumbent stamps `stickBreakReason: 'manual-select'`; a pick OF the incumbent keeps the sticky keep with tunables overridden.
- **Pin/floor path (`decideLaneDispatch`)**: the pick overrides a surviving lane pin. On the rung-3 floor-live arm it reorders the floor bag AFTER `pinLaunchedByHead`; the carried live arm re-applies the same way — the pick is read from `tasks.manual_select` at dispatch time, so a carried turn honors it even though `routeTurn` never runs on a carry (the BrainCarry shape is untouched). Both arms carry the resolved pick for the honor stamp. On a dark or empty floor the pick decides outright (`rule`, not `floor`); `preferredWorker` rides it. On voice-inbox lanes every configured operator pick passes `noFallback`, including one marked unavailable because its worker is cooling: failure surfaces instead of silently using another assistant. The raw governing pick supplies the cli even when resolution produced no `decision.manualSelect`.
- **The honored rule** is all-or-nothing per hop. `operatorSelectEnv` (`routing-provenance.ts`, called PER HOP by the lane executor) stamps `PA_ROUTING_OPERATOR_SELECT = operator` only when EVERY OPERATOR-NAMED level matched the RESOLVED pick, else `overridden`. A default-filled model is not a pin, so a bare worker pick cannot read `overridden` on model drift. On a model-suffix worker (agy, devin) an effort pick resolves to the SUFFIXED model id — the hop carries the suffixed id and no effort field, and the comparison reads the id's suffix. `overridden` means resolved-but-drifted; `unavailable` means a parseable pick existed on the governing task but did not resolve (ban, bench, prefs-disabled, catalog-less model) — the honest why-not, stamped instead of silence.

The write path starts at voice-inbox's `PUT /api/v1/conversations/:id/model-select` — the ONLY writer of the meta field, validating against the same roster/catalog/prefs reads the Settings→Models page uses (contract: voice-inbox `CONTRACTS.md`). Every new turn snapshots the governing pick RAW into `tasks.manual_select` at create — `createTask` (its `model_select` payload field, when valid, overrides the meta snapshot) and `create_conversation_task.py`; skill deliverable cards do not snapshot. A folded lane dispatch follows the pick of the task with the NEWEST ledger `created_at`; ties and unclocked tasks keep the last-in-list fallback, and NULL/absent picks never compete. `task_telemetry.py` writes `router_operator_select` and `router_model_source` (ledger schema v31) beside the other `router_*` columns in the same progress UPDATE, and the share view drops all of them. The PUT body must carry the key `manual_select` (an envelope, or `null` for Auto); a body with any other key is not rejected — it takes the Auto branch and answers `ok: true` with `manual_select: null`, so a malformed pick looks exactly like a cleared one.

## Effort projection

`effort_projection:` maps the router's effort score onto each worker's EXISTING effort tunable (`effort-projection.ts`). Defaults: codex `{1:minimal,2:low,3:medium,4:medium,5:high}`; zclaude/claude/kgzclaude/kgqclaude low→max; agy/devin encode effort in the model id (`tunable: model-suffix`); agyc has no projection entry (a missing mapping yields `nearest`). Outcomes are explicit — a knobless worker under a high need yields `recategorize` (never a silent downgrade); a missing mapping yields `nearest` with detail.

## Effort stickiness

`effort-ratchet.ts` (SPEC `plans/2026-09-22-effort-stickiness-SPEC.md`) ratchets the needs score per thread before projection. The motive is the same as worker stickiness: every effort change re-renders `output_config.effort` into the prompt and busts the Anthropic prompt cache.

The fold (`resolveEffortMove`, pure): `h` = the newest prior turn's applied score (`effortScore ?? score`; pre-feature lines carry only `score` and read as their raw need). No history → `fresh` at need. `need > h` → `up` at need: high effort is a capability superset, so going up is never wrong.

`need < h` needs sustained evidence: at least `k` prior records AND each of the newest `k` prior raw `score`s below `h` — then `down`, straight to `need`. One-level stepping was rejected: each intermediate effort value is a different rendered config, a cache bust per step. Everything else (`need === h`, a score-less record inside the newest `k`, short history) → `held` at `h`. A landed `down` re-anchors — the recorded `effortScore` is the lowered level, so the ratchet never drifts back up.

Knob (`effort_ratchet:` under `model_router:`): `down_after_consecutive_lows` (default 2, clamped 1..10 — at most `k`+1 low turns pay the high-effort cost before the drop). No env var.

History comes from the shadow log: `readEffortHistory` tail-reads the last 256 KiB newest-first, filters to `{topicKey, store}`, skips unparseable/score-less lines, never throws — any failure → `[]` → `fresh`. Short tails accepted as-is; tests inject `input.readEffortHistory` (same seam as `readContext`).

The ratchet is independent of worker stickiness: it touches ONLY `projectEffort`'s input — `satisfies()`/`resolveFromTable` keep the raw `needs.score`, so a held-high score never shrinks the incumbent's envelope. Because it ratchets the worker-agnostic SCORE, a held level survives worker switches and re-projects onto the new worker's map (`tunable: none` keeps `recategorize`).

Shadow additions: `effortScore` = the score actually projected; `effortMove` = `fresh` | `up` | `held` | `down`. Routed records carry both. So does the nothing-available fail-open line — the only fail-open class carrying a score, and without the ratcheted value the `?? score` fallback would re-anchor the held level with zero hysteresis.

## Placement engine

Candidates come from `voiceInboxPlacementCandidates(cap)` — a read-only, fail-open ledger accessor mirroring the conversation-state contract. One query takes the newest task row per `conversation_id`, folds titles from `conversation_meta`, orders by that row's `updated_at`, and caps at `candidate_cap` (default 25), dropping oldest-updated first. The CURRENT conversation's own candidate is never dropped — the reader owns that exemption and swaps it into the kept set. The cap truncation sets `truncated` in the shadow line beside the candidate count; goals (≤ `goal_chars`, 80) exist only in the prompt section, bounded by `section_chars` (2400, tail-first drop). Every ledger conversation is operator-started by construction, so no manual/auto flag exists and the reader structurally cannot return orchestrator or infra threads.

`applyRouterPlacement` (`router-placement.ts`, pure) turns the answer into one of four kinds. `in-place` covers direct/current; `move` targets a candidate's routed-to topic (`other`; an invalid target fails open in-place). `create` takes a name minted by a one-shot LLM naming call (`generateTopicNameWithLLM`, bot-side) validated against route_task.py's noun-phrase rule, with the DETERMINISTIC derivation from the turn text (first ≤6 meaningful words, ≤40 chars) as the fail-open floor when the call abstains or fails validation; `split` is a validated 2–3-part decomposition (deduped; below two valid parts it degrades to the single part). Wiring lives in main.ts and runs only on real operator turns; a placed turn carries `__synthetic: 'placement'` and is never re-placed. The origin's reply IS the announce — one ref-ID'd `→ moved to <name>` line per part, no worker dispatched in the origin.

One ask covers one LOGICAL turn: the destination reuses the carried needs/chain and resolves its worker deterministically against the DESTINATION's incumbent (vi `worker_cli`; telegram: thread-store `session.worker`, archive rows fallback) — no second TypeSafe ask. Escapes stay capability-UP only. Shadow markers distinguish the fail-opens: `+invalid-target` (placement answered, target unusable) versus `+absent-placement` (the lenient parse found no usable placement answer).

A cross-channel target is INVALID: `resolveMovePart` compares `resolveConversationChannel(candidate.routedTo)` with the origin's and drops a differing one, so a `move` across the two channels (Telegram and the PWA web app) never happens — a single `other` answer degrades to `in-place`, and a `split` drops that part (the existing dedupe and degrade-below-two rules then apply). A cross-channel target stays invalid until cross-channel joins are built.

## Steer/wait

When an in-flight run exists (human, thread, and voice lanes; ≤3 entries, ids and status words only), the ask carries `steer_wait`. `wait` is today's behavior — the turn queues; the decision is only recorded. `steer` turns the current text into the correction for the running worker: kill (PID-captured), drain queued entries, fold, re-dispatch. The `/steer` mechanics live ONCE in `steer-exec.ts` `executeSteer` — the command handler and the router-steer path call the SAME function. One owner per turn: a router steer makes the same turn's PA_META `steer_thread` for that target drop with the frozen footer `_(steer already applied by routing)_` (per-turn in-process guard map).

PWA reach (2026-10-19): a `steer_mode: 'auto'` route-queue line means the client did not pick. The queue drain resolves such an entry ONCE through `resolveSteerAuto` (`steer-resolve.ts`), inside the queue-file lock: it builds the facts view for the target conversation, asks, records one shadow line (`reason: 'pwa-steer-auto'`), then applies the answer. A failed or absent ask settles `queue` too; the entry is never re-asked. Config gate: the `model_router` block ABSENT turns the ask fully OFF (no ask, no shadow); a FAILED ask returns `undefined`, never `'queue'` — the drain's floor arm settles the entry queue with `steer_by` ABSENT, so `'router'` provenance is never forged. An explicit `queue`/`interrupt` pick from a current-shell client bypasses the ask entirely and stamps `steer_by: 'operator'`.

## Resume/fresh

A continuation turn whose conversation holds a captured CLI session gets two more questions on the same ask: `resume_mode` (`resume` = continue that session; `fresh` = start a new one because the captured one looks unhealthy) and `resume_health` (a 1–5 label that never escalates on its own). Impossibility is never asked — the caller omits the ask when no capture exists or the captured CLI cannot resume under the chain head. A worker or auth failure is NOT unhealth; the one unhealthy signal is a task that already finished without the session knowing.

The brain's answer is applied through the run's argv: `fresh` spawns a new session, `resume` wakes the incumbent; `disagreement: true` flags picks that differ from the deterministic wake table. The applied word is stamped `PA_ROUTING_RESUME` (`router_resume` column): `router-resume`, `router-fresh`, `floor-resume`, `floor-fresh` or `premise-failed` (unhonored `resume`). Topic thread dispatches stamp the same table (`floor-resume`/`premise-failed`/`floor-fresh`) so the card's Continuity row stays consistent.

## Pin deprecation

With the block present, pins never steer a router-decided turn. This holds only for TURN DISPATCH — command handlers still parse, reply and write state. `/agent`'s value stops steering dispatch (standing notice), `/model`+`/effort` session tunables are not applied on routed turns, `topic_defaults` go unread (floor = first configured worker), and the cascade sets `ignoreWorkerPin`. A pin persists as the incumbent via the serving stamp of the turn it steered, and stickiness keeps it while needs fit. No judge ladder runs since phase E: block-absent and command turns keep their default worker, pins included.

## Dispatch surface and constraint rules (`cost_tier.rules`)

Both the Telegram thread executor and the PWA lane executor ask the brain; the router's `candidateOrder` replaces the static order and each hop's `model`/`effort` ride `RunOptions.getExtraArgs`. Stamping is unconditional.

`hops` is a parallel array, one entry per DISTINCT chain worker in chain order, so `candidateOrder[N]` and `hops[N]` name the same worker. It is separate from the shadow record's `chain` on purpose — that field's shape is pinned and stays byte-identical. `buildHopExtraArgs` is the inverse and returns `undefined` for a hop-less call, so a dispatch the router never touched keeps a byte-identical command line.

Constraint rules (`cost_tier.rules`) are deterministic, model-free and NOT surface-gated: they apply at the dispatch seam from deploy, on every channel, skills included. Each rule names `workers`, a UTC `window` and an `action` of `demote` (try the worker last while the window is open) or `ban` (never dispatch to it). Windows are half-open — `days` 0–6 with 0 = Sunday, `start_hour` 0–23 inclusive, `end_hour` 1–24 exclusive — so `{days:[0..6], start_hour:0, end_hour:24}` is always active. One seam (`constraint-rules.ts`) resolves them for all four call sites: `workers.ts`'s `runWithFailover`, `pa run`'s preferred-worker arm, the bot's `dispatch.ts` attempts and the model router's `router.ts` chain filter — PWA lanes inherit bans via `runWithFailover`.

A ban outranks every other rule and outranks an explicit pin: a named worker that a ban covers is skipped even when `worker_pin` or a lane's `topic_defaults` worker points at it, and `pa run` reports that it fell back instead of running the skill. Two overlapping rules never weaken each other, because a worker named by a ban is banned whatever order the rules appear in. A demote only reorders — a pin applied after the partition still goes first.

The legacy rule: with no `cost_tier.rules` key at all, a `model_router` block demotes its `zai_workers` inside `cost_tier.peak_window_utc`. From phase A the failover seam applies it too, so skill runs, catchup and every bot cascade also try those workers last inside the window, even when the router did not order the run. `rules: []` switches every rule off, legacy included.

PWA lanes ask the router once per dispatch from phase A, and a lane's `topic_defaults` worker is a deprecated pin: it reaches the brain as `lanePin` and never steers dispatch. Phase B merges the two channels so the ask happens once per conversation instead of once per dispatch.

## Skill dispatch

Skill runs ask the same brain as chat turns. Every LLM-worker `pa run` calls `decideSkillDispatch` (`skill-dispatch.ts`) once, whether it was typed, spawned by the bot or the app, triggered by another skill or fired by catchup. The call sits after the `cmd:` branch and after the `exclusive_resource` lock, so a script-only skill never asks and a lock-busy skip costs nothing. The classified text is a bounded digest from `resolveSkillClassificationText`: the skill name, its description, the first 1,500 characters of its body and the run's arguments, secret-redacted before the ask. Shadow lines carry `store: skill` and `topicKey: skill:<name>`, and the effort ratchet keys on the same pair.

The frontmatter `worker:` is an incumbent hint, passed as `RouteTurnInput.incumbentWorker`. Stickiness keeps it while it fits the classified need, is available and is not demoted; its model is then the first table row for that worker that fits. A `manual_only` worker is never available to the router, so a skill that needs one must hard-pin it.

The frontmatter worker still decides outright in three cases, stamped `rule` (or `floor` when the skill names no worker). They are a hard pin (`worker_pin: hard`, or `no_fallback: true` with `worker:`), a router that cannot decide, and an empty floor. A router cannot decide when its block is absent. `pa run --worker <name>` is an operator command: no ask, stamped `command`.

The router's chain and per-hop model/effort run, stamped `router`. When the classifier fails open, `floorChain` in table rank (healthy, not `manual_only`) becomes the order, stamped `floor`, with no model override. There is no decision cache: each LLM skill dispatch asks once, bounded by `TYPESAFE_TIMEOUT_MS`.

## Unified routing brain (phase B)

`routeWorkItem` (`lib/model-router/brain.ts`) is the one ask a work item gets on either channel; a turn that already carries a decision is never asked again.

It asks the union placement question — `current`, `join`, `place`, `split2`, `split3`, `new_area` — over conversations and areas together, so one question replaces the per-channel candidate sets. `placement.area_section_chars` (default 3000) caps the areas section, dropping areas tail-first. A `new_area` answer never mints a name: the turn files under the bucket and emits an `area_proposed` event for nightly consolidation to act on.

The answer rides route-queue lines in the `decision` key (contract v6, immediately before `fallback_from`). `confidence_floor` (default 0.9) only labels the result `low` for `PA_ROUTING_CONFIDENCE`; below it nothing escalates. With a `model_router` block present the brain places every voice-inbox turn at intake; without one the deterministic floor places it.

### Rung-3 floor picker (`model-router/floor.ts`)

`floorChain`/`pickFloorWorker` are the ONE rung-3 rule. They walk the policy table in config order and keep a row only when its worker is a `config.workers` member, is not `manual_only`, is not banned, and has a health entry that is neither cooling down nor carrying consecutive failures — a MISSING health entry is unknown, so it is ineligible. That health map comes from pa's ONE availability snapshot (`availabilityHealthSnapshot` in `lib/worker-availability.ts`, the behavior-identical successor of rate-limits' `getWorkerHealthSnapshot`) — every caller reads it once and passes the map in. Dedupe keeps the first surviving row (and its `model`), demoted workers are stable-partitioned to the tail rather than dropped, and an empty surviving set yields `[]`/`undefined`. The module is pure and takes no I/O, so every caller — the skill-dispatch fail-open and the routing-failure fallback lane (R4) — reads health once and passes the map in instead of re-deriving the rule.

### Selection judgment seam (deterministic today, Jev planned)

`deterministicJudge` (scoring.ts) is the single judgment point that turns the
candidate set into an ordered chain: min-fit floor, weighted score, cost
tiebreak (0.02 band, per-token only, never a dollar optimizer), demotion
partition. It is a seam by design: a TypeSafe Jev judgment — typed candidates
in, ranked judgment out, the same pattern the operator's jev-browser-wingman
uses for element selection — can replace or augment the implementation without
touching callers. Deterministic code keeps the provable parts: catalog/profile
data assembly, price arithmetic, availability resolution, measured stats. No
hardcoded model names, blacklists, or guards — floors and tiebreaks read
profile data only.

## Availability cache (`availability.ts`)

`getCachedAvailability` wraps the router's two expensive reads (config parse + cooldown snapshot; one read serves all workers per refresh) behind a TTL cache. `availability_ttl_ms` (default 5000) tunes it, `PA_MODEL_ROUTER_AVAILABILITY_TTL_MS` overrides, and `0` disables. Since the availability-unification wave (2026-11-14) the cache's evaluate consults pa's ONE availability verdict — `lib/worker-availability.ts` — instead of re-reading rate-limit state; fault semantics are unchanged: unknown or store-unreadable reads unavailable, never guessed-available (the cache's fail-closed posture, pinned separately from the model-pool filter's fail-open). The cache feeds ONLY the router's resolve path; the failover ladder's per-attempt eligibility and worker checks stay uncached — they are the stale-probability guard.

One documented divergence at this seam (2026-11-14): the module's `manual_only` exemption checks strict `=== true`, while the legacy per-attempt gate kept its truthy form — a malformed `manual_only: yes` is chain-eligible here but gate-skipped per attempt. Typed boolean configs and every example use `true`; the divergence wastes chain slots at most. Aligning the two forms is a compat decision deliberately left open.

A second documented residual (2026-11-14): the cache's cooldown input rides the LEGACY read (`getCooldownStatus`), which swallows a corrupt `rate-limit-state.json` to an empty state. Production therefore reads corrupt state FAIL-OPEN — every worker looks available — while the module's own strict read fails CLOSED. The fail-closed posture above is pinned only for the store-unreadable fault of the module call, not for the legacy cache input. Closing that gap is a compat decision left to a later wave, never a silent fix.

## Metadata and cost provenance

Model metadata lives in the profile store (shipped, researched and measured layers) and feeds the scoring stage; see docs/routing-policy.md. The measured layer also folds free-stack lane runs (opencode/kilo hop outcomes) into the same cells, so less-tried models accumulate real success statistics into routing. `~/.pa/model-catalog.json` is the single roster authority: shipped cards are metadata gated at `mergeProfiles` — a retired card contributes no scoring signal, never feeds the per-worker default; missing/corrupt catalog is fail-open. Defaults resolve catalog `default` → first live → shipped fallback.

`metadata.ts` still carries hand-curated per-model facts (cost basis, strengths, latency, quota burn) used to VALIDATE and WARN, and — among near-equal scored candidates — to break ties, never as a dollar optimizer: table rank stays primary outside the 0.02 score band. Workers on subscription or quota allowances bill flat, so their rows carry no per-token cost and are never reordered by cost. Proactive quota reads exist for z.ai, Claude, Codex (its own stream and an official app-server method) and Antigravity (verified 2026-09-30), and Devin via a command you supply (`devin-usage`); Kaggle is estimate-only.

Since 2026-11-28 (operator directive vi-8c1531333eda), the catalog records what each live source actually publishes, with an off-peak factor of 0.5 and a peak UTC window on plan rows. z.ai publishes plan credit multipliers; Kilo publishes per-token prices in its own `--verbose` list; the models.dev registry OpenCode itself uses prices OpenCode and Kilo non-gateway ids; Devin publishes per-token rates. Claude, Codex, Antigravity and Kaggle publish no per-model price — Claude's own usage notice and effort multipliers are recorded instead — and a zero price counts only when the source marks the model free. Coding-plan providers carry plan credits, and one relative-cost rule spans every class: a model's input + 2 × output blend over its worker's default blend, compared only within that cost class; the arrival autopilot provisions each newly-live id with its cost facts. The router's decision seams read cost from the profile store, and this wave changed no routing behaviour.

Devin publishes per-model per-token rates, cost tiers and token limits via `devin models list --format json` (ingested into `~/.pa/model-catalog.json` details and the shipped profiles, 2026-11-11); free SWE-2 variants are $0 per token; `min_fit` (default 0.35) drops below-floor candidates per tier; the 0.02-band cost tiebreak applies only among per-token rows.

## Shadow log and telemetry

- `~/.pa/model-router-shadow.jsonl` — one line per routed turn: `{at, topicKey, store, textSource, tier?, score?, confidence?, chosen?, baseline, pinPresent, disagreement, sticky?, stickBreakReason?, effortScore?, effortMove?, reason}` plus the orchestrator fields: `chain?` (ordered, availability-filtered `{worker, p}` entries), `placement?` (`{choice, targets, candidates, truncated}`), `steerWait?` (`{inflight, decision}`). `resume?` (the § Resume/fresh answer with its `facts` block, `baseline` and `disagreement`) appears only when the ask ran and was answered. Lines cap at 1500 chars (reason truncated to 200); NO turn text — topic key, worker names, ids, status words only.

### Surfaces

Every surface is live. The failover ladder consumes `candidateOrder`, and a router steer may correct an in-flight run. Placement replaces the orchestrator-persona branch on routed turns.

Threads and app lanes follow the chain and per-hop model/effort (§ Dispatch surface and constraint rules), and skill runs follow it too (§ Skill dispatch). The resume/fresh answer rides the argv (§ Resume/fresh). Shadow records accrue for every turn, so audits read counts, not anecdotes.
- `~/.pa/model-router-telemetry.jsonl` — per-successful-dispatch usage line (`{at, worker, model?, durationMs, inputTokens?, outputTokens?}`) appended by the worker-exec hook when the block is present; best-effort, never alters the exit path, no turn text.

## Routing metadata provenance (2026-09-20)

Per-turn routing metadata rides the WS3 provenance channel (env → `RunOptions.getEnv` → `task_telemetry.py` → ledger), never a second channel. Thirteen `PA_ROUTING_*` keys — present with a closed-vocabulary value, or absent (never empty-string, never another value):

| Env key | Values |
|---|---|
| `PA_ROUTING_DECISION` | `router` \| `rung2` \| `floor` \| `rule` \| `command` \| `origin`; rung2 = the backup judge decided; floor = the rung-3 floor served |
| `PA_ROUTING_PLACEMENT` | `continued-here` \| `diverted` \| `new-conversation` \| `split` |
| `PA_ROUTING_TARGET` | a ledger conversation id (`vi-<12 hex>`), or absent |
| `PA_ROUTING_STEER` | `steer` \| `wait` |
| `PA_ROUTING_STEER_BY` | `router` \| `operator` — only alongside `PA_ROUTING_STEER` |
| `PA_ROUTING_EFFORT_PROJ` | `applied` \| `nearest` \| `recategorize` |
| `PA_ROUTING_FAILOVERS` | decimal integer ≥ 1, per-dispatch (cascade-owned; absent on the first hop) |
| `PA_ROUTING_HOP_FROM` | the previous started hop's worker name; absent on hop 1 |
| `PA_ROUTING_HOP_REASON` | `limit` \| `signin` \| `credit` \| `busy`; absent when the previous hop's failure is unknown |
| `PA_ROUTING_RESUME` | `router-resume` \| `router-fresh` \| `floor-resume` \| `floor-fresh` \| `premise-failed` — how the resume/fresh decision was made (§ Resume/fresh) |
| `PA_ROUTING_CONFIDENCE` | `high` \| `low` — the placement ask's confidence label; present only when a placement question was asked (schema v20 column `router_confidence`) |
| `PA_ROUTING_TIER` | `quick_lookup` \| `standard` \| `deep_reasoning` \| `rich_toolchain` — the classified need tier, independent of which worker won dispatch |
| `PA_ROUTING_OPERATOR_SELECT` | `operator` \| `overridden` \| `unavailable` — whether the serving hop honored the operator's model pick (§ Operator model select); `unavailable` = a parseable pick existed on the governing task but did not resolve; absent when no pick exists |
| `PA_ROUTING_MODEL_SOURCE` | `prefs-row` \| `worker-default` — where a bare (worker-only) pick's filled model came from (§ Operator model select); rides only a bare pick |

`ladder` was the pre-phase-A word and appears only on rows written before 2026-09-29. Nothing produces it now: the vocabulary's six words are `router`, `rung2`, `floor`, `rule`, `command` and `origin`, and the no-brain case stamps `floor`. Read `ladder` as legacy, never write it back.

The eleven turn-level keys come from ONE pure producer, `pa/src/lib/routing-provenance.ts`. That module also owns `deriveRoutingDecision`, the only place a decision word is chosen, so the Telegram and PWA realizers get one word for one routing outcome. The cascade composes the keys into `getEnv` at every attempt site and gets `PA_ROUTING_FAILOVERS`/`_HOP_FROM`/`_HOP_REASON` per hop from `createFailoverHopTracker` (all three lanes), so the serving hop records the cascade facts. Four lanes stamp: human (`main.ts` → `dispatchMessage`), orchestrator-session (`dispatchOrchestratorTurn`), threads — the spawn persists the turn-level env on `ThreadRecord.routing` (additive; persisted, not closed over — a queued thread may start minutes later) and the executor's `getEnv` spreads it — and PWA app lanes, whose decision comes from `decideLaneDispatch` and whose word is `router` under a live dispatch surface, `rule` for a lane pin and `floor` otherwise. The task-executor lane (`t-*`) is out of scope — no ledger row to record into.

The ledger side is the twelve `router_*` columns (schema v16, v20, v21, v22, v24 and v31, additive, NULLable; NULL = absent). Types: `router_decision/_placement/_target/_steer/_steer_by/_effort_proj/_resume/_confidence/_decline/_operator_select/_model_source` TEXT + `router_failovers` INTEGER. `task_telemetry.py` writes them in the SAME progress UPDATE as `worker_*` (never half-recorded); absent env → NULL (fail open), and a value outside a key's closed vocabulary stamps NULL; the last event wins, same as `worker_*` — a steer/re-resume re-stamps. Invariants: no turn text in any field (`PA_ROUTING_TARGET` is an id, never a topic name or announce text); the shadow JSONL schema is untouched; the share view drops all of them, while the authenticated PWA shows them behind the "How this was answered" affordance — a placement change (`diverted`/`new-conversation`/`split`) is the one default-visible line.

## Fallback ladder (unified routing brain phase C)

Routing never stops when the classifier cannot answer. The ladder lives in `lib/model-router/ladder.ts` and serves both channels.

- **Rung 1** is the TypeSafe ask above.
- **Rung 2** runs when rung 1 fails with `classify-failed` (no key, an open breaker, a timeout, an HTTP error, an unusable tier or score), and the `model_router` block exists. ONE fleet worker answers the same question set as a JSON contract (`lib/model-router/judge-ask.ts` renders the prompt and parses the reply; `lib/model-router/judge-run.ts` picks the worker, holds a machine-wide judge slot and runs the bounded dispatch). Its reply goes through the same lenient validator, so placement, needs, chain and steer/wait keep working.
- **The judge** is the first healthy, non-manual-only table row; a `worker:` pin wins while healthy. It runs in a neutral directory without the system-prompt file, holds one of `max_concurrent` machine-wide slots, and is abandoned after `timeout_ms`. A judge failure pages nothing.
- **Rung 2 runs only at intake.** A voice route line, a requeue, a lane dispatch, the fallback job and every shadow ask use rungs 1 and 3 only.
- **Rung 3** is the deterministic floor (`floor.ts`): the table in rank order minus manual-only, cooling, faulting and banned workers, demoted workers last. It rides the dispatch as the chain, never as a preferred-worker pin; a voice-inbox root it cannot place goes to the default place — `resolveVoiceInboxDefaultTopic` resolves it env → `voice_inbox.default_topic` → the inbox chat's thread 0 (`'inbox-chat'`; the 2026-10-27 `'telegram-default'` rung was deleted with the bot — `channels.telegram` is retired and the resolver no longer reads it, 2026-11-17 wean).
- **Stamps and metering.** Decisions stamp `rung2` or `floor`; a decision that rides a route line carries `rung: 2`. Rung 2's shadow lines prefix their reason with `rung2:`. A rung-3 floor line keeps the words `fallback-spawn:<cause>` and `fallback-empty`, which the systemic D3 detector counts.
- **Reports.** `pa health` (row `routing`) and `pa verify-install` (check `routing-rung`) name the serving rung, the floor and the constraint rules in force.
- **Machine filings.** A skill deliverable with no home asks the brain once through `pa route-filing` when `voice_inbox.filing_placement` is set: `shadow` records, `live` joins or places the card. A delivery with a home or a known origin attaches without asking.

### Decline causes (router-decline logging, 2026-10-16)

When the floor places a task because the brain produced NO judgment, the row records WHY in the closed vocabulary `timeout | schema-reject | below-confidence | unavailable` (`ROUTING_DECLINE_CAUSES`, `pa/src/lib/routing-provenance.ts`; the python twin `ROUTER_DECLINE_CAUSES` in `projects/voice-inbox/scripts/route_task.py` must stay byte-identical). The cause is produced in `needs-classifier.ts` (`classifyNeedsDetailed`): the ask's error kind maps to `timeout`/`schema-reject`, transport failures map to `unavailable`, and an unusable tier/score maps to `schema-reject`. It is carried on `RouteTurnResult.decline` through the ladder (the rung-2 race timeout stamps `timeout`) and on `routeWorkItemDetailed`.

The placement site records it: the typed-route action passes `--router-decline` on route_task.py's argv, and the script writes `tasks.router_decline` (ledger schema v21, additive/NULLable — NULL when a judgment was made) in the SAME transition as `routing_reason`. This is a PLACEMENT-time fact, deliberately NOT one of the serving-turn `PA_ROUTING_*` env keys. The PWA renders it as a plain-language `Placement` row inside the expanded "How this was answered" details. The weekly ops digest adds one Health bullet when declines happened in the week (`read_router_declines`, `pa/scripts/weekly_digest.py`). An out-of-vocabulary cause is refused at route_task.py's argv gate.

From `pa/CLAUDE.md` (2026-10-28): `routeWorkItemDetailedFn` WINS over `routeWorkItemFn` — old-seam declines read `unavailable`, never the true cause. `log('info',…)`→STDOUT — wrap stdout-promising commands in `runQuietStdout` (`pa route-filing`). Serving-stamp incumbent (2026-10-26): § Context sources.

## Maintenance job

`model-router-cooldown-normalize` (daily, maintenance lane), narrowed 2026-11-14: its cooldown duty is now a hygiene sweep through pa's ONE retirement authority — every cooldown expired >24 h ago (any class; it is verdict-inert by read-time expiry) retires via `retireNegative(_, 'expiry')`, and the old self-healing-only classification bookkeeping is gone. It keeps the shadow AND telemetry JSONL prunes (lines older than 90 days, per-LINE selection inside each file, atomically rewritten); its detail now reads `swept`. Live terminal/unknown entries are never touched (the `'expiry'` kind refuses them). `pa maintenance list` shows it; state in `~/.pa/maintenance-state.json`.

Two other jobs consume the availability module since 2026-11-14. `cooldown-recovery-probe` partitions its candidates over the module taxonomy and consults the measured-retirement rung BEFORE spending a probe; fully-retired workers land in `detail.measured_retired`, consuming no probe or cap. `quota-poll` asks the module, after each successful fresh write, whether the measurement retires a stale cooldown record (`detail.retired`).

The `rate-limit-interpreter` maintenance job (15 min) also consumes TypeSafe via
`askSystemOne`. It makes one two-question Choice call per in-scope
`rate-limit-unparseable.jsonl` entry, but it is NOT a router surface: no
`model_router` config gates it, no routing decision reads it, and it never
steers dispatch placement.

## Builder gotchas

- `lib/model-router/` is ONE level deeper than `lib/` — module imports need `../../` (three for bot-side consumers via pa/dist re-exports).
- Test filters are exact-basename: `npm test -- model-router-classifier` — the bare stem is canonical; the `.test.ts` spelling also matches (the runner rewrites it). Any other spelling silently skips the file.
- The commit skill's temporary fast path is not routing behavior — do not treat or document it as permanent.
- Lock-wait and alert-path test seams landed alongside: build-lock waits up to 450s before failing open; alert-path tests stub via the alert seam, not real sends.

## Placement

Module code is PUBLIC framework surface (a second deployment benefits with config only; every fleet-specific value lives in config.yaml). Shadow/telemetry JSONL files are mechanism-PUBLIC, data-PRIVATE (they live under `~/.pa`, never the tree). Live table rows, `zai_workers` and effort_projection VALUES are PRIVATE config; `config.example.yaml` carries only the commented generic scaffold.


## § glance-twins (2026-11-05)

toPlainGlanceText/truncateWords twin pair; contract + fixtures: plans/2026-11-03-glance-plain-language-briefs/01-glance-plain-language-REPORT.md appendices.

### Glance placement, eligibility and shape (2026-11-08; surface 2026-11-10)

- **Eligibility is deterministic first.** A machine-written turn (`origin: system`) never reaches Glance, nor does a turn carrying the operator's steer pick unless it is a status chase (`GLANCE_STEER_PICK_RULE`). `asksNewQuestion` (glance.ts) sends a credential word, a how-to shape, a wh-question with no status word or status shape, or over 240 characters to a real helper. A chase phrase (filler such as "now" dropped) takes the template; every other continuation reaches the judge.
- **Glance-first placement.** In the typed-route continuation arm the glance hook runs BEFORE the brain's routing ask and before `route_task.py`, so a glance answer never joins steer, fold, serial-batch or queue-behind-incumbent, and the running turn is untouched. A turn that is not glance-eligible keeps the normal placement.
- **Content.** Template, writer and judge see live turns plus at most the newest finished one; queued turns read "are queued behind the running work", cancelled turns drop out, ids go with their brackets. The judge gets the truncated, redacted prompt only.
- **Writer.** Only the claude CLI writes tool-less (`--tools "" --safe-mode`, empty folder; `defaultFamilyRunner` passes only OS vars; `neutraliseMentions` escapes `@`) on the resolution seam's quick-lookup model; other families fall to the Groq call. The chain stops at 20 s (`PA_GLANCE_WRITER_CHAIN_MS`).
- **Shape.** At most 3 short whole-sentence paragraphs and about 60 words (`shapeGlanceAnswer`); one paragraph over 300 characters is cut to pass the completion guard.
- **Surface rule (one rule, always).** The answer is not a turn. `task_complete.py --glance --glance-for <turn>` records it; the conversation detail attaches it to that turn as `glance_lines`, rendered as one work-log line headed `You asked: <question>` opening the log once while unseen, kept after the turn ends and shown under a queued turn's waiting row. It never changes thread status, the list row or the next action, and never notifies.
