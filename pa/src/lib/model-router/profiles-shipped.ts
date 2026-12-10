// Shipped model profiles — a data-only TS module (routing-policy-as-prose
// SPEC §2.9, WP-RP3). Public, generic facts, no operator data. The 2026-09-18
// group below is the deterministic §2.9 transcription of the pre-wave
// model-metadata table (spec plans/2026-09-18-model-router-SPEC.md §0.1.8,
// decision 15); the 2026-09-30 group is the free-stack ranking. Cost is a
// TIEBREAK/warning input, never a dollar optimizer — rank order (policy
// table) decides. (This module replaces the old in-file model-metadata
// table; "the pre-wave table" below means that 2026-09-18 snapshot.)
//
// This `models` map is the shipped SEED — the fail-open fallback a fresh
// install runs on. The primary authoring surface is the operator's runtime
// overlay `~/.pa/model-capabilities.json` (model-capabilities.ts): a data
// edit, read fresh per call, per-model REPLACE, no code change to update.
// The `workers` field is removed (model-capability-SOT §Q1, 2026-10-27) —
// worker attribution is catalog-derived via `workersForModel` in
// model-catalog.ts, which is the only place that says "worker W serves
// model M".

import type { CostBasis } from './metadata.js';

export type StrengthKey = 'coding' | 'agentic' | 'reasoning' | 'writing' | 'research' | 'tool_use' | 'speed';

export interface ShippedModelProfile {
  // REMOVED: workers: string[]
  //   Worker attribution is derived from the catalog at read time via
  //   workersForModel(catalog, modelId). See pa/src/lib/model-catalog.ts.
  aliases: string[];
  strengths: Partial<Record<StrengthKey, number>>;
  // RC2 §2 (2026-11-11): human-readable parameter scale — present ONLY when
  // the size is published in the model id or a cited source. Never estimated.
  params?: string;
  latency: 'fast' | 'medium' | 'slow';
  quotaBurn: 'light' | 'heavy';
  cost: CostBasis;
  asOf: string;
  ranking?: { source: string; position: number };
}

/**
 * COST PROVENANCE (2026-09-18; Devin exception scoped 2026-11-11): every
 * worker EXCEPT devin bills a flat subscription or a quota allowance, NOT
 * metered per-token — z.ai quota (zclaude, 2x credits inside the peak
 * window), Kaggle TPU quota (kgzclaude/kgqclaude), Antigravity quota
 * (agy), ChatGPT/Claude/ChatGPT-Codex plans (codex/claude). Devin is the
 * exception: it publishes per-model per-token rates, cost tiers and token
 * limits via `devin models list --format json` (first read 2026-11-11); free
 * SWE-2 variants are $0 per token; paid variants carry exact
 * input/cached-input/output rates.
 */
