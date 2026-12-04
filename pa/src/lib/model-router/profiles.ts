// Profile store (PT8, routing-policy-as-prose SPEC §2.9, WP-RP3). The on-disk
// store carries the researched + measured layers; the shipped layer lives in
// profiles-shipped.ts. mergeProfiles folds the three layers into one lookup.
// Every read is fault-tolerant: a missing/corrupt store never throws, it
// degrades to shipped-only. Profiles never feed the TypeSafe ask.

import { readFile } from 'fs/promises';
import { join } from 'path';
import { paHome } from '../../paths.js';
import { writeFileAtomic } from '../atomic-write.js';
import { SHIPPED_PROFILES, type ShippedModelProfile, type StrengthKey } from './profiles-shipped.js';
import type { CostBasis } from './metadata.js';
import { catalogStatus, readModelCatalogFile, resolveDefaultModel, workersForModel } from '../model-catalog.js';
import type { ModelCatalogFile } from '../model-catalog.js';
import { readModelCapabilitiesFile, type ModelCapabilitiesFile } from '../model-capabilities.js';

export type { StrengthKey };

export const STRENGTH_KEYS: StrengthKey[] = ['coding', 'agentic', 'reasoning', 'writing', 'research', 'tool_use', 'speed'];

export interface MeasuredStats {
  n: number;
  successRate: number;
  earlyQuitRate: number;
  p50Ms: number;
  p90Ms: number;
  tokensPerTurn: number | null;
}

export interface ProfileStoreFile {
  schemaVersion: 1;
  researched: {
    models: Record<string, {
      aliases?: string[];
      workers?: string[];
      strengths?: Partial<Record<StrengthKey, { value: number; asOf: string; sources: string[] }>>;
      context_window?: { value: number; asOf: string; sources: string[] };
    }>;
    clis: Record<string, { capabilities: Record<string, { value: boolean | string; asOf: string; sources: string[] }> }>;
  };
  measured: {
    asOf: string;
    window_days: number;
    byWorker: Record<string, MeasuredStats>;
    byWorkerModel: Record<string, MeasuredStats>; // `<worker>|<model>`
  };
}

export interface ProfileLookup {
  strengths: Partial<Record<StrengthKey, number>>;
  /** The resolved model's shipped/overlay cost basis, surfaced for the scoring cost tiebreak (operator decision 2026-11-11); absent when the model is unresolved. */
  cost?: CostBasis;
  measured?: MeasuredStats;
}

export interface MergedProfiles {
  lookup(worker: string, model?: string): ProfileLookup;
}

const DEFAULT_MAX_AGE_DAYS = 45;
const DEFAULT_MIN_SAMPLES = 20;

export function profileStorePath(): string {
  return join(paHome(), 'model-profiles.json');
}

