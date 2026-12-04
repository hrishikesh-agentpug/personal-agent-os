> **RETIRED (WP-12, 2026-11-15): the Telegram bot tree (`projects/telegram-bot/`) was removed — the Task Scheduler task, the process, the CI bot phases and `pa bot`/`pa svc bot` with them. This document describes frozen history only.

# Orchestrator threads — wall-park on worker unavailability + voice-task surfacing

Split from `docs/bot-orchestrator-threads.md` on 2026-09-13 (budget pressure; content
unchanged, just relocated). Read together with that file — its "read before touching"
rule applies here too (`thread-executor.ts`, `topic-threads.ts`).

## Wall-park on worker unavailability (2026-09-12)

A thread whose dispatch returns the zero-attempt exhaustion error
(`NO_WORKERS_AVAILABLE_ERROR` from pa's worker cascade, matched by exact
equality) parks instead of failing: the record goes back to `queued` with a
future `parkedUntil` stamp and an episode counter `unavailableParks`, and the
attempt is NOT counted. Backoff ladder 5/15/30/60 minutes; after 6 parks in one
episode (≈ 3 h 50 m of backoff; 2026-09-13, lowered from 24 to surface sooner)
the next wall outcome fails the record directly — one attempt, the park count
preserved — with the count in the reason. Exactly one `⏸ … parked` FYI posts per
episode; pa's per-resource all-workers-rate-limited alert covers the rest. Every
real outcome (done, retry, failed) resets the counter. `claimThreadStarts`
skips queued records whose stamp is in the future (absent/past/unparseable =
claimable), so the 60 s reconcile drain is the revival mechanism — plus the
cooldown-expiry event below — no new timer. Notes: the park FYI is deliberately
not reply-to-steer anchorable; a `/stop` during a park keeps the stamp, so a
later steer-revival honors the remaining backoff (≤60 min); the drain-cap park
(`MAX_AUTO_RESUMES_PER_CHAIN`) is a different mechanism and writes no stamp.

The stamp has a second writer since 2026-09-13: the lazy stale demotion
(`demoteStale` in `topic-threads.ts`) requeues a 30-min-silent running record
as `queued` with a 5-minute stamp instead of failing it — a bot restart or
crash no longer strands in-flight threads terminally. The record claims itself
once the grace elapses, and the re-claim's own thread FYI is the visibility;
`unavailableParks` stays the wall-park valve's counter and is not touched by
the restart-requeue.

Revival is event-driven since 2026-09-13: the poll-tick drain reads pa's
cooldown ledger (`getCooldownStatus`) before the reconcile, and an entry whose
`cooldown_until` has passed is the "model is back" event — cooldown end times
come from the worker error messages themselves, so they are exact knowledge,
not estimates. On the event the tick evicts the entry via `clearWorkerCooldown`
(unblocking the dispatch cascade for that model) and `wakeWallParked`
(`topic-threads.ts`) rewinds `parkedUntil` to now on every wall-parked record,
so the same tick's reconcile re-claims them immediately. The event fires once
per cooldown by construction: eviction is the fired marker, and a still-limited
retry records a new cooldown with a new end — the next event. A wrong end
self-corrects through one retry-probe-repark cycle.

A second parking class rides the same ladder since 2026-11-04 (fleet-recovery
WP-D): the model-cap hold-expiry park. When pa's failover ladder holds behind a
busy per-model slot (its `PA_MODEL_CAP_HOLD_*` budget) and the slot never
frees, the refusal comes back stamped `modelCapHoldExpired`; the executor
treats it exactly like `NO_WORKERS_AVAILABLE_ERROR` — park queued on the same
5/15/30/60-minute ladder and valve, attempt NOT counted, lastError written in
plain language (`CAP_BUSY_PARK_REASON`, no machinery tokens). The stamp is the
discriminator: an unstamped `model-cap busy:` refusal is an ordinary worker
fault and still fails the record through the normal paths. Parks never surface
to the ledger (the work is still queued, not dead), so a task whose worker had
already posted live progress is never closed failed while a reclaim is still
pending — the 2026-11-04 incident shape.

