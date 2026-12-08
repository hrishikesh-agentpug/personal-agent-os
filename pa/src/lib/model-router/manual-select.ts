/**
 * manual-select — THE pure resolver for the operator model-select pick
 * (operator model-select wave, 2026-11-13, SPEC §1.2).
 *
 * ONE module owns pick semantics. The apply sites are THREE applications across
 * TWO functions: `routeTurn` (pa/src/lib/model-router/router.ts, the chain
 * path) and `decideLaneDispatch`
 * (pa/src/lib/model-router/dispatch-decision.ts, the pin/floor path AND the
 * row-4 re-apply after the launcher pin — the 2026-12-06 prompt-model-steering
 * G1 fix; a carried turn never reaches routeTurn, and the pick re-orders last
 * on every bag-building path). No third function may apply it.
 * `parseManualSelect` is THE
 * parser — the PUT endpoint, dispatch-decision and any detail reader parse
 * the envelope through it; nobody hand-rolls a second parse of the JSON.
 *
 * Pure: no IO, no mutation of any input array/object, and every entry point
 * RETURNS instead of throwing — a fault, an absent pick, or any failed check
 * degrades to "not resolvable / not applied", never an error. The envelope's
 * prefix rule (`effort` requires `model`) is enforced in the parser; the
 * resolvability checks (roster, prefs, benches, catalog candidates, effort
 * vocabulary) run IN THAT ORDER and an all-or-nothing honor word is derived
 * at serving time by routing-provenance's `operatorSelectEnv`. A picked model
 * that is a catalog ALIAS resolves to the live id it aliases (see
 * `resolveAliasModel`), so the hop and the honored comparison carry the same
 * id. A model that resolves to nothing stays not-resolvable.
 */

import type { ModelRouterEffortProjection } from '../../types.js';
import { isCliEnabled } from '../../model-prefs.js';
import type { ModelPrefs } from '../../model-prefs.js';
import type { RoutingModelSourceWord } from '../routing-provenance.js';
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
 *  the serving hop carries it in the model id, not as an effort field.
 *  `modelSource` rides ONLY a BARE pick (2026-12-06 SPEC §2.6): the model on
 *  such a pick was DEFAULT-FILLED (the worker's own default), never
 *  operator-pinned — 'prefs-row' = an explicit non-false prefs row exists for
 *  the resolved id, else 'worker-default'; a catalog-less worker keeps model
 *  undefined and still stamps 'worker-default'. A pick that names a model is
 *  its own source: no modelSource key. */
export interface ManualSelectResolved {
  cli: string;
  model?: string;
  effort?: string;
  modelSource?: RoutingModelSourceWord;
}

/**
 * The prefs model-map key — the ONE spelling contract (`${cli}/${model}`, the
 * RAW --model value, nothing else; model-prefs.ts's header pins it). NOTE
 * (2026-12-06 WP1): model-prefs.ts builds the same template inline inside
 * `isModelEnabled` and is NOT in this wave's file ownership — when its owner
 * adopts the builder, this helper should consolidate onto it. Never build the
 * key by hand anywhere else.
 */
function modelPrefKey(cli: string, model: string): string {
  return `${cli}/${model}`;
}

/** An explicit NON-FALSE prefs row exists for this exact model id (the
 *  block-list's "the operator named this row" signal — toBoolMap keeps
 *  booleans only, so non-false means true). */
function hasExplicitModelPrefRow(cli: string, model: string, prefs: ModelPrefs): boolean {
  try {
    return prefs.model[modelPrefKey(cli, model)] === true;
  } catch {
    return false;
  }
}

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
 * included), effort (when pinned) ∈ effortVocabularyFor(...). A picked model
 * that is a catalog ALIAS resolves to the live id it aliases (see
 * `translateAliasModel`) — an alias inside the pool falls back to verbatim,
 * an alias word outside the pool (zclaude-shaped `live`) is accepted only
 * when it translates. The pool
 * resolution ALWAYS runs: a bare pick (no model) FILLS the worker's own
 * default from it (§2.6 fill-when-missing) — catalog-less workers keep model
 * undefined and stamp `modelSource: 'worker-default'`. A manual_only
 * worker IS resolvable (an explicit pick is what releases it — Ruling 6).
 * Never throws; any fault = not resolvable.
 */
