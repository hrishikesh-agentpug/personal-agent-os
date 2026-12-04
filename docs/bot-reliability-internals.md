> **RETIRED (WP-12, 2026-11-15): the Telegram bot tree (`projects/telegram-bot/`) was removed. This document describes frozen history — nothing here describes a live surface any more. Live lane-engine detail lives in `docs/bot-orchestrator-threads.md`'s successor surfaces in the voice-inbox tree.

# Telegram bot delivery/reliability internals — operational detail

Extracted from CLAUDE.md 2026-08-07 (`/shorten-brain`); CLAUDE.md keeps one-line
pointers, this file the full correctness-critical mechanics. Read before touching
reply delivery, the DLQ, delivered-store dedup, pending-dispatches, orphan-reaper, or
`health.ts`/DEGRADED shedding — every guard here was added after a real
duplicate-delivery or crash-loss incident, and shortcuts regress silently (no test
failure, just an occasional duplicate or dropped reply).

## DLQ -> Startup + Periodic Flush

`main.ts` calls `flushDlq(token)` at startup AND on a poll-loop maintenance timer
(~5 min) — startup-only never retried a mid-uptime failure (it silently expired at the
24h TTL, violating "no silent loss"). Same timer runs `compactDelivered()`; the pa-host
`session-gc` job runs `cleanupExpiredSessions()`; all fire-and-forget. `compactDelivered`
and session GC are shed under DEGRADED; the DLQ flush deliberately is NOT (it IS reply
delivery — shedding it >24h would let queued replies expire at the DLQ TTL), and an
in-flight guard keeps at most one flush queued on the dlq mutex during outages.

**Quarantine contract (2026-08-17):** each DLQ entry tracks `attempts` (failed flush
count); at 5, it is marked `quarantined: true` and retry stops — it persists indefinitely
(no TTL purge) awaiting operator action via `pa dlq list|replay|discard`. The first
quarantine sends a one-time deduped pa-alerts page (ref-ID + preview) — a
chronically failing message can't spam Telegram but stays recoverable. Replay resets
`quarantined`+`attempts` and warns about duplicate risk if the original send eventually
succeeded.

## Delivery semantics

Inbound = exactly-once (offset + `watermark.ts`). Outbound = effectively-once / no
silent loss: connect-stage-only failover (see Telegram API routing) + a persistent
delivered-key guard (`delivered-store.ts`, key `chatId:threadId:updateId`, 24h TTL)
consulted by BOTH the reply path (main.ts) and `flushDlq` — closes the
partial-flush-crash and update-reprocessing duplicate paths. Irreducible duplicate only
in the connect+transmit-then-response-timeout window (no idempotency key; bots can't
read back their own sends). When changing reply/DLQ code, preserve this guard.

Crash-in-flight dispatches are covered too (AI-095): `pending-dispatches.ts` records
every dispatch before the worker spawns; on startup `orphan-reaper.ts` recovers the lost
reply from claude-family session transcripts (waiting for the orphan to finish —
main.ts excludes those topics from the AI-039 orphan-kill pass), or — for transcript-less
workers, i.e. agy — from the **stdout tee** (`worker-exec.ts` sets `AGY_TEE_OUT` on agy
dispatches; the shim's `worker_stdout_tee.js` mirrors stdout to
`~/.pa/logs/worker-tee/<contextId>.out`, which survives a bot-only kill because the shim
chain outlives the bot; the reaper's tee-fallback branch waits for the orphan then
harvests the file — `extractTeeResult` handles NDJSON result events and plain text) —
or auto-requeues through the normal dispatch pipeline (past the ladder cap, a neutral
notice). Recovered replies dedup-guard via the same delivered-store; tee files GC after
24h via the declared `worker-tee-gc` job (AI-100). The poll loop's stop-sentinel watcher (main.ts) aborts a slow proxied
`getUpdates` so graceful shutdown stays prompt.

