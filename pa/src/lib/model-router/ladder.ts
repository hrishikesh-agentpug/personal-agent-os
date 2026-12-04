/**
 * Unified routing brain phase C — the fallback ladder (PLAN §3), shared by
 * both channels. Rung 1 is routeTurn with its TypeSafe ask. Rung 2 (INTAKE
 * only; the backup judge is always configured) re-runs routeTurn
 * with ONE fleet worker as the judge (judge-ask.ts + judge-run.ts) — the same
 * question set, the same validator, the same resolve. Rung 3 is the
 * deterministic floor: the table in rank order minus manual-only, cooling,
 * faulting and banned workers, demoted workers last (floor.ts), riding the
 * dispatch as the chain, never as a preferred-worker pin.
 *
 * Shadow metering: rung 2's routeTurn writes its own line with reason prefix
 * 'rung2:'; a rung-3 floor decision writes ONE line keeping the routing-
 * failure fallback lane's words ('fallback-spawn:<cause>' / 'fallback-empty')
 * so the systemic D3 detector reads it unchanged (phase-C spec C-D9).
 * A destination (a voice route line, a requeue, a lane dispatch, a backstop
 * or a shadow ask) never spawns a judge: mode 'no-judge' (C-D8).
 */
import type { CostTierConfig, ModelRouterConfig } from '../../types.js';
import { DEFAULT_JUDGE_FALLBACK } from '../../config.js';
import { availabilityHealthSnapshot } from '../worker-availability.js';
import { constraintSetsAt, resolveConstraintRules } from '../constraint-rules.js';
import { log } from '../log.js';
import { routeTurn } from './router.js';
import type { RouteTurnInput, RouteTurnResult } from './router.js';
import type { FloorHealth, FloorPick } from './floor.js';
import { acquireJudgeSlot, pickJudgeWorker } from './judge-run.js';
import type { JudgeSlot } from './judge-run.js';
import { makeJudgeAsk } from './judge-ask.js';
import type { JudgeAskFn } from './judge-ask.js';
import { isTypeSafeConfigured } from '../typesafe-client.js';
import { floorChain } from './floor.js';
import { loadModelResolutionDeps } from './model-resolution.js';
import { isCliEnabled } from '../../model-prefs.js';
import type { ContextStore } from './context-reader.js';
import type { DispatchHop } from './dispatch-hops.js';
import { appendShadowRecord } from './shadow.js';

const MODULE = 'model-router';

export const RUNG2_REASON_PREFIX = 'rung2:';
export const JUDGE_RACE_SLACK_MS = 5_000;
export const FLOOR_REASON_PICKED_PREFIX = 'fallback-spawn:';
export const FLOOR_REASON_EMPTY = 'fallback-empty';

/** 'full' = intake (rung 2 may run); 'no-judge' = rungs 1 and 3 only. */
export type LadderMode = 'full' | 'no-judge';

export interface LadderConfig {
  /** MUST be the SAME object as the caller's `input.config` — the judge is
   *  picked from the very block `routeTurn` is about to decide against, and a
   *  second (even deep-equal) copy is how the two could disagree. Every §4
   *  caller passes one `block` into both. */
  model_router: ModelRouterConfig;
  cost_tier?: CostTierConfig;
  workers: ReadonlyArray<{ name: string; manual_only?: boolean }>;
}

export interface LadderDeps {
  routeTurnFn?: (input: RouteTurnInput) => Promise<RouteTurnResult>;
  /** Builds rung 2's ask for the picked judge (default makeJudgeAsk). */
  judgeAskFactory?: (pick: FloorPick, timeoutMs: number, slotIndex: number) => JudgeAskFn;
  healthFn?: (names: string[]) => Promise<ReadonlyMap<string, FloorHealth>>;
  acquireJudgeSlotFn?: (maxConcurrent: number) => Promise<JudgeSlot | null>;
  /** Test seam: the rung-2 race budget in ms (default timeout_ms + JUDGE_RACE_SLACK_MS). */
  raceTimeoutMs?: number;
}

export type RungTwoSkip = 'destination' | 'no-judge-worker' | 'judge-busy';

