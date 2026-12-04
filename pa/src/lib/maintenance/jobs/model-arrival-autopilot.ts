/**
 * model-arrival-autopilot — close the "new model discovered, then stalls" loop.
 *
 * Operator directive 2026-11-28 (vi-1113539c5971): "remove the gates. Nothing
 * should be manual. No need to do yes or no." A newly released model is found
 * by the daily catalog job but used to stall: no capability scores, toggles
 * left off, routing rows still pointing at retired models, and no alarm until
 * a human asked. This job is the deterministic closer: no LLM, no card, no
 * question, no operator input — four steps in a fixed order on every tick.
 *
 *   1. PROVISION CAPABILITIES — add a family-prior baseline for every live id
 *      with no overlay / shipped / researched entry. Existing entries are
 *      NEVER touched: the operator's overlay always wins.
 *   2. BORN-ENABLED TOGGLES — create model-prefs.json model["<worker>/<id>"]
 *      keys that do not exist yet, with `true`. An existing `false` is an
 *      operator decision and stays (control, not a gate).
 *   3. TABLE SELF-HEAL — a routing row naming a retired model is rewritten to
 *      its live next-generation level-matched successor (else the worker's
 *      catalog default). The rewrite renders its value through the existing
 *      comment-preserving splice path (yaml-splice) and lands as a narrow
 *      scalar replacement plus one provenance comment, so every other config
 *      byte — including comments inside the table — survives.
 *   4. REPORT — detail lists provisioned ids, created toggles, healed rows and
 *      unhealable rows. An unhealable row is the only alert line; there are no
 *      decision cards and no prompts of any kind (the directive forbids them).
 *
 * Time comes from `ctx.now` only (F23) — the baseline `asOf` and heal comment
 * date are the run's date. NOT registered here: registry.ts owns the entry.
 */

import { readFile } from 'fs/promises';
import { join } from 'path';
import { parseDocument, isMap, isSeq, isScalar } from 'yaml';
import { loadConfig } from '../../../config.js';
import { paHome, configPath } from '../../../paths.js';
import { writeFileAtomic } from '../../atomic-write.js';
import {
  readModelCatalogFile,
  resolveDefaultModel,
  type ModelCatalogFile,
} from '../../model-catalog.js';
import {
  modelCapabilitiesPath,
  readModelCapabilitiesFile,
  type ModelCapabilitiesFile,
} from '../../model-capabilities.js';
import { SHIPPED_PROFILES, type ShippedModelProfile } from '../../model-router/profiles-shipped.js';
import type { CostBasis } from '../../model-router/metadata.js';
import { readProfileStore, type ProfileStoreFile } from '../../model-router/profiles.js';
import {
  loadModelPrefs,
  modelPrefsPath,
  type ModelPrefs,
} from '../../../model-prefs.js';
import {
  firstCollateralOffset,
  spliceConfigText,
} from '../../model-router/policy/yaml-splice.js';
import type { PaConfig } from '../../../types.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';

const DAY_MS = 86_400_000;
const LEVELS: ReadonlySet<string> = new Set(['low', 'medium', 'high', 'xhigh']);

/**
 * Every seam the tests can inject; defaults are the live install's.
 *
 * Pairing rule (PA-6, incident 2026-11-28): the seams are paired by write
 * path, and a run that injects one side of a pair WITHOUT its writer fails
 * CLOSED — it returns `skipped: 'partial-deps'` and touches nothing — because
 * the omitted writer would otherwise default to the LIVE install's file and a
 * probe's fixture data would overwrite it. The pairs:
 * `readCatalogFn`/`readCapabilitiesFn` -> `writeCapabilitiesFn`,
 * `loadPrefsFn` -> `writePrefsFn`, `readConfigRawFn`/`loadConfigFn` ->
 * `writeConfigRawFn`. `readStoreFn` is read-only for this job and is never
 * paired.
 */