/** Missing, corrupt or wrong-schemaVersion stores read as undefined. Never throws. */
export async function readProfileStore(path?: string): Promise<ProfileStoreFile | undefined> {
  try {
    const raw = await readFile(path ?? profileStorePath(), 'utf8');
    const parsed = JSON.parse(raw) as ProfileStoreFile;
    if (!parsed || typeof parsed !== 'object' || (parsed as { schemaVersion?: unknown }).schemaVersion !== 1) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

/** writeFileAtomic, 2-space JSON. */
export async function writeProfileStore(store: ProfileStoreFile, path?: string): Promise<void> {
  await writeFileAtomic(path ?? profileStorePath(), JSON.stringify(store, null, 2));
}

/** Model-id resolution: the given model, else the catalog's default for the
 *  worker, else the worker's shipped default (workerDefaults — see
 *  profiles-shipped.ts); a stream model name matches a profile whose aliases
 *  contain it. The catalog default only applies when present (Q2).
 *
 *  Alias resolution shares resolveModelCapabilities' precedence (WP-17,
 *  2026-10-28): the runtime overlay `~/.pa/model-capabilities.json` is
 *  consulted FIRST (ids and aliases, per-model REPLACE — an overlay entry IS
 *  that model's capability truth), the shipped seed is the fallback. With no
 *  overlay file the resolution is byte-identical to the pre-overlay form.
 *  `runtime` threading follows the module seam: undefined ⇒ ONE fresh read of
 *  the runtime file (readModelCapabilitiesFile's contract); null ⇒ an explicit
 *  "no overlay" (no read); a file object ⇒ use it, never re-read. */
export function resolveShippedModelId(worker: string, model?: string, catalog?: ModelCatalogFile | null, runtime?: ModelCapabilitiesFile | null): string | undefined {
  const candidate = model ?? resolveDefaultModel(catalog, worker) ?? SHIPPED_PROFILES.workerDefaults[worker];
  if (!candidate) return undefined;
  const overlay = runtime === undefined ? readModelCapabilitiesFile() : runtime;
  if (overlay?.models) {
    if (overlay.models[candidate]) return candidate;
    for (const [id, p] of Object.entries(overlay.models)) {
      if (p?.aliases?.includes(candidate)) return id;
    }
  }
  if (SHIPPED_PROFILES.models[candidate]) return candidate;
  for (const [id, p] of Object.entries(SHIPPED_PROFILES.models)) {
    if (p.aliases.includes(candidate)) return id;
  }
  return candidate;
}

/** Resolve a model's capabilities: runtime overlay (per-model REPLACE) →
 *  shipped seed → undefined. Fresh-reads the runtime file per call. */
function resolveModelCapabilities(
  modelId: string,
  runtime: ModelCapabilitiesFile | null,
): ShippedModelProfile | undefined {
  return runtime?.models[modelId] ?? SHIPPED_PROFILES.models[modelId];
}

/**
 * Fold shipped + researched + measured into one lookup (SPEC §2.9). Per
 * strength field: a researched value within max_age_days is used as-is; an
 * older one decays toward the shipped value (0.5 when shipped is absent) and
 * clamps at it; with no researched value the shipped value applies; with
 * neither the key is absent. Measured stats prefer the per-worker-model row,
 * fall back to the per-worker row, and only when the sample count reaches
 * min_samples.
 */
export function mergeProfiles(store: ProfileStoreFile | undefined, nowMs: number, cfg: { max_age_days?: number; min_samples?: number; catalog?: ModelCatalogFile | null; runtime?: ModelCapabilitiesFile | null } = {}): MergedProfiles {
  const maxAge = cfg.max_age_days ?? DEFAULT_MAX_AGE_DAYS;
  const minSamples = cfg.min_samples ?? DEFAULT_MIN_SAMPLES;
  const catalog = cfg?.catalog;
  const runtime = cfg?.runtime ?? readModelCapabilitiesFile();
  return {
    lookup(worker: string, model?: string): ProfileLookup {
      const id = resolveShippedModelId(worker, model, catalog, runtime);
      const shipped = id ? resolveModelCapabilities(id, runtime) : undefined;
      const research = id ? store?.researched?.models?.[id] : undefined;
      const status = catalog ? catalogStatus(catalog, id ?? '', workersForModel(catalog, id ?? '')) : 'unknown';
      const strengths: Partial<Record<StrengthKey, number>> = {};
      for (const key of STRENGTH_KEYS) {
        const r = research?.strengths?.[key];
        const s = shipped?.strengths?.[key];
        if (status === 'retired') continue;
        if (r && typeof r.value === 'number' && Number.isFinite(r.value)) {
          const ageDays = (nowMs - Date.parse(r.asOf)) / 86_400_000;
          if (ageDays > maxAge) {
            const base = typeof s === 'number' ? s : 0.5;
            const factor = Math.max(0, 1 - (ageDays - maxAge) / maxAge);
            strengths[key] = base + (r.value - base) * factor;
          } else {
            strengths[key] = r.value;
          }
        } else if (typeof s === 'number') {
          strengths[key] = s;
        }
      }
      let measured: MeasuredStats | undefined;
      if (store?.measured) {
        const byModel = id ? store.measured.byWorkerModel?.[`${worker}|${id}`] : undefined;
        if (byModel && byModel.n >= minSamples) measured = byModel;
        else {
          const byWorker = store.measured.byWorker?.[worker];
          if (byWorker && byWorker.n >= minSamples) measured = byWorker;
        }
      }
      return { strengths, ...(shipped?.cost ? { cost: shipped.cost } : {}), ...(measured ? { measured } : {}) };
    },
  };
}

/** Shipped-only view — the same lookup with no store folded in, seeded by the
 *  live model-catalog.json (absent/corrupt ⇒ null ⇒ byte-identical to today). */
export function shippedOnlyProfiles(): MergedProfiles {
  return mergeProfiles(undefined, Date.now(), { catalog: readModelCatalogFile() });
}

/** One human-readable line per model: `<model> (<workers or '-'>): <key>=<value 2dp> …`
 *  with the keys in STRENGTH_KEYS order and absent keys omitted. */
export function profileSummaryLines(merged: MergedProfiles, models: string[], catalog?: ModelCatalogFile | null): string[] {
  return models.map((model) => {
    const workers = workersForModel(catalog, model);
    const wcol = workers.length > 0 ? workers.join(', ') : '-';
    const { strengths } = merged.lookup(model, model);
    const parts = STRENGTH_KEYS
      .filter((k) => typeof strengths[k] === 'number')
      .map((k) => `${k}=${(strengths[k] as number).toFixed(2)}`);
    return `${model} (${wcol}): ${parts.join(' ')}`;
  });
}
