> **RETIRED (WP-12, 2026-11-15): the Telegram bot tree (`projects/telegram-bot/`) was removed. This document describes frozen history — nothing here describes a live surface any more. Live lane-engine detail lives in `docs/bot-orchestrator-threads.md`'s successor surfaces in the voice-inbox tree.

# Telegram bot orchestrator threads — operational detail

Extracted from CLAUDE.md's bot-internals 2026-09-06 (budget-pressure doctrine);
CLAUDE.md keeps the arming pointer.
Read before touching `orchestrator.ts`, `thread-executor.ts`, `topic-threads.ts`, or the
`/stop` interaction — runSeq gate and resource split are silent-failure guards;
shortcuts regress without a test failure.

## The block

- **Orchestrator threads (AI-203, increment 1, 2026-09-06; default-on AI-215, 2026-09-14)**:
  `/orchestrator on|off|status` arms per-topic orchestrator mode — the session becomes a pure
  orchestrator (interpret → route → report; never executes); execution runs in spawned threads
  at `~/.pa/topic-threads/<chatId>_<threadId>.json`. DEFAULT-ON for every topic since AI-215:
  keyless topic state (new topics, `/branch`) orchestrates because the gate reads
  `state.orchestrator_enabled !== false` (no state migration). `/orchestrator off` opts out
  (persists `orchestrator_enabled = false`, clears the session); `/orchestrator on` re-arms.
  Cancellation resolved (AI-216 exact-resource kill + scoped `cancelOneThread`).
  - The orchestrator emits `spawn_thread`{title,prompt} / `steer_thread`{thread_id,message}.
    Validators live in `orchestrator.ts`; parsing uses `executionMode=false` ALWAYS so a
    confirmed-action turn can still route. `handleSpawn`/`handleSteer` write the store, fire
    `thread-executor.ts` fire-and-forget (fresh + native resume + pending-input drain +
    2-attempt ladder + 30-min lazy stale demotion) and return the frozen footer appended to
    the promising reply.
  - **Deprecation under the router (2026-09-19):** when a `model_router` block
    exists, ROUTED turns skip the persona branch — the placement engine decides
    in-place/move/create/split (pinned, command, fail-open turns keep the persona).
    `/orchestrator` still parses, replies its notice and writes state, so a config revert
    restores the persona byte-for-byte. Thread engine, store and `/stop` are unchanged.
  - Threads dispatch on a NON-topic resource (`topic-<key>-th<n>`), so `stopTopicWorkers` never
    matches them. `/stop` marks running threads `cancelled` (count in the reply); the
    executor's `runSeq` gate discards their results.
  - Orchestrator turns run the SHARED dispatch cascade (`dispatch.ts`, AI-173):
    `tryClassifyAndNotify` stamps pa's rate-limit ledger on failed orchestrator attempts;
    the `executionMode=false` parse pin and the AI-030 switch-back are lane config, not mirrors.
    `session-capture.ts` is the single source for the agy exclusion set,
    `threadIdFromResource`, the post-dispatch capture block and `findNextAvailableWorker`
    (main.ts re-exports only `AGY_NATIVE_RESUME_EXCLUDED_TOPICS` +
    `threadIdFromResource`; keep this true).
  - main.ts wires the interception (post-router), the dispatch branch and the handlers.
  - Thread-lane PA_META: `question` (non-voice → `rq:` buttons; voice → ask-mirror),
    `confirm_required` (voice-mirror only), `watch_job` (real 2026-09-16);
    `kb_note`/`run_skill` → loud not-available notice.

## Increment 3 (2026-09-06)