export interface ArrivalAutopilotDeps {
  loadConfigFn?: () => Promise<PaConfig>;
  readConfigRawFn?: () => Promise<string>;
  writeConfigRawFn?: (text: string) => Promise<void>;
  readCatalogFn?: () => ModelCatalogFile | null;
  readCapabilitiesFn?: (path?: string) => ModelCapabilitiesFile | null;
  writeCapabilitiesFn?: (file: ModelCapabilitiesFile, path?: string) => Promise<void>;
  readStoreFn?: () => Promise<ProfileStoreFile | undefined>;
  loadPrefsFn?: (home?: string) => ModelPrefs;
  writePrefsFn?: (prefs: ModelPrefs, path?: string) => Promise<void>;
}

interface SourceProfile {
  id: string;
  profile: ShippedModelProfile;
}

interface HealOutcome {
  ok: boolean;
  text?: string;
  reason?: string;
}

// ---------------------------------------------------------------------------
// Id shape helpers — family prefix, generation, level suffix
// ---------------------------------------------------------------------------

/** `-low` / `-medium` / `-high` / `-xhigh`, matched exactly (no guessing). */
function levelOf(id: string): string | undefined {
  const parts = id.split('-');
  const last = parts[parts.length - 1];
  return LEVELS.has(last) ? last : undefined;
}

/** First numeric segment: `gemini-3.8-flash-low` -> 3.8, `swe-2-max` -> 2. */
function generationOf(id: string): number | undefined {
  const match = id.match(/(?:^|-)(\d+(?:\.\d+)?)(?:$|-)/);
  return match ? Number(match[1]) : undefined;
}

/** Leading segments before the first numeric generation, dotted: `gemini`, `claude.sonnet`. */
function familyPrefixOf(id: string): string {
  const parts = id.split('-').map((p) => p.replace(/\[[^\]]*\]$/, ''));
  const at = parts.findIndex((p) => /^\d+(?:\.\d+)?$/.test(p));
  return (at <= 0 ? parts[0] : parts.slice(0, at).join('.')).replace(/^\[|\]$/g, '');
}

/** Length of the shared leading dotted-prefix segments (0 = unrelated families). */
function commonPrefixLen(a: string, b: string): number {
  const left = a.split('.');
  const right = b.split('.');
  let n = 0;
  while (n < left.length && n < right.length && left[n] === right[n]) n += 1;
  return n;
}

function rangeOf(node: unknown): [number, number] | null {
  const r = (node as { range?: unknown } | null | undefined)?.range;
  if (Array.isArray(r) && typeof r[0] === 'number' && typeof r[1] === 'number') return [r[0], r[1]];
  return null;
}

function tableItem(doc: ReturnType<typeof parseDocument>, index: number): unknown | null {
  const root = doc.contents;
  if (!isMap(root)) return null;
  const router = root.items.find((p) => isScalar(p.key) && String(p.key.value) === 'model_router')?.value;
  if (!isMap(router)) return null;
  const table = router.items.find((p) => isScalar(p.key) && String(p.key.value) === 'table')?.value;
  if (!isSeq(table)) return null;
  const item = table.items[index];
  return isMap(item) ? item : null;
}

function modelRange(item: unknown): [number, number] | null {
  if (!isMap(item)) return null;
  const pair = item.items.find((p) => isScalar(p.key) && String(p.key.value) === 'model');
  return pair ? rangeOf(pair.value) : null;
}

function healComment(date: string): string {
  return `# auto-healed ${date} by model-arrival-autopilot (directive 2026-11-28, vi-1113539c5971)`;
}

// ---------------------------------------------------------------------------
// Step 1 — capability provisioning
// ---------------------------------------------------------------------------

/** Plain-object guard for untrusted overlay/catalog data (no arrays, no null). */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Finite-number guard shared by cost validation and copying. */
function finiteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/** Structural check before an untrusted CostBasis is cloned into an overlay. */
function validCost(c: unknown): c is CostBasis {
  if (!isPlainObject(c)) return false;
  if (c.kind === 'per-token') return finiteNumber(c.inputPerM) && finiteNumber(c.outputPerM);
  if (c.kind === 'flat') return c.basis === 'subscription' || c.basis === 'quota';
  return false;
}