export interface JudgeLadderOutcome {
  /** The deciding result: rung 1's when it routed or rung 2 did not run; rung 2's when it ran. */
  result: RouteTurnResult;
  /** 1 = rung 1 answered or rung 2 never ran; 2 = rung 2 ran (routed or not). */
  rung: 1 | 2;
  /** Rung 2 ran: rung 1's fail-open reason. */
  rung1Reason?: string;
  /** Rung 1 failed with classify-failed but rung 2 did not run: why. */
  rung2Skipped?: RungTwoSkip;
}

/**
 * Rungs 1 and 2. Rung 2 runs only when rung 1 fails with 'classify-failed'
 * (no key, open breaker, timeout, HTTP error, invalid tier/score), mode is
 * 'full', a model_router block exists, a judge
 * worker is eligible and a judge slot is free. Never throws. A result that is
 * still not routed is the caller's cue for rung 3.
 */
export async function routeTurnWithJudge(
  input: RouteTurnInput,
  cfg: LadderConfig,
  mode: LadderMode,
  deps: LadderDeps = {},
): Promise<JudgeLadderOutcome> {
  const routeFn = deps.routeTurnFn ?? routeTurn;
  const safeRoute = async (i: RouteTurnInput): Promise<RouteTurnResult> => {
    try {
      return await routeFn(i);
    } catch {
      return { outcome: 'fail-open', reason: `${i.reasonPrefix ?? ''}error` };
    }
  };
  const first = await safeRoute(input);
  if (first.outcome === 'routed' || first.reason !== 'classify-failed') return { result: first, rung: 1 };
  const skip = (why: RungTwoSkip, level: 'info' | 'warn'): JudgeLadderOutcome => {
    log(level, MODULE, `rung 2 skipped: ${why}`, { topicKey: input.topicKey });
    return { result: first, rung: 1, rung2Skipped: why };
  };
  if (mode !== 'full') return skip('destination', 'info');
  const judge = cfg.model_router.ladder?.judge_fallback ?? DEFAULT_JUDGE_FALLBACK;
  let health: ReadonlyMap<string, FloorHealth>;
  try {
    health = await (deps.healthFn ?? availabilityHealthSnapshot)(cfg.workers.map((w) => w.name));
  } catch {
    health = new Map();
  }
  const sets = constraintSetsAt(resolveConstraintRules(cfg), input.now);
  const pick = pickJudgeWorker({
    judge,
    table: cfg.model_router.table ?? [],
    workers: cfg.workers,
    health,
    demoted: sets.demoted,
    banned: sets.banned,
  });
  if (!pick) return skip('no-judge-worker', 'warn');
  // CLI-level Model Settings toggle (WP-B, 2026-11-04 incident): a worker
  // whose CLI is switched off in model-prefs.json must never judge. Checked
  // AFTER the pick so BOTH arms are covered — the floor arm is already
  // excluded via floorChain's prefs filter, this closes the explicit
  // `judge.worker:` pin arm. Fresh prefs read (tiny file; judge picks are
  // intake-only and rare). No cli:false entries => always true =>
  // byte-identical.
  if (!isCliEnabled(pick.worker)) return skip('no-judge-worker', 'warn');
  let slot: JudgeSlot | null;
  try {
    slot = await (deps.acquireJudgeSlotFn ?? acquireJudgeSlot)(judge.max_concurrent);
  } catch {
    slot = null;
  }
  if (!slot) return skip('judge-busy', 'warn');
  const held = slot;
  const factory = deps.judgeAskFactory ?? ((p: FloorPick, t: number, i: number) => makeJudgeAsk(p, t, i));
  const attempt = safeRoute({ ...input, ask: factory(pick, judge.timeout_ms, held.index), reasonPrefix: RUNG2_REASON_PREFIX });
  // The slot is held until the judge dispatch itself settles — even after the
  // race below gives up on it (the worker is still running).
  void attempt.then(
    () => held.release(),
    () => held.release(),
  );
  const budget = deps.raceTimeoutMs ?? judge.timeout_ms + JUDGE_RACE_SLACK_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<'timeout'>((resolve) => {
    // Deliberately NOT unref'd: this timer IS the race budget — the caller is
    // parked on the race below and the timer is the only thing that can fire
    // when a judge never settles. An unref'd timer does not keep the loop
    // alive, so on an otherwise idle loop (exactly the test seam's shape, and
    // any single-purpose CLI run) the process would exit BEFORE the budget
    // fired — the await pending forever and the decline record lost (CI macos
    // 2026-11-01: RD-L/RD-B/RD-T cancelledByParent "event loop has already
    // resolved"). The timer is cleared immediately after the race, so it can
    // never extend process life beyond the budget window.
    timer = setTimeout(() => resolve('timeout'), budget);
  });
  const raced = await Promise.race([attempt, timedOut]);
  if (timer !== undefined) clearTimeout(timer);
  if (raced === 'timeout') {
    // The race gives up BEFORE routeTurn settles, so no shadow line is written
    // for this attempt — this log is the only trace of a judge that overran
    // its budget (T4).
    log('warn', MODULE, `rung 2 timed out on ${input.topicKey} after ${budget} ms`, { topicKey: input.topicKey });
  }
  const second: RouteTurnResult =
    raced === 'timeout' ? { outcome: 'fail-open', reason: `${RUNG2_REASON_PREFIX}timeout`, decline: 'timeout' } : raced;
  return { result: second, rung: 2, rung1Reason: first.reason };
}

