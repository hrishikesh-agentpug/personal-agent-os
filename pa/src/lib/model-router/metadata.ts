// Model metadata (static, in-repo; spec plans/2026-09-18-model-router-SPEC.md
// §0.1.8, decision 15). Cost is a TIEBREAK/warning input, never a dollar
// optimizer — rank order (policy table) decides.
//
// The MODEL_METADATA literal was moved to profiles-shipped.ts (WP-RP3,
// 2026-10-04) — that data-only module is the shipped layer now, and this
// file keeps only the compat types and validateTable.

import type { CapabilityTier, ModelRouterPolicyRow } from '../../types.js';
import { SHIPPED_PROFILES } from './profiles-shipped.js';
import { shippedOnlyProfiles, type MergedProfiles } from './profiles.js';

/**
 * A profile's cost basis. Cost is a TIEBREAK input, never a dollar optimizer
 * (directive vi-8c1531333eda) — within the TIE_BAND it only orders rows whose
 * cost bases are in the SAME comparability class; credits and dollars are
 * different units and are NEVER cross-compared.
 *
 * For the flat arm: `credits` are the plan's ABSOLUTE credit multipliers
 * (input / cachedInput / output, three finite numbers) and `relativeCost` is
 * the blended WITHIN-PLAN ratio vs that worker's default model, where the
 * blend is `input + 2 * output`. Both are optional so every existing literal
 * keeps compiling unchanged.
 */
export type CostBasis =
  | { kind: 'per-token'; inputPerM: number; outputPerM: number; cachedInputPerM?: number }
  | {
      kind: 'flat';
      basis: 'subscription' | 'quota';
      credits?: { input: number; cachedInput: number; output: number };
      relativeCost?: number;
    };

export type Strength = 'deep-reasoning' | 'quick-lookup' | 'agentic-long-horizon';

export interface ModelMeta {
  model: string;
  worker: string;
  cost: CostBasis;
  strengths: Strength[];
  latency: 'fast' | 'medium' | 'slow';
  quotaBurn: 'light' | 'heavy';
}

/**
 * Warn strings for a policy table against the shipped profiles (WP-RP3).
 * Never throws. (a) row omits 'model'; (b) the worker:model pair resolves to
 * no profile strengths; (c) max_tier is deep_reasoning/rich_toolchain but the
 * merged profile's reasoning is below 0.6 (absent counts); (d) max_score >= 4
 * but the SHIPPED profile's quotaBurn is heavy or its latency is slow.
 */
export function validateTable(rows: ModelRouterPolicyRow[], merged: MergedProfiles = shippedOnlyProfiles()): string[] {
  const warns: string[] = [];
  for (const row of rows) {
    const label = `${row.worker}:${row.model ?? '<default>'}`;
    if (!row.model) {
      warns.push(`model-router: row ${label} omits 'model'; metadata checks skipped for it`);
      continue;
    }
    const { strengths } = merged.lookup(row.worker, row.model);
    if (!strengths || Object.keys(strengths).length === 0) {
      warns.push(`model-router: row ${label} has no profile entry`);
      continue;
    }
    if ((['deep_reasoning', 'rich_toolchain'] as CapabilityTier[]).includes(row.max_tier) && !((strengths.reasoning ?? 0) >= 0.6)) {
      warns.push(`model-router: row ${label} claims max_tier ${row.max_tier} but its profile reasoning is below 0.6`);
    }
    const shipped = SHIPPED_PROFILES.models[row.model];
    if (row.max_score >= 4 && shipped && (shipped.quotaBurn === 'heavy' || shipped.latency === 'slow')) {
      warns.push(`model-router: row ${label} claims max_score ${row.max_score} but quotaBurn=${shipped.quotaBurn}/latency=${shipped.latency}`);
    }
  }
  return warns;
}