/** Seed + overlay + each profile's aliases, first id wins (never invent values). */
function collectSources(runtime: ModelCapabilitiesFile | null): SourceProfile[] {
  const out: SourceProfile[] = [];
  const seen = new Set<string>();
  const push = (id: string, profile: ShippedModelProfile): void => {
    if (typeof id !== 'string' || !id || seen.has(id)) return;
    seen.add(id);
    out.push({ id, profile });
  };
  for (const [id, profile] of Object.entries(SHIPPED_PROFILES.models)) push(id, profile);
  if (runtime) {
    for (const [id, profile] of Object.entries(runtime.models)) {
      if (!isPlainObject(profile)) continue; // a partial overlay must not abort the run
      push(id, profile as unknown as ShippedModelProfile);
    }
  }
  // Alias cards (e.g. gemini-4-argon's -low/-medium/-high variants) are
  // capability evidence too — but only when no real entry owns that id.
  for (const { profile } of [...out]) {
    for (const alias of Array.isArray(profile.aliases) ? profile.aliases : []) push(alias, profile);
  }
  return out;
}

/**
 * Family prior: exact level suffix, longest leading dotted-prefix family, then
 * the closest PREVIOUS generation (a family generation step, never a same-gen
 * guess). gemini-4-hydrogen-low therefore inherits gemini-3.8-flash-low, not
 * gemini-3.8-flash-medium (wrong level) and not gemini-4-argon-low (same gen).
 */
export function pickFamilyPrior(id: string, sources: readonly SourceProfile[]): ShippedModelProfile | undefined {
  const level = levelOf(id);
  const prefix = familyPrefixOf(id);
  const gen = generationOf(id);
  let best: { profile: ShippedModelProfile; prefixLen: number; prior: number; dist: number; srcGen: number } | undefined;
  for (const source of sources) {
    const srcLevel = levelOf(source.id);
    if (level === undefined ? srcLevel !== undefined : srcLevel !== level) continue;
    const prefixLen = commonPrefixLen(prefix, familyPrefixOf(source.id));
    if (prefixLen === 0) continue;
    const maybeGen = generationOf(source.id);
    const srcGen = maybeGen ?? -1;
    const prior = gen !== undefined && maybeGen !== undefined && maybeGen < gen ? 0 : 1;
    const dist = gen !== undefined && maybeGen !== undefined ? Math.abs(gen - maybeGen) : Number.MAX_SAFE_INTEGER;
    if (
      best === undefined ||
      prefixLen > best.prefixLen ||
      (prefixLen === best.prefixLen &&
        (prior < best.prior ||
          (prior === best.prior && (dist < best.dist || (dist === best.dist && srcGen > best.srcGen)))))
    ) {
      best = { profile: source.profile, prefixLen, prior, dist, srcGen };
    }
  }
  return best?.profile;
}

/**
 * Cost facts for a live id from ANY worker entry that serves it. Try the id
 * as-is first, then the id with a trailing `[1m]` stripped (z.ai context
 * variants are often catalogued under the base id). Per-token rates win over
 * credits; a partial/incomplete pricing set is ignored so today's cost stays
 * untouched. Dollars and plan credits are never mixed into one basis.
 */
function catalogCostFor(
  id: string,
  workers: readonly string[],
  catalog: ModelCatalogFile | null,
): CostBasis | undefined {
  if (!catalog) return undefined;
  const ids = [id];
  const stripped = id.replace(/\[1m\]$/, '');
  if (stripped !== id) ids.push(stripped);
  const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  for (const candidate of ids) {
    for (const worker of workers) {
      const d = catalog.workers[worker]?.details?.[candidate];
      if (!d) continue;
      if (finite(d.inputPerM) && finite(d.outputPerM)) {
        return {
          kind: 'per-token',
          inputPerM: d.inputPerM,
          outputPerM: d.outputPerM,
          ...(finite(d.cachedInputPerM) ? { cachedInputPerM: d.cachedInputPerM } : {}),
        };
      }
      const credits = d.credits;
      if (credits && finite(credits.input) && finite(credits.cachedInput) && finite(credits.output)) {
        return {
          kind: 'flat',
          basis: 'quota',
          credits: { input: credits.input, cachedInput: credits.cachedInput, output: credits.output },
          ...(finite(d.relativeCost) ? { relativeCost: d.relativeCost } : {}),
        };
      }
    }
  }
  return undefined;
}

