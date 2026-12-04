/**
 * Voice-inbox route drain gate (2026-09-17; unified routing brain phase E,
 * 2026-09-29) — the poll-tick scheduler that PLACES a received voice-inbox
 * task. The telegram bot's route drain and the voice-inbox channel engine's
 * drain call gate(taskId, state) for each INBOX entry (text starting
 * VOICE_INBOX_ENTRY_PREFIX) whose task is received or routed. gate is
 * synchronous, never awaits and never throws (the 2026-09-15 catchup lane
 * wedge was an unbounded await on a shared tick). It answers:
 *   hold — neither injected nor consumed, re-checked next tick;
 *   drop — consumed without injection.
 * 2026-10-20 (drain-drop root cause): the route-queue drain consults the
 * gate with 'received' ONLY — a routed task's inbox marker is the DRAIN's
 * discriminator now (drop once the task was actually injected; else a
 * bounded hold, then a typed-route-gave-up drop). Here, a non-received state
 * drops only when this drain's own attempt placed the task (stale-refire
 * protection, f5d8e28 + A1); any other non-received state holds.
 * An inbox entry is NEVER injected as a turn: the LLM routing turn is
 * retired (unified routing brain phase E). A received task starts ONE
 * fire-and-forget attempt through the shared action
 * (voice-inbox-typed-route-action.ts) — the routing brain under
 * model_router block, else the deterministic floor — at most
 * TYPED_ROUTE_MAX_CONCURRENT at once. A placed attempt's record holds the
 * entry until the task reads routed; the entry is then consumed by the
 * route-queue drain's routed-marker discriminator (once the task's carrier
 * was injected) — not by this gate (2026-10-20). An attempt that did not
 * place (escalated, script-failed, threw, or past its deadline) is retried after
 * TYPED_ROUTE_RETRY_MS; once the hold cap passes, the entry is dropped with a
 * typed-route-gave-up warn and the task stays received for the
 * voice-inbox-fallback job's received arm (the backstop).
 *
 * Cancel token (2026-09-17, R18): the drain shares a {cancelled} token with
 * each attempt and flips it in the SAME deadline callback that frees the
 * attempt's slot; the action checks it immediately before it would spawn
 * route_task.py, so a late attempt never places a task after the drain moved
 * on (the retry does). TYPED_ROUTE_ATTEMPT_DEADLINE_MS is DERIVED
 * (TYPED_ROUTE_CLIENT_MAX_MS + WORKER_SCRIPT_TIMEOUT_MS +
 * TYPED_ROUTE_DEADLINE_MARGIN_MS) to be strictly greater than the attempt's
 * own worst case, so the deadline cannot fire while a spawned route_task.py
 * could still be running. A 'placed' outcome that still arrives after the
 * deadline logs typed-route-placed-after-deadline as a tripwire.
 *
 * Phase C: when a model_router block exists (the backup judge is always
 * configured), the attempt deadline and the hold stretch by the judge's budget
 * (typedRouteAttemptDeadlineMs / typedRouteHoldMaxMs).
 *
 * Log vocabulary (read by the systemic D4 detector — keep the words): a
 * non-placing attempt logs typed-route-escalated with its why and
 * next: 'retry'; typed-route-claim-busy; typed-route-gave-up at the hold cap.
 * Escalated lines also carry durationMs (wall time of the attempt, RCA
 * B4 2026-10-10) so slow-vs-instant failures are distinguishable.
 */
import { log } from './log.js';
import { repoRootFromModule } from './git-root.js';
import { voiceInboxLedgerPath } from './voice-inbox-ledger.js';
import { DEFAULT_TYPESAFE_TIMEOUT_MS, TYPESAFE_MAX_ATTEMPTS } from './typesafe-client.js';
import { WORKER_SCRIPT_TIMEOUT_MS } from './voice-inbox-transcribe.js';
import { readVoiceInboxRoutingFileConfig, type VoiceInboxRoutingFileConfig } from './voice-inbox-routing-config.js';
import { logTypedRouteAction, routeVoiceInboxTaskTyped, type TypedRouteOutcome } from './voice-inbox-typed-route-action.js';

const MODULE = 'voice-inbox-typed-route-drain';