- **Reply anchor rule:** only a RAW `reply_to_message` to a thread FYI matches (`THREAD_FYI_ANCHOR_PATTERN`); quotes, turn text, archive replays never match. Existence-checked; armed pending_action outranks (pre-consume snapshot); empty-text guard; NOT gated on orchestrator mode — a done-FYI reply is always a thread turn, questions included. Ack: lead + frozen footer, `assistantWorker: 'local'` assigned after the fallback chain, session passthrough.
- **Batch W4 guard:** reply-shaped followers are withheld from the AI-209 fold; reply-shaped heads never compile — a fold can neither lose an anchor nor steer a thread with combined text.
- **Card:** status card gains a Threads line (Tasks-line rule; two render sites; stale until next render).
- **Known limitation:** the /stop hold lane and held-absorb (`flushCheckAndAbsorbHeld`) rewrite text before the anchor read and capture no reply shape at hold time — an FYI reply in a stop window, or absorbed as held text, loses its anchor. W4 governs queue entries + the compile head only; the hold lane is a third ungoverned shape-losing site.
- Cross-module pattern pin: thread-executor.test.ts ↔ orchestrator.ts.

## Increment 4 (2026-09-07)

- **FIFO spawn queue:** the per-topic running cap is 10 and binds every start,
  not only spawns. An over-cap `createThread` parks the record as `queued`
  (no rejection exists); `claimThreadStarts` is the ONLY `queued`→`running`
  transition — lowest `n` first, under the per-key lock, after lazy stale
  demotion. Every start path claims: spawn handlers, steer wakes, executor
  terminal wake, drain-cap restart, poll-tick reconcile. **Why the claim is the
  gate:** a cap enforced at create-time only is not a cap — every transition INTO
  the constrained state needs the same gate (steer wakes were the uncapped hole).
- **Interrupt steer:** `steer_thread` gains `mode: queue|interrupt`
  (orchestrator-classified; both readings plausible ⇒ `interrupt`).
  Sequence: fold into `pendingInput` FIRST, bump `runSeq`, drop the session, set the
  value-scoped signal, kill exactly that thread's process tree (`stopThreadWorker`, exact
  resource equality), refire. The signal is load-bearing: a bare kill reads to
  `runWithFailover` as an ordinary worker failure whose cascade respawns the next candidate
  on the dead prompt. The dying run's `isCancelled` closure ORs the signal in, runSeq-scoped,
  so a later run is never cancelled by a stale signal — a bare resource-keyed kill stops the
  process but not the cascade.
- **Reconcile drain:** `reconcileThreadQueues` rides the bot's poll tick
  with an internal 60 s throttle — one-poll-tick family (route-queue precedent),
  not a declared maintenance job. While throttled it reads only the dir
  listing. A queue whose only wakes are in-band wedges on restart;
  store-as-queue + this throttled reconcile is the minimal restart-proof shape.
- **Chain cap as a chunk bound:** `MAX_AUTO_RESUMES_PER_CHAIN` (5, value
  unchanged) re-parks the record as `queued` and wakes the queue. A large steer
  backlog drains in 5-chunks per restart, not parking forever; worker spend
  stays proportional to queued input.
- **Frozen footers:** `_(Thread t-<n> queued — starts when one finishes.)_` ·
  `_(Interrupted thread t-<n> — restarting with your message.)_` ·
  `_(Queued for thread t-<n> — starts when a thread finishes.)_`. The queue
  footer names the thread id; the operator steers by id.
- **The anchor never interrupts:** a thread-FYI reply always routes `queue` (the
  increment-3 contract); interrupt is explicit orchestrator classification only.
- **Test seams pinned:** a poll-tick closure with internal state ships a
  `_reset...ForTest` hook (`_resetThreadQueueReconcileForTest`), reset in
  `afterEach` by every consuming test file. `PA_NOTIFY_DISABLED=1` blocks only
  the REAL fetch — `globalThis.fetch` doubles still run unless restored.
  Topic-events assertions read newest-last — the events file is append-only.

## AI-232 (2026-09-12)

