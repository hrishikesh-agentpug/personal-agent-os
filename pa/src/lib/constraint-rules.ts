// Deterministic worker constraint rules (unified-routing-brain phase A, WP-A1).
// ONE resolution seam shared by every dispatch site: `runWithFailover` (pa
// core), `pa run`'s preferred-worker arm, the bot's explicit attempts and the
// PWA lane executor. Rules are config, not a model call — nothing here asks
// anything, so a rule is as cheap and as predictable as reading a file.
//
// Two sources, resolved by `resolveConstraintRules`:
//   'config'    — `cost_tier.rules`, the operator's explicit list. Its PRESENCE
//                 wins even when empty: `rules: []` turns every rule off,
//                 including the legacy one below.
//   'legacy-zai'— the pre-rules behavior, preserved so an untouched deployment
//                 behaves exactly as it did: a model_router block
//                 demotes its zai_workers inside cost_tier.peak_window_utc.
//                 The ROUTER's own chain always did this; the failover seam
//                 (`runWithFailover`) did not, so from phase A skill runs and
//                 every cascade also try those workers last in the window
//                 (SPEC risk N3 — a deliberate change, revert `rules: []`).
//
// `end_hour` is EXCLUSIVE and may be 24, so `{days:[0..6], start_hour:0,
// end_hour:24}` is always active — the shape deterministic tests use. Note
// `resolvePeakWindowUtc` caps at 23, so the legacy rule can never be
// always-on; that is why the legacy source is a demote, never a ban.

import type { ConstraintRule, CostTierConfig, ModelRouterConfig } from '../types.js';
import { resolvePeakWindowUtc } from './peak-window.js';

/** A rule plus where it came from. `source` is diagnostic/test surface only —
 *  no dispatch decision branches on it. */
export interface ResolvedConstraintRule extends ConstraintRule {
  source: 'config' | 'legacy-zai';
}

export function resolveConstraintRules(cfg: {
  cost_tier?: CostTierConfig;
  model_router?: ModelRouterConfig;
}): ResolvedConstraintRule[] {
  const configured = cfg.cost_tier?.rules;
  if (configured !== undefined) {
    return configured.map((rule) => ({ ...rule, source: 'config' as const }));
  }
  if (cfg.model_router !== undefined) {
    return [{
      workers: cfg.model_router.zai_workers ?? ['zclaude'],
      window: resolvePeakWindowUtc(cfg.cost_tier?.peak_window_utc),
      action: 'demote',
      source: 'legacy-zai',
    }];
  }
  return [];
}

/** True while `now` falls inside the rule's UTC window. Same half-open shape as
 *  `isPeakWindow`: day membership, `h >= start_hour`, `h < end_hour`. */
export function isRuleActive(rule: ConstraintRule, now: Date): boolean {
  const d = now.getUTCDay();
  const h = now.getUTCHours();
  return rule.window.days.includes(d) && h >= rule.window.start_hour && h < rule.window.end_hour;
}

export interface ConstraintSets {
  demoted: Set<string>;
  banned: Set<string>;
}

/** Workers affected by the ACTIVE rules. A worker named by both a ban and a
 *  demote is banned only — the stronger action wins regardless of rule order,
 *  so two overlapping rules can never produce a demote that resurrects a ban. */
export function constraintSetsAt(rules: readonly ConstraintRule[], now: Date): ConstraintSets {
  const sets: ConstraintSets = { demoted: new Set<string>(), banned: new Set<string>() };
  for (const rule of rules) {
    if (!isRuleActive(rule, now)) continue;
    for (const name of rule.workers) {
      if (rule.action === 'ban') {
        sets.banned.add(name);
        sets.demoted.delete(name);
      } else if (!sets.banned.has(name)) {
        sets.demoted.add(name);
      }
    }
  }
  return sets;
}

/** Stable partition: demoted workers keep their relative order and move to the
 *  tail, everything else keeps its order up front. A demote only reorders — a
 *  pin applied AFTER this still goes first (the seam that calls this owns the
 *  pin's precedence). */
export function partitionDemoted<T extends { name: string }>(workers: readonly T[], demoted: ReadonlySet<string>): T[] {
  const keep: T[] = [];
  const tail: T[] = [];
  for (const w of workers) {
    (demoted.has(w.name) ? tail : keep).push(w);
  }
  return [...keep, ...tail];
}