function baselineProfile(
  id: string,
  sources: readonly SourceProfile[],
  workers: readonly string[],
  catalog: ModelCatalogFile | null,
  date: string,
): ShippedModelProfile {
  const kin = pickFamilyPrior(id, sources);
  let profile: ShippedModelProfile;
  if (kin) {
    profile = kin;
  } else {
    // No kin -> the worker's shipped default profile (catalog first, demoted
    // shipped workerDefault only when the catalog has no opinion).
    let found: ShippedModelProfile | undefined;
    for (const worker of workers) {
      const def = resolveDefaultModel(catalog, worker) ?? SHIPPED_PROFILES.workerDefaults[worker];
      const source = def ? sources.find((s) => s.id === def) : undefined;
      if (source) {
        found = source.profile;
        break;
      }
    }
    profile = found ?? {
      aliases: [],
      strengths: { speed: 0.5, tool_use: 0.4 },
      latency: 'medium',
      quotaBurn: 'light',
      cost: { kind: 'flat', basis: 'quota' },
      asOf: date,
    };
  }
  // All other fields keep today's derivation; only cost is overlaid, and
  // capabilitiesOf deep-copies it so the catalog facts survive that copy.
  return capabilitiesOf(profile, date, catalogCostFor(id, workers, catalog));
}

/** Deep copy of a validated CostBasis — the nested `credits` is never shared,
 *  and malformed optional fields are dropped rather than copied into an entry. */
function cloneCost(cost: CostBasis): CostBasis {
  if (cost.kind === 'per-token') {
    return {
      kind: 'per-token',
      inputPerM: cost.inputPerM,
      outputPerM: cost.outputPerM,
      ...(finiteNumber(cost.cachedInputPerM) ? { cachedInputPerM: cost.cachedInputPerM } : {}),
    };
  }
  const credits = cost.credits;
  return {
    kind: 'flat',
    basis: cost.basis,
    ...(isPlainObject(credits) &&
      finiteNumber(credits.input) &&
      finiteNumber(credits.cachedInput) &&
      finiteNumber(credits.output)
      ? { credits: { input: credits.input, cachedInput: credits.cachedInput, output: credits.output } }
      : {}),
    ...(finiteNumber(cost.relativeCost) ? { relativeCost: cost.relativeCost } : {}),
  };
}

/** Copy capability facts only — never ranking or another model's aliases.
 *  An optional cost overlay (from the catalog) wins over the source profile's
 *  cost and is deep-copied before it lands in the provisioned entry. A missing
 *  or malformed cost falls back to the conservative flat/quota basis; it never
 *  throws out of the run (verification 2026-11-28, vi-8c1531333eda). */
function capabilitiesOf(
  profile: ShippedModelProfile,
  date: string,
  costOverlay?: CostBasis,
): ShippedModelProfile {
  const base: unknown = costOverlay !== undefined ? costOverlay : profile.cost;
  const cost: CostBasis = validCost(base)
    ? cloneCost(base)
    : { kind: 'flat', basis: 'quota' };
  return {
    aliases: [],
    strengths: { ...profile.strengths },
    latency: profile.latency,
    quotaBurn: profile.quotaBurn,
    cost,
    asOf: date,
  };
}

