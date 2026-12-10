/**
 * model-resolution — the seam that decides every hop's `--model` from the
 * catalog + prefs + capabilities overlay (SPEC 2026-10-29 §1).
 *
 * Pure: NO IO of its own. Callers pass in the stores (fresh-read once per
 * dispatch, matching the `loadModelPrefs`/`readModelCatalogFile` precedent);
 * `loadModelResolutionDeps` is a small convenience wrapper that does the reads
 * for a given PA_HOME — catalog, prefs, capabilities overlay and (since the
 * 2026-11-12 devin quota hotfix) the active rate-limit bench snapshot via the
 * availability store's `peekActiveBenches` (sync, fail-open). The caller (router,
 * buildDispatchHops, floor) owns when to re-read; within one turn the result
 * is reused by reference.
 *
 * Rules (R0-R4) are implemented verbatim from the spec; R4 guarantees the
 * function NEVER throws and NEVER returns a disabled/retired id.
 */

import type { CapabilityTier, EffortScore, ModelRouterEffortProjection } from '../../types.js';
import { readModelCatalogFile, modelCatalogPath } from '../model-catalog.js';
import type { ModelCatalogFile } from '../model-catalog.js';
import { readModelCapabilitiesFile, modelCapabilitiesPath } from '../model-capabilities.js';
import type { ModelCapabilitiesFile } from '../model-capabilities.js';
import { modelTag } from '../model-concurrency.js';
import { peekActiveBenches, paidModelBenchTag } from '../availability-store.js';
import { loadModelPrefs, isModelEnabled } from '../../model-prefs.js';
import type { ModelPrefs } from '../../model-prefs.js';
import { SHIPPED_PROFILES } from './profiles-shipped.js';
import type { ShippedModelProfile } from './profiles-shipped.js';
import { SUFFIX_EFFORT_WORKERS } from './suffix-effort.js';
import { DEFAULT_EFFORT_PROJECTION } from './effort-projection.js';
import { pickSuffixEffort } from './suffix-effort.js';

export interface ModelResolutionDeps {
  catalog: ModelCatalogFile | null;
  prefs: ModelPrefs;
  runtime: ModelCapabilitiesFile | null;
  /** Active rate-limit benches (devin quota hotfix 2026-11-12). Optional and
   *  fail-open: absent/empty = no filtering (byte-identical behavior). A cli
   *  entry drops the worker's WHOLE pool; a model tag (`modelTag(cli, id)`)
   *  drops that model only. Wired by loadModelResolutionDeps via the
   *  availability store's peekActiveBenches (the ONE sync bench reader —
   *  WP-C1 import swap; rate-limits' re-export stays compat-only);
   *  hand-built deps omit it. */
  benches?: { cli: ReadonlySet<string>; models: ReadonlySet<string> };
}

export interface ModelResolution {
  /** undefined = pass NO --model; the CLI applies its own default. */
  model?: string;
  /** catalog live ∩ prefs-enabled, aliases stable-partitioned to the tail. */
  candidates: string[];
  source: 'tier-rule' | 'catalog-default' | 'candidates-first' | 'table-row' | 'none';
  /** true = catalog knows this worker AND every live model is prefs-disabled. */
  allDisabled: boolean;
}

/** One fresh read of the three resolution stores for a PA_HOME, plus the
 *  active rate-limit bench snapshot (sync, fail-open — an unreadable
 *  rate-limit state yields empty sets, i.e. no filtering). */
export function loadModelResolutionDeps(home?: string): ModelResolutionDeps {
  return {
    catalog: readModelCatalogFile(modelCatalogPath(home)),
    prefs: loadModelPrefs(home),
    runtime: readModelCapabilitiesFile(modelCapabilitiesPath(home)),
    benches: peekActiveBenches(home),
  };
}

function isSpeedOnly(p: ShippedModelProfile | undefined): boolean {
  const keys = Object.keys(p?.strengths ?? {});
  return keys.length === 1 && keys[0] === 'speed';
}

