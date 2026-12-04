// Per-hop dispatch tunables (unified-routing-brain phase A, WP-A2, S17).
//
// The router decides a worker ORDER; the real per-hop model/effort rides a
// PARALLEL `hops` array rather than the `chain` entries. That split is load
// bearing: the shadow record's `chain` field shape is pinned by
// `docs/model-router.md` and stays byte-identical (D8), while `hops` is new
// surface the realizers consume. One entry per DISTINCT chain worker, in chain
// order, so a realizer's failover ladder can index hop N by candidateOrder N.
//
// `buildHopExtraArgs` is the inverse: a hop's `{ model, effort }` back into the
// command line. It returns undefined when the merge is empty so the caller's
// command line is byte-identical when nothing applies — a dispatch that the
// router did not touch must not grow a flag, which is also why a hop-LESS call
// is an early return (see the function).

import type { CapabilityTier, EffortScore, ModelRouterEffortProjection, ModelRouterPolicyRow, WorkerConfig } from '../../types.js';
import { mergeTunableArgs, resolveTunableArgs } from '../tunables.js';
import type { TunableOverrides } from '../tunables.js';
import { projectEffort } from './effort-projection.js';
import { TIER_ORDER } from './policy-table.js';
import { resolveHopModel } from './model-resolution.js';
import type { ModelResolutionDeps, ModelResolution } from './model-resolution.js';

/** What ONE candidate worker should run with. Absent keys are omitted rather
 *  than set to undefined, so a hop is a clean JSON object. */
export interface DispatchHop {
  worker: string;
  model?: string;
  effort?: string;
}

/** What a realizer needs to follow the router: the ORDER to try, and the
 *  per-candidate tunables that ride it. */
export interface DispatchBag {
  candidateOrder: string[];
  hops: DispatchHop[];
}

/** The capability envelope — identical to the router's own `satisfies` (the raw
 *  need, never the ratcheted effort score: a held-high score must never shrink
 *  what a worker can serve, or a sticky keep would break for the wrong reason). */
function satisfies(
  row: ModelRouterPolicyRow,
  needs: { tier: CapabilityTier; score: EffortScore },
): boolean {
  return TIER_ORDER[row.max_tier] >= TIER_ORDER[needs.tier] && row.max_score >= needs.score;
}

/**
 * One hop per DISTINCT chain worker, in chain order.
 *
 * `model` is the FIRST table row for that worker satisfying the need (any row
 * for the worker when `needs` is undefined — the caller had no classified
 * need, e.g. a pure replay path). This is what `hops[0]` compares against
 * `chosen`, so the choice and its per-hop tunable can never disagree.
 *
 * `effort` is present only when the projection APPLIED for that worker; a
 * knobless worker (agy/devin) carries no effort rather than a fabricated
 * one, so the realizer keeps the worker's own default instead of inventing a
 * value the model never asked for.
 */
export function buildDispatchHops(
  chainWorkers: readonly string[],
  table: readonly ModelRouterPolicyRow[],
  needs: { tier: CapabilityTier; score: EffortScore } | undefined,
  effortScore: EffortScore,
  projection: Record<string, ModelRouterEffortProjection> | undefined,
  deps?: ModelResolutionDeps,
): DispatchHop[] {
  const hops: DispatchHop[] = [];
  const seen = new Set<string>();
  const resolutions = new Map<string, ModelResolution>();
  const resolve = (worker: string): ModelResolution => {
    let r = resolutions.get(worker);
    if (!r) {
      // deps absent => R0 (the table row's model is the fail-open floor, applied
      // by the caller below); deps present => the seam. Memoized per worker.
      r = deps
        ? resolveHopModel(worker, needs, deps, effortScore)
        : { model: undefined, candidates: [], source: 'none' as const, allDisabled: false };
      resolutions.set(worker, r);
    }
    return r;
  };
  for (const worker of chainWorkers) {
    if (seen.has(worker)) continue;
    seen.add(worker);
    const row = table.find((r) => r.worker === worker && (needs ? satisfies(r, needs) : true));
    const proj = projectEffort(effortScore, worker, projection);
    const resolution = resolve(worker);
    const model = resolution.model ?? (deps?.catalog?.workers[worker] ? undefined : row?.model);
    hops.push({
      worker,
      ...(model ? { model } : {}),
      ...(proj.applied && proj.tunable === 'effort' ? { effort: proj.value } : {}),
    });
  }
  return hops;
}

/**
 * A hop's `{ model, effort }` as command-line args, appended AFTER `baseArgs`.
 *
 * The hop's values ride the SESSION-overrides slot for exactly the reason
 * `mergeTunableArgs` documents: every CLI here is last-wins for a repeated
 * flag, so appending is what makes the router's decision beat a value baked
 * into the worker's static args. `undefined` when the merge is empty.
 *
 * NO HOP IS A NO-OP (H5). The early return is deliberate and is NOT the
 * spec's literal `resolveTunableArgs(worker, {}, undefined)`: that expression
 * falls through to the worker's own `tunables.*.default`, so a hop-less call
 * would grow exactly the flag it was told not to grow. Worker defaults are the
 * dispatch path's own business — projecting them here applies them twice.
 */