The same startup pass covers orchestrator THREAD records (AI-228, 2026-09-14): a
crash mid-thread-dispatch left `ThreadRecord`s wedged `running` (the thread lane
never writes a PendingDispatch — its workers run on `topic-<key>-th<n>`
resources), so `reapOrphanedThreads` runs alongside `reapOrphanedDispatches`
AFTER the awaited `cleanupOrphanedWorkers` kill pass (a live orphan inside its
harvest window keeps its registry entry; a dead one's is already gone). Each
still-`running` record is adopted with its `runSeq` as the ownership gate,
liveness-checked by the AI-241 OS-truth core (session-id + registry-teePath
needles — a fresh-run orphan with no entry has none, an accepted false-negative
→ demote), and settled via `settleOrphanedThread`'s conditional write: harvest
(tee/transcript, same extractors + quiescence + premature-async guard) → `done`
+ `thread_completed` + the standard ✅ FYI; all carried voice tasks already
terminal → `done` with an honest note, no FYI (ledger fails OPEN); dead + no
result → restart-parked `queued` via the shared `restartParkFields` shape;
live → `touchThread` + keep `running`. Orphans still alive at give-up hand to
an unref'd detached watcher until they exit.

**2026-08-17 additions (infra-audit Waves A/B):**

- `extractFinalAssistantText` is position-aware: a `tool_use` block only marks an entry
  mid-turn when it appears AFTER the last text block. A tool call before/between text
  blocks with a final text answer is a COMPLETED turn — the old any-tool_use-skip rule
  delivered death notices for good recovered replies ending with a post-answer tool call.
- `main.ts` runs `watchdogStaleJobs()` on a 5-min gate (allowlisted due-check in
  `timer-inventory.test.ts`): it clears in-flight markers older than 10× a job's
  interval, so a job whose promise never settles (the 2026-08-17 model-override-sweep
  70-skip wedge) self-heals instead of skipping forever.
- Pinned-worker failure hint: when a topic's effective worker is an explicit choice
  (preferred/topic-default, not failover) and spawn-fails twice in a row, the failure
  reply appends "Pinned worker X is failing — /agent <alt> to switch" (rate-limited).
- Secret redaction on egress: `buildWorkerResponse` runs the final reply through
  `redactSecrets` (literal secrets.env values + generic token shapes) — same net as pa's
  log/telegram paths (`worker-reply.ts` since AI-173 phase 6). Do not add reply-sending code that bypasses it.

**AI-095 follow-up (2026-07-08, closes two gaps in the above):**

1. *Queued-update crash loss* — `main.ts`'s per-update loop writes an enqueue-time
   placeholder pending-dispatch record (`updateId, chatId, threadId, messageId,
   startedAt, userText` — no `cwd`/`session`) via `addPendingDispatch` BEFORE the poll
   offset covering that update is persisted, closing the crash window where a same-topic
   queued update (serialized via `topicPending`) could vanish without trace; the full
   record written later in `processUpdate` overwrites the placeholder at the same key.
   `isAcceptableUpdate(update, allowedChatIds)` is the single shared predicate both the
   enqueue-time write and `processUpdate`'s guard call, so they can't drift.
2. *Gate during active recovery — QUEUE, never bounce (2026-08-27 seamless-restart wave;
   supersedes the 2026-07-08 deferral-notice behavior)* — `recovery-gate.ts`
   (`markTopicRecovering`/`clearTopicRecovering`/`isTopicRecovering`/`waitForTopicRecovery`)
   is owned by `orphan-reaper.ts`: marks every topic with a pending record at reap start,
   clears per-round and via a `finally` backstop. `processUpdate` no longer deflects a
   follow-up with a "please resend" notice — it WAITS on `waitForTopicRecovery` (waiter
   registry, typing pulse, `PA_RECOVERY_WAIT_MS` default 50 min > the reaper's 45-min
   window) inside the already-held topic lock, then dispatches normally. `!skipWorker`
   gating is load-bearing: a command (`/reset`, `/model`, `/stop`) on a recovering topic
   executes immediately. A timed-out wait (stale gate, reaper gone) logs and proceeds.
   **Recovered replies ride the SAME pipeline as normal replies** — `formatWorkerReply`
   (`worker-reply.ts` (AI-173 phase 6; `logic.ts` re-exports); thought-strip, noise-strip,
   `normalizeMarkdown`, `redactSecrets`), no
   "Recovered reply" prefix; restart narration is banned from user-visible strings.
   **Exhausted recovery auto-requeues** instead of death-noticing: `requeueSyntheticUpdate`
   (`synthetic-inject.ts`) injects the original request as a synthetic update reusing the original
   `update_id` (delivered-store keys align; offset comes from the real batch only) so the
   normal path re-dispatches it. The requeue is a durable ladder — a failed requeued
   dispatch below `PA_REQUEUE_MAX` (default 2) parks (`requeueNotBefore`,
   `PA_REQUEUE_BACKOFF_MS` default 15 min) and the `queue-drain` job's `requeue` source
   re-injects when due; /stop during the window cancels the parked record. Three hard
   rules: the "retrying automatically" status line goes OUT-OF-BAND (raw `sendMessage` +
   `appendRefIdAndLog`) — a reply-path send would `markDelivered` the key and the retry's
   REAL reply would be dedup-skipped; a requeued record must NEVER be `finish()`ed by the
   reaper (that `markDelivered` would silently drop the synthetic's reply — settle via
   `updatePendingDispatch` only); parked records return the NEW outcome `'parked'`
   (never `'waiting'` — the drain owns them, so the topic's gate clears and its synthetic
   never wedges behind it). Voice placeholders carrying `voiceFileId` are re-downloaded
   and re-transcribed through the arrival pipeline instead of noticed.

**Lock-busy requeue ladder (2026-10-10, AI-360).** Each lock-busy requeue parks on a
30s/60s/120s backoff counted in `lockRequeueAttempts` (re-injects as
`__lockRequeueAttempts` — the enqueue normalizer's placeholder write wipes disk fields, so
it travels in memory). The drain honors 3 attempts in `requeue-ladder.ts`
(`effectiveMax = max(PA_REQUEUE_MAX, 3)` — cap 2 would strand the third leg); past it ONE
`topic-lane-lock-requeue-exhausted` alert (id-free key, timestamp-free body →
unchanged-body escalation), NO requeue — lane cleanup removes the record, so no reaper
resurrection. `PA_LOCK_REQUEUE_BACKOFF_MS` overrides all rungs (test seam).

**Concurrent-dispatch hold (2026-11-02, pa-core failover ladder):** a follow-up dispatched
at a conversation resource whose previous worker is STILL live hits the DDS-C deterministic
refusal inside executeWorker (`concurrent-dispatch-refused`, exit -1
`WORKER_ALREADY_ACTIVE_ERROR`). The refusal is resource-scoped: no other ladder candidate
can win it. `runWithFailover` (`pa/src/workers.ts`) therefore HOLDS behind the live
dispatch — a bounded retry with backoff on the SAME worker (5s doubling capped 30s, budget
120s; `PA_CONCURRENT_HOLD_MAX_MS`/`PA_CONCURRENT_HOLD_BACKOFF_MS` override; `noFallback`
skips the hold). On budget expiry the refusal returns from the held worker directly — no
hop, no `Skill exhausted` page; a busy resource is not a fleet outage. Incident
(2026-10-30): a lane-continuation follow-up burned both ladder attempts on this refusal in
~4s and sat unanswered 9h — pin `pa/tests/failover-concurrent-hold.test.ts`.

## /stop -> executor cancellation (AI-092; voice-prefetch + flush semantics 2026-08-15)

`/stop`/`/steer` cancel a REQUEST, not just the worker holding it right now.
`worker-stop.ts` sets the topic marker; `dispatchMessage` hands `isTopicStopped` to pa as
`RunOptions.isCancelled` on all four dispatch paths — `runWithFailover` polls it per
candidate and again after a failed attempt; `worker-exec` reads it to suppress the
worker-exit page for a killed run.

**Do not regress this to caller-side checks between dispatch phases**: a /stop by
definition lands mid-run, inside the cascade where between-phase checks never execute —
the cancelled request got answered by the next worker instead (live incident 2026-08-02,
thread 29). The bot's post-cascade bail is deliberately gated on `!result.success`,
so a worker that finished just before the kill keeps its real reply
(2026-08-02 stop-cancellation-cascade design record).

**2026-08-15 wave (voice prefetch + flush, internal design record)**:

- Voice/audio/video notes transcribe AT ARRIVAL (`voice-prefetch.ts`, in the poll
  loop's enqueue block, AFTER the AI-095 placeholder write); the transcript becomes the
  queued entry's text — a voice note is then exactly a text message, never cancelled by
  stop/steer.
- `/stop` and `/steer` flush the topic's turn boundary: everything not-yet-dispatched
  and non-command becomes HELD context (`topic-queue.ts` held entries) carried by the
  next dispatch (`absorbHeldEntries`, arrival-ordered, promise-aware); an in-flight
  dispatch cancelled by the marker contributes its text via the reply-path A6 flush.
  The marker is ALWAYS set (no unmark-on-killed-0), TTL 15 min (covers the 10-min
  transcription cap), updateId-gated so it can never touch newer messages.
- Command & caption parsing: `/stop`/`/steer` are detected from `msg.text ?? msg.caption`;
  bare `/steer` (text or voice) folds in-flight + queued context and dispatches immediately
  without degrading to `/stop` (2026-08-20). A caption that is any slash-command skips
  transcription entirely (`__skipVoice`).
- Do-not-regress: the stop/steer kill IIFE must NOT drain the queue for `/steer` (it
  resumes at the loop's next await — after the steer's own entry registered — and would
  cancel it); held absorption for a steer happens in ITS normalizer, never at
  interception; prefetch deps need the secrets-bearing env + hoisted `transcription:`
  config (process.env alone strands prefetch on local whisper); placeholder-before-prefetch
  ordering is load-bearing (AI-095 tests gate on the first /getFile).

## Worker-pid registry & topic-lock invariants

Split to `docs/bot-worker-pid-registry.md` 2026-09-14 (budget pressure — doctrine:
the second trim in 24h is a split at the fault line, not another shave). Read it before touching `worker-pids.ts`,
`worker-exec.ts` kill helpers, blackboard lock renewal, `orphan-worker-reap.ts`,
or the reaper's dead-dispatch arm. It carries: AI-112 whole-tree kill,
AI-113 per-holder lock renewal (`startLockRenewal` pairing — do not remove),
AI-114 `harvestUntil` intrinsic protection, AI-241 OS-truth dead-dispatch arm.

## Poll-loop batch isolation & the voice-inbox route hand-off (2026-09-12 stale-route fix)

`runPollLoop`'s `for (const update of batch)` loop used to `await enqueueUpdateForDispatch(...)`
unguarded. A throw there escaped the whole loop into the poll iteration's outer `catch`,
which logged nothing — abandoning every update still left in that tick's batch with zero
trace. For a voice-inbox route hand-off (`__synthetic: 'route'`) this was a true silent
drop, not just a delay: `drainVoiceInboxRoutes()` rewrites
`~/.pa/voice-inbox/route-queue.jsonl` to remove the consumed line BEFORE the batch loop
runs (consume-after-inject), so once the throw ate the update, no copy of the routing
decision existed anywhere — the task sat in `routed` with no worker until the 20-minute
`voice-inbox-fallback` stale-routed sweep
(`pa/src/lib/maintenance/jobs/voice-inbox-fallback.ts`, `DEFAULT_ROUTED_STALE_MS`)
re-routed it under a watchdog-authored reason (live incidents
vi-508d4d7adbae/vi-be92df93d4ff, ~21-23 min silent each).

Fixed two ways, both in `runPollLoop`:

1. The `enqueueUpdateForDispatch` call is wrapped in its own try/catch — a throw for one
   update logs loudly (`logger.warn('poll', ...)`, carries
   `update_id`/`topicKey`/`synthetic`) and `continue`s to the next update in the batch.
2. When the failed update is a route hand-off, it is re-injected immediately via
   `injectUpdate` (the mechanism `requeueSyntheticUpdate` uses) with `__routeRetryCount`
   incremented, so it retries on the NEXT poll tick — seconds away, not 20 minutes.
   Capped at `ROUTE_INJECT_RETRY_LIMIT` (3); past the cap it logs at `error` and is left
   to the stale-routed sweep as the last-resort net, not the first one.

The poll iteration's outer `catch` also logs a `poll iteration failed` warning (beyond
the `AbortError` check) — a defense-in-depth net for any OTHER tick-level throw that
isn't one of the per-update isolation cases, so "no attempt, no skip, no failure logged"
can't recur through a different path.

## Topic lane watchdog (2026-09-27)

**Why.** The per-topic `topicPending` promise chain in `runPollLoop` serialized every
lane turn behind the previous one's `await`, with no bound. One hung await (a hung
`getFile` download, a stuck child process, an fs stall) wedged that topic's lane
forever — every later update to the same topic queued behind it, and the voice-inbox
fallback eventually spent its reroute laps injecting into the dead lane and parked the
task. The topic lock (`blackboard.acquireLock`) is not the gate here: the bot never
loses the lock on its own, so a hung turn keeps renewing it. `projects/telegram-bot/src/
lane-watchdog.ts` bounds the lane turn itself.