- **Dependency primitive:** `ThreadRecord.dependsOn?: string[]` — ids in THIS topic that
  must reach `done` before the record may start. Write-once at `createThread`, never
  mutated afterwards. Sanitized fail-open at creation (well-formed `t-<n>` ids existing in
  the loaded store, de-duplicated, capped at `MAX_DEPENDS_ON_PER_THREAD` = 5; a spawn whose
  every id is invalid starts with no `dependsOn` — no rejection here either). The predicate
  is pure (`resolveDependencyState(dependsOn, lookup)` → `satisfied|blocked|unsatisfiable`,
  a lookup function not the store's Map), so a future non-thread scheduler reuses it verbatim.
- **The claim funnel is the single scheduler, with exactly two predicates:**
  the running cap and the dependency state. `claimThreadStarts` keeps a `queued`
  record startable only when `resolveDependencyState` says `satisfied`, so a
  dependent starts inside the same await chain as its dependency's terminal wake —
  no new timer, no new polling. `wakeQueue` is an unexported closure inside
  `executeTopicThread`, NOT hookable; hook the store function, not the closure.
- **Cascade — unsatisfiable means cancelled, never an infinite wait:** every
  `claimThreadStarts` and `cancelOneThread` first runs `cascadeUnsatisfiable`:
  a `queued` record whose dependency resolved `failed`/`cancelled`/missing is
  flipped to `cancelled` with `lastError`
  `dependency <id> ended <status>; cancelled instead of waiting (AI-232)` and a
  `thread_cancelled` event detailed `dependency <id> <status>`. One ascending-`n`
  pass is transitively complete — every edge points from a higher `n` to a lower one.
  The cascade emits even though the record never ran — a scheduler decision is visible
  by design. A `missing` id implies a corrupt/hand-edited store — live dependents'
  dependencies are prune-protected.
- **Prune protection:** `createThread`'s over-20 prune skips any terminal record
  whose id appears in a live record's `dependsOn` — pruning a satisfied
  dependency would strand (or wrongly cancel) its dependent forever.
- **Dispatch dedup — the deterministic, non-LLM default:** `handleSpawn` runs
  `findDuplicateGoal` (`thread-dedup.ts`: normalized equality ⇒ `exact`;
  containment with shorter side ≥ 24 normalized chars ⇒ `containment`;
  live `running`/`queued` only, oldest twin wins). On a hit the new thread
  is created `queued` behind the twin (`dependsOn: [twin.id]`) — no drop, no
  merge, no LLM. The reply carries
  `_(Thread t-<n> queued behind t-<m> (<reason> goal match) — it starts automatically when t-<m> finishes and receives its result. Steer or /stop it if that is wrong.)_`
  and the `thread_spawned` event's detail is
  `queued behind t-<m> (<reason> goal match)`. A false positive costs a serialized
  chain, not lost work; steer/`/stop` is the escape hatch — `/stop` on a twin
  cascades its dependents immediately.
- **Model-requestable deps (2026-09-13):** a `spawn_thread` PA_META action may
  carry `depends_on` — up to 3 `t-<n>` ids — so the orchestrator can park a
  dependent on a shared subproblem. Three fail-open layers: the envelope gate
  `sanitizeSpawnDependsOn` (logic.ts; malformed/dup entries drop individually,
  >3 valid ids truncate — never a field rejection);
  `handleSpawn` unions the declared ids with the auto-dedup twin (twin first; declaring
  the twin's id does not duplicate it); createThread's store sanitizer intersects
  with real ids, so an id matching nothing degrades to a plain spawn. Prompt teaching
  rides the §4.6 PA_META section (`spawn_thread{title,prompt,depends_on?}`).
- **Per-record model pin (WP-7):** `spawn_thread{…,model?}` and
  `pa topic-task add --model` pin a model id (`/^[a-zA-Z0-9._-]{1,64}$/`) on the
  record. `buildTopicTierExtraArgs` puts it in the overrides slot — above the
  topic's `tunable_defaults`, which executor lanes honor too (session
  `/llm`/`/effort` overrides stay human-lane-only).
- **Task origin return (TOR, 2026-10-22):** `pa topic-task add --origin-task <vi-id>` extends the topic-task record with `origin_task_id`. When the task completes (success or terminal failure), the executor calls `task_complete.py --create --origin-task <vi-id>` to mint a new done/failed row inside the origin conversation, so the voice-inbox conversation receives the result as a new turn. The content-hash dedup now includes the origin id (when present) so two conversations queuing the same title+prompt do not dedup into one task. Thread `dependsOn` is unrelated — it orders thread-to-thread and hands upstream results to the dependent thread, not a return path to a conversation.
- **Result handoff:** a dependency-parked record starts FRESH, so the handoff
  attaches to the fresh prompt — `buildThreadPrompt`'s optional `upstream`
  parameter, rendered by `renderUpstreamResults` as `## Upstream results`, one
  line per dependency, `lastResult` ≤400 chars, `(no result recorded)` when
  absent. No dependencies ⇒ a byte-identical prompt to before.
- **Dynamic topic sections (2026-09-16 evangelism wave):** fresh/fallback
  dispatches carry `topic-pointers.ts`/`sources.ts` output (`ctx.pointers`/
  `sources`/`reservations`) between `## Your task`(+upstream) and `## Rules`;
  resumed turns and absent fields render nothing.
- **Scope: in-topic only** — one topic's own records, one store file, the bot's
  own funnel. No cross-topic subscription or thread-to-thread messaging — the
  scheduler does the coordinating. Operator commands (`pa notify`, `pa ping`, …)
  stay available inside thread workers — the scope rule bounds coordination, not
  operator paging.

## Wall-park, cooldown revival, voice-task surfacing

**Read `docs/bot-orchestrator-wallpark.md` before touching wall-park, the
`parkedUntil` stamp, the cooldown-expiry revival, or voice-task surfacing**
(relocated 2026-09-13).

## AI-228 — crash recovery for thread records (2026-09-14)

Moved to `docs/bot-worker-pid-registry.md` § AI-228 (2026-10-23). `reapOrphanedThreads` (orphan-reaper.ts) requeues thread records a crashed bot left at `running`, after the awaited orphan-kill pass. Read that section before touching startup ordering or the `demoteStale` sweep.

## Unified lane engine and the topic-chat lane (phase D, 2026-09-29)

- **Continuity is per-channel (2026-10-05; telegram twin deleted 2026-10-10, AI-425).** CF
  continuation (resume/wake of a conversation's finished thread) is owned by pa-core
  (`lane-engine/conversation-continuation.ts` + `session-resume.ts`); the telegram adapter
  consumes it through the thin adapter `projects/telegram-bot/src/lane-continuation.ts`
  (hook in `orchestrator.ts`), and the pwa side consumes it through
  `pwa-thread-adapter.ts` — session capture, the resume/wake arms and the fence are shared.
  Closing that
  gap needs session capture in the pwa adapter, resume args in `prepareLaneDispatch`, and
  the pa-core decider of the continuation DIAGNOSIS §7b (backlogged 2026-10-05; findings in
  `plans/2026-10-05-continuation-under-unified-engine-FINDINGS.md`).

- **One store, one executor core.** The thread store and the executor lifecycle live in pa core
  (`pa/src/lib/lane-engine/thread-store.ts`, `executor.ts`). The bot's `topic-threads.ts` is a re-export
  shim; its `thread-executor.ts` supplies the Telegram adapter (FYIs, prompts, ask mirroring, archive).
  App lanes run the same core through their own voice-inbox-server adapter. Each process owns one
  root: Telegram `~/.pa/topic-threads/`, app lanes `~/.pa/voice-inbox/lane-threads/`.
- **Engine.** The `*-unified.test.ts` wrappers re-run the thread suites through the unified path; a red
  wrapper is an engine-parity defect.
- **Topic-chat lane.** A `quick_lookup` turn (the router's own tier) in a spawn-mode topic replies in the
  topic's one `lane: 'chat'` record. It has no pickup or done frames, keeps session continuity through
  `pendingInput`, is cap-exempt both ways and starts only while it holds input. Between turns it parks
  `queued`, never `done`; a failed turn parks with its error and the next turn re-drives it. Chat records
  always run on the unified core.
- **Chat failure and harvest.** A failed chat turn never retries and never fails: the executor parks the
  record `queued` with `lastError` before the 2-attempt ladder runs, and no failure FYI is sent. The orphan
  reaper settles a harvested chat record `queued` (never `done`),
  sends the capped text as `chat-reply`, and skips the `thread_completed` event.

## Resume-on-close (answer-completeness 2026-10-30)

A settled record's open voice tasks are never closed with the worker's last
text. The close belongs to the worker's own `task_complete.py`; the runtime's
job is to get the worker one more turn when it stopped short of an answer.
Pa core owns the primitive (`pa/src/lib/lane-engine/close-resume.ts`); the
Telegram adapter (`thread-executor.ts`) supplies the seams.

- **Settle arm (primary trigger).** `deliverThreadSuccess`, right after the
  routing-retry block: every carried task that passes the shared classifier
  (`resumableVoiceTasks`, the §2.4 checklist — terminal / never-routed /
  routed-elsewhere / retry-pending / awaiting-input / live-carrier / live
  dispatch probe / dispatch ownership / live tracked run, fail-open on an
  absent row) gets `armCloseResume`: ONE nudge (`buildCloseResumeNudge`)
  queued into `pendingInput` under the store's key lock, counted on
  `ThreadRecord.closeResumes`, bound `CLOSE_RESUME_MAX = 1`. The existing
  pending-input drain (both engines) resumes the captured session with the
  nudge; a sessionless record re-runs its goal fresh. On `'queued'` the arm
  posts ONE `task_telemetry.py --event task.progress` per task with the fixed
  `CLOSE_RESUME_PROGRESS_NOTE` — never the worker's own text — from an env
  scrubbed of every `PA_WORKER_*`/`PA_ROUTING_*` key so the post never
  re-stamps dispatch identity.
- **Exhausted bound (OD-1).** `armCloseResume` returning `'exhausted'` (the
  bound is spent) asks each still-`running` task through `task_input.py
  create --kind choice` (`CLOSE_RESUME_EXHAUSTED_PROMPT` + the two pinned
  options): the task moves `running → awaiting_input`, shows as needs-you,
  and the operator's answer resumes the session via `answerAndResume` —
  each "Try again" buys exactly one more run. A task still `routed` gets no
  ask (illegal from `routed`); it is logged and left to the stale-routed arm.
  Outcomes that are neither `'queued'` nor `'exhausted'` are logged and left
  to the next settle pass — `'invalid'` is never a give-up.
- **Sweep twin (secondary trigger, Telegram only).** The 60 s reconcile's
  `sweepSettledVoiceTaskClosures` covers only what the settle arm could not
  act on (a bot restart, a crash). Age bands: `< 180 s` skip (the settle arm
  acts there); `≤ 60 min` (`THREAD_ROUTE_RETRY_SWEEP_MAX_AGE_MS`) arm
  resume-on-close — stranded `pendingInput` wakes the record without
  spending the bound; `60 min – 24 h` (`LANE_SESSION_TTL_MS`) the exhausted
  ask only, never a resume; `closeResumes` is pinned ONCE (the pin rides
  `updateThread`, which re-stamps `updatedAt` — a repeat pin would re-young an
  un-askable record back into the resume band and churn it every pass): a
  qualifying task that cannot be asked (still `routed`) is re-checked every
  pass but never re-armed; `> 24 h` debug-log skip. THE SWEEP NEVER CLOSES — the
  2026-09-13 late-closure machinery (`closeOne`, the completion verb, the
  honest-note constants, `VOICE_COMPLETE_REFUSED_RE`) is deleted, and so is
  the 2026-09-13 settle-time closure the sweep once backstopped.
- **AI-202 premature-reply retirement on this lane.** Both engines'
  `parseOutput` returns `premature: false` and the legacy loop no longer
  consults `isPrematureAsyncReply`: a regex-matched holding note used to take
  the FRESH retry ladder and end `failed`, never reaching the resume. The
  prompt is the defense now, plus this backstop. Other
  `isPrematureAsyncReply` sites are pending a separate decision — do not
  remove them here.
- **Mutation-pass gotcha (moved from the retired sweep bullet, 2026-09-13
  record):** a verifier mutation pass once left `return; // MUTATION (c)`
  atop the sweep, disabling it tree-wide. Mutation passes MUST revert; a
  red-first proof proves nothing if the mutant never reverted (record:
  `docs/bot-incident-records.md`).
- **Chat-lane integration guards.** A chat turn that cannot run falls open to the normal spawn path
  (`fail-open`), never a silent drop. Work spawns never twin-match the chat record (`findDuplicateGoal`
  filters `lane: 'chat'`), and `renderThreadsSection` hides the record from the Execution threads panel.
- **Terminal steps are exported.** The executor's terminal steps are exported helpers in
  `thread-executor.ts`: `deliverThreadSuccess` and `deliverThreadFailure` carry the events, FYIs, voice
  marks and archive for every channel adapter. Adapter info carries `meta: unknown`; the runtime narrowing to
  `parseMetadata`'s meta type happens at the `deliverThreadSuccess` boundary, so `parseMetadata` stays
  the only `PAMeta` seam. D9's adapter repeats the same type assertion at its onDone call site
  (compile-time only, no behavior difference).
- **claude's cwd→project-dir slug dashifies EVERY non-alphanumeric (2026-10-11, vi-bd75c5fa1afa)**.
  `session-resume.ts` `cwdToClaudeProjectDir` is live-verified against claude 2.1.217 (`.` and `_` → `-`
  too — `C:\Users\user\.pa\topic-brains\0_0` → `C--Users-user--pa-topic-brains-0-0`); the older
  keep-dots-and-underscores rule derived directories that never exist, so every
  `sessionFileExists`/`isLaneSessionValid` missed and lane continuation always spawned fresh sessions.
  A claude update that changes its slug breaks validity again — pinned by
  `pa/tests/lane-session-slug-incident.test.ts`.
- **Follow-up items, lineage and the interrupted-run gate (2026-11-15, voice-inbox follow-ups v2).**
  Additive thread-store fields, used only by the pwa channel:
  `pendingItems` (id-keyed follow-up items — `addPendingItem` is idempotent by id, `removePendingItem`
  / `updatePendingItem` refuse a TAKEN item, 50 max per record), `lineage` (one session entry per CLI,
  newest first — `withLineage`; each CLI resumes its own thread) and `outputLog` (the dispatch's worker
  tee path). A take (`takePendingInput` at start, `takePendingInputIfActive` at the drain) composes
  redirects first (up to 10) plus queued items (up to 5 per turn) through the channel's `composePendingItems`
  hook and stamps them `takenRunSeq`; the run's done/failed write `settleTakenItems`; a START take
  re-delivers a dead run's taken items while `pendingItemLive` says their tasks are open.
  `hasPendingWork` (input OR untaken items) drives the drain. The executor's ownership gate discards a
  run whose interrupt signal names its runSeq AND that came back failed ("interrupted run
  discarded": no write, no retry, and the signal is dropped so it can never outlive its run); a
  run that finished successfully before the stop landed is recorded as usual (T-SIG1).
  `clearThreadInterrupt` withdraws a signal that stopped nothing. Telegram never sets these fields —
  its records behave byte-for-byte as before. Pinned by `pa/tests/followups-v2-core.test.ts` and the
  voice-inbox scenario harness.