export const TYPED_ROUTE_MAX_CONCURRENT = 2;
export const TYPED_ROUTE_HOLD_MAX_MS = 120_000;
/**
 * Conservative worst case for one askSystemOne call (R18): the client already
 * bounds the WHOLE call, retries included, to DEFAULT_TYPESAFE_TIMEOUT_MS —
 * this multiplies by TYPESAFE_MAX_ATTEMPTS anyway so the bound stays correct
 * even if a future client change drops that shared-budget cap across attempts.
 */
export const TYPED_ROUTE_CLIENT_MAX_MS = DEFAULT_TYPESAFE_TIMEOUT_MS * TYPESAFE_MAX_ATTEMPTS;
/** Slack above the derived worst case (claim + DB reads + scheduling jitter). */
export const TYPED_ROUTE_DEADLINE_MARGIN_MS = 22_000;
/**
 * DERIVED, not a bare literal (R18): strictly greater than the client's own
 * worst case plus route_task.py's own kill timeout plus margin —
 * voice-inbox-typed-route-drain.test.ts TD-INEQ pins this arithmetic.
 * INT-3 re-land (orchestrator ruling): with the transcribe/route script kill
 * timeout widened to 120,000 ms (WORKER_SCRIPT_TIMEOUT_MS, Windows
 * 12b0218/d666a7e) the derivation now evaluates to
 * 8,000 + 120,000 + 22,000 = 150,000 ms (was 60,000 when the kill timeout
 * was 30,000 ms) — TD-INEQ keeps its margin by derivation, and the test pins
 * both the literal and the margin invariant.
 */
export const TYPED_ROUTE_ATTEMPT_DEADLINE_MS =
  TYPED_ROUTE_CLIENT_MAX_MS + WORKER_SCRIPT_TIMEOUT_MS + TYPED_ROUTE_DEADLINE_MARGIN_MS;
export const TYPED_ROUTE_CLAIM_BUSY_RETRY_MS = 15_000;
/** Phase E: the pause before an attempt that did not place is retried. */
export const TYPED_ROUTE_RETRY_MS = 15_000;
export const TYPED_ROUTE_CONFIG_CACHE_MS = 5_000;
export const TYPED_ROUTE_RECORD_CAP = 500;
/** Phase C (C-D6): slack above the backup judge's own budget in the derived
 *  attempt deadline (claim, DB reads, the judge's spawn overhead). */
export const JUDGE_DEADLINE_SLACK_MS = 10_000;
/** Phase C: the hold always outlives the attempt deadline by this much. */
export const TYPED_ROUTE_HOLD_OVER_DEADLINE_MS = 30_000;

/** The attempt deadline for THIS config (phase C, C-D6): the constant when no
 *  backup judge can run; plus the judge's budget and slack when the brain
 *  intake is live (a model_router block exists). */
export function typedRouteAttemptDeadlineMs(fileConfig: VoiceInboxRoutingFileConfig): number {
  const judge =
    fileConfig.pwaBrain === 'live' && fileConfig.judgeFallback !== undefined
      ? fileConfig.judgeFallback.timeoutMs + JUDGE_DEADLINE_SLACK_MS
      : 0;
  return TYPED_ROUTE_ATTEMPT_DEADLINE_MS + judge;
}

/** The hold cap for THIS config: never below TYPED_ROUTE_HOLD_MAX_MS and
 *  always TYPED_ROUTE_HOLD_OVER_DEADLINE_MS past the attempt deadline. */
export function typedRouteHoldMaxMs(fileConfig: VoiceInboxRoutingFileConfig): number {
  return Math.max(TYPED_ROUTE_HOLD_MAX_MS, typedRouteAttemptDeadlineMs(fileConfig) + TYPED_ROUTE_HOLD_OVER_DEADLINE_MS);
}

export type TypedRouteVerdict = 'hold' | 'drop';