export function buildHopExtraArgs(
  worker: WorkerConfig,
  hop: DispatchHop | undefined,
  baseArgs?: string[],
): string[] | undefined {
  if (!hop) return baseArgs && baseArgs.length > 0 ? [...baseArgs] : undefined;
  // Session-override precedence (SPEC 2026-10-29 §1): an explicit session
  // `--model` rides `baseArgs` (the `/model` command, static args do NOT) and
  // beats the seam. When baseArgs already carries one, drop `hop.model` from
  // the merge so the CLI never sees a second --model flag. Effort is untouched.
  const hasSessionModel = !!(baseArgs && baseArgs.some((a) => a === '--model' || a.startsWith('--model=')));
  const overrides: TunableOverrides = {
    ...(hop.model && !hasSessionModel ? { model: hop.model } : {}),
    ...(hop.effort ? { effort: hop.effort } : {}),
  };
  const merged = mergeTunableArgs(baseArgs, resolveTunableArgs(worker, overrides, undefined));
  return merged.length > 0 ? merged : undefined;
}

/** One hop that stopped before answering (Try-again wave, 2026-11-08). `model`
 *  absent = the worker has no model knob, so the whole worker is excluded. */
export interface ExcludedHop {
  worker: string;
  model?: string;
}

/** What `applyHopExclusions` did to a bag. */
export interface HopExclusionResult {
  /** The bag to dispatch with. The ORIGINAL bag when nothing could be excluded. */
  bag: DispatchBag;
  /** true = at least one hop was replaced or dropped. */
  changed: boolean;
  /** true = every candidate was excluded, so the original bag was kept (a lane
   *  with nothing left to try must still run rather than die). */
  exhaustedAll: boolean;
  /** The hop that now heads the order (what the retry runs on first). */
  head?: DispatchHop;
}

/** Auto-rescue wave WP-B (2026-11-13): a model id matching this is BUDGET-class
 *  (the weakest tier of its family). Matched case-blind anywhere in the id, per
 *  the wave SPEC — a rescue dispatch must not head on one of these when a
 *  stronger candidate survived the exclusions. */
export const BUDGET_MODEL_RE = /flash|haiku|mini|nano|fast/i;

/** Options for `applyHopExclusions`. `prefer: 'strong'` stable-sorts the
 *  SURVIVING (non-excluded) hops so budget-class models come last — candidates
 *  are never dropped and no other order is touched; absent opts (or absent
 *  `prefer`) is byte-identical to the pre-WP-B behavior. */
export interface ApplyHopExclusionsOpts {
  prefer?: 'strong';
}

/**
 * Re-dispatch on a DIFFERENT model (Try-again wave). For each hop whose
 * (worker, model) was excluded: the next catalog candidate for the SAME worker
 * that is not excluded (resolveHopModel's pool order, its own pick first);
 * with none left — or the whole worker excluded — the worker leaves the order
 * and the next helper in the chain heads it. Pure; `deps` absent = no catalog,
 * so a model-bearing hop with an excluded model can only be dropped.
 *
 * WP-B (2026-11-13): `opts.prefer === 'strong'` re-sorts the survivors after
 * the exclusion walk — a stable sort (Array#sort is stable) that moves only
 * budget-class hops (BUDGET_MODEL_RE on the hop's model; a model-less hop has
 * no budget evidence and stays with the strong group) behind non-budget ones,
 * each group keeping its relative order. The exhaustedAll early return is
 * BEFORE the sort: when nothing survived, the ORIGINAL bag is kept untouched.
 */
export function applyHopExclusions(
  bag: DispatchBag,
  excluded: readonly ExcludedHop[],
  deps?: ModelResolutionDeps,
  needs?: { tier: CapabilityTier; score: EffortScore },
  opts?: ApplyHopExclusionsOpts,
): HopExclusionResult {
  if (excluded.length === 0) return { bag, changed: false, exhaustedAll: false, head: bag.hops.find((h) => h.worker === bag.candidateOrder[0]) };
  const bannedModels = (w: string): Set<string> =>
    new Set(excluded.filter((e) => e.worker === w && e.model !== undefined).map((e) => e.model as string));
  const workerBanned = (w: string): boolean => excluded.some((e) => e.worker === w && e.model === undefined);
  const hops: DispatchHop[] = [];
  let changed = false;
  for (const worker of bag.candidateOrder) {
    const hop = bag.hops.find((h) => h.worker === worker) ?? { worker };
    if (workerBanned(worker)) {
      changed = true;
      continue;
    }
    const banned = bannedModels(worker);
    if (hop.model === undefined || !banned.has(hop.model)) {
      hops.push(hop);
      continue;
    }
    changed = true;
    const res = deps ? resolveHopModel(worker, needs, deps) : undefined;
    const pick = res?.model !== undefined && !banned.has(res.model)
      ? res.model
      : res?.candidates.find((id) => !banned.has(id));
    if (pick !== undefined) hops.push({ ...hop, model: pick });
  }
  if (hops.length === 0) return { bag, changed: false, exhaustedAll: true, head: bag.hops.find((h) => h.worker === bag.candidateOrder[0]) };
  if (opts?.prefer === 'strong') {
    // Stable sort: only budget hops move (to the end); Array#sort is stable, so
    // each group keeps its exclusion-walk order. A model-less hop is budget-unknown.
    hops.sort((a, b) => (a.model !== undefined && BUDGET_MODEL_RE.test(a.model) ? 1 : 0) - (b.model !== undefined && BUDGET_MODEL_RE.test(b.model) ? 1 : 0));
  }
  return { bag: { candidateOrder: hops.map((h) => h.worker), hops }, changed, exhaustedAll: false, head: hops[0] };
}