/**
 * Model ALIAS translation (2026-12-06 prompt-model-steering SPEC §3.1 edit 3,
 * the anomaly-A honesty fix): a picked id that is one of the catalog entry's
 * `aliases` resolves to the LIVE id it aliases, so the serving hop and the
 * honored comparison at serving time carry the SAME id (the Ruling 7
 * precedent — suffix effort already translates; model aliases did not).
 * Resolution order: (a) the entry's `aliasTargets` mapping — the first target
 * that survived the candidate pool (prefs-enabled, unbenched), in the
 * catalog's own target order; (b) with NO mapping (context-window variants
 * like `glm-5.3-flash[1m]`, shim aliases without targets): the UNIQUE live id
 * the alias is a prefix of that is still in the candidate pool. Returns
 * undefined when `model` is not an alias of the worker OR no unique
 * translation exists (the caller decides: an alias outside the pool that
 * cannot translate is not resolvable; an in-pool alias that cannot translate
 * stands verbatim — it was servable as itself). Pure; never throws.
 */
function translateAliasModel(
  cli: string,
  model: string,
  deps: ModelResolutionDeps,
  candidates: readonly string[],
): string | undefined {
  try {
    const entry = deps.catalog?.workers?.[cli];
    if (!entry || !entry.aliases?.includes(model)) return undefined;
    const targets = entry.aliasTargets?.[model];
    if (targets !== undefined) {
      for (const t of targets) {
        if (typeof t === 'string' && candidates.includes(t)) return t;
      }
      return undefined;
    }
    const prefixed = (entry.live ?? []).filter(
      (id) => id !== model && id.startsWith(model) && candidates.includes(id),
    );
    return prefixed.length === 1 ? prefixed[0] : undefined;
  } catch {
    return undefined;
  }
}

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
    // ALWAYS resolve against the pool: a NAMED model needs the membership
    // check, and a BARE pick's default fill comes from the same resolution
    // (§2.6 fill-when-missing). resolveHopModel never throws (its own R0
    // catch), so a catalog fault degrades to an empty pool — a named model is
    // then not resolvable, a bare pick fills nothing and stamps
    // 'worker-default' (today's cli-only behavior, plus the provenance word).
    const resolution = resolveHopModel(cli, undefined, deps);
    const candidates = resolution.candidates;
    let model: string | undefined;
    let modelSource: RoutingModelSourceWord | undefined;
    if (pick.model !== undefined) {
      // An alias pick carries the LIVE id from here on — the resolved value,
      // the applied hop and the honored comparison all speak the same id.
      // Two pool shapes (§3.1 edit 3): an alias id INSIDE the pool
      // (claude-shaped `live`) translates with a verbatim fallback — it was
      // servable as itself; an alias word OUTSIDE the pool (zclaude-shaped:
      // `live` carries only the concrete `[1m]` ids) is accepted ONLY when it
      // translates to a pooled live id — otherwise not resolvable (the CLI
      // could not serve it anyway).
      if (!candidates.includes(pick.model)) {
        const translated = translateAliasModel(cli, pick.model, deps, candidates);
        if (translated === undefined) return undefined;
        model = translated;
      } else {
        model = translateAliasModel(cli, pick.model, deps, candidates) ?? pick.model;
      }
    } else {
      // Fill-when-missing (§2.6): the worker's OWN default — catalog default
      // in the pool, else the first live candidate (resolveHopModel's
      // needs-undefined arm); a catalog-less worker (qwen4 class) keeps model
      // UNDEFINED — the executor's resolveWorkerPinnedLlm config floor
      // supplies it — and still stamps 'worker-default'.
      model = resolution.model;
      modelSource = model !== undefined && hasExplicitModelPrefRow(cli, model, deps.prefs)
        ? 'prefs-row'
        : 'worker-default';
    }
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
      ...(modelSource !== undefined ? { modelSource } : {}),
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
 * returns the new arrays. Model fill (§2.6): an EXPLICIT model pick always
 * overrides the hop's model; a DEFAULT-FILLED model (bare pick, modelSource
 * set) fills only when the hop would carry none — an existing hop model is
 * never re-pinned. `honored` = resolvable and applied. Input arrays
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
      ...(resolved.effort !== undefined && !suffixWorker ? { effort: resolved.effort } : {}),
    };
    // Model fill (§2.6): an EXPLICIT model pick (no modelSource) always
    // overrides the hop — the pick is the ladder's top. A DEFAULT-FILLED
    // model (bare pick, modelSource set) fills ONLY when the hop would
    // otherwise carry none — a hop that already carries a brain-resolved
    // model is never re-pinned.
    if (
      resolved.model !== undefined
      && (resolved.modelSource === undefined || existing?.model === undefined)
    ) {
      hop.model = resolved.model;
    }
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
