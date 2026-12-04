/**
 * manual-select — THE pure resolver for the operator model-select pick
 * (operator model-select wave, 2026-11-13, SPEC §1.2).
 *
 * ONE module owns pick semantics. Exactly TWO call sites APPLY it:
 * `routeTurn` (pa/src/lib/model-router/router.ts, the chain path) and
 * `decideLaneDispatch` (pa/src/lib/model-router/dispatch-decision.ts, the
 * pin/floor path). No third call site may exist. `parseManualSelect` is THE
 * parser — the PUT endpoint, dispatch-decision and any detail reader parse
 * the envelope through it; nobody hand-rolls a second parse of the JSON.
 *
 * Pure: no IO, no mutation of any input array/object, and every entry point
 * RETURNS instead of throwing — a fault, an absent pick, or any failed check
 * degrades to "not resolvable / not applied", never an error. The envelope's
 * prefix rule (`effort` requires `model`) is enforced in the parser; the
 * resolvability checks (roster, prefs, benches, catalog candidates, effort
 * vocabulary) run IN THAT ORDER and an all-or-nothing honor word is derived
 * at serving time by routing-provenance's `operatorSelectEnv`.
 */

import type { ModelRouterEffortProjection } from '../../types.js';
import { isCliEnabled } from '../../model-prefs.js';
import { DEFAULT_EFFORT_PROJECTION } from './effort-projection.js';
import { resolveHopModel } from './model-resolution.js';
import type { ModelResolutionDeps } from './model-resolution.js';
import { EFFORT_RANK, pickSuffixEffort, SUFFIX_EFFORT_WORKERS } from './suffix-effort.js';
import type { DispatchHop } from './dispatch-hops.js';

/** The envelope as the operator picked it (JSON-TEXT in SQLite; NULL = Auto).
 *  PREFIX-ONLY: `model` requires `cli` (always present), `effort` requires
 *  `model` — an effort without a model is invalid everywhere. */
export interface ManualSelectEnvelope { cli: string; model?: string; effort?: string }

/** The RESOLVED pick: the envelope after resolvability (cli enabled/unbenched,
 *  model in the live candidate pool, effort in vocabulary) and suffix
 *  translation — on a SUFFIX_EFFORT_WORKERS worker an effort pick resolves
 *  `model` to the SUFFIXED id (Ruling 7); `effort` stays the picked word and
 *  the serving hop carries it in the model id, not as an effort field. */
export interface ManualSelectResolved { cli: string; model?: string; effort?: string }

/**
 * Tolerant parser: JSON-TEXT -> envelope | undefined. Unknown keys, non-string
 * values, wrong prefix order (effort without model), empty cli => undefined.
 * Never throws. THE one parser (endpoint, dispatch-decision, routes detail all
 * call it).
 */
export function parseManualSelect(raw: string | null | undefined): ManualSelectEnvelope | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const o = parsed as Record<string, unknown>;
  const allowed = new Set(['cli', 'model', 'effort']);
  for (const key of Object.keys(o)) {
    if (!allowed.has(key)) return undefined;
  }
  const cli = o['cli'];
  if (typeof cli !== 'string' || cli.length === 0) return undefined;
  const model = o['model'];
  const effort = o['effort'];
  if (model !== undefined && typeof model !== 'string') return undefined;
  if (effort !== undefined && typeof effort !== 'string') return undefined;
  // The prefix rule: an effort without a model is invalid everywhere.
  if (effort !== undefined && model === undefined) return undefined;
  return {
    cli,
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
  };
}

export interface ManualSelectOpts {
  workerNames?: readonly string[];
  effortProjection?: Record<string, ModelRouterEffortProjection>;
}

/**
 * Resolvability + resolution. undefined = pick absent, unparseable, or NOT
 * resolvable (chain serves, ledger word `overridden`). Checks, in order:
 * cli ∈ workerNames (when provided), not cli-disabled in prefs
 * (isCliEnabled), not cli-benched (deps.benches.cli), model (when pinned)
 * ∈ resolveHopModel(cli, undefined, deps).candidates (this folds in: catalog
 * entry exists, live list, prefs-enabled, not model-benched, aliases
 * included), effort (when pinned) ∈ effortVocabularyFor(...). A manual_only
 * worker IS resolvable (an explicit pick is what releases it — Ruling 6).
 * Never throws; any fault = not resolvable.
 */
