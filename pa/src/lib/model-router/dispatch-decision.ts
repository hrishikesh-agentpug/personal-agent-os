// The lane dispatch decision (unified-routing-brain phase A, WP-A2, SPEC §4.3).
//
// ONE function answers "who serves this app lane, and with what per-hop
// tunables?" — the same question the Telegram realizer asks for a thread, so
// both channels are driven by the brain instead of by two ladders. It lives in
// pa core because the PWA lane executor and the Telegram thread executor are
// both its callers, and a second copy is how the two channels drift.
//
// The table below is first-matching-row. Two properties are load bearing:
//
//   * EVERY `decision` value comes from `deriveRoutingDecision` — this file
//     contains no routing word literal, so the vocabulary has one owner.
//   * NEVER THROWS. A brain that cannot answer must still leave the lane
//     serving: the tail of the table is today's static order, so an exception
//     here degrades a routing decision into a floor, never into a dead lane.

import { join } from 'node:path';
import type { CapabilityTier, ModelRouterConfig, PaConfig } from '../../types.js';
import { paHome } from '../../paths.js';
import { logger } from '../log.js';
import { deriveRoutingDecision } from '../routing-provenance.js';
import type { RoutingDecisionWord } from '../routing-provenance.js';
import type { VoiceInboxTaskRequest } from '../voice-inbox-ledger.js';
import { resolveLedgerClassificationText } from './classification-text.js';
import type { ClassificationTextSource } from './classification-text.js';
import { routeTurnResultFromCarry } from './brain.js';
import type { BrainCarry } from './brain.js';
import type { DispatchBag } from './dispatch-hops.js';
import type { DispatchHop } from './dispatch-hops.js';
import { readLiveAsyncWork } from '../observations.js';
import { floorHops, recordFloorMetering, resolveFloorChain } from './ladder.js';
import { voiceConversationKeyForTasks } from './context-reader.js';
import { applyManualSelect, parseManualSelect, resolveManualSelect } from './manual-select.js';
import type { ManualSelectEnvelope, ManualSelectResolved } from './manual-select.js';
import { loadModelResolutionDeps } from './model-resolution.js';
import type { ModelResolutionDeps } from './model-resolution.js';
import { routeTurn } from './router.js';
import type { RouteTurnInput, RouteTurnResult } from './router.js';

export interface LaneDispatchInput {
  /** '<chatId>_<threadId>' — the shadow log's topicKey AND the effort
   *  ratchet's key, so a lane's effort stickiness matches the topic's. */
  laneKey: string;
  /** The lane row's task ids, first-seen order. The classification text is
   *  their ledger requests, not the injected text. */
  taskIds: readonly string[];
  /** The lane's own text — the classification FALLBACK. */
  laneText: string;
  config: Pick<PaConfig, 'workers' | 'model_router' | 'cost_tier'>;
  /** topic_defaults[laneKey] worker, when set. */
  lanePin?: string;
  topic?: { name?: string; description?: string };
  now?: Date;
  routeTurnFn?: typeof routeTurn;
  /** Phase B: a brain carry from the route line — no ask; its chain/hops stand in for routeTurn's. */
  carry?: BrainCarry;
  /** Phase C seam: rung 3's floor chain (default resolveFloorChain). */
  floorChainFn?: typeof resolveFloorChain;
  ask?: RouteTurnInput['ask'];
  availability?: RouteTurnInput['availability'];
  readContext?: RouteTurnInput['readContext'];
  readRequests?: (ids: readonly string[]) => Map<string, VoiceInboxTaskRequest>;
  /** Operator model select (2026-11-13 wave, SPEC §1.9): raw JSON-TEXT pick
   *  per task id (tasks.manual_select; the lane executor supplies it). A
   *  FIRST parseable envelope in taskIds order governs the whole folded
   *  group; NULL/absent = Auto. */
  manualSelects?: Readonly<Record<string, string | null>>;
  /** Test seam (the floorChainFn pattern): the resolution-deps loader behind
   *  the pick's resolvability. Production default loadModelResolutionDeps. */
  depsFn?: typeof loadModelResolutionDeps;
}

export interface LaneDispatchDecision {
  /** phase A emits only 'router' | 'rule' | 'floor'. */
  decision: RoutingDecisionWord;
  /** iff decision === 'rule'. */
  preferredWorker?: string;
  /** iff decision === 'router' (phase A), or 'floor' with a live dispatch
   *  surface (phase C: rung 3's chain). */
  bag?: DispatchBag;
  effortProj?: 'applied' | 'nearest' | 'recategorize';
  /** Phase B: the carry's placement-confidence label, stamped as PA_ROUTING_CONFIDENCE. */
  confidence?: 'high' | 'low';
  /** WP-J (2026-11-05): the ask/carry's CLASSIFIED NEED TIER — what the work
   *  is, independent of which worker won dispatch. Present whenever a
   *  classification actually ran (rows 3–4); absent on the no-block/error
   *  rows, so the serving turn's deferral seams fail open on an unknown tier. */
  tier?: CapabilityTier;
  /** Operator model select: the RESOLVED pick the executor stamps — the
   *  pin-path tunables AND the carrier for the serving-hop operatorSelect
   *  word (SPEC §1.9; the envelope itself rides the routeTurn input). */
  manualSelect?: ManualSelectResolved;
  /** 'no-block' | 'error' | 'dispatch-live' | routeTurn's own fail-open reason. */
  reason: string;
}

