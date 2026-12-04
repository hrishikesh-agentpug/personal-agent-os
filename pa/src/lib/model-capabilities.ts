/**
 * model-capabilities — the reader for `~/.pa/model-capabilities.json`, the
 * operator-authored runtime capabilities overlay (model-SOT §Q1, 2026-10-27).
 *
 * Capabilities are SPLIT from the roster: the catalog (`model-catalog.ts`)
 * owns "worker W serves model M" (live/deprecated), this file owns "model M's
 * strengths/latency/quotaBurn/cost/aliases/asOf/ranking" as a per-model REPLACE
 * overlay over the shipped seed `SHIPPED_PROFILES.models`
 * (model-router/profiles-shipped.ts). An entry present in the runtime file IS
 * that model's capability truth — the seed applies only to models the file
 * does not carry.
 *
 * The overlay is the PRIMARY authoring surface for this deployment: updating a
 * capability is a data edit (no code change, build, commit or deploy) because
 * `readModelCapabilitiesFile` does a fresh `readFileSync` per call — the same
 * pattern as `readModelCatalogFile`/`loadModelPrefs`. Since the operator
 * directive of 2026-11-28 (vi-1113539c5971) the daily `model-arrival-autopilot`
 * job is the ONE machine writer: it only ADDS baseline entries for live ids no
 * source knows, via read-merge-write. Existing entries are NEVER touched, so
 * operator-authored capabilities always win. `cli-model-catalog` still never
 * writes this file (it only flags uncapabilityed ids).
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import { paHome } from '../paths.js';
import type { ShippedModelProfile } from './model-router/profiles-shipped.js';
import type { ModelCatalogFile } from './model-catalog.js';

export interface ModelCapabilitiesFile {
  version: 1;
  models: Record<string, ShippedModelProfile>;
}

/** `~/.pa/model-capabilities.json` — the operator-authored capabilities overlay. */
export function modelCapabilitiesPath(home?: string): string {
  return join(home ?? paHome(), 'model-capabilities.json');
}

/**
 * Tolerant SYNC reader: missing / corrupt / wrong-version / wrong-shape ⇒ null,
 * never throws. Callers pass null through to fail-open to the shipped seed.
 * Fresh-read per call (loadModelPrefs / readModelCatalogFile precedent).
 */
export function readModelCapabilitiesFile(path?: string): ModelCapabilitiesFile | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path ?? modelCapabilitiesPath(), 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const file = parsed as Record<string, unknown>;
    if (file['version'] !== 1) return null;
    if (file['models'] === null || typeof file['models'] !== 'object' || Array.isArray(file['models'])) return null;
    return file as unknown as ModelCapabilitiesFile;
  } catch {
    return null;
  }
}

/**
 * Pure helper for the flagging mechanism (WP-4): return live model ids that have
 * NO capabilities entry in either the runtime overlay or the shipped seed. These
 * are the ids that degrade safely (no strengths) and need operator authoring.
 *
 * `seedModels` is `SHIPPED_PROFILES.models` passed by the caller (keeps this module
 * from importing the seed — clean dependency direction).
 */
export function uncapabilityedLiveIds(
  catalog: ModelCatalogFile | null | undefined,
  runtime: ModelCapabilitiesFile | null | undefined,
  seedModels: Record<string, unknown>,
): string[] {
  if (!catalog) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of Object.values(catalog.workers)) {
    for (const id of entry.live) {
      if (seen.has(id)) continue;
      seen.add(id);
      if (!runtime?.models[id] && !seedModels[id]) out.push(id);
    }
  }
  return out;
}