## Terminal failures surfaced to the voice-inbox ledger (2026-09-13)

A thread record carrying `voiceTaskIds` no longer leaves those tasks promising
work in the app after the thread dies. Every terminal `failed` write — the
2-attempt ladder exhausted AND the wall-park valve — marks each carried task
failed through the worker scripts' telemetry verb
(`task_telemetry.py --event task.failed`), which writes the `task.failed` event
the app renders and moves the task to `failed` through the mirrored transition
table. The call is best-effort, never blocks the failed write; its outcome rides
the `❌ Thread … failed` FYI. Success adds a one-line footer naming the surfaced
tasks. A `task …`-prefixed rejection (the app was reached and refused) adds a
declined notice; anything else is a reach-failure notice — the same split ask
mirroring uses. Parks and ladder retries never surface: a park means the work is
still queued, not dead.

A completing thread owes the opposite duty (answer-completeness 2026-10-30,
resume-on-close): the runtime never writes an answer the worker never gave.
The worker's own `task_complete.py` call is the ONLY thing that closes a
carried task with a result. When the thread settles and a carried task is
still open, the settle arm — in `deliverThreadSuccess`, right after the
routing-retry block — arms ONE bounded resumed turn: pa core's
`armCloseResume` queues the nudge (`buildCloseResumeNudge`) into the
record's `pendingInput` under the key lock, counted on
`ThreadRecord.closeResumes` with the bound `CLOSE_RESUME_MAX = 1`, and the
existing drain resumes the captured session to ask for a proper final
answer. The arm posts one fixed progress note per resumed task
(`CLOSE_RESUME_PROGRESS_NOTE`) through `task_telemetry.py`, never the
worker's own text, from an env stripped of every `PA_WORKER_*` and
`PA_ROUTING_*` key.

Some still-open tasks are never this record's to resume. The ONE shared
classifier (`resumableVoiceTasks`, both triggers) defers: a task routed to
another topic belongs to that destination; a task with no `routed_to` was
never routed (2026-09-16, `vi-d79c09c5eb37`) and pa's `voice-inbox-fallback`
job owns placing it; a task in `awaiting_input` is already waiting on the
operator; a task whose ledger row names a dispatch id other than the
record's own `runState.dispatchId` is owned by another dispatch (a fallback
re-dispatch); a task named by a live async-work registry row belongs to that
tracked run; and a `running` task whose worker dispatch probes alive (or the
probe errors — fail-closed) is still finishing its own close.

The exhausted bound is a needs-you ask, not a give-up (2026-10-30): when the
bound is spent, each still-`running` task gets a `task_input.py` choice ask
(the task moves `running → awaiting_input`), and the operator's answer
resumes the session — each "Try again" buys exactly one more run. A task
still `routed` gets no ask; it is logged and left to the stale-routed arm.
Full mechanics, including the sweep twin's age bands and its never-close
rule: `docs/bot-orchestrator-threads.md` § Resume-on-close.

A settle can also leave a carried task unrouted. When a thread settles `done` and a carried task
still has no `routed_to` (state `received` or `running`), pa's `returnVoiceTaskForRouting` moves it
to `routed` for this thread's topic, with `routing_reason` set to `VOICE_ROUTE_RETRY_REASON`. The
retry message then rides the record's `pendingInput`, so the drain runs it as the next resumed turn.
Because `routed_to` is never cleared, a task is returned at most once.

The reconcile sweep covers settles the executor could not act on: a restart, or a task still
transcribing at settle. It acts only on a record under an hour old with no executor in flight and
nothing queued. If the retry run also ends unrouted, the sweep defers, and pa's
`voice-inbox-fallback` job places the task.