**Stage checkpoints, classes, exempts.** Every hang-prone await in the lane body and
`processUpdate` sits between `guard.checkpoint(stage, cls?)` calls. A checkpoint resets
a per-stage deadline: class `standard` (`PA_TOPIC_LANE_STAGE_TIMEOUT_MS`, default 5 min)
or `voice` (the same budget plus `PA_VOICE_TRANSCRIBE_TIMEOUT_MS`). Three regions are
long-running by design and ride `guard.exempt(stage, fn)` instead, which suspends the
deadline for their own duration: the human-lane worker run (`dispatchMessage`), the
orchestrator-persona worker run (`dispatchOrchestratorTurn`), and the restart-recovery
wait (`waitForTopicRecovery`) — each already bounded by its own timeout; the two
worker-run regions additionally ride the finite ceiling below (`guard.exemptWorker`).
A slow-stage
warning logs once per stage at `min(30s, budget/2)`, so the eventual abandonment's
timeline localizes the wedge to one await region even under starvation.

**Abandon sequence and the fence.** Past the deadline: the guard stops lock renewal and
releases the topic lock (`onAbandon` handler, registered right after the lock is
acquired), clears the typing interval, decides requeue-or-dead-letter, marks
`~/.pa/topic-lane-health.json`, logs and pages, and resolves the lane so queued updates
proceed. `checkpoint()` then throws `LaneTurnAbandonedError` at the turn's NEXT
checkpoint if the hung await eventually resolves late — the fence. It stops double
dispatch, a stale topic-state save, and lock theft from a late resumer. A catch that can
see a checkpoint MUST rethrow `isLaneTurnAbandoned(err)` before its own handling
(`main.ts`'s dispatch catch does this first); one narrow, documented residual survives —
code between the hang's late resolution and the next checkpoint runs once (e.g. an
attachment success log line, an `/auth` resume injection) — never a state mutation.