/** Resolve the model for ONE worker hop against the spec's fixed rules. */
export function resolveHopModel(
  worker: string,
  needs: { tier: CapabilityTier; score: EffortScore } | undefined,
  deps: ModelResolutionDeps,
  effortScore?: EffortScore,
): ModelResolution {
  try {
    const catalog = deps?.catalog;
    const entry = catalog?.workers?.[worker];
    // R0 (fail-open floor): no catalog entry for the worker, or catalog null.
    // The caller then falls back to the table row's model:{} (today's behavior,
    // byte-identical). The table column + static args pins are floors, consulted
    // ONLY in this arm.
    if (!catalog || !entry) {
      return { model: undefined, candidates: [], source: 'none', allDisabled: false };
    }
    // R1 (candidate pool): live ∩ prefs-enabled, aliases stable-partitioned to
    // the tail of the pool. Retired ids never enter (not in `live` by contract).
    // Bench-aware drop (devin quota hotfix, operator-directed 2026-11-12): a
    // candidate whose CLI carries an ACTIVE rate-limit bench leaves the pool
    // entirely; a candidate whose OWN model tag is benched leaves alone. The
    // cost-aware R3 ordering below is applied AFTER this drop and stays
    // intact. Fail-open: deps without `benches` (or empty sets — the
    // peekActiveBenches contract for an unreadable state) filter nothing.
    const aliases = new Set<string>(entry.aliases ?? []);
    const live = entry.live ?? [];
    const enabled = live.filter((id) => isModelEnabled(worker, id, deps.prefs, entry.aliasTargets));
    const paidPoolBenched = deps.benches !== undefined && deps.benches.models.has(paidModelBenchTag(worker));
    const positivelyPaid = (id: string): boolean => {
      const detail = entry.details?.[id];
      if (detail?.free !== undefined) return detail.free === false;
      const targets = entry.aliasTargets?.[id];
      return targets !== undefined && targets.length > 0
        && targets.every((target) => entry.details?.[target]?.free === false);
    };
    const benchDrops = (id: string): boolean =>
      deps.benches !== undefined
      && (deps.benches.cli.has(worker) || deps.benches.models.has(modelTag(worker, id))
        || (paidPoolBenched && positivelyPaid(id)));
    const pool = enabled.filter((id) => !benchDrops(id));
    const candidates: string[] = [
      ...pool.filter((id) => !aliases.has(id)),
      ...pool.filter((id) => aliases.has(id)),
    ];
    // R2 (all-disabled): candidate pool empty => the worker is ineligible for
    // new routing (an operator who disabled every model meant the CLI off).
    if (candidates.length === 0) {
      return { model: undefined, candidates: [], source: 'none', allDisabled: true };
    }
    // R3 (tier rule): capabilities = runtime overlay ?? shipped seed (per-model
    // REPLACE, the WP-17 precedence).
    const profileOf = (id: string): ShippedModelProfile | undefined =>
      deps.runtime?.models[id] ?? SHIPPED_PROFILES.models[id];
    const fastEnough = (id: string): boolean => {
      const p = profileOf(id);
      return p?.latency === 'fast' || (p?.strengths?.speed ?? 0) >= 0.8;
    };
    const strongEnough = (id: string): boolean => {
      const p = profileOf(id);
      return (p?.strengths?.reasoning ?? 0) >= 0.8 || (p?.strengths?.agentic ?? 0) >= 0.8;
    };
    // 2026-11-12 wave-tail G3 (RC3 triage): the cost tiebreak reached
    // scoring.ts's deterministicJudge but never R3's tier picks — a PAID
    // candidate earlier in the pool beat a FREE one that satisfied the same
    // tier predicate (devin swe-2-medium-lightning beat free swe-2-flash-medium
    // on low-effort turns; production burn). Among the candidates satisfying
    // an R3 predicate, prefer the cheapest: per-token ranks by
    // inputPerM + 2*outputPerM (scoring.ts's tiebreak key), a flat
    // subscription/quota basis ranks with free (no marginal burn), unknown
    // cost keeps pool order after priced ones. Pool order still wins ties.
    const costAwarePick = (ids: readonly string[]): string | undefined => {
      if (ids.length === 0) return undefined;
      const rank = (id: string): number => {
        const c = profileOf(id)?.cost;
        if (c === undefined) return Number.POSITIVE_INFINITY;
        if (c.kind === 'flat') return 0;
        return c.inputPerM + 2 * c.outputPerM;
      };
      return [...ids.keys()]
        .sort((a, b) => rank(ids[a]) - rank(ids[b]) || a - b)
        .map((i) => ids[i])[0];
    };

    let model: string | undefined;
    let source: ModelResolution['source'];
    if (needs === undefined || needs.score === 3) {
      // score 3 or unspecified: catalog default when it survived the pool, else
      // the first candidate that has a capability profile, else candidates[0].
      const def = entry.default;
      if (def !== undefined && candidates.includes(def)) {
        model = def;
        source = 'catalog-default';
      } else {
        model = costAwarePick(candidates.filter((id) => profileOf(id) !== undefined)) ??
          candidates.find((id) => profileOf(id) !== undefined) ?? candidates[0];
        source = 'candidates-first';
      }
    } else if (needs.score <= 2) {
      model = costAwarePick(candidates.filter((id) => fastEnough(id))) ??
        candidates.find((id) => fastEnough(id)) ?? candidates[0];
      source = 'tier-rule';
    } else {
      // score >= 4: reasoning/agentic strength, speed-only excluded.
      model =
        costAwarePick(candidates.filter((id) => strongEnough(id) && !isSpeedOnly(profileOf(id)))) ??
        costAwarePick(candidates.filter((id) => !isSpeedOnly(profileOf(id)))) ??
        candidates.find((id) => strongEnough(id) && !isSpeedOnly(profileOf(id))) ??
        candidates.find((id) => !isSpeedOnly(profileOf(id))) ??
        candidates[0];
      source = 'tier-rule';
    }
    // After R3 picks model: if worker uses model-suffix effort, pick the suffix
    // based on effortScore (or needs.score, or 3 for floor turns).
    if (SUFFIX_EFFORT_WORKERS.has(worker)) {
      const projEntry = DEFAULT_EFFORT_PROJECTION[worker];
      if (projEntry && projEntry.tunable === 'model-suffix' && projEntry.map) {
        const s = effortScore ?? needs?.score ?? 3;
        const target = projEntry.map[s];
        if (target !== undefined) {
          model = pickSuffixEffort(model!, candidates, target);
          source = 'tier-rule';
        }
      }
    }
    // R4: chosen is always a member of candidates; never throws (any fault above
    // returns R0 via the catch).
    if (model === undefined || !candidates.includes(model)) {
      model = candidates[0];
      source = 'candidates-first';
    }
    return { model, candidates, source, allDisabled: false };
  } catch {
    return { model: undefined, candidates: [], source: 'none', allDisabled: false };
  }
}