export interface VoiceInboxTypedRouteDrainOptions {
  nowFn?: () => number;
  readConfigFn?: () => VoiceInboxRoutingFileConfig;
  /** cancelToken: the SAME object for this attempt's whole lifetime, shared
   *  with the deadline timer (R18) — a test can capture it to assert the
   *  timer flips it. */
  routeTaskFn?: (
    taskId: string,
    fileConfig: VoiceInboxRoutingFileConfig,
    cancelToken: { cancelled: boolean }
  ) => Promise<TypedRouteOutcome>;
  maxConcurrent?: number;
  holdMaxMs?: number;
  attemptDeadlineMs?: number;
  retryMs?: number;
  setTimeoutFn?: (fn: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
}

export interface VoiceInboxTypedRouteDrain {
  /** Synchronous; never throws. */
  gate(taskId: string, state: string): TypedRouteVerdict;
  inFlightCount(): number;
}

interface TaskRecord {
  firstSeenMs: number;
  status: 'waiting' | 'in-flight' | 'placed';
  notBeforeMs: number;
  token?: object;
}

export function createVoiceInboxTypedRouteDrain(opts: VoiceInboxTypedRouteDrainOptions = {}): VoiceInboxTypedRouteDrain {
  const nowFn = opts.nowFn ?? Date.now;
  const readConfigFn = opts.readConfigFn ?? (() => readVoiceInboxRoutingFileConfig());
  const maxConcurrent = opts.maxConcurrent ?? TYPED_ROUTE_MAX_CONCURRENT;
  const retryMs = opts.retryMs ?? TYPED_ROUTE_RETRY_MS;
  const setTimeoutFn =
    opts.setTimeoutFn ??
    ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return t;
    });
  const clearTimeoutFn = opts.clearTimeoutFn ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const routeTaskFn =
    opts.routeTaskFn ??
    (async (
      taskId: string,
      fileConfig: VoiceInboxRoutingFileConfig,
      cancelToken: { cancelled: boolean }
    ): Promise<TypedRouteOutcome> => {
      const repoRoot = await repoRootFromModule(__filename);
      return routeVoiceInboxTaskTyped(taskId, {
        caller: MODULE,
        repoRoot,
        ledgerPath: voiceInboxLedgerPath(),
        fileConfig,
        cancelToken,
      });
    });

  const records = new Map<string, TaskRecord>();
  const live = new Set<object>();
  let cached: { atMs: number; value: VoiceInboxRoutingFileConfig } | undefined;

  function config(now: number): VoiceInboxRoutingFileConfig {
    if (cached === undefined || now - cached.atMs >= TYPED_ROUTE_CONFIG_CACHE_MS) {
      cached = { atMs: now, value: readConfigFn() };
    }
    return cached.value;
  }

  function prune(now: number, holdMs: number): void {
    if (records.size < TYPED_ROUTE_RECORD_CAP) return;
    for (const [id, rec] of records) {
      if (rec.status !== 'in-flight' && now - rec.firstSeenMs > holdMs) records.delete(id);
    }
  }

  /** The record still owned by this attempt, or undefined. Clears its token. */
  function settle(taskId: string, token: object): TaskRecord | undefined {
    const rec = records.get(taskId);
    if (rec === undefined || rec.token !== token) return undefined;
    rec.token = undefined;
    return rec;
  }

  /** Phase E: an attempt that did not place waits retryMs, then tries again. */
  function retryLater(rec: TaskRecord | undefined): void {
    if (rec === undefined) return;
    rec.status = 'waiting';
    rec.notBeforeMs = nowFn() + retryMs;
  }

  function start(taskId: string, rec: TaskRecord, fileConfig: VoiceInboxRoutingFileConfig): void {
    const attemptDeadlineMs = opts.attemptDeadlineMs ?? typedRouteAttemptDeadlineMs(fileConfig);
    const token = {};
    live.add(token);
    rec.status = 'in-flight';
    rec.token = token;
    // R18: one cancel token per attempt, shared with routeTaskFn below. The
    // deadline timer flips it FIRST, before the drain-side bookkeeping.
    const cancelToken = { cancelled: false };
    const timer = setTimeoutFn(() => {
      cancelToken.cancelled = true;
      if (!live.delete(token)) return;
      retryLater(settle(taskId, token));
      logTypedRouteAction('warn', MODULE, taskId, 'typed-route-escalated', { why: 'attempt-deadline', attemptDeadlineMs, next: 'retry' });
    }, attemptDeadlineMs);
    // RCA-detectors B4 (2026-10-10): escalation lines carry durationMs so a
    // slow attempt is distinguishable from an instantly-failing one.
    const attemptStartedMs = nowFn();
    let attempt: Promise<TypedRouteOutcome>;
    try {
      attempt = Promise.resolve(routeTaskFn(taskId, fileConfig, cancelToken));
    } catch (err) {
      attempt = Promise.reject(err);
    }
    attempt
      .then(
        (outcome) => {
          clearTimeoutFn(timer);
          if (!live.delete(token)) {
            // The deadline already fired and scheduled a retry. A 'placed'
            // outcome here means route_task.py ran AFTER the deadline — the
            // deadline arithmetic is wrong; surface it (nothing can undo it).
            if (outcome?.kind === 'placed') {
              logTypedRouteAction('warn', MODULE, taskId, 'typed-route-placed-after-deadline', {
                why: 'the attempt placed the task after its own deadline had fired; check the deadline arithmetic',
              });
            }
            return;
          }
          const mine = settle(taskId, token);
          switch (outcome?.kind) {
            case 'placed':
              if (mine) mine.status = 'placed';
              break;
            case 'raced':
              if (mine) records.delete(taskId);
              break;
            case 'claim-busy':
              if (mine) {
                mine.status = 'waiting';
                mine.notBeforeMs = nowFn() + TYPED_ROUTE_CLAIM_BUSY_RETRY_MS;
              }
              logTypedRouteAction('info', MODULE, taskId, 'typed-route-claim-busy', {});
              break;
            case 'escalated':
              retryLater(mine);
              logTypedRouteAction('info', MODULE, taskId, 'typed-route-escalated', {
                why: outcome.why,
                next: 'retry',
                durationMs: nowFn() - attemptStartedMs,
              });
              break;
            default:
              retryLater(mine);
              logTypedRouteAction('warn', MODULE, taskId, 'typed-route-escalated', {
                why: outcome?.kind === 'script-failed' ? `script-exit-${outcome.scriptExit}` : 'malformed-outcome',
                next: 'retry',
                durationMs: nowFn() - attemptStartedMs,
              });
          }
        },
        (err: unknown) => {
          clearTimeoutFn(timer);
          if (!live.delete(token)) return;
          retryLater(settle(taskId, token));
          logTypedRouteAction('warn', MODULE, taskId, 'typed-route-escalated', {
            why: 'threw',
            error: err instanceof Error ? err.message : String(err),
            next: 'retry',
            durationMs: nowFn() - attemptStartedMs,
          });
        }
      )
      .catch(() => {
        /* never let a bookkeeping error become an unhandled rejection */
      });
  }

  function gate(taskId: string, state: string): TypedRouteVerdict {
    try {
      if (state !== 'received') {
        // 2026-10-20 drain-drop root cause: the ledger word alone no longer
        // drops. `routed` is also the NORMAL state of a queued task awaiting
        // dispatch — route_task.py commits `routed` BEFORE appending the
        // carrier entry, so dropping on the bare word destroyed a routed-but-
        // never-dispatched task's only queue line (four strands on
        // 2026-10-20). The route-queue drain now owns routed markers (drop
        // only once the task was actually injected; else a bounded hold).
        // This arm remains for direct gate callers: drop only when THIS
        // drain's own attempt placed the task — the stale-refire protection
        // f5d8e28 (2026-09-17) + amendment A1 added the routed-drop for — and
        // hold otherwise (the safe direction).
        const rec = records.get(taskId);
        records.delete(taskId);
        return rec !== undefined && rec.status === 'placed' ? 'drop' : 'hold';
      }
      const now = nowFn();
      const fileConfig = config(now);
      const holdMs = opts.holdMaxMs ?? typedRouteHoldMaxMs(fileConfig);
      let rec = records.get(taskId);
      if (rec === undefined) {
        prune(now, holdMs);
        rec = { firstSeenMs: now, status: 'waiting', notBeforeMs: now };
        records.set(taskId, rec);
      }
      if (rec.status === 'placed') return 'hold';
      if (now - rec.firstSeenMs >= holdMs) {
        records.delete(taskId);
        logTypedRouteAction('warn', MODULE, taskId, 'typed-route-gave-up', { holdMaxMs: holdMs });
        return 'drop';
      }
      if (rec.status === 'in-flight') return 'hold';
      if (now < rec.notBeforeMs || live.size >= maxConcurrent) return 'hold';
      start(taskId, rec, fileConfig);
      return 'hold';
    } catch (err) {
      log('warn', MODULE, 'typed route gate failed; holding the entry', {
        taskId,
        error: err instanceof Error ? err.message : String(err),
      });
      return 'hold';
    }
  }

  return { gate, inFlightCount: () => live.size };
}