**Requeue eligibility.** A turn abandoned before its `dispatch` checkpoint, that is
plain text, not a reply, not media, not a steer continuation, whose topic is not
stopped and still has retry budget, is parked (`__ladderParked`, `requeueNotBefore`) and
picked up by the existing requeue ladder (`drainDueRequeues` in `requeue-ladder.ts`, 5-min
cadence) — never a second retry path. Everything else dead-letters: normal cleanup removes the
record and the page tells the operator to resend. Media is never auto-retried.

**The page.** One family, `topic-lane-stalled` (severity `error`, via `notifyUser`) —
the ONLY alert for this failure; the fallback's own deferral (below) logs but never
pages a second time.

**The lane-health file and its clear rule.** The bot writes
`~/.pa/topic-lane-health.json` (shape + the sole reader/writer:
`pa/src/lib/topic-lane-health.ts`, imported by the bot from `pa/dist`) only on
abandonment (mark) and on the lane's next completed turn (clear) — zero hot-path
writes. `voice-inbox-fallback`'s stale-routed and dead-dispatch replay arms read it and
defer into an actively stalled destination lane (see `docs/maintenance-jobs.md`).

**Knob and kill switch.** `PA_TOPIC_LANE_STAGE_TIMEOUT_MS` (default `300000`), read from
the poll loop's merged env at bot start (a change needs `pa bot restart`). `0` disables
every timer — today's unbounded behavior.

