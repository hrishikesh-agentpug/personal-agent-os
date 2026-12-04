/**
 * Operator model preferences (`~/.pa/model-prefs.json`) — the ONE reader
 * (settings-models wave, WP2, 2026-10-25).
 *
 * The Settings → Models page (voice-inbox `POST/PATCH /api/v1/settings/models`,
 * WP1) writes this file; dispatch reads it. Format:
 *
 *   { "cli":   { "<cli>":            true|false },
 *     "model": { "<cli>/<model>":    true|false } }
 *
 * Semantics, and every one of them is load-bearing:
 *   - Missing file, missing section, missing key, or `true` ⇒ ENABLED.
 *     Only a literal `false` disables anything, so a partially written or
 *     hand-edited file can never switch off a CLI the operator never touched.
 *   - Model keys use the RAW `--model` value, exactly as it appears in the
 *     worker's args (`kilo` keys as `kilo/kilo/kilo-auto/free`, not as
 *     `kilo/kilo-auto/free`). The key is built as `${cli}/${model}` and nothing
 *     else — any normalisation on one side only would silently un-disable a
 *     model, because WP1's writer uses the same raw spelling. See
 *     `plans/models-settings-briefs/wp1-backend-REPORT.md` § Prefs file.
 *   - Anything malformed (bad JSON, an array, a non-boolean value, a section
 *     that is not an object) degrades to "everything enabled" — dispatch must
 *     never fail or refuse to run because a preferences file is corrupt. A
 *     corrupt file is logged ONCE per distinct content, never per dispatch,
 *     so a broken file cannot become an error storm in the catchup loop.
 *
 * No cache: the file is small and read at most a few times per dispatch (once
 * for the candidate pool, once per spawn). Reading fresh means a toggle in the
 * settings page takes effect on the very next dispatch, with no invalidation
 * seam to get wrong. Callers that check many keys in one pass should load once
 * and pass the result down (see `filterEnabledWorkers`).
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import { paHome } from './paths.js';
import { logger } from './lib/log.js';
import { modelCatalogPath, readModelCatalogFile } from './lib/model-catalog.js';

/** File name inside `PA_HOME`; exported so tests and docs name it once. */
export const MODEL_PREFS_FILE = 'model-prefs.json';

export interface ModelPrefs {
  cli: Record<string, boolean>;
  model: Record<string, boolean>;
}

/** Absolute path of the preferences file for a given pa home. */
export function modelPrefsPath(home: string = paHome()): string {
  return join(home, MODEL_PREFS_FILE);
}

function emptyPrefs(): ModelPrefs {
  return { cli: {}, model: {} };
}

/**
 * Keep only `key -> boolean` entries with a non-empty key. Every other shape
 * (string `"false"`, numbers, nested objects, arrays) is dropped on the floor,
 * which is what makes a hand-edited file fail toward ENABLED.
 */
function toBoolMap(section: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (!section || typeof section !== 'object' || Array.isArray(section)) return out;
  for (const [key, value] of Object.entries(section as Record<string, unknown>)) {
    if (key.length > 0 && typeof value === 'boolean') out[key] = value;
  }
  return out;
}

/** Signature of the last malformed file we warned about — the storm guard. */
let lastMalformedSignature: string | null = null;

function warnMalformedOnce(path: string, signature: string, err: unknown): void {
  if (lastMalformedSignature === signature) return;
  lastMalformedSignature = signature;
  logger.warn('model-prefs', `ignoring malformed ${path} — every CLI and model stays enabled`, {
    error: err instanceof Error ? err.message : String(err),
  });
}

/**
 * Load the preferences file. NEVER throws: a missing, unreadable, or malformed
 * file returns empty prefs, which reads as "everything enabled" everywhere.
 */
export function loadModelPrefs(home?: string): ModelPrefs {
  const path = modelPrefsPath(home);
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    // ENOENT is the normal case (no preferences saved yet) — silent by design.
    return emptyPrefs();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    warnMalformedOnce(path, `parse:${path}:${raw.length}`, err);
    return emptyPrefs();
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    warnMalformedOnce(path, `shape:${path}:${raw.length}`, 'top level is not an object');
    return emptyPrefs();
  }

  return {
    cli: toBoolMap((parsed as Record<string, unknown>)['cli']),
    model: toBoolMap((parsed as Record<string, unknown>)['model']),
  };
}

/** True unless the operator switched this CLI off (`false` is the only off). */
export function isCliEnabled(cli: string, prefs: ModelPrefs = loadModelPrefs()): boolean {
  return prefs.cli[cli] !== false;
}

/**
 * True unless the operator switched this exact model off. `model` is the RAW
 * `--model` value (see the header); the key is `${cli}/${model}`, untouched.
 */
export function isModelEnabled(
  cli: string,
  model: string,
  prefs: ModelPrefs = loadModelPrefs(),
  aliasTargets?: Record<string, string[]>,
): boolean {
  if (prefs.model[`${cli}/${model}`] === false) return false;
  // Alias inheritance (2026-11-07): an alias (`fable`, `swe-2`) has no Model
  // Settings row, so the operator can never switch it off — it would stay
  // dispatchable after every concrete model it stands for was disabled (the
  // "free-only" devin setup still dispatched the paid `fable` alias). With the
  // catalog's alias -> targets map, an alias is off when ALL its targets are
  // explicitly off; one enabled target keeps it on. No map / unknown alias =>
  // unchanged (absent = enabled).
  const targets = aliasTargets?.[model];
  if (targets !== undefined && targets.length > 0) {
    return targets.some((t) => prefs.model[`${cli}/${t}`] !== false);
  }
  return true;
}

/** The catalog's alias -> targets map for one worker; undefined when absent. Fail-open. */
export function loadAliasTargets(cli: string, home?: string): Record<string, string[]> | undefined {
  try {
    return readModelCatalogFile(modelCatalogPath(home))?.workers?.[cli]?.aliasTargets;
  } catch {
    return undefined;
  }
}

/**
 * Drop the workers whose CLI is switched off, preserving pool order. The empty
 * case is deliberate: the caller gets the SAME array contents back, so a
 * dispatch on an untouched machine is byte-identical to before this module
 * existed.
 */
export function filterEnabledWorkers<T extends { name: string }>(workers: readonly T[], prefs?: ModelPrefs): T[] {
  const resolved = prefs ?? loadModelPrefs();
  return workers.filter((w) => isCliEnabled(w.name, resolved));
}