/** A floor/rule decision: the lane's pin when there is one, else nothing.
 *  Operator model select (SPEC §1.9): a resolved pick counts as a pin for the
 *  word AND overrides the lanePin as the preferred worker. */
function floorOrPin(lanePin: string | undefined, reason: string, routed: boolean, applied: boolean, tier?: CapabilityTier, sel?: ManualSelectResolved): LaneDispatchDecision {
  const decision = deriveRoutingDecision({ command: false, routed, applied, pinned: Boolean(lanePin) || Boolean(sel) });
  const preferredWorker = sel?.cli ?? lanePin;
  return {
    decision,
    ...(preferredWorker ? { preferredWorker } : {}),
    ...(tier ? { tier } : {}),
    ...(sel ? { manualSelect: sel } : {}),
    reason,
  };
}

/**
 * Operator model select — the dispatch-time carrier rule (SPEC §1.5): the
 * FIRST task id in `taskIds` order carrying a PARSEABLE envelope governs the
 * folded group. NULL/absent = Auto (skipped); unparseable = skipped like an
 * absence. Exported because WP-F's verify drives it directly.
 */
export function firstManualSelect(
  manualSelects: Readonly<Record<string, string | null>> | undefined,
  taskIds: readonly string[],
): ManualSelectEnvelope | undefined {
  if (!manualSelects) return undefined;
  for (const id of taskIds) {
    const raw = manualSelects[id];
    if (typeof raw !== 'string' || raw.length === 0) continue;
    const pick = parseManualSelect(raw);
    if (pick) return pick;
  }
  return undefined;
}

/** The thread segment of a '<chatId>_<threadId>' lane key. Chat ids are
 *  numeric and never contain the separator, so the last segment is the thread;
 *  a key with no separator degrades to itself rather than to ''. */
function threadSegmentOf(laneKey: string): string {
  const i = laneKey.lastIndexOf('_');
  return i === -1 ? laneKey : laneKey.slice(i + 1);
}

/**
 * WP-3 launcher pin (2026-11-03): the conversation dispatch for a task
 * PREFERS the worker that launched its tracked run. Consults the async-work
 * registry (the standard `readLiveAsyncWork` reader — a terminal done/failed
 * row is fine as the source; the wake fires minutes after completion) ONCE
 * per decision for a row naming one of this dispatch's voice task ids that
 * carries a non-null `launchedBy`. If that worker is ALREADY among the
 * candidates it moves to the HEAD of the order, with the per-hop tunables
 * re-indexed to match (the `buildDispatchHops` contract: candidateOrder[N]
 * and hops[N] name the same worker). Fail-open everywhere — no matching row,
 * the worker absent from the candidates, or a throwing registry read leaves
 * the incoming order byte-identical to today. Rows arrive newest-started
 * first (the reader's own sort), so when several name the task the newest
 * launcher wins.
 */
async function pinLaunchedByHead(
  taskIds: readonly string[],
  order: string[],
  hops: DispatchHop[] | undefined,
): Promise<{ order: string[]; hops: DispatchHop[] | undefined }> {
  try {
    const rows = await readLiveAsyncWork();
    const row = rows.find(
      (r) => r.launchedBy !== null && r.taskId !== null && taskIds.includes(r.taskId),
    );
    const head = row?.launchedBy;
    if (head === undefined || head === null) return { order, hops };
    const i = order.indexOf(head);
    if (i <= 0) return { order, hops };
    const pinnedOrder = [order[i], ...order.slice(0, i), ...order.slice(i + 1)];
    // Re-index the hops only when they run PARALLEL to the order (the router's
    // own contract: one hop per distinct chain worker, in order). A carry's
    // short hop list is applied as written, never repaired — the seam contract
    // that admits it — so the order pins while the hops stay as handed over.
    const pinnedHops =
      hops !== undefined && hops.length === order.length
        ? [hops[i], ...hops.slice(0, i), ...hops.slice(i + 1)]
        : hops;
    return { order: pinnedOrder, hops: pinnedHops };
  } catch {
    return { order, hops };
  }
}

