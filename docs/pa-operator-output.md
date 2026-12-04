# pa operator-facing output (extracted from pa/CLAUDE.md 2026-11-27)

Full wording of the operator-output bullets whose rule headlines stay in `pa/CLAUDE.md`:
the plain-register text rules, the log-only alert demotion table and the alert census
keys. Topic mechanics: `docs/alert-substrate.md` and `docs/connections.md`. Read the
named section before touching operator-facing strings or alert families.

## § failure-text-register — operator-facing failure/routing text is plain register, pins are WIDE (brief 01, 2026-11-03)

- **Operator-facing failure/routing text is plain register, and its pins are WIDE (brief 01, 2026-11-03)**: `voice-inbox-fallback.ts` notices + `routingReason`s and the lane `executor.ts` failure reasons name NO machinery — never "deterministic fallback", never a bare error token (a raw `run.result.error` rides only as DETAIL after "The helper run failed: ", clipped to 160 chars on a whitespace boundary; `NO_WORKERS_AVAILABLE_ERROR` and its equality comparison stay machine-side). Two traps: (1) a "word-only" rewrite of the typed-route reason templates is NOT local — EIGHT pinned files assert the exact strings — grep `Placed in|Sent to` across BOTH packages before editing; (2) `isDeliberateRoutingReason`'s `FALLBACK_REASON_RE` reads HISTORIC ledger rows that keep the old register, so the bucket phrase must stay matched by prefix ("no existing area fits") — never re-anchor the regex to the new wording alone. A third sibling (2026-11-03): edits to `TARGET_INJECTION_TEMPLATE` / `buildTargetInjectionText` must also update the python golden `EXPECTED_TARGET_TEXT` in `projects/voice-inbox/tests/test_worker_scripts.py` — grep `tests/*.py` for golden transcriptions before touching the template.
  - Glance plain-language twins: docs/model-router.md § glance-twins.

## § log-only-demotion — log-only alert demotion (operator directive 2026-11-17)

- **Log-only alert demotion (`lib/alert-demotion.ts`, operator directive 2026-11-17)**: `notifyUser` consults `isLogOnlyAlertFamily(subject)` immediately AFTER the 'attempting' census row — background-run machinery + machine-internal health families (lane-silent, bg-orphan, catchup-budget, worker-exit, lock-lost/lock-busy, clobber-sentinel, quota drift/stale, kernel-pool breach, ledger-stale, reminders-liveness, bus-inject) return `reason:'log-only'` BEFORE dedup/breaker and never mint a card, while the census rows still land (the census keeps the family; the digest store is retired 2026-11-18, lane-librarian O5; workers.test.ts pins the real `attempting` row, so the gate must stay below that log). Emitters need NO changes — a new emitter for a demoted family inherits the demotion; keep-paging subjects (Skill failed, Worker auth expired, nonpaged EARLY WARNING, doctor, escalations, vi-stuck) must never match the table — pinned both ways in `tests/alert-demotion.test.ts`.

## § census-keys — alert census emitter keys are id-free with per-instance `dedupInstance` (2026-09-28)

- **Alert census emitter keys are id-free with per-instance `dedupInstance` (2026-09-28)**: `voice-inbox-stuck`/`-never-routed-failed`/`-transcribe-failed` collapse to one family per key; `NotifyOpts.dedupInstance` keeps per-instance paging without splitting it; `voice-inbox-reroute-parked`/`-redispatch` stay per-id by design. Detail: `docs/alert-substrate.md`.

## § delivery-demux — the operator-output door, verbatim replay + WP-L triggerSummary (2026-09-27, W3)

- **Delivery demux (`lib/operator-output.ts`, 2026-09-27, W3)**: `deliverOperatorOutput` is the single door for operator-facing output (notifyUser/`pa notify`/skill `operator_output`/attention `pwaCard`; resolved-channel delivery; `enabled:false` demotes; transient failures land delivery-dlq.jsonl, flushed by the `voice-inbox-fallback` pass on every run). **The flush replays stored DLQ bodies VERBATIM through the door — any body-mutating seam inside the door must be idempotent** (2026-11-18: a verbatim replay doubled a suffix — endsWith guard `61c9c86`). **WP-L (2026-11-06)**: `machineTurn` cards may carry `triggerSummary` (`--trigger-summary`) — the turn's user-readable trigger, fallback 'Automatic follow-up'; wired: watch-jobs reports/escalations, orchestration-turn-close, lane-progress-watch, notify opts. Full contract: `docs/connections.md` § Operator-facing delivery demux.