/** Rung 3's worker half: floorChain with the health snapshot and the
 *  constraint-rule sets in force at `now`. Resolution deps are built ONCE per
 *  call (SPEC 2026-10-29 WP1.5): a catalog entry routes the pick's model
 *  through the seam; catalog absent => R0 => the row's model (byte-identical).
 *  Never throws ([] on any fault). */
export async function resolveFloorChain(
  cfg: LadderConfig,
  now: Date,
  deps: { healthFn?: LadderDeps['healthFn'] } = {},
): Promise<FloorPick[]> {
  try {
    const sets = constraintSetsAt(resolveConstraintRules(cfg), now);
    const health = await (deps.healthFn ?? availabilityHealthSnapshot)(cfg.workers.map((w) => w.name));
    return floorChain({
      table: cfg.model_router.table ?? [],
      workers: cfg.workers,
      health,
      demoted: sets.demoted,
      banned: sets.banned,
    }, loadModelResolutionDeps());
  } catch {
    return [];
  }
}

/** The floor chain as dispatch hops (phase A S17): model rides when the row names one. */
export function floorHops(floor: readonly FloorPick[]): DispatchHop[] {
  return floor.map((p) => (p.model !== undefined ? { worker: p.worker, model: p.model } : { worker: p.worker }));
}

/** ONE shadow line + ONE warn log per rung-3 floor decision. Never throws. */
export function recordFloorMetering(a: {
  shadowPath: string;
  topicKey: string;
  /** `ContextStore`, NOT the two-channel literal: C8 passes
   *  `routeInput.store` straight through, and `RouteTurnInput.store` is
   *  `ContextStore` ('telegram' | 'voice-inbox' | 'skill') — a two-value pin
   *  here is a tsc TS2345 in C8 with no honest narrowing available (the value
   *  is a real dispatch store, not a literal). Nothing reaches 'skill' until
   *  §11's N29 amendment wires the skill lane, and the widened type is exactly
   *  what that amendment needs. */
  store: ContextStore;
  textSource: 'ledger-request' | 'turn-text';
  baselineWorker: string;
  pinPresent?: boolean;
  pick: FloorPick | undefined;
  cause: string;
  at: string;
  writeFn?: typeof appendShadowRecord;
}): void {
  try {
    (a.writeFn ?? appendShadowRecord)(a.shadowPath, {
      at: a.at,
      topicKey: a.topicKey,
      store: a.store,
      textSource: a.textSource,
      ...(a.pick ? { chosen: { worker: a.pick.worker, ...(a.pick.model ? { model: a.pick.model } : {}) } } : {}),
      baseline: { worker: a.baselineWorker },
      pinPresent: a.pinPresent ?? false,
      disagreement: a.pick ? a.pick.worker !== a.baselineWorker : false,
      sticky: false,
      reason: a.pick ? `${FLOOR_REASON_PICKED_PREFIX}${a.cause}` : FLOOR_REASON_EMPTY,
    });
    log('warn', MODULE, `rung 3 floor on ${a.topicKey}: picked ${a.pick?.worker ?? 'none'} (cause ${a.cause})`, {
      topicKey: a.topicKey,
      cause: a.cause,
      picked: a.pick?.worker ?? null,
    });
  } catch {
    /* metering never breaks dispatch */
  }
}

