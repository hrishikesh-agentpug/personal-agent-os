/**
 * model-catalog — the single-source-of-truth reader for `~/.pa/model-catalog.json`.
 *
 * Moved out of `cli-model-catalog.ts` (maintenance job) so every consumer — the
 * settings page (via voice-inbox), the profile router (`mergeProfiles` /
 * `shippedOnlyProfiles`), and the tunables default provider — shares ONE parser
 * and ONE zero-guess contract.
 *
 * Pure resolution only: this module reads ONE file (sync) and returns typed
 * data or null. It does NO IO beyond that read, NO spawning, NO clock access.
 *
 * Tolerant reader: missing / corrupt / wrong-version / wrong-shape ⇒ null,
 * never throws. The catalog is the SOT for "what models exist / are live / are
 * retired" per worker; absent or corrupt ⇒ fail-open to shipped profiles with
 * zero guesses (model-SOT §Q1, §Q2).
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import { paHome } from '../paths.js';

export type RosterStatus = 'live' | 'retired' | 'unknown';

export interface CatalogWorkerEntry {
  /** The CURRENT lineup, resolved from probe or static evidence. */
  live: string[];
  /** Where the lineup came from; static entries carry the doc + read date. */
  source: string;
  /** True only when a live list command succeeded this pass. */
  probed: boolean;
  /** Set when a probe failed and a stale cached lineup is shown instead. */
  note?: string;
  /**
   * The single default model for this worker (Q2). Absent ⇒ derived from
   * `live[0]` by `resolveDefaultModel`. Set only on static-class entries
   * (zclaude, claude, agy) that carry operator-verified evidence; probe
   * and declared-only workers leave it undefined.
   */
  default?: string;
  /**
   * Ids that stay in `live` (valid `--model` inputs, kept for routing) but
   * are NOT separate models on the settings page: context-window variants
   * like `glm-5.3[1m]`, shim aliases, family slugs.
   */
  aliases?: string[];
  /**
   * Alias -> the concrete ids it stands for (devin: family slug / alias word ->
   * that family's variants). An alias has no Model Settings row of its own, so
   * it inherits its targets' state: all targets switched off => the alias is
   * off too (`isModelEnabled`'s `aliasTargets` param). Absent => no inheritance.
   */
  aliasTargets?: Record<string, string[]>;
  /**
   * Optional per-id display facts for the settings page. The pricing/token
   * fields (RC1, 2026-11-11) come from `devin models list --format json`;
   * the z.ai credit fields come from the multiplier table on the
   * `https://docs.z.ai/devpack/overview.md` devpack overview page fetched by
   * the resolver's zclaude pass. All optional — an existing catalog file
   * without them parses unchanged, and absent rate fields are OMITTED (never
   * invented), not zero. CLI catalog metadata is read from four sources —
   * Claude Code's model catalog, the Codex models cache, `kilo models --verbose`,
   * and models.dev (operator directive vi-8c1531333eda) — and is likewise
   * omitted field-by-field when the source does not carry it.
   */
  details?: Record<string, {
    label?: string;
    family?: string;
    free?: boolean;
    inputPerM?: number;
    cachedInputPerM?: number;
    outputPerM?: number;
    costTier?: string;
    maxContextTokens?: number;
    maxOutputTokens?: number;
    /** Absolute z.ai plan multipliers (per 10k tokens) for this id. */
    credits?: { input: number; cachedInput: number; output: number };
    /** Off-peak discount factor parsed from the z.ai devpack note (e.g. 50% → 0.5). */
    offPeakFactor?: number;
    /** Peak window in UTC derived from the z.ai devpack note (UTC+8 → UTC). */
    peakWindowUtc?: string;
    /** Within-plan ratio vs the worker's default id (weighted input + 2×output). */
    relativeCost?: number;
    cacheWritePerM?: number;
    priceSource?: string;
    priceFetchedAt?: string;
    releaseDate?: string;
    status?: string;
    toolCall?: boolean;
    reasoning?: boolean;
    attachment?: boolean;
    effortLevels?: string[];
    defaultEffort?: string;
    thinking?: string;
    section?: 'main' | 'overflow';
    minCliVersion?: string;
    fastMode?: boolean;
    capabilities?: string[];
    usageNotice?: string;
    usageMultiplierAtLeast?: Record<string, number>;
    recommendedEffort?: string;
    priority?: number;
    inputModalities?: string[];
    priceTiers?: Array<{ aboveContextTokens: number; inputPerM: number; outputPerM: number; cachedInputPerM?: number; cacheWritePerM?: number }>;
  }>;
}