export async function decideLaneDispatch(input: LaneDispatchInput): Promise<LaneDispatchDecision> {
  const mr: ModelRouterConfig | undefined = input.config.model_router;
  const lanePin = input.lanePin;
  const workerNames = (input.config.workers ?? []).map((w) => w.name);

  // Operator model select (SPEC §1.9): ONE deps load + ONE resolution per
  // decision, computed ONLY when a raw pick exists — a no-pick turn pays no
  // reads and every row below is byte-identical. A fault in the deps load is
  // a no-pick turn (the resolver itself never throws; this guards the read),
  // so the lane degrades to its unpicked row, never to a dead lane.
  const manualPick = firstManualSelect(input.manualSelects, input.taskIds);
  let sel: ManualSelectResolved | undefined;
  let selDeps: ModelResolutionDeps | undefined;
  if (manualPick) {
    try {
      selDeps = (input.depsFn ?? loadModelResolutionDeps)();
      sel = resolveManualSelect(manualPick, selDeps, {
        workerNames,
        effortProjection: mr?.effort_projection,
      });
    } catch {
      sel = undefined;
      selDeps = undefined;
    }
  }

  // 1. No model_router block -> there is no brain to ask. Today's behavior
  //    exactly: a lane pin serves, otherwise the static floor. An operator
  //    pick counts as a pin (it needs no brain either).
  if (!mr) return floorOrPin(lanePin, 'no-block', false, false, undefined, sel);

  // Pins never steer a router-decided turn: the block being present means the
  // router decides, so the lane pin reaches only the no-block and error rows.
  // An operator pick is NOT a pin here: it is the `worker_pin: hard` /
  // `pa run --worker` escape class and is applied by routeTurn itself.
  const firstAutoWorker =
    (input.config.workers ?? []).find((w) => !w.manual_only)?.name ?? 'none';

  // 2. The block exists: ASK. No placement candidates and no in-flight views:
  //    a lane has no candidate list to place into and no live thread to steer.
  //
  //    Phase B (WP-B9): a `carry` REPLACES the ask and nothing else. One work
  //    item is classified once, at intake, and the answer rides the route line;
  //    re-asking here would classify the same work twice and could contradict
  //    the placement the lane was already filed into. Every gate below still
  //    runs in today's order; row 3 fail-open keeps the floor. So a carry
  //    reaches row 4 with `reason` 'dispatch-live' and routeTurn is never
  //    called, which means NO shadow line is written for a carried turn. That
  //    is accepted (F7): the turn provably applied the decision it was handed,
  //    so there is no would-have-been data to record, and a
  //    `reason: 'brain-carry'` would fork the closed vocabulary phase A pins.
  //    Do not add one.
  //
  //    Phase C: the classification SOURCE is read twice — the ask classifies
  //    that text, and rung 3's shadow line records where it came from — so it
  //    is held out here rather than inside the try. A read that never resolved
  //    it leaves the honest default: the lane's own text.
  let laneTextSource: ClassificationTextSource = 'turn-text';
  let result: RouteTurnResult;
  try {
    const run = input.routeTurnFn ?? routeTurn;
    const classified = resolveLedgerClassificationText(input.laneText, input.taskIds, input.readRequests);
    laneTextSource = classified.source;
    result = input.carry ? routeTurnResultFromCarry(input.carry) : await run({
      topicKey: input.laneKey,
      store: 'voice-inbox',
      threadId: threadSegmentOf(input.laneKey),
      conversationKey: voiceConversationKeyForTasks(input.taskIds) ?? input.laneKey,
      text: classified.text,
      textSource: classified.source,
      ...(input.topic ? { topic: input.topic } : {}),
      pinPresent: false,
      baselineWorker: firstAutoWorker,
      config: mr,
      ...(input.config.cost_tier ? { costTier: input.config.cost_tier } : {}),
      workerNames,
      now: input.now ?? new Date(),
      // Operator pick rides the ask: routeTurn (WP-B) applies it to its own
      // chain — decideLaneDispatch never reorders the row-4 bag itself.
      ...(sel ? { manualSelect: manualPick } : {}),
      ...(input.ask ? { ask: input.ask } : {}),
      ...(input.availability ? { availability: input.availability } : {}),
      ...(input.readContext ? { readContext: input.readContext } : {}),
    });
  } catch (err) {
    // routeTurn is fail-open by construction; this only catches a throwing
    // test seam or an internal bug. The lane still serves, on the floor — and
    // the cause is logged, because the reason vocabulary cannot carry it.
    try {
      logger.warn('dispatch-decision', `lane decision for ${input.laneKey} failed open: ${err instanceof Error ? err.message : String(err)}`, { laneKey: input.laneKey });
    } catch {
      // a logging fault must never undo the fail-open
    }
    return floorOrPin(lanePin, 'error', false, false, undefined, sel);
  }

  // 3. Fail-open. Phase C rung 3 takes the floor: the deterministic chain, not
  //    a lane pin, and a destination never spawns a backup judge (C-D8).
  const chainWorkers = Array.from(
    new Set((result.chain ?? []).map((c) => c.worker).filter((w) => w.length > 0)),
  );
  if (result.outcome !== 'routed' || chainWorkers.length === 0) {
    // Phase C rung 3: the deterministic floor — table
    // rank, health-, manual_only-, cooling- and constraint-aware. A lane
    // dispatch is a destination: it never spawns a backup judge (C-D8).
    const floorNow = input.now ?? new Date();
    const floor = await (input.floorChainFn ?? resolveFloorChain)(
      {
        model_router: mr,
        ...(input.config.cost_tier ? { cost_tier: input.config.cost_tier } : {}),
        workers: input.config.workers,
      },
      floorNow,
    );
    recordFloorMetering({
      shadowPath: mr.shadow_path ?? join(paHome(), 'model-router-shadow.jsonl'),
      topicKey: input.laneKey,
      store: 'voice-inbox',
      textSource: laneTextSource,
      baselineWorker: firstAutoWorker,
      pick: floor[0],
      cause: result.reason,
      at: floorNow.toISOString(),
    });
    const floorLive = floor.length > 0;
    let floorBag: DispatchBag | undefined;
    if (floorLive) {
      // WP-3 launcher pin applies to the floor's order too — the fail-open
      // destination is still a conversation dispatch for the same task.
      const pinned = await pinLaunchedByHead(
        input.taskIds,
        floor.map((p) => p.worker),
        floorHops(floor),
      );
      let order = pinned.order;
      let hops: DispatchHop[] = pinned.hops ?? [];
      // Operator pick applies AFTER the launcher pin (SPEC §1.9): the pick
      // re-orders last, so a launcher pin can never displace an explicit
      // operator pick.
      if (sel && manualPick && selDeps) {
        const applied = applyManualSelect(order, hops, manualPick, selDeps, {
          workerNames,
          effortProjection: mr.effort_projection,
        });
        order = applied.order;
        hops = applied.hops;
      }
      floorBag = { candidateOrder: order, hops };
    }
    // A resolvable pick on an empty floor is a pin DECIDED (Ruling 8):
    // the word becomes 'rule' instead of the rung-3 'floor'. No pick stays
    // byte-identical to today's rung-3 row.
    if (sel && !floorLive) {
      return {
        decision: deriveRoutingDecision({ command: false, routed: false, applied: false, pinned: true }),
        preferredWorker: sel.cli,
        manualSelect: sel,
        ...(result.tier ? { tier: result.tier } : {}),
        reason: result.reason,
      };
    }
    return {
      decision: deriveRoutingDecision({ command: false, routed: false, applied: false, rung: 3 }),
      ...(floorBag ? { bag: floorBag } : {}),
      // Ruling 1 (2026-11-14): the floor-live arm carries the resolved pick
      // too — an honored pick whose turn stamps no word would be a
      // provenance lie by omission (WP-F's stamp reads this carrier).
      ...(sel && floorLive ? { manualSelect: sel } : {}),
      ...(result.tier ? { tier: result.tier } : {}),
      reason: result.reason,
    };
  }

  // 4. Live. The bag is one entry per distinct chain worker, in chain order, so
  //    candidateOrder[N] and hops[N] describe the same worker. `hops` is present
  //    exactly when `chain` is (router's contract); the worker-only fallback
  //    keeps a seam-supplied result well-formed rather than half-populated.
  //    Phase C (C-D7): the stamp names WHICH rung decided — a carry the backup
  //    judge answered is `rung2`, an absent `rung` key is rung 1. The destination
  //    never judges, so `rung` can only ever be 1 or 2 here.
  const hops = result.hops ?? chainWorkers.map((worker) => ({ worker }));
  // WP-3 launcher pin (2026-11-03): the recorded launching worker moves to the
  // HEAD when it is among the candidates; fail-open keeps this byte-identical.
  const pinned = await pinLaunchedByHead(input.taskIds, chainWorkers, hops);
  const effortProj = result.chosen?.outcome;
  return {
    decision: deriveRoutingDecision({ command: false, routed: true, applied: true, rung: input.carry?.rung === 2 ? 2 : 1 }),
    bag: { candidateOrder: pinned.order, hops: pinned.hops ?? hops },
    ...(effortProj ? { effortProj: effortProj as 'applied' | 'nearest' | 'recategorize' } : {}),
    ...(input.carry?.confidence ? { confidence: input.carry.confidence } : {}),
    // Operator pick: the chain path's resolved values for the executor's
    // stamp (the envelope went to routeTurn above; WP-B applies it there).
    ...(sel ? { manualSelect: sel } : {}),
    ...(result.tier ? { tier: result.tier } : {}),
    reason: 'dispatch-live',
  };
}
