> **WP-12 (2026-11-15): the telegram bot tree was removed — the BOT-specific rows below are frozen history. The pa-side doctrine on this page (worker-exec kill-tree correctness, blackboard heartbeat pairing, orphan-worker-reap harvestUntil protection, thread-liveness OS verdicts) governs LIVE pa modules and stays authoritative.

# Worker-pid registry & topic-lock invariants — bot kill/reap correctness

Split from `docs/bot-reliability-internals.md` 2026-09-14 (budget-pressure
doctrine: a second trim inside 24h splits at the natural fault line instead of
shaving again). Read before touching `worker-pids.ts`, `worker-exec.ts`'s kill
helpers, blackboard lock renewal (`startLockRenewal`/`updateHeartbeat`),
`orphan-worker-reap.ts`, or the orphan-reaper's dead-dispatch arm — these
invariants cover kill correctness, lock freshness and reap timing for the same
underlying registry, and each was added after a real incident.

## Worker-pid registry & topic-lock invariants (AI-112/113/114, 2026-08-08)

Three related fixes from the same incident (a `/stop` that couldn't kill a real
62-minute `agy` dispatch). Read together, not separately — they cover kill
correctness, lock freshness, and reap timing for the same underlying registry.

**AI-112 — kill the whole tree, not just the wrapper.** `worker-exec.ts`'s kill helpers
kill `child.pid` (the shell wrapper) AND every PID in `bgTaskMap` (live descendants,
heartbeat-refreshed from the real OS process tree) via the shared
`selectKillTargets()`/`killWorkerTree()` pair. The wrapper can die while the real CLI
child keeps running; killing only the wrapper leaves that child alive with its registry
row gone. `cleanupOrphanedWorkers` (`worker-pids.ts`) already did this for the
startup-orphan case — the two must not drift; a comment in each cross-references the other.

**AI-113 — every blackboard lock holder heartbeats its own row, nothing else's.**
`Blackboard.updateHeartbeat` matches on `(resource, agent, contextId)` all three
together — a heartbeat from `agent: 'agy'` cannot refresh a lock held under
`agent: 'telegram-bot'` on the same `resource`. The bot's topic-serialization lock
therefore needs its own renewal: `processUpdate` calls
`startLockRenewal(resourceId, 'telegram-bot', contextId, ...)` right after acquiring the
lock and `.stop()`s it in the same `finally` that releases it. **Do not remove this
pairing** — without it, any dispatch phase with no worker actively heartbeating (voice
transcription, between failover attempts, the post-worker send/DLQ tail) can silently
outlive the 10-minute TTL (`PA_HEARTBEAT_STALE_MS`) and let a second update into the
same topic. The renewal's own 6h cap (`PA_LOCK_RENEW_MAX_MS`) keeps this from becoming
an unconditionally-forever lock — a truly-hung dispatch still loses the lock via the
normal TTL/purge path once the cap stops renewal.

**AI-114 — the orphan sweep needs its own protection, not just the bot's.**
`pa/src/lib/maintenance/jobs/orphan-worker-reap.ts` calls `cleanupOrphanedWorkers()`
**every 60 seconds** from `pa catchup` — a separate process with no access to the bot's
`excludeSkills` protection set (kept in `main.ts` as defense-in-depth for a pre-upgrade
bot binary during rollout). Without its own protection that sweep silently defeated
AI-095's 45-minute harvest window — reaping a crashed-spawner's still-replying worker
within a minute instead of leaving it 45 minutes to finish and get harvested. Fixed by
making protection intrinsic to the registry row: bot topic dispatches stamp
`harvestUntil` (via `RunOptions.harvestWindowMs`, 50 minutes) on their worker-pid entry
at spawn time, and `cleanupOrphanedWorkers` honors it regardless of caller. `pa run`
skill dispatches don't set it and keep the original kill-within-60s behavior.

**AI-241 — the dead-dispatch arm decides from the OS, not registry membership
(2026-09-14, t-31 drop-proof design).** `isTopicWorkerAliveOnMachine`
(orphan-reaper.ts; the `isTopicWorkerAlive` dep consulted at
`evaluatePendingDispatch` Step 1) treats the worker-pids registry as a HINT —
candidate pids to resolve — never the verdict, because it lies stale after bot
restarts in both directions (entry lingers while the process is dead; entry
gone while the process lives). Prong 1 resolves registered wrapper +
descendant pids against process-tree's shared snapshot (`areProcessesAlive`,
plus a `getDescendantPids` tree-walk when the descendants list is empty — the
30 s heartbeat gap); prong 2, reached only when prong 1 found nothing alive,
scans the snapshot's command lines (`findProcessesByCommandLine`) for the
record's session id and tee-path basename — the live-but-unregistered case.
A cmdline miss (POSIX snapshots carry none) is "no evidence", never positive
proof of death. Mirrors the pa-side `collectDispatchAliveTargets` contract.

## AI-228 — crash recovery for thread records (2026-09-14)