export function resolveManualSelect(
  pick: ManualSelectEnvelope | undefined,
  deps: ModelResolutionDeps,
  opts?: ManualSelectOpts,
): ManualSelectResolved | undefined {
  if (!pick || typeof pick.cli !== 'string' || pick.cli.length === 0) return undefined;
  try {
    const cli = pick.cli;
    // SPEC §1.1 prefix rule, defense-in-depth: parseManualSelect is the
    // production gate, but a HAND-BUILT {cli, effort} envelope (no model) is
    // invalid here too — "effort without model is invalid everywhere".
    if (pick.effort !== undefined && pick.model === undefined) return undefined;
    if (opts?.workerNames && !opts.workerNames.includes(cli)) return undefined;
    if (!isCliEnabled(cli, deps.prefs)) return undefined;
    if (deps.benches?.cli.has(cli)) return undefined;
    let candidates: readonly string[] = [];
    const needsCatalog = pick.model !== undefined
      || (pick.effort !== undefined && SUFFIX_EFFORT_WORKERS.has(cli));
    if (needsCatalog) {
      const resolution = resolveHopModel(cli, undefined, deps);
      candidates = resolution.candidates;
      if (pick.model !== undefined && !candidates.includes(pick.model)) return undefined;
    }
    let model = pick.model;
    if (pick.effort !== undefined) {
      const vocab = effortVocabularyFor(cli, { effortProjection: opts?.effortProjection });
      if (!vocab.includes(pick.effort)) return undefined;
      // Ruling 7: an (model, effort) pick on a model-suffix worker resolves to
      // the SUFFIXED id — the honored comparison at serving time is against
      // the resolved id (splitSuffixEffort(actualModel).effort).
      if (SUFFIX_EFFORT_WORKERS.has(cli) && model !== undefined) {
        model = pickSuffixEffort(model, candidates, pick.effort);
      }
    }
    return {
      cli,
      ...(model !== undefined ? { model } : {}),
      ...(pick.effort !== undefined ? { effort: pick.effort } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * THE resolver the plan names. Reorders `order` to put the resolved pick's
 * cli at the head (added if absent), overrides/adds that worker's hop with
 * the resolved model/effort (effort on a model-suffix worker resolves the
 * SUFFIXED model id instead — Ruling 7 — and carries no `effort` field),
 * returns the new arrays. `honored` = resolvable and applied. Input arrays
 * are never mutated. pick absent/not resolvable => inputs returned
 * byte-identical, honored false. Never throws.
 */
export function applyManualSelect(
  order: readonly string[],
  hops: readonly DispatchHop[],
  pick: ManualSelectEnvelope | undefined,
  deps: ModelResolutionDeps,
  opts?: ManualSelectOpts,
): { order: string[]; hops: DispatchHop[]; honored: boolean; resolved?: ManualSelectResolved } {
  try {
    const resolved = resolveManualSelect(pick, deps, opts);
    if (!resolved) return { order: [...order], hops: [...hops], honored: false };
    const head = resolved.cli;
    const suffixWorker = SUFFIX_EFFORT_WORKERS.has(head);
    const newOrder = [head, ...order.filter((w) => w !== head)];
    // Override ONLY the pinned levels: an existing hop's unpinned tunables
    // (the brain's choices) stay. A suffix worker's effort pick is encoded in
    // the resolved model id — the hop never carries an effort field for it.
    const existing = hops.find((h) => h.worker === head);
    const hop: DispatchHop = {
      ...(existing ?? { worker: head }),
      ...(resolved.model !== undefined ? { model: resolved.model } : {}),
      ...(resolved.effort !== undefined && !suffixWorker ? { effort: resolved.effort } : {}),
    };
    if (suffixWorker && resolved.effort !== undefined) delete hop.effort;
    const newHops = newOrder.map(
      (w) => (w === head ? hop : (hops.find((h) => h.worker === w) ?? { worker: w })),
    );
    return { order: newOrder, hops: newHops, honored: true, resolved };
  } catch {
    return { order: [...order], hops: [...hops], honored: false };
  }
}

/**
 * Effort vocabulary for ONE worker — THE vocabulary rule (picker level 3,
 * endpoint validation, resolver effort check all read it). Declared config
 * `tunables.effort.values` first; else the effort-projection map's values
 * (config `model_router.effort_projection` entry, else
 * DEFAULT_EFFORT_PROJECTION), deduped and ordered by EFFORT_RANK; a
 * projection entry with tunable 'none' => []; no entry and no declared
 * values => [] (only Auto). Pure.
 */
export function effortVocabularyFor(
  worker: string,
  opts?: { declaredEfforts?: readonly string[]; effortProjection?: Record<string, ModelRouterEffortProjection> },
): string[] {
  try {
    const declared = opts?.declaredEfforts;
    if (Array.isArray(declared) && declared.length > 0) {
      // Declared config order is the rank (config-order-is-the-rank doctrine).
      const seen = new Set<string>();
      const out: string[] = [];
      for (const w of declared) {
        if (typeof w === 'string' && w.length > 0 && !seen.has(w)) {
          seen.add(w);
          out.push(w);
        }
      }
      return out;
    }
    const entry = opts?.effortProjection?.[worker] ?? DEFAULT_EFFORT_PROJECTION[worker];
    if (!entry || entry.tunable === 'none') return [];
    const values = new Set<string>();
    for (const v of Object.values(entry.map ?? {})) {
      if (typeof v === 'string' && v.length > 0) values.add(v);
    }
    const rank = (w: string): number => {
      const i = EFFORT_RANK.indexOf(w as (typeof EFFORT_RANK)[number]);
      return i >= 0 ? i : EFFORT_RANK.length;
    };
    return [...values].sort((a, b) => rank(a) - rank(b));
  } catch {
    return [];
  }
}