export interface ModelCatalogFile {
  version: 1;
  generatedAt: string;
  workers: Record<string, CatalogWorkerEntry>;
  /** Per worker: visible-but-not-live ids, with when/where they were last seen. */
  deprecated: Record<string, Record<string, { lastSeenAt: string; lastSource: 'declared' | 'observed' }>>;
}

/** `~/.pa/model-catalog.json` — the file consumers read. */
export function modelCatalogPath(home?: string): string {
  return join(home ?? paHome(), 'model-catalog.json');
}

/**
 * Tolerant SYNC reader: missing / corrupt / wrong-version / wrong-shape ⇒ null,
 * never throws. Callers pass null through to fail-open to shipped profiles.
 */
export function readModelCatalogFile(path?: string): ModelCatalogFile | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path ?? modelCatalogPath(), 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const file = parsed as Record<string, unknown>;
    if (file['version'] !== 1) return null;
    if (typeof file['generatedAt'] !== 'string') return null;
    if (file['workers'] === null || typeof file['workers'] !== 'object' || Array.isArray(file['workers'])) return null;
    return file as unknown as ModelCatalogFile;
  } catch {
    return null;
  }
}

/**
 * Per-worker roster status for ONE model id across a set of worker names.
 *
 * Per entry-worker: id in `live` ⇒ 'live'; id NOT in live (entry exists) ⇒ 'retired';
 * no entry for that worker ⇒ 'unknown'.
 *
 * Aggregate: any 'live' ⇒ 'live'; else any 'retired' ⇒ 'retired'; else 'unknown'.
 * `workers: []` ⇒ 'unknown'. A model can be live in one worker and retired in
 * another — this checks the union across all supplied workers.
 */
export function catalogStatus(catalog: ModelCatalogFile | null | undefined, modelId: string, workers: readonly string[]): RosterStatus {
  if (workers.length === 0) return 'unknown';
  let live = false;
  let retired = false;
  for (const worker of workers) {
    const entry = catalog?.workers[worker];
    if (!entry) continue; // unknown — does not contribute to live or retired
    if (entry.live.includes(modelId)) {
      live = true;
    } else {
      retired = true;
    }
  }
  if (live) return 'live';
  if (retired) return 'retired';
  return 'unknown';
}

/**
 * Resolve a worker's default model from the catalog ONLY (no fallback here —
 * callers apply the demoted built-in per-worker fail-open fallback themselves).
 * Order: entry.default ?? entry.live[0] ?? undefined. No catalog entry ⇒ undefined.
 */
export function resolveDefaultModel(catalog: ModelCatalogFile | null | undefined, worker: string): string | undefined {
  const entry = catalog?.workers[worker];
  if (!entry) return undefined;
  return entry.default ?? entry.live[0];
}

/**
 * Fresh read per call (loadModelPrefs precedent, model-prefs.ts:27-31).
 * Returns a worker → default-model map for every worker that has a catalog
 * entry with a resolvable default. Missing / corrupt file ⇒ {}. Never throws.
 */
export function readDefaultModels(home?: string): Record<string, string> {
  const file = readModelCatalogFile(modelCatalogPath(home));
  if (!file) return {};
  const out: Record<string, string> = {};
  for (const [worker, entry] of Object.entries(file.workers)) {
    const def = entry.default ?? entry.live[0];
    if (def) out[worker] = def;
  }
  return out;
}