- **The zombie hole this closes:** a bot crash mid-thread-dispatch left the
  ThreadRecord at `running` with a frozen `updatedAt`. Thread dispatches never
  write PendingDispatch records (the executor fires `runWithFailover` on
  resource `topic-<key>-th<n>` directly), so the AI-095 reaper never saw them.
  Only the lazy 30-min `demoteStale` sweep eventually requeues.
  `reapOrphanedThreads` (orphan-reaper.ts) is the sibling pass: launched from
  main.ts's startup chain AFTER the awaited `cleanupOrphanedWorkers` kill pass
  (a live orphan inside its 50-min `harvestUntil` window keeps its registry
  entry; a dead one's is already gone). It enumerates every store
  (`listStoreKeys` + `listThreads` — lazy demotion requeues the >30-min
  tail for free) and adopts each record still `running`; at process start,
  before any claim can fire, that IS the orphan set.
- **`settleOrphanedThread` is the idempotency primitive:** re-loads under the
  per-key lock and writes ONLY while `status === 'running' && runSeq` matches
  the adopted sequence — a claim, `/stop`, `demoteStale` or a settle racing the
  reaper no-ops instead of clobbering. `restartParkFields` is the single
  restart-park shape `demoteStale` and the reaper's demote share:
  `queued` + `restart-parked: <reason> — auto-requeued` + a ~5-min
  `parkedUntil`. A crash is not an attempt outcome — `attempts`,
  `unavailableParks` and `pendingInput` are never in the shape.
- **Outcomes:** a harvestable result (registry `teePath` → `extractTeeResult`,
  or a resumed run's claude-family transcript → `extractFinalAssistantText`
  anchored at adopted `updatedAt − THREAD_HARVEST_LOOKBACK_MS`, gated on
  `TRANSCRIPT_QUIESCENT_MS` mtime quiescence + the AI-202 premature-async
  guard) → `done` + `lastResult` (uncapped, redacted) + `thread_completed` +
  the `✅ Thread <id> done:` FYI. All carried `voiceTaskIds` terminal
  + no result → `done` with an honest note, NO FYI (the ledger read fails
  OPEN ⇒ treated open ⇒ demote). Dead + no result → restart-parked demote;
  the reclaim is the funnel's (claimThreadStarts + reconcile + the claim's
  own 🧵 FYI). Live → `touchThread` replaces the dead pump; the record
  stays `running`. A post-anchor reply inside the quiescence window
  waits a round rather than demoting under finished work.
- **Liveness:** `isThreadWorkerAliveOnMachine` shares the AI-241 OS-truth core —
  resource `topic-<key>-th<n>` (byte-identical to the executor's), needles =
  resumed session id + matching registry entries' `teePath` basenames. Accepted
  hole, test-pinned: a fresh-run claude orphan that lost its registry entry has
  no needle → false-negative to dead → demote-while-alive → duplicate run;
  bounded — a live orphan inside its harvest window keeps its entry.
- **Give-up tail:** orphans still alive past `REAP_MAX_WAIT_MS` + grace hand to
  a shared `unref()`'d 60 s interval. It pumps and settles until each
  exits or the process ends. pa's own orphan sweep kills it at `harvestUntil`,
  bounding the watch. The watcher clears itself when its last
  record settles, never blocking process exit.


## Restart adoption of detached workers (2026-11-09)

Reports: `plans/2026-11-09-restart-kills-worker-REPORT.md`, `plans/2026-11-09-dispatch-orphan-adopt-REPORT.md`.

- **Principle:** taking over a detached worker's `spawnedBy` (the bot becomes supervisor of record) removes BOTH the dead-spawner reap and the harvest-window kill. Adoption therefore needs: a heartbeat refresh (the entry mtime is the supervision clock other jobs honour, e.g. `voice-inbox-fallback` judges stale at 5 min), a hard age bound (`ADOPTED_WORKER_MAX_AGE_MS` = 2 h from `startedAt`, entries carry `adoptedAt`), a sweep path that unlinks the entry once all tracked pids exit (the adopter is not the executor), and a stop when a record settles while its adopted worker is alive.
- **Both lanes use `adoptOrphanedWorkers`:** thread records (`topic-<key>-th<n>`) and, via `ReaperDeps.adoptLiveWorker`, dispatch records (`topic-<chat>_<thread>`, matched by resource only: `PendingDispatch` has no `dispatchId`). Past the 45-min dispatch deadline `ReaperDeps.stopLiveWorker` kills only entries with `adoptedAt` set and `startedAt` before this process's boot. A live foreign supervisor's entry is never rewritten.
- **Liveness is checked BEFORE harvest in `evaluateOrphanedThread`:** a live tracked worker is pumped and returns `waiting`; text-based early settle only runs for a dead worker (interim text such as "build is now running" settled t-183 `done` and re-opened the kill window).
- **Known cost:** a chat-lane message queued behind a live adopted orphan gets NO notice until the worker exits (up to 2 h). A transcript-quiescence bound was rejected: a worker legitimately waiting on a build is quiet for 24+ min.
- **Residuals:** a bot down >5 min before its first adoption round can still lose a worker to `voice-inbox-fallback` (it snapshots the registry once per pass); a catchup-spawned worker whose loop is already dead at the startup sweep is still killed (the new loop re-runs the work); the dispatch-lane `checkRecoverySource` live arm can still settle on interim text.