// RECORD LOOKUP, NOT A ROSTER (2026-12-04). Since the model-catalogue
// single-source ruling, ~/.pa/model-catalog.json alone says which models are
// live. Cards keyed by retired ids (glm-4.7, glm-5-turbo, the
// gemini-3.7/3.8-flash-* rows, claude-sonnet-4-6, ...) stay as historical
// metadata and as the fresh-install floor; mergeProfiles gates each one by
// catalogStatus, so a retired card never puts a retired model on a roster.
// Do not add a model card here for a new model: the runtime overlay
// (~/.pa/model-capabilities.json) or the catalogue carries it.
export const SHIPPED_PROFILES: { models: Record<string, ShippedModelProfile>; workerDefaults: Record<string, string> } = {
  models: {
    // 2026-09-18 group — transcribed from the pre-wave table
    // (worker:model keys → one entry per distinct model id; tags → strengths
    // per the §2.9 rule; workers, latency, quotaBurn, cost copied).
    'glm-5.3': { aliases: [], strengths: { reasoning: 0.8, agentic: 0.8, tool_use: 0.7, speed: 0.5 }, latency: 'medium', quotaBurn: 'heavy', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-09-18' },
    'glm-5.3[1m]': { aliases: [], strengths: { reasoning: 0.8, agentic: 0.8, tool_use: 0.7, speed: 0.5 }, latency: 'medium', quotaBurn: 'heavy', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-09-18' },
    'glm-4.7': { aliases: [], strengths: { agentic: 0.8, tool_use: 0.7, speed: 0.5 }, latency: 'medium', quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-09-18' },
    'glm-5-turbo': { aliases: [], strengths: { speed: 1 }, latency: 'fast', quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-09-18' },
    'gemini-3.8-flash-high': { aliases: [], strengths: { reasoning: 0.8, speed: 0.5 }, latency: 'medium', quotaBurn: 'heavy', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-09-18' },
    'gemini-3.8-flash-medium': { aliases: [], strengths: { agentic: 0.8, tool_use: 0.7, speed: 0.5 }, latency: 'medium', quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-09-18' },
    'gemini-3.8-flash-low': { aliases: [], strengths: { speed: 1 }, latency: 'fast', quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-09-18' },
    'gemini-3.7-flash-high': { aliases: [], strengths: { reasoning: 0.8, speed: 0.5 }, latency: 'medium', quotaBurn: 'heavy', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-09-18' },
    'gemini-3.7-flash-medium': { aliases: [], strengths: { agentic: 0.8, tool_use: 0.7, speed: 0.5 }, latency: 'medium', quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-09-18' },
    'gemini-3.7-flash-low': { aliases: [], strengths: { speed: 1 }, latency: 'fast', quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-09-18' },
    'claude-sonnet-4-6': { aliases: [], strengths: { agentic: 0.8, tool_use: 0.7, speed: 0.5 }, latency: 'medium', quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-09-18' },
    'claude-opus-4-6-thinking': { aliases: [], strengths: { reasoning: 0.8, speed: 0.2 }, latency: 'slow', quotaBurn: 'heavy', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-09-18' },
    'gpt-oss-120b-medium': { aliases: [], strengths: { speed: 1 }, latency: 'fast', quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-09-18' },
    // 2026-10-18 group — Gemini 4 Argon, Antigravity's flagship (voice task
    // vi-7618bf4499de: "agy has argon, your list doesn't have that"). Id and
    // its -low/-medium/-high thinking suffixes verified in the agy.exe binary;
    // lineup/CLI-only/paid-plan from antigravity.google/docs/models (researched
    // 2026-10-17, ingested into the researched layer). Strengths below are the
    // §2.9 flagship tag set (deep-reasoning + agentic-long-horizon, gpt-5.4
    // latency shape) — positioning, not measurement; a table row or
    // workerDefault is what puts argon on the daily research roster for
    // sourced values.
    'gemini-4-argon': { aliases: ['gemini-4-argon-low', 'gemini-4-argon-medium', 'gemini-4-argon-high'], strengths: { reasoning: 0.8, agentic: 0.8, tool_use: 0.7, speed: 0.5 }, latency: 'medium', quotaBurn: 'heavy', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-10-18' },
    // 2026-10-18 group cont. — cross-CLI audit (voice task vi-52f9af6bed0e,
    // "are there any other models like that"): codex's real dispatch model is
    // gpt-5.6-terra (~/.codex/config.toml `model = "gpt-5.6-terra"`; the codex
    // worker passes no --model), not the retired-from-default gpt-5.4 — both ids
    // verified in codex.exe. Terra's strengths mirror the gpt-5.4 flagship tag
    // set (positioning, not measurement) until a research pass with the new
    // workerDefault sources it. haiku: claude-haiku-5-5 verified in claude.exe
    // and the platform lineup (research capability "haiku_5_5_is_default_haiku")
    // but was absent from this ladder; tagged the quick-lookup shape.
    'gpt-5.6-terra': { aliases: [], strengths: { reasoning: 0.8, agentic: 0.8, tool_use: 0.7, speed: 0.5 }, latency: 'medium', quotaBurn: 'heavy', cost: { kind: 'flat', basis: 'subscription' }, asOf: '2026-10-18' },
    'haiku': { aliases: ['claude-haiku-5-5'], strengths: { speed: 1 }, latency: 'fast', quotaBurn: 'light', cost: { kind: 'flat', basis: 'subscription' }, asOf: '2026-10-18' },
    'gpt-5.4': { aliases: [], strengths: { reasoning: 0.8, agentic: 0.8, tool_use: 0.7, speed: 0.5 }, latency: 'medium', quotaBurn: 'heavy', cost: { kind: 'flat', basis: 'subscription' }, asOf: '2026-09-18' },
    'opus': { aliases: [], strengths: { reasoning: 0.8, agentic: 0.8, tool_use: 0.7, speed: 0.2 }, latency: 'slow', quotaBurn: 'heavy', cost: { kind: 'flat', basis: 'subscription' }, asOf: '2026-09-18' },
    'sonnet': { aliases: ['claude-sonnet-5-5'], strengths: { agentic: 0.8, tool_use: 0.7, speed: 0.5 }, latency: 'medium', quotaBurn: 'light', cost: { kind: 'flat', basis: 'subscription' }, asOf: '2026-09-18' },
    'fable': { aliases: [], strengths: { reasoning: 0.8, speed: 0.2 }, latency: 'slow', quotaBurn: 'heavy', cost: { kind: 'flat', basis: 'subscription' }, asOf: '2026-09-18' },
    'deepseek-v4-1-flash-max': { aliases: [], strengths: { agentic: 0.8, tool_use: 0.7, speed: 0.5 }, latency: 'medium', quotaBurn: 'light', cost: { kind: 'flat', basis: 'subscription' }, asOf: '2026-09-18' },
    // 2026-11-09 group — Devin SWE-2 capability seeds (WP-1). These give the
    // resolver profiles for the swe-2* model ids so the tier rule can rank
    // them. RC2 (2026-11-11): the free variants' cost corrected from
    // flat/quota to per-token $0 (devin models list --format json — they
    // carry cost_tier "Free"); paid lightning variants added below.
    'swe-2-flash-medium': { aliases: [], strengths: { speed: 1 }, latency: 'fast', quotaBurn: 'light', cost: { kind: 'per-token', inputPerM: 0, outputPerM: 0, cachedInputPerM: 0 }, asOf: '2026-11-11' },
    'swe-2-flash-high': { aliases: [], strengths: { speed: 0.9, agentic: 0.6 }, latency: 'fast', quotaBurn: 'light', cost: { kind: 'per-token', inputPerM: 0, outputPerM: 0, cachedInputPerM: 0 }, asOf: '2026-11-11' },
    'swe-2-flash-max': { aliases: [], strengths: { speed: 0.8, agentic: 0.7 }, latency: 'fast', quotaBurn: 'light', cost: { kind: 'per-token', inputPerM: 0, outputPerM: 0, cachedInputPerM: 0 }, asOf: '2026-11-11' },
    'swe-2-medium': { aliases: [], strengths: { agentic: 0.8, tool_use: 0.7, speed: 0.5 }, latency: 'medium', quotaBurn: 'light', cost: { kind: 'per-token', inputPerM: 0, outputPerM: 0, cachedInputPerM: 0 }, asOf: '2026-11-11' },
    'swe-2-high': { aliases: [], strengths: { agentic: 0.85, reasoning: 0.8, tool_use: 0.8, speed: 0.4 }, latency: 'medium', quotaBurn: 'heavy', cost: { kind: 'per-token', inputPerM: 0, outputPerM: 0, cachedInputPerM: 0 }, asOf: '2026-11-11' },
    'swe-2-max': { aliases: [], strengths: { agentic: 0.9, reasoning: 0.9, tool_use: 0.8, speed: 0.2 }, latency: 'slow', quotaBurn: 'heavy', cost: { kind: 'per-token', inputPerM: 0, outputPerM: 0, cachedInputPerM: 0 }, asOf: '2026-11-11' },
    // RC2 (2026-11-11) — Devin paid speed-tier variants. Derivation rule
    // (stated in RC2 §3): same family capability as the base variant, faster
    // lane — medium→swe-2-medium's strengths, high→swe-2-high's, max→swe-2-max's
    // (VERBATIM). Rates from `devin models list --format json` (read
    // 2026-11-11): $1 / 1M Input · $0.1 / 1M Cached input · $5 / 1M Output.
    'swe-2-medium-lightning': { aliases: [], strengths: { agentic: 0.8, tool_use: 0.7, speed: 0.5 }, latency: 'fast', quotaBurn: 'light', cost: { kind: 'per-token', inputPerM: 1, outputPerM: 5, cachedInputPerM: 0.1 }, asOf: '2026-11-11' },
    'swe-2-high-lightning': { aliases: [], strengths: { agentic: 0.85, reasoning: 0.8, tool_use: 0.8, speed: 0.4 }, latency: 'fast', quotaBurn: 'light', cost: { kind: 'per-token', inputPerM: 1, outputPerM: 5, cachedInputPerM: 0.1 }, asOf: '2026-11-11' },
    'swe-2-max-lightning': { aliases: [], strengths: { agentic: 0.9, reasoning: 0.9, tool_use: 0.8, speed: 0.2 }, latency: 'fast', quotaBurn: 'light', cost: { kind: 'per-token', inputPerM: 1, outputPerM: 5, cachedInputPerM: 0.1 }, asOf: '2026-11-11' },
    // RC2 (2026-11-11) — Devin 'Automatic' tier. Unscored (strengths {}):
    // no evidence maps 'Automatic' to a StrengthKey — do not invent. Rates
    // from `devin models list --format json` (read 2026-11-11): $0.5 / 1M
    // Input · $0.1 / 1M Cached input · $2 / 1M Output. quotaBurn 'light' per
    // orchestrator ruling 2026-11-11 (brief said 'medium', an invalid literal
    // against the pinned 'light' | 'heavy' union; a paid per-token router
    // model burns no quota, so 'light' is the truthful member).
    'adaptive': { aliases: [], strengths: {}, latency: 'medium', quotaBurn: 'light', cost: { kind: 'per-token', inputPerM: 0.5, outputPerM: 2, cachedInputPerM: 0.1 }, asOf: '2026-11-11' },
    'glm-5.3-flash': { aliases: [], strengths: { agentic: 0.8, tool_use: 0.7, speed: 1 }, latency: 'fast', quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-09-18' },
    'qwen3.8-27b': { aliases: [], strengths: { agentic: 0.8, tool_use: 0.7, speed: 1 }, latency: 'fast', quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-09-18' },
    // 2026-10-29 group — free-stack ranking (pa/scripts/free-stack/chains.sh
    // VERIFIERS/BUILDERS head, read 2026-10-29). ranking.position values are
    // the ORIGINAL chains.sh head positions — kept unchanged when siblings
    // were removed (RC2, 2026-11-11). The kilo entries' strengths values are
    // operator-sanctioned experience encoding (conversation 2026-11-11: "we
    // can give our past experience to it as well"), coarse 0.1-0.9 buckets;
    // MeasuredStats blends refine them over time; Jev later reads them as
    // judgment input. Each kilo entry cites its source in a trailing comment.
    // DELETED 2026-11-11 — kilo no longer offers them (kilo catalog probe
    // confirmed 2026-11-11): kilo/poolside/laguna-s-2.1:free,
    // kilo/poolside/laguna-xs-2.1:free, kilo/recursive/flint-v1.0:free (and
    // kilo/stepfun/step-3.7-flash:free, formerly in the 2026-09-30 group
    // below). The opencode entries stay unscored (strengths {}): chains.sh
    // line 14 benchmark evidence is SWE/DeepSWE/TB percentages, not
    // StrengthKey 0-1 values, so no value is justified for them.
    // kgzclaude:glm and kgqclaude:qwen are worker:model PAIRS in that line,
    // not free models, and carry no ranking entry.
    'opencode/opencode/deepseek-v4.1-flash-free': { aliases: [], strengths: {}, latency: 'medium', quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-10-29', ranking: { source: 'free-stack chains.sh head 2026-10-29', position: 1 } },
    'opencode/opencode/mimo-v2.6-flash-free': { aliases: [], strengths: {}, latency: 'medium', quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-10-29', ranking: { source: 'free-stack chains.sh head 2026-10-29', position: 2 } },
    'opencode/opencode/glm-5.3-flash-free': { aliases: [], strengths: {}, latency: 'medium', quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-10-29', ranking: { source: 'free-stack chains.sh head 2026-10-29', position: 3 } },
    'opencode/opencode/nemotron-3-ultra-free': { aliases: [], strengths: {}, latency: 'medium', quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-10-29', ranking: { source: 'free-stack chains.sh head 2026-10-29', position: 5 } },
    'kilo/nvidia/nemotron-3-ultra-550b-a55b:free': { aliases: [], strengths: { coding: 0.7, agentic: 0.8, tool_use: 0.7 }, params: '550B', latency: 'medium', quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-11-11', ranking: { source: 'free-stack chains.sh head 2026-10-29', position: 6 } }, // free-stack chains.sh head position + sustained builder use 2026-10-29→2026-11-11; param size published in id
    'opencode/opencode/nemotron-3.5-lightning-free': { aliases: [], strengths: {}, latency: 'medium', quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-10-29', ranking: { source: 'free-stack chains.sh head 2026-10-29', position: 7 } },
    'kilo/nvidia/nemotron-3.5-lightning:free': { aliases: [], strengths: { coding: 0.6, agentic: 0.6, speed: 0.9 }, latency: 'medium', quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-11-11', ranking: { source: 'free-stack chains.sh head 2026-10-29', position: 8 } }, // free-stack chains.sh head position + sustained builder use 2026-10-29→2026-11-11
    'opencode/opencode/beam-free': { aliases: [], strengths: {}, latency: 'medium', quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-10-29', ranking: { source: 'free-stack chains.sh head 2026-10-29', position: 9 } },
    'kilo/cohere/north-mini-code:free': { aliases: [], strengths: { coding: 0.2, tool_use: 0.2 }, latency: 'medium', quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-11-11', ranking: { source: 'free-stack chains.sh head 2026-10-29', position: 10 } }, // operator-confirmed low code/tool pass rates, 2026-11-11
    'opencode/opencode/nemotron-3.5-super-vl-free': { aliases: [], strengths: {}, latency: 'medium', quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-10-29', ranking: { source: 'free-stack chains.sh head 2026-10-29', position: 11 } },
    'kilo/nvidia/nemotron-3.5-super-vl:free': { aliases: [], strengths: { coding: 0.5, tool_use: 0.6, speed: 0.6 }, latency: 'medium', quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-11-11', ranking: { source: 'free-stack chains.sh head 2026-10-29', position: 12 } }, // free-stack chains.sh head position + sustained builder use 2026-10-29→2026-11-11
    'opencode/opencode/flint-40b-free': { aliases: [], strengths: {}, latency: 'medium', quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-10-29', ranking: { source: 'free-stack chains.sh head 2026-10-29', position: 14 } },
    'kilo/dots-studio/dots-3-note-preview:free': { aliases: [], strengths: { writing: 0.6, coding: 0.1, tool_use: 0.1 }, latency: 'medium', quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-11-11', ranking: { source: 'free-stack chains.sh head 2026-10-29', position: 16 } }, // operator-confirmed low code/tool pass rates, 2026-11-11
    'kilo/xingchen-agi/xing4.0-29b-a4b:free': { aliases: [], strengths: { coding: 0.4, agentic: 0.4 }, params: '29B', latency: 'medium', quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-11-11', ranking: { source: 'free-stack chains.sh head 2026-10-29', position: 17 } }, // conservative mid — unscored before, one active chain slot (2026-11-11); param size published in id
    'kilo/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free': { aliases: [], strengths: { coding: 0.2, tool_use: 0.2 }, params: '30B', latency: 'medium', quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-11-11', ranking: { source: 'free-stack chains.sh head 2026-10-29', position: 18 } }, // operator-confirmed low code/tool pass rates, 2026-11-11; param size published in id
    'kilo/thinkingmachines/inkling-2-small:free': { aliases: [], strengths: { writing: 0.6, coding: 0.4, speed: 0.8 }, latency: 'medium', quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-11-11', ranking: { source: 'free-stack chains.sh 2026-09-30', position: 6 } }, // free-stack chains.sh head position + sustained builder use 2026-10-29→2026-11-11 (renamed from inkling-small per kilo catalog 2026-11-11; its 2026-09-30 ranking card unchanged)
    'kilo/liquid/lfm-3-1.7b:free': { aliases: [], strengths: { coding: 0.1, tool_use: 0.1, speed: 0.8 }, params: '1.7B', latency: 'medium', quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-11-11' }, // operator-confirmed low code/tool pass rates, 2026-11-11; param size published in id
    // 2026-09-30 group — RETIRED free-stack ranking (stale cards preserved per
    // operator directive; gated by catalogStatus in mergeProfiles —
    // profiles-shipped.ts:114-123 precedent). These two ids are absent from
    // the 2026-10-29 chains.sh head; their ranking never fires again because
    // the generator only ranks ids present in catalog `live`.
    // (RC2, 2026-11-11: kilo/stepfun/step-3.7-flash:free was DELETED — kilo
    // no longer offers it — and kilo/thinkingmachines/inkling-small:free was
    // renamed to kilo/thinkingmachines/inkling-2-small:free and scored; it
    // now sits with the kilo cards in the 2026-10-29 group above, its
    // 2026-09-30 ranking card unchanged.)
    'opencode/space-bunny-free': { aliases: [], strengths: {}, latency: 'medium', quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-09-30', ranking: { source: 'free-stack chains.sh 2026-09-30', position: 1 } },
    'kilo/stealth/space-bunny-alpha': { aliases: [], strengths: {}, latency: 'medium', quotaBurn: 'light', cost: { kind: 'flat', basis: 'quota' }, asOf: '2026-09-30', ranking: { source: 'free-stack chains.sh 2026-09-30', position: 2 } },
  },
  /**
   * workerDefaults — the LAST-resort fail-open fallback (spec Q2). Only
   * consulted by resolveShippedModelId when `resolveDefaultModel(catalog, worker)`
   * returns nothing (catalog absent/null/corrupt, or a worker with no catalog
   * entry). This is DEMOTED: the catalog owns the default chain and wins
   * whenever it has an entry.
   *
   * STALE CARDS PRESERVED AS HISTORICAL METADATA (operator directive — never
   * deleted, only gated by catalogStatus in mergeProfiles):
   *   - glm-4.7, glm-5-turbo: retired from the zclaude live lineup.
   *   - gpt-5.4: a codex-only card, retired now that codex's catalog live set
   *     is [gpt-5.6-terra]. (Codex workerDefault removed 2026-11-09 per operator
   *     rule: routing brain picks model+effort, no fixed CLI defaults).
   *   - workerDefaults.devin = 'swe-2' (devin's catalogue lineup is swe-* ids;
   *     the old floor named a model outside the lineup, fixed 2026-12-04; used
   *     only when the catalogue file is absent).
   */
  workerDefaults: {
    zclaude: 'glm-5.3',
    claude: 'sonnet',
    devin: 'swe-2',
    kgzclaude: 'glm-5.3-flash',
    kgqclaude: 'qwen3.8-27b',
  },
};