/** Every live id with the workers that serve it, in catalog insertion order. */
function liveModels(catalog: ModelCatalogFile | null): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (!catalog) return out;
  for (const [worker, entry] of Object.entries(catalog.workers)) {
    for (const id of entry.live ?? []) {
      const existing = out.get(id);
      if (existing) {
        if (!existing.includes(worker)) existing.push(worker);
      } else {
        out.set(id, [worker]);
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Step 3 — table self-heal
// ---------------------------------------------------------------------------

/**
 * Live ids with a HIGHER generation than `retired` that share its leading
 * family AND its exact level (a level-less retired id needs a level-less
 * candidate). Sorted by generation then id. A guess between product lines is
 * worse than a reported row, so callers treat >1 as ambiguous, not a pick
 * (verification 2026-11-28, vi-8c1531333eda).
 */
export function successorCandidates(
  retired: string,
  liveSet: ReadonlySet<string>,
): string[] {
  const gen = generationOf(retired);
  if (gen === undefined) return [];
  const level = levelOf(retired);
  const prefix = familyPrefixOf(retired);
  const out: string[] = [];
  for (const id of liveSet) {
    if (id === retired) continue;
    const nextGen = generationOf(id);
    if (nextGen === undefined || nextGen <= gen) continue;
    if (levelOf(id) !== level) continue;
    if (commonPrefixLen(prefix, familyPrefixOf(id)) === 0) continue;
    out.push(id);
  }
  out.sort((a, b) => (generationOf(a) ?? 0) - (generationOf(b) ?? 0) || a.localeCompare(b));
  return out;
}

/** Exactly one level-matched live successor wins; several are ambiguous (no
 *  pick), none falls back to the worker's EXPLICIT catalog default; a worker
 *  without one leaves the row to be reported. */
export function findSuccessor(
  retired: string,
  worker: string,
  catalog: ModelCatalogFile | null,
  liveSet: ReadonlySet<string>,
): string | undefined {
  const candidates = successorCandidates(retired, liveSet);
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1) return undefined;
  const explicit = catalog?.workers?.[worker]?.default;
  return typeof explicit === 'string' && explicit !== retired && liveSet.has(explicit)
    ? explicit
    : undefined;
}

/**
 * One row's model value, rewritten through the existing splice path. The
 * whole-table splice supplies the rendered successor scalar; the bytes landed
 * are only that scalar plus one comment line, located by read-only YAML node
 * ranges. firstCollateralOffset proves everything else stayed byte-identical.
 */
function healRow(
  raw: string,
  cfg: PaConfig,
  index: number,
  successor: string,
  date: string,
): HealOutcome {
  const rows = cfg.model_router?.table ?? [];
  const healedRows = rows.map((row, i) => (i === index ? { ...row, model: successor } : row));
  let spliced: { text: string };
  try {
    spliced = spliceConfigText(raw, [{ op: 'set', path: 'model_router.table', value: healedRows }]);
  } catch (err) {
    return { ok: false, reason: `splice: ${err instanceof Error ? err.message : String(err)}` };
  }
  const renderedDoc = parseDocument(spliced.text);
  const renderedRange = modelRange(tableItem(renderedDoc, index));
  if (!renderedRange) return { ok: false, reason: 'successor not locatable in spliced text' };
  const token = spliced.text.slice(renderedRange[0], renderedRange[1]);

  const doc = parseDocument(raw);
  if (doc.errors.length > 0) return { ok: false, reason: 'config does not parse' };
  const item = tableItem(doc, index);
  const targetRange = modelRange(item);
  const itemRange = rangeOf(item);
  if (!targetRange || !itemRange) return { ok: false, reason: 'row not locatable in config' };

  const lineStart = raw.lastIndexOf('\n', itemRange[0] - 1) + 1;
  const indent = /^[ \t]*/.exec(raw.slice(lineStart, itemRange[0]))?.[0] ?? '';
  // Match the row's own EOL so a CRLF config never gets an LF-only comment.
  const nextLf = raw.indexOf('\n', lineStart);
  const rowLine = nextLf === -1 ? '' : raw.slice(lineStart, nextLf + 1);
  const eol = rowLine.endsWith('\r\n') ? '\r\n' : '\n';
  const comment = `${indent}${healComment(date)}${eol}`;
  const innerStart = targetRange[0] - lineStart;
  const innerEnd = targetRange[1] - lineStart;
  const rowText = raw.slice(lineStart);
  const rewrittenRow = `${rowText.slice(0, innerStart)}${token}${rowText.slice(innerEnd)}`;
  const text = `${raw.slice(0, lineStart)}${comment}${rewrittenRow}`;

  const ranges: Array<[number, number]> = [
    [lineStart, lineStart + comment.length],
    [lineStart + comment.length + innerStart, lineStart + comment.length + innerStart + token.length],
  ];
  if (firstCollateralOffset(raw, { text, ranges }) !== null) {
    return { ok: false, reason: 'collateral' };
  }
  return { ok: true, text };
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

export async function runArrivalAutopilot(
  ctx: MaintenanceJobContext,
  deps: ArrivalAutopilotDeps = {},
): Promise<MaintenanceJobResult> {
  const date = new Date(ctx.now).toISOString().slice(0, 10);
  const readRaw =
    deps.readConfigRawFn ?? (() => readFile(configPath(), 'utf8'));
  let raw: string;
  let cfg: PaConfig;
  try {
    raw = await readRaw();
    cfg = await (deps.loadConfigFn ?? loadConfig)();
  } catch {
    return { touched: 0, detail: { skipped: 'config-unreadable' } };
  }

  // Fail closed on a partial deps object (PA-6, incident 2026-11-28 14:55:43Z):
  // a probe injecting read seams while the default LIVE writers stayed
  // in place replaced the real capability overlay. Evaluated BEFORE any read
  // or write of the catalog, capabilities, store or prefs — zero writes, zero
  // reads when it fires. `readStoreFn` is read-only here and is not paired.
  const partialDeps: string[] = [];
  const capReads = [
    deps.readCatalogFn ? 'readCatalogFn' : '',
    deps.readCapabilitiesFn ? 'readCapabilitiesFn' : '',
  ].filter(Boolean);
  if (capReads.length > 0 && !deps.writeCapabilitiesFn) {
    partialDeps.push(`${capReads.join(', ')} without writeCapabilitiesFn`);
  }
  if (deps.loadPrefsFn && !deps.writePrefsFn) {
    partialDeps.push('loadPrefsFn without writePrefsFn');
  }
  const cfgReads = [
    deps.readConfigRawFn ? 'readConfigRawFn' : '',
    deps.loadConfigFn ? 'loadConfigFn' : '',
  ].filter(Boolean);
  if (cfgReads.length > 0 && !deps.writeConfigRawFn) {
    partialDeps.push(`${cfgReads.join(', ')} without writeConfigRawFn`);
  }
  if (partialDeps.length > 0) {
    return {
      touched: 0,
      detail: {
        skipped: 'partial-deps',
        partialDeps,
        alert: `partial deps: ${partialDeps.join('; ')}`,
      },
    };
  }

  const catalog = (deps.readCatalogFn ?? readModelCatalogFile)();
  const runtime = (deps.readCapabilitiesFn ?? readModelCapabilitiesFile)();
  const store = await (deps.readStoreFn ?? readProfileStore)().catch(() => undefined);
  const live = liveModels(catalog);

  // Reported step failures (PA-6 non-blocking finding): every write step
  // reports through here instead of throwing out of `run`.
  const stepErrors: string[] = [];

  // --- 1. capabilities: additive overlay, operator entries never touched ---
  const sources = collectSources(runtime);
  const researched = store?.researched?.models ?? {};
  const overlay: ModelCapabilitiesFile = runtime
    ? { version: 1, models: { ...runtime.models } }
    : { version: 1, models: {} };
  const provisioned: string[] = [];
  const errors: string[] = [];
  for (const [id, workers] of live) {
    if (overlay.models[id] || SHIPPED_PROFILES.models[id] || researched[id]) continue;
    try {
      overlay.models[id] = baselineProfile(id, sources, workers, catalog, date);
      provisioned.push(id);
    } catch (err) {
      // One unbuildable id must never abort the other ids or the two next steps.
      errors.push(`${id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (provisioned.length > 0) {
    try {
      await (deps.writeCapabilitiesFn ??
        ((file: ModelCapabilitiesFile) => writeFileAtomic(modelCapabilitiesPath(), `${JSON.stringify(file, null, 2)}\n`)))(overlay);
    } catch (err) {
      // Reported like the other write steps, never thrown (PA-6 non-blocking
      // finding): those ids were NOT persisted, so the detail must not claim
      // they were provisioned.
      stepErrors.push(
        `capabilities: ${err instanceof Error ? err.message : String(err)}; not persisted: ${provisioned.join(', ')}`,
      );
      provisioned.length = 0;
    }
  }

  // --- 2. toggles: create missing keys as true; an explicit false is control ---
  const createdToggles: string[] = [];
  try {
    const prefs = (deps.loadPrefsFn ?? loadModelPrefs)();
    const nextPrefs: ModelPrefs = { cli: { ...prefs.cli }, model: { ...prefs.model } };
    for (const [id, workers] of live) {
      for (const worker of workers) {
        const key = `${worker}/${id}`;
        if (Object.prototype.hasOwnProperty.call(nextPrefs.model, key)) continue;
        nextPrefs.model[key] = true;
        createdToggles.push(key);
      }
    }
    if (createdToggles.length > 0) {
      await (deps.writePrefsFn ??
        ((p: ModelPrefs, path?: string) =>
          writeFileAtomic(path ?? modelPrefsPath(), `${JSON.stringify({ cli: p.cli, model: p.model }, null, 2)}\n`)))(nextPrefs);
    }
  } catch (err) {
    stepErrors.push(`toggles: ${err instanceof Error ? err.message : String(err)}`);
  }

  // --- 3. table self-heal: repaired on EVERY tick, so an old-copy restore is
  //        fixed within a day without a human.
  const healed: string[] = [];
  const unhealable: string[] = [];
  let configText = raw;
  try {
    const rows = cfg.model_router?.table ?? [];
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (typeof row.model !== 'string') continue; // no explicit model — nothing to heal
      const worker = row.worker;
      const liveSet = new Set(catalog?.workers[worker]?.live ?? []);
      const deprecated = catalog?.deprecated?.[worker]?.[row.model] !== undefined;
      if (liveSet.has(row.model) && !deprecated) continue;
      // A tie between next-generation product lines is NEVER guessed: report
      // the row and leave its bytes alone (verification 2026-11-28).
      const candidates = successorCandidates(row.model, liveSet);
      if (candidates.length >= 2) {
        unhealable.push(`${worker}/${row.model} (ambiguous successor: ${candidates.join(' | ')})`);
        continue;
      }
      const successor = findSuccessor(row.model, worker, catalog, liveSet);
      if (!successor) {
        unhealable.push(`${worker}/${row.model}`);
        continue;
      }
      const result = healRow(configText, cfg, i, successor, date);
      if (!result.ok || result.text === undefined) {
        unhealable.push(`${worker}/${row.model} (${result.reason ?? 'unknown'})`);
        continue;
      }
      configText = result.text;
      healed.push(`${worker}/${row.model} -> ${successor}`);
    }
    if (healed.length > 0) {
      await (deps.writeConfigRawFn ?? ((text: string) => writeFileAtomic(configPath(), text)))(configText);
    }
  } catch (err) {
    stepErrors.push(`heal: ${err instanceof Error ? err.message : String(err)}`);
  }

  const detail: Record<string, unknown> = {
    provisioned,
    createdToggles,
    healed,
    unhealable,
  };
  if (errors.length > 0) detail.errors = errors;
  if (stepErrors.length > 0) detail.stepErrors = stepErrors;
  // The ONLY alert line: no card, no question, no prompt (directive 2026-11-28).
  const alertParts: string[] = [];
  if (unhealable.length > 0) alertParts.push(`unhealable routing row(s): ${unhealable.join(', ')}`);
  if (errors.length > 0) alertParts.push(`errors: ${errors.join(', ')}`);
  if (stepErrors.length > 0) alertParts.push(`step errors: ${stepErrors.join(', ')}`);
  if (alertParts.length > 0) detail.alert = alertParts.join('; ');
  return { touched: provisioned.length + createdToggles.length + healed.length, detail };
}

export const modelArrivalAutopilotJob: MaintenanceJob = {
  name: 'model-arrival-autopilot',
  host: 'pa',
  everyMs: DAY_MS,
  description:
    'Daily, deterministic and LLM-free: provision baseline capabilities for newly live models, born-enable their preference toggles, and self-heal routing-table rows that still name retired models back onto a live successor (comment-preserving splice + provenance comment). No cards, no questions — operator directive 2026-11-28.',
  destructive: false,
  shedWhenDegraded: true,
  targets: [], // writes only its own durable stores — own-state, not retention
  runWhen: 'idle',
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    return runArrivalAutopilot(ctx);
  },
};