/** Rung 3's placement half, in ladder order: an explicit continuation's topic,
 *  a keyword pin, the origin, the default place. undefined = nothing to route to. */
export function floorPlacementKey(input: {
  continuationTopic?: string | null;
  keywordPinKey?: string;
  originKey?: string;
  defaultKey?: string;
}): { key: string; basis: 'continuation' | 'keyword' | 'origin' | 'default' } | undefined {
  if (typeof input.continuationTopic === 'string' && input.continuationTopic) {
    return { key: input.continuationTopic, basis: 'continuation' };
  }
  if (input.keywordPinKey) return { key: input.keywordPinKey, basis: 'keyword' };
  if (input.originKey) return { key: input.originKey, basis: 'origin' };
  if (input.defaultKey) return { key: input.defaultKey, basis: 'default' };
  return undefined;
}

/** The `constraint rules in force: …` clause (phase-C spec §2.9). */
export function describeConstraintRules(
  cfg: { model_router?: ModelRouterConfig; cost_tier?: CostTierConfig },
  now: Date,
): string {
  const sets = constraintSetsAt(resolveConstraintRules(cfg), now);
  const parts: string[] = [];
  if (sets.banned.size > 0) parts.push(`banned ${[...sets.banned].sort().join(', ')}`);
  if (sets.demoted.size > 0) parts.push(`demoted ${[...sets.demoted].sort().join(', ')}`);
  return parts.length > 0 ? `constraint rules in force: ${parts.join('; ')}` : 'constraint rules in force: none';
}

/** Which rung would serve routing right now, for `pa health` and
 *  `pa verify-install` (phase-C spec §2.9). Never throws. */
export async function describeServingRung(
  cfg: { model_router?: ModelRouterConfig; cost_tier?: CostTierConfig; workers: ReadonlyArray<{ name: string; manual_only?: boolean }> },
  deps: { typesafeConfiguredFn?: () => boolean; healthFn?: LadderDeps['healthFn']; now?: Date } = {},
): Promise<{ rung: 1 | 2 | 3; status: 'OK' | 'WARN'; detail: string }> {
  const now = deps.now ?? new Date();
  const rules = describeConstraintRules(cfg, now);
  const mr = cfg.model_router;
  if (!mr) {
    return {
      rung: 3,
      status: 'OK',
      detail: `rung 3 — no model_router block: workers run in configured order, skipping manual-only, cooling and banned ones; ${rules}`,
    };
  }
  const table = mr.table ?? [];
  if (table.length === 0) return { rung: 3, status: 'OK', detail: `rung 3 — model_router.table is empty; ${rules}` };
  let health: ReadonlyMap<string, FloorHealth>;
  try {
    health = await (deps.healthFn ?? availabilityHealthSnapshot)(cfg.workers.map((w) => w.name));
  } catch {
    health = new Map();
  }
  const sets = constraintSetsAt(resolveConstraintRules(cfg), now);
  const floor = floorChain({ table, workers: cfg.workers, health, demoted: sets.demoted, banned: sets.banned }, loadModelResolutionDeps());
  const floorText = floor.length > 0 ? `floor: ${floor.slice(0, 3).map((p) => p.worker).join(', ')}` : 'floor: none eligible';
  const tail = `; ${floorText}; ${rules}`;
  if ((deps.typesafeConfiguredFn ?? (() => isTypeSafeConfigured()))()) {
    return { rung: 1, status: 'OK', detail: `rung 1 — TypeSafe classifier${tail}` };
  }
  const judge = mr.ladder?.judge_fallback ?? DEFAULT_JUDGE_FALLBACK;
  const pick = pickJudgeWorker({ judge, table, workers: cfg.workers, health, demoted: sets.demoted, banned: sets.banned });
  if (!pick) {
    return { rung: 3, status: 'WARN', detail: `rung 3 — TypeSafe key missing; the backup judge has no healthy worker${tail}` };
  }
  return { rung: 2, status: 'OK', detail: `rung 2 — TypeSafe key missing; backup judge ${pick.worker}${tail}` };
}