**Worker-run ceiling (2026-10-18, backlog P2).** The two worker-run exempt regions ride
`guard.exemptWorker`: a generous finite ceiling (default **45 min**, precedent: the
code-fixer's 40-min budget; `PA_TOPIC_LANE_WORKER_CEILING_MS` overrides, `0` disables)
bounds the run. Precedence: per-dispatch `hintMs` (most specific; `0` disables for that
run) > env > class registry (`push`/`build` 90 min — pushes/builds legitimately exceed
40 min; `default` 45 min). At the breach the dispatch's armed kill handle
(`armLaneCeilingKill`, wired at every cascade attempt via `RunOptions.onCeilingArm` →
worker-exec's `killWithMessage`) TREE-KILLS the worker. The close row's
`runnerKillNote` names `Killed: lane worker ceiling breach — <stage> exceeded <n>s`
(AI-472 observability; no worker-fault cooldown — the reason avoids the `Killed: agy-`
fault prefixes).

The normal abandon sequence then runs: one `topic-lane-stalled` page naming the
ceiling, the requeue ladder re-dispatches the turn, and the resume-all
capture-at-spawn machinery resumes the killed run's session on the retry. With no
handle armed (e.g. still waiting for a worker slot) the ceiling still releases the lane
kill-less; the T4 4h bound (`PA_TOPIC_LANE_DISPATCH_BOUND_MS`) stays armed underneath
as the kill-less backstop. Pins: `pa/tests/worker-exec-ceiling-arm.test.ts` (kill
contract + reason prefix rule), `lane-watchdog.test.ts` WCa–WCh,
`tests/lane-ceiling-dispatch-wiring.test.ts` (every-attempt wiring).

**Editor invariants.** A new await added to the lane body or `processUpdate` sits
between two checkpoints (or inside an `exempt`) — an unchecked one is an unbounded-wedge
regression. A long legitimate phase gets `exempt`, never a wider stage budget. A catch
that can see a checkpoint rethrows `isLaneTurnAbandoned` before any other handling. The
module contains no `setInterval`, no `next*At`-shaped identifier and no
`Date.now() >=` comparison — the timer-inventory gate is blind to a one-shot
`setTimeout` deadline, so this module's own tests are the gate (`docs/pa-test-
discipline.md`).

**Tests.** `projects/telegram-bot/src/tests/lane-watchdog.test.ts` (unit + one real-
`runPollLoop` requeue E2E), `.../tests/poll-loop-lane-wedge.test.ts` (hung-stage drain,
late-resumption fencing, mark/clear, and the three exempt regions staying unbounded),
plus checkpoint coverage in `attachment-stage.test.ts` and `command-router.test.ts`; the
lane-health store itself is proven in `pa/tests/topic-lane-health.test.ts`.

## AI-096 (resource-starvation resilience)

Two deliberate deviations from library/framework defaults, both from July crash RCA —
do not "fix" either back.

1. `safe-lock.ts`'s shared `proper-lockfile` options set `onCompromised` to log instead
   of throw/kill-process, and `stale: 30s` — both July crashes were the library's
   throw-on-compromise default under load.
2. `health.ts`'s self-health probe (event-loop lag + fs latency) drives a DEGRADED mode
   where `main.ts` sheds non-essential work (typing indicators, the topic-sweep,
   `compactDelivered`/session-GC) — never the DLQ flush (see Delivery semantics).
   `worker-exec.ts` additionally enforces machine-wide worker admission control via
   `PA_MAX_CONCURRENT_WORKERS` blackboard slots (evaluators exempt).

---