/**
 * Derive the set of workers that have an OPINION about `modelId` — either it is in
 * their `live` array or in their `deprecated` set. This is the SINGLE source of
 * worker attribution for capability lookups (model-SOT §Q1): neither the shipped
 * seed nor the runtime capabilities file carries a `workers` field; the catalog is
 * the only place that says "worker W serves model M".
 *
 * Returns workers in catalog insertion order (Object.entries order). A worker
 * with no catalog entry does not contribute. `catalog` null/undefined ⇒ [].
 *
 * Used by mergeProfiles (profiles.ts), profileSummaryLines (profiles.ts), and
 * isRetiredModel (profile-research.ts) in place of the removed `shipped.workers`.
 */
export function workersForModel(
  catalog: ModelCatalogFile | null | undefined,
  modelId: string,
): string[] {
  if (!catalog) return [];
  const out: string[] = [];
  for (const [worker, entry] of Object.entries(catalog.workers)) {
    if (entry.live.includes(modelId) || catalog.deprecated[worker]?.[modelId]) {
      out.push(worker);
    }
  }
  return out;
}

/** How the last catalogue run resolved one worker's lineup. */
export type CatalogWorkerHealth = 'fresh' | 'stale' | 'unverified' | 'broken';

export interface CatalogContentHealth {
  /**
   * 'ok' when at least one worker was resolved from a live source in the last
   * run. 'unusable' when none was AND at least one worker is stale or broken,
   * or the catalogue lists no worker at all. A roster of declared-only
   * (unverified) workers is a legitimate setup, not a failure.
   */
  status: 'ok' | 'unusable';
  /** Resolved from a live source in the last run. */
  fresh: string[];
  /** Probe or source read failed: the previous catalogue's lineup is shown. */
  stale: string[];
  /** Declared config values only; never checked against the CLI. */
  unverified: string[];
  /** No non-empty `live` array (a wrong-shaped file). */
  broken: string[];
}

/** `CatalogWorkerEntry.source` prefix of a carried last-known lineup. */
export const STALE_LINEUP_SOURCE_PREFIX = 'stale cached lineup';
/** `CatalogWorkerEntry.source` of a declared-only lineup. */
export const UNVERIFIED_LINEUP_SOURCE = 'config values (unverified lineup)';

/**
 * PURE. Classify every worker entry of a catalogue by the evidence behind its
 * lineup, from the file's own fields (`source`, `live`) — nothing is read,
 * nothing is spawned, never throws. A null catalogue or one without an
 * object `workers` map classifies as 'unusable' with empty lists.
 */
export function catalogContentHealth(catalog: ModelCatalogFile | null | undefined): CatalogContentHealth {
  const health: CatalogContentHealth = { status: 'ok', fresh: [], stale: [], unverified: [], broken: [] };
  const workers: unknown = catalog && typeof catalog === 'object' && !Array.isArray(catalog)
    ? (catalog as { workers?: unknown }).workers
    : undefined;
  if (workers === null || typeof workers !== 'object' || Array.isArray(workers)) {
    return { ...health, status: 'unusable' };
  }
  for (const [name, raw] of Object.entries(workers as Record<string, unknown>)) {
    const entry = raw !== null && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : null;
    const live: unknown = entry?.['live'];
    if (!entry || !Array.isArray(live) || live.length === 0) {
      health.broken.push(name);
      continue;
    }
    const source = typeof entry['source'] === 'string' ? entry['source'] : '';
    if (source.startsWith(STALE_LINEUP_SOURCE_PREFIX)) health.stale.push(name);
    else if (source === UNVERIFIED_LINEUP_SOURCE) health.unverified.push(name);
    else health.fresh.push(name);
  }
  const total = health.fresh.length + health.stale.length + health.unverified.length + health.broken.length;
  if (health.fresh.length === 0 && (total === 0 || health.stale.length + health.broken.length > 0)) {
    health.status = 'unusable';
  }
  return health;
}
