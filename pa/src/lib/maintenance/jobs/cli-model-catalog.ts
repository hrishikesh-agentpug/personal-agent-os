/**
 * cli-model-catalog — the current per-CLI model lineup + deprecation metadata.
 *
 * The Models settings page merges every model ever DECLARED in config or
 * OBSERVED in run logs, so retired models (zclaude's glm-4.7, glm-5-turbo)
 * render as selectable rows indistinguishable from the current lineup. This
 * job resolves each configured worker's CURRENT lineup from its evidence class
 * and writes `~/.pa/model-catalog.json` for the settings page to merge as its
 * fifth source (`cli-catalog`); ids still visible via config values or the
 * tunables-observed scan that are NOT in the resolved live set land under
 * `deprecated`.
 *
 * Deterministic — NO LLM run, no worker dispatch. Evidence classes:
 *
 *  1. LIVE PROBE where the CLI has a list command (`opencode models`,
 *     `kilo models --verbose`): spawn with a timeout. `kilo --verbose` also
 *     carries one pretty-printed metadata+price record per Kilo-gateway model
 *     (label, family, status, release date, token limits, capabilities, effort
 *     levels, absolute $/1M rates); a CLI that ignores the flag falls back to
 *     the one-id-per-line parse unchanged. On ANY failure fall back to the
 *     previous catalog file's stale cached list for that worker rather than an
 *     empty set (an empty live set would mark every historical model deprecated).
 *  1b. MODELS.DEV ENRICHMENT (opencode + kilo): the public registry OpenCode
 *     itself uses (`https://models.dev/api.json`, 30-day disk cache) fills
 *     missing metadata AND per-token prices/context tiers for every priced id.
 *     The CLI's own verbose record wins; coding-plan providers carry no
 *     per-token price — their credits come from 2 below.
 *  2. RESOLVER-CACHE read (zclaude): read the same
 *     `~/.local/share/zclaude/models-resolved.json` the launcher resolves on
 *     every start, and ingest the z.ai credit multipliers from the devpack
 *     overview page. A file read, never a spawn — zclaude must not join
 *     PROBED_CLIS. Corrupt cache ⇒ previous-catalog carry, then declared values.
 *     The same table is applied once per build to `*-coding-plan` ids on the
 *     opencode/kilo rows; the docs fetch happens AT MOST ONCE per build.
 *  3. CLI CATALOG read (claude): read the model catalog cache Claude Code
 *     itself keeps at `~/.claude/cache/model-catalog/<account>-cc.json`, with
 *     an installed-version gate from `.last-update-result.json`. Unreadable ⇒
 *     the settings.json class below as a fallback.
 *  4. SETTINGS read (claude fallback): re-read `~/.claude/settings.json`
 *     modelSettings keys every run, minus the alias ladder exclusions, plus the
 *     Claude Code alias ladder. Unreadable ⇒ previous-catalog carry, then ladder-only.
 *  5. STATIC DATED CATALOG for any remaining documented lineup. Every static
 *     entry's `source:` string names its evidence + the date it was read
 *     (wave-spec §2.9 evidence rule). A worker with none of the above falls
 *     back to its declared config `values:` VERBATIM under
 *     `config values (unverified lineup)` — names are never invented; a worker
 *     with no declared values either gets NO catalog entry at all.
 *
 * ONE RELATIVE-COST RULE, applied last to every worker: within each priced
 * class (per-token rates or z.ai credits), each id's `relativeCost` is its
 * blended price (input + 2×output) divided by the class reference — the
 * entry default when priced, else the shipped workerDefault when priced, else
 * the first priced member. A stale ratio on an unpriced id is removed.
 *
 * Per-CLI tolerance: one worker failing to resolve is skipped with a note,
 * never thrown — the same shape as the cooldown job's per-item tolerance.
 */

import { copyFileSync, existsSync, readFileSync, readdirSync } from 'fs';
import { homedir } from 'os';
import { spawn } from 'child_process';
import { join } from 'path';
import { parse as parseYaml } from 'yaml';
import { paHome } from '../../../paths.js';
import { writeFileAtomic } from '../../atomic-write.js';
import { readObservedTunableValues } from '../../tunables-observed.js';
import { catalogContentHealth, modelCatalogPath, readModelCatalogFile } from '../../model-catalog.js';
import type { CatalogWorkerEntry, ModelCatalogFile, RosterStatus } from '../../model-catalog.js';
import { modelCapabilitiesPath, readModelCapabilitiesFile, uncapabilityedLiveIds } from '../../model-capabilities.js';
import { SHIPPED_PROFILES } from '../../model-router/profiles-shipped.js';
import type { WorkerConfig } from '../../../types.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Live-probe budget. A slow CLI must never stall the catchup maintenance lane. */
const PROBE_TIMEOUT_MS = 20_000;

const PROBE_TIMEOUT_MS_FALLBACK = 60_000;

// Re-export the canonical reader seam + types from the single-source module so
// every consumer (settings page, profile router, tunables provider) shares ONE
// parser and ONE zero-guess contract. The job keeps its own async
// `readModelCatalog` delegate for the one existing await-site + test.
export { modelCatalogPath };
export type { CatalogWorkerEntry, ModelCatalogFile, RosterStatus };

export interface BuildCatalogOptions {
  /** PA_HOME override (tests). Defaults to paHome(). */
  home?: string;
  /** Defaults to `<home>/config.yaml`. */
  configPath?: string;
  /** Logs root for the tunables-observed scan. Defaults to `<home>/logs`. */
  logsDir?: string;
  /** Output path. Defaults to `<home>/model-catalog.json`. */
  catalogPath?: string;
  /** Wall clock (ms). Defaults to Date.now(); tests pass the fixture clock. */
  now?: number;
  /**
   * The probe seam: given a worker name, return the raw stdout of its list
   * command, or null when the probe is unavailable/failed. Defaults to the
   * real spawn (opencode/kilo/codex/devin). Tests inject — never a real spawn.
   */
  probe?: (cli: string) => Promise<string | null>;
  /** Path to the codex config.toml for the codex default-model resolution. Tests inject. */
  codexConfigPath?: string;
  /** Override the zclaude resolver cache path (tests inject). */
  zclaudeCachePath?: string;
  /** Override `~/.claude/settings.json` (tests inject). */
  claudeSettingsPath?: string;
  /** Override `~/.claude/cache/model-catalog` (tests inject an empty dir). */
  claudeCatalogDir?: string;
  /** Override `~/.claude/.last-update-result.json` (tests inject). */
  claudeVersionFile?: string;
  /** Override `~/.codex/models_cache.json` (tests inject). */
  codexModelsCachePath?: string;
  /** Override the z.ai devpack overview URL (tests inject). */
  zaiDocsUrl?: string;
  /** Bounded-fetch seam for the devpack overview (tests inject; no network). */
  zaiDocsFetch?: (url: string) => Promise<string | null>;
  /** Bounded-fetch seam for `https://models.dev/api.json` (tests inject; no network). */
  modelsDevFetch?: (url: string) => Promise<string | null>;
  /** Cache path for the models.dev registry. Defaults to `<home>/models-dev-cache.json`. */
  modelsDevCachePath?: string;
}

/**
 * Workers whose lineup is read from a resolver-written cache file (never a
 * probe). The default path is the one the zclaude launcher resolves at startup.
 */
export const RESOLVER_CACHE_CLIS: Record<string, { cachePath?: string }> = {
  zclaude: { cachePath: join(homedir(), '.local', 'share', 'zclaude', 'models-resolved.json') },
};

/** The devpack overview page the resolver fetches — pricing lives on the same page. */
const ZAI_DOCS_URL = 'https://docs.z.ai/devpack/overview.md';
const ZAI_FETCH_TIMEOUT_MS = 10_000;
/** Valid z.ai plan id shape (verified 2026-11-28). */
const ZAI_ID_RE = /^glm-\d+(?:\.\d+)?(-flash)?$/;

/** The public model registry OpenCode itself uses (same one kilo --refresh names). */
const MODELS_DEV_URL = 'https://models.dev/api.json';
const MODELS_DEV_FETCH_TIMEOUT_MS = 30_000;
const MODELS_DEV_CACHE_MAX_AGE_MS = 30 * DAY_MS;
const MODELS_DEV_CACHE_FILE = 'models-dev-cache.json';
/** Only these workers are enriched from models.dev (constant, Q6-safe). */
export const MODELS_DEV_WORKERS = ['opencode', 'kilo'] as const;

/** Context-window suffix values: absent or the full-1M variant. */
const CTX_SUFFIXES = ['', '[1m]'] as const;
/** Operator display rule: only full-1M rows are live; ladder words dispatch via aliases. */
const ZCLAUDE_ALIAS_LADDER = ['fable', 'opus', 'sonnet', 'haiku'];
/** Claude Code alias ladder, --help-verified 2026-07-22. */
const CLAUDE_LADDER = ['opus', 'sonnet', 'fable', 'haiku', 'opusplan'];
/** Claude Code built-in plan-mode alias, --help-verified 2026-07-22. */
const CLAUDE_BUILTIN_ALIASES = ['opusplan'];
/** bonsai-2-27b was never a real Claude model (existing judgment, kept). */
const CLAUDE_EXCLUDE = ['bonsai-2-27b'];

/**
 * Static, dated catalogs. Both former entries (zclaude, claude) now resolve
 * dynamically from their own source file; the class machinery stays for any
 * future dated lineup that has no probe/cache/settings source.
 */
const STATIC_CATALOGS: Record<string, { live: string[]; source: string; default?: string; aliases?: string[] }> = {};

/** Workers whose lineup is read from a live list command (probe class). */
export const PROBED_CLIS: Record<string, { args: string[]; timeoutMs?: number; parse?: ('lines' | 'codex' | 'devin' | 'agy' | 'kilo-verbose') }> = {
  opencode: { args: ['models'], parse: 'lines' }, // one id per line, `provider/model@variant`
  // 2026-11-28: --verbose adds one JSON metadata/price block per Kilo-gateway
  // model; parseKiloVerbose falls back to the plain `lines` result when a CLI
  // ignores the flag (no `{` anywhere in stdout).
  kilo: { args: ['models', '--verbose'], parse: 'kilo-verbose' },
  codex: { args: ['debug', 'models'], timeoutMs: 90_000, parse: 'codex' },
  // RC1 (2026-11-11): `--format json` carries exact per-model pricing (cost_tier,
  // cost_summary) and token limits the plain-text output throws away; a CLI that
  // ignores the flag falls back to the text parser via parseProbeStdout.
  devin: { args: ['models', 'list', '--format', 'json'], timeoutMs: 90_000, parse: 'devin' },
  agy: { args: ['models'], timeoutMs: 90_000, parse: 'agy' }, // '<id>\t<label>' per line after a 'Fetching available models...' banner (verified 2026-11-08)
};

/**
 * Q6 invariant (model-SOT §WP-1, 2026-10-26): a z.ai-billed worker must never
 * join PROBED_CLIS without an isPeakWindow guard. zclaude resolves from a
 * RESOLVER_CACHE_CLIS file read (not a probe), so this holds by construction;
 * pa/src/lib/peak-window.ts is the seam a future probe addition must pass through.
 */

interface RosterEntry {
  name: string;
  declaredModels: string[];
  /** Raw tunables block, reused for the observed scan (getTunableSpec shape). */
  tunables: unknown;
}

/** One parsed devin model variant: what the roster renders and how the free
 *  classifier reads it. Populated by `parseDevinModels` as
 *  `details[variantId] = { label, family, free }`. */
export interface DevinDetails {
  label: string;
  family: string;
  free: boolean;
}

/** Optional per-model pricing/token facts (RC1, 2026-11-11), parsed from
 *  `devin models list --format json`. Rate fields are OMITTED — never
 *  zero-filled or invented — when the cost data is absent or unparseable. */
export interface PricingFields {
  inputPerM?: number;
  cachedInputPerM?: number;
  outputPerM?: number;
  costTier?: string;
  maxContextTokens?: number;
  maxOutputTokens?: number;
}

/** One per-id fact record. The union of every probe/registry source; all optional. */
export type ProbeDetail = NonNullable<CatalogWorkerEntry['details']>[string];

export interface BuildCatalogResult {
  file: ModelCatalogFile;
  /** Per-worker resolution failures — the job surfaces them in its detail. */
  skipped: Array<{ worker: string; reason: string }>;
  /**
   * Run-report detail for the catalog pass: per-worker live/deprecated counts,
   * the skipped list, and `uncapabilityed` — live ids with no capabilities
   * entry in the runtime overlay OR the shipped seed (model-capability-SOT
   * §WP-4). Read-only addition: the catalog file's shape is unchanged.
   */
  detail: {
    counts: Record<string, { live: number; deprecated: number }>;
    skipped: Array<{ worker: string; reason: string }>;
    uncapabilityed: string[];
  };
}

/** `~/.pa/model-catalog.json` — the file the settings page merges.
 * Re-exported from the canonical reader module (model-catalog.ts). */

/** Tolerant async reader — delegates to the sync `readModelCatalogFile` in the
 * canonical model-catalog module so the :254 await-site + tests keep working. */
export async function readModelCatalog(path?: string): Promise<ModelCatalogFile | null> {
  return readModelCatalogFile(path);
}

/** Read the worker roster the same way the settings page does: config `workers[]`. */
function readRoster(configPath: string): RosterEntry[] {
  let parsed: unknown;
  try {
    parsed = parseYaml(readFileSync(configPath, 'utf8'));
  } catch {
    return []; // no/unparseable config — empty roster, fail soft
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const workers = (parsed as Record<string, unknown>)['workers'];
  if (!Array.isArray(workers)) return [];
  const out: RosterEntry[] = [];
  for (const raw of workers) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const w = raw as Record<string, unknown>;
    if (typeof w['name'] !== 'string' || w['name'].length === 0) continue;
    const tunables = w['tunables'];
    const modelSpec =
      tunables !== null && typeof tunables === 'object' && !Array.isArray(tunables)
        ? (tunables as Record<string, unknown>)['model']
        : undefined;
    const declaredModels =
      modelSpec !== null && typeof modelSpec === 'object' && !Array.isArray(modelSpec)
        ? stringList((modelSpec as Record<string, unknown>)['values'])
        : [];
    out.push({ name: w['name'], declaredModels, tunables });
  }
  return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
}

/**
 * The real probe: spawn the CLI's list command (windowsHide — never a console
 * flash; shell semantics resolve the .cmd shims on Windows), bounded by
 * `timeoutMs` (falls back to PROBE_TIMEOUT_MS_FALLBACK when unset). Any failure
 * resolves null; the caller falls back to the stale cached lineup.
 */
async function spawnProbe(cli: string, args: string[], timeoutMs: number = PROBE_TIMEOUT_MS_FALLBACK): Promise<string | null> {
  return await new Promise<string | null>((resolve) => {
    let settled = false;
    const done = (value: string | null): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      const child = spawn(cli, args, { shell: true, windowsHide: true, timeout: timeoutMs });
      let stdout = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.on('error', () => done(null));
      child.on('close', (code) => {
        const text = stdout.trim();
        done(code === 0 && text.length > 0 ? text : null);
      });
    } catch {
      done(null);
    }
  });
}

/**
 * Read the default model from a codex config.toml. Only the top-level
 * `model = "..."` key is honored (codex's `--config`/`CODex_CONFIG` points at
 * a single file). Returns `undefined` when absent or unreadable so the caller
 * can fall back.
 */
export function readCodexConfigModel(configPath?: string): string | undefined {
  const path = configPath ?? join(homedir(), '.codex', 'config.toml');
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
  const match = text.match(/^model\s*=\s*"([^"]+)"/m);
  return match ? match[1] : undefined;
}
function parseLines(stdout: string): string[] {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function parseProbeStdout(stdout: string, parse?: 'lines' | 'codex' | 'devin' | 'agy' | 'kilo-verbose'): { live: string[]; aliases: string[]; details: Record<string, ProbeDetail>; aliasTargets?: Record<string, string[]> } {
  switch (parse) {
    case 'kilo-verbose': {
      const kiloResult = parseKiloVerbose(stdout);
      return { live: kiloResult.live, aliases: [], details: kiloResult.details };
    }
    case 'codex': {
      const codexResult = parseCodexModels(stdout);
      return { live: codexResult.live, aliases: [], details: codexResult.details };
    }
    case 'devin': {
      // RC1 (2026-11-11): the probe now requests `--format json`; parse that
      // first for the exact pricing/token data, and fall back to the plain-text
      // parser unchanged when the CLI ignored the flag (non-JSON output).
      const jsonResult = parseDevinModelsJson(stdout);
      if (jsonResult) {
        return { live: jsonResult.live, aliases: jsonResult.aliases, details: jsonResult.details, aliasTargets: jsonResult.aliasTargets };
      }
      const devinResult = parseDevinModels(stdout);
      return { live: devinResult.live, aliases: devinResult.aliases, details: devinResult.details, aliasTargets: devinResult.aliasTargets };
    }
    case 'agy': {
      const agyResult = parseAgyModels(stdout);
      return { live: agyResult.live, aliases: [], details: agyResult.details };
    }
    default: {
      // Suffix rule (kilo/opencode): `-free` / `:free` ids are free, every other id paid.
      const live = parseLines(stdout);
      const details: Record<string, { free?: boolean }> = {};
      for (const id of live) details[id] = { free: /(?:-|:)free$/.test(id) };
      return { live, aliases: [], details };
    }
  }
}

/**
 * `kilo models --verbose`: one header line per model (the exact plain-list id).
 * For Kilo-gateway models (header starts with `kilo/`) the header is followed
 * by ONE pretty-printed JSON object with metadata + per-1M prices. Non-gateway
 * models are header-only — they keep today's `{ free }` seed and are enriched
 * from models.dev instead. A CLI that ignores `--verbose` yields the plain
 * `lines` result verbatim (no `{` → no block → no merge).
 */
export function parseKiloVerbose(stdout: string): { live: string[]; details: Record<string, ProbeDetail> } {
  const live: string[] = [];
  const seen = new Set<string>();
  const details: Record<string, ProbeDetail> = {};
  let currentId: string | null = null;
  let buffer: string[] = [];
  let depth = 0;

  const flush = (): void => {
    if (currentId === null || buffer.length === 0) return;
    const isGateway = currentId.startsWith('kilo/');
    const id = currentId;
    const block = buffer.join('\n');
    buffer = [];
    depth = 0;
    if (!isGateway) return; // non-gateway ids carry no verbose record
    try {
      const parsed: unknown = JSON.parse(block);
      if (!isPlainObject(parsed)) return;
      const detail: ProbeDetail = details[id] ?? { free: /(?:-|:)free$/.test(id) };
      details[id] = detail;
      mergeKiloRecord(detail, parsed);
    } catch {
      // A malformed block leaves the seeded entry untouched.
    }
  };

  for (const raw of stdout.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    const first = trimmed[0];
    const isHeader = !/\s/.test(first) && !'{}[]"'.includes(first);
    if (isHeader) {
      flush(); // close any dangling block before starting a new record
      currentId = trimmed;
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        live.push(trimmed);
      }
      if (details[trimmed] === undefined) details[trimmed] = { free: /(?:-|:)free$/.test(trimmed) };
      continue;
    }
    if (currentId === null) continue;
    buffer.push(trimmed);
    depth += jsonBraceDelta(trimmed);
    if (depth <= 0) flush();
  }
  flush();
  return { live, details };
}

/** Net `{`/`}` delta outside JSON strings (pretty-printed block framing). */
function jsonBraceDelta(text: string): number {
  let delta = 0;
  let inString = false;
  let escaped = false;
  for (const ch of text) {
    if (escaped) { escaped = false; continue; }
    if (ch === '\\') { if (inString) escaped = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (!inString) {
      if (ch === '{') delta++;
      else if (ch === '}') delta--;
    }
  }
  return delta;
}

function mergeKiloRecord(detail: ProbeDetail, rec: Record<string, unknown>): void {
  if (typeof rec['name'] === 'string' && rec['name'].length > 0) detail.label = rec['name'];
  if (typeof rec['family'] === 'string' && rec['family'].length > 0) detail.family = rec['family'];
  if (typeof rec['status'] === 'string' && rec['status'].length > 0) detail.status = rec['status'];
  if (typeof rec['release_date'] === 'string' && rec['release_date'].length > 0) detail.releaseDate = rec['release_date'];
  const limit = isPlainObject(rec['limit']) ? rec['limit'] : {};
  if (typeof limit['context'] === 'number' && Number.isFinite(limit['context'])) detail.maxContextTokens = limit['context'];
  if (typeof limit['output'] === 'number' && Number.isFinite(limit['output'])) detail.maxOutputTokens = limit['output'];
  const caps = isPlainObject(rec['capabilities']) ? rec['capabilities'] : {};
  if (typeof caps['toolcall'] === 'boolean') detail.toolCall = caps['toolcall'];
  if (typeof caps['reasoning'] === 'boolean') detail.reasoning = caps['reasoning'];
  if (typeof caps['attachment'] === 'boolean') detail.attachment = caps['attachment'];
  const variants = rec['variants'];
  if (isPlainObject(variants)) {
    const levels = Object.keys(variants);
    if (levels.length > 0) detail.effortLevels = levels;
  }
  if (rec['isFree'] === true) detail.free = true;

  // ZERO-COST IS NOT ALWAYS FREE: routers report 0 because the price depends
  // on the model routed to. Write rates only for a real paid price or a real
  // free tier (isFree / the -free|:free id suffix).
  const cost = isPlainObject(rec['cost']) ? rec['cost'] : {};
  const i = cost['input'];
  const o = cost['output'];
  if (typeof i === 'number' && Number.isFinite(i) && typeof o === 'number' && Number.isFinite(o) && (i > 0 || o > 0 || detail.free === true)) {
    detail.inputPerM = i;
    detail.outputPerM = o;
    const cache = isPlainObject(cost['cache']) ? cost['cache'] : {};
    if (typeof cache['read'] === 'number' && Number.isFinite(cache['read'])) detail.cachedInputPerM = cache['read'];
    if (typeof cache['write'] === 'number' && Number.isFinite(cache['write'])) detail.cacheWritePerM = cache['write'];
    detail.priceSource = 'kilo models --verbose';
  }
}

/**
 * `codex debug models` JSON: `{"models":[{"slug":"gpt-5-terra","display_name":"...",...}]}`.
 * Returns only `visibility === "list"` slugs, sorted by ascending `priority`.
 * Returns { live: string[]; details: Record<string,{label:string}> }
 */
export function parseCodexModels(stdout: string): { live: string[]; details: Record<string, { label: string }> } {
  const text = stdout.trim();
  if (!text) return { live: [], details: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { live: [], details: {} };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { live: [], details: {} };
  const models = (parsed as Record<string, unknown>)['models'];
  if (!Array.isArray(models)) return { live: [], details: {} };
  const out: Array<{ slug: string; priority: number; displayName: string }> = [];
  for (const raw of models) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const m = raw as Record<string, unknown>;
    if (typeof m['slug'] !== 'string' || m['slug'].trim().length === 0) continue;
    if (m['visibility'] !== 'list') continue;
    const priority = typeof m['priority'] === 'number' ? m['priority'] : 0;
    const displayName = typeof m['display_name'] === 'string' ? m['display_name'].trim() : m['slug'].trim();
    out.push({ slug: m['slug'].trim(), priority, displayName });
  }
  out.sort((a, b) => a.priority - b.priority);
  const live = out.map((o) => o.slug);
  const details: Record<string, { label: string }> = {};
  for (const o of out) {
    details[o.slug] = { label: o.displayName };
  }
  return { live, details };
}

/**
 * `devin models` plain-text output.
 * Format:
 *   Family header: `Name (slug)` at column 0.
 *   Optional: `  aliases: a, b` line.
 *   Variant lines: `  <id><2+ spaces><Display name>  [<ctx>, <price...>]`
 *
 * A variant is FREE only when the bracket text split on `", "` has a LAST
 * segment exactly equal to `Free` (e.g., `[262K context, Free]` → free;
 * `[... · Sidekick: Free]` is NOT free).
 *
 * Live = every variant id + every family slug + every alias word (so
 * `--model swe-2` / `--model opus` still resolve as live for routing).
 * Aliases = family slugs + alias words.
 * Details map variantId → { label, family, free }.
 *
 * A family with a single variant whose id equals the slug (e.g., `adaptive`)
 * yields just that variant (no duplicate).
 */
export function parseDevinModels(stdout: string): { live: string[]; aliases: string[]; details: Record<string, DevinDetails>; aliasTargets: Record<string, string[]> } {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const live = new Set<string>();
  const aliases = new Set<string>();
  const details: Record<string, DevinDetails> = {};
  let currentFamily: { slug: string; label: string; aliases: string[]; variantIds: string[] } | null = null;
  // alias -> the concrete variant ids of the family it names. `devin models`
  // groups `aliases: fable` and the family slug with their variants, so the
  // mapping is known here and nowhere else; consumers use it so an alias
  // inherits its variants' Model Settings state (an alias can't be toggled).
  const aliasTargets: Record<string, string[]> = {};
  const noteTargets = (family: { slug: string; aliases: string[]; variantIds: string[] }): void => {
    if (family.variantIds.length === 0) return;
    for (const name of [family.slug, ...family.aliases]) {
      if (family.variantIds.length === 1 && family.variantIds[0] === name) continue; // a variant, not an alias
      aliasTargets[name] = [...family.variantIds];
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // Family header: `Name (slug)`
    const parenMatch = line.match(/^(\S+(?:\s+\S+)*)\s*\(([^)]+)\)$/);
    // A real slug has no whitespace; `Available models (45 families)` and the trailing
    // `(e.g. `--model opus`)` usage hint are prose, not family headers.
    if (parenMatch && /^[A-Za-z0-9][A-Za-z0-9._\-\[\]]*$/.test(parenMatch[2].trim())) {
      // Finalize previous family: if it had exactly one variant and variantId === slug, don't add slug as alias
      if (currentFamily && currentFamily.variantIds.length === 1 && currentFamily.variantIds[0] === currentFamily.slug) {
        // The variant id equals the slug, so the slug is already in live via the variant
        // Don't add the slug again as an alias (would be duplicate)
      } else if (currentFamily) {
        // Add family slug to live and aliases
        live.add(currentFamily.slug);
        aliases.add(currentFamily.slug);
      }

      if (currentFamily) noteTargets(currentFamily);
      currentFamily = {
        slug: parenMatch[2],
        label: parenMatch[1],
        aliases: [],
        variantIds: [],
      };
      continue;
    }

    // Aliases line
    const aliasMatch = line.match(/^aliases:\s*(.+)$/);
    if (aliasMatch && currentFamily) {
      const aliasWords = aliasMatch[1]
        .split(',')
        .map((a) => a.trim())
        .filter((a) => a.length > 0);
      currentFamily.aliases = aliasWords;
      for (const alias of aliasWords) {
        live.add(alias);
        aliases.add(alias);
      }
      continue;
    }

    // Variant line: `  <id><2+ spaces><Display name>  [<ctx>, ...]`
    // Match: start with spaces, then id, then 2+ spaces, then name, then brackets
    const variantMatch = line.match(/^\s*(\S+)\s{2,}(\S.*?)\s{2,}\[(.*)\]$/);
    if (variantMatch && currentFamily) {
      const variantId = variantMatch[1];
      const displayName = variantMatch[2].trim();
      const bracketText = variantMatch[3];

      // Add variant to live
      live.add(variantId);
      currentFamily.variantIds.push(variantId);

      // Determine free status
      let isFree = false;
      if (bracketText.includes('Free')) {
        // ANY comma-separated segment exactly `Free` marks it free. The badge is
        // not always last: `[262K context, Free, new]` (swe-2-flash-*, 2026-11-07)
        // read as paid under a last-segment test, hiding genuinely free models.
        // `Sidekick: Free` / `$0 / 1M Input` are not exactly `Free` and stay paid.
        const segments = bracketText.split(',').map((seg) => seg.trim());
        if (segments.includes('Free')) {
          isFree = true;
        }
      }

      details[variantId] = {
        label: displayName,
        family: currentFamily.label,
        free: isFree,
      };
    }
  }

  // Finalize the last family
  if (currentFamily) noteTargets(currentFamily);
  if (currentFamily && currentFamily.variantIds.length === 1 && currentFamily.variantIds[0] === currentFamily.slug) {
    // The variant id equals the slug, so the slug is already in live via the variant
    // Don't add the slug again as an alias
  } else if (currentFamily) {
    // Add family slug to live and aliases
    live.add(currentFamily.slug);
    aliases.add(currentFamily.slug);
  }

  // Add all family aliases to live and aliases
  if (currentFamily) {
    for (const alias of currentFamily.aliases) {
      live.add(alias);
      aliases.add(alias);
    }
  }

  return { live: Array.from(live), aliases: Array.from(aliases), details, aliasTargets };
}

/**
 * `devin models list --format json` (RC1, 2026-11-11): exact per-model pricing
 * and token limits, with the SAME live/aliases/aliasTargets semantics as the
 * text parser `parseDevinModels` so JSON and text agree. Returns null when
 * stdout is not JSON with an Array `families` (the CLI ignored `--format`) so
 * the caller falls back to the text parser.
 *
 * Pricing rules per variant:
 *   - `cost_tier` present → `costTier`; `cost_tier === 'Free'` → the three
 *     rates are exactly 0 (free variants carry no cost_summary);
 *   - otherwise a `cost_summary` matching `$X / 1M Input · $Y / 1M Cached
 *     input · $Z / 1M Output` (separators are U+00B7) → the three Numbers;
 *   - an unparseable PAID `cost_summary` → the rate fields are omitted
 *     entirely — never invented;
 *   - `max_context_tokens` / `max_output_tokens` when finite numbers →
 *     `maxContextTokens` / `maxOutputTokens`.
 */
export function parseDevinModelsJson(stdout: string): { live: string[]; aliases: string[]; details: Record<string, DevinDetails & PricingFields>; aliasTargets: Record<string, string[]> } | null {
  const text = stdout.trim();
  if (!text) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const families = (parsed as Record<string, unknown>)['families'];
  if (!Array.isArray(families)) return null;

  const live = new Set<string>();
  const aliases = new Set<string>();
  const details: Record<string, DevinDetails & PricingFields> = {};
  const aliasTargets: Record<string, string[]> = {};

  for (const rawFamily of families) {
    if (rawFamily === null || typeof rawFamily !== 'object' || Array.isArray(rawFamily)) continue;
    const fam = rawFamily as Record<string, unknown>;
    if (typeof fam['slug'] !== 'string' || fam['slug'].trim().length === 0) continue;
    const slug = fam['slug'].trim();
    const familyLabel = typeof fam['family_label'] === 'string' && fam['family_label'].trim().length > 0 ? fam['family_label'] : slug;
    const aliasWords = Array.isArray(fam['aliases'])
      ? fam['aliases'].filter((a): a is string => typeof a === 'string' && a.trim().length > 0).map((a) => a.trim())
      : [];
    const variants = Array.isArray(fam['variants']) ? fam['variants'] : [];

    const variantIds: string[] = [];
    for (const rawVariant of variants) {
      if (rawVariant === null || typeof rawVariant !== 'object' || Array.isArray(rawVariant)) continue;
      const v = rawVariant as Record<string, unknown>;
      if (typeof v['model_uid'] !== 'string' || v['model_uid'].trim().length === 0) continue;
      const uid = v['model_uid'].trim();
      live.add(uid);
      variantIds.push(uid);

      const detail: DevinDetails & PricingFields = {
        label: typeof v['label'] === 'string' && v['label'].trim().length > 0 ? v['label'].trim() : uid,
        family: familyLabel,
        free: v['cost_tier'] === 'Free',
      };
      if (typeof v['cost_tier'] === 'string' && v['cost_tier'].length > 0) detail.costTier = v['cost_tier'];
      if (detail.free) {
        detail.inputPerM = 0;
        detail.cachedInputPerM = 0;
        detail.outputPerM = 0;
      } else if (typeof v['cost_summary'] === 'string') {
        const match = v['cost_summary'].match(
          /^\$([0-9]+(?:\.[0-9]+)?) \/ 1M Input · \$([0-9]+(?:\.[0-9]+)?) \/ 1M Cached input · \$([0-9]+(?:\.[0-9]+)?) \/ 1M Output$/,
        );
        if (match) {
          detail.inputPerM = Number(match[1]);
          detail.cachedInputPerM = Number(match[2]);
          detail.outputPerM = Number(match[3]);
        }
        // Unparseable paid cost_summary: omit the rate fields entirely.
      }
      if (typeof v['max_context_tokens'] === 'number' && Number.isFinite(v['max_context_tokens'])) detail.maxContextTokens = v['max_context_tokens'];
      if (typeof v['max_output_tokens'] === 'number' && Number.isFinite(v['max_output_tokens'])) detail.maxOutputTokens = v['max_output_tokens'];
      details[uid] = detail;
    }

    // Alias semantics mirror `parseDevinModels`: the family slug and alias
    // words are aliases EXCEPT in a single-variant family whose only variant's
    // model_uid equals the name — there the name is a variant, not an alias.
    const singleVariantNamed = (name: string): boolean => variantIds.length === 1 && variantIds[0] === name;
    if (!singleVariantNamed(slug)) {
      live.add(slug);
      aliases.add(slug);
    }
    for (const word of aliasWords) {
      live.add(word);
      aliases.add(word);
    }
    if (variantIds.length === 0) continue; // nothing for a name to alias onto
    for (const name of [slug, ...aliasWords]) {
      if (singleVariantNamed(name)) continue;
      aliasTargets[name] = [...variantIds];
    }
  }

  return { live: Array.from(live), aliases: Array.from(aliases), details, aliasTargets };
}

/** Strip a `[1m]` context-window variant suffix from an id. */
function stripContextVariant(id: string): string {
  return id.replace(/\[1m\]$/, '');
}

function dedup(ids: string[]): string[] {
  return [...new Set(ids)];
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

// ---------------------------------------------------------------------------
// models.dev registry (opencode + kilo): metadata + absolute per-token prices
// ---------------------------------------------------------------------------

type ModelsDevRecord = Record<string, unknown>;
interface ModelsDevRegistry {
  [providerId: string]: { models: Record<string, ModelsDevRecord> } & ModelsDevRecord;
}
export interface ModelsDevResult {
  data: ModelsDevRegistry;
  fetchedAt: string;
  fromCache?: boolean;
}

/** A valid registry is an object with ≥1 provider whose `models` is an object. */
function validModelsDev(data: unknown): data is ModelsDevRegistry {
  if (!isPlainObject(data)) return false;
  let providers = 0;
  for (const value of Object.values(data)) {
    if (isPlainObject(value) && isPlainObject(value['models'])) providers++;
  }
  return providers > 0;
}

/**
 * Fetch `https://models.dev/api.json` (bounded, 30 s), or fall back to a cache
 * younger than 30 days. Writes `{ fetchedAt, body }` atomically on success
 * (a write failure is ignored). NEVER throws; null means "unavailable".
 */
export async function loadModelsDev(opts: BuildCatalogOptions, home: string, now: number): Promise<ModelsDevResult | null> {
  const cachePath = opts.modelsDevCachePath ?? join(home, MODELS_DEV_CACHE_FILE);
  let raw: string | null = null;
  if (opts.modelsDevFetch) {
    try { raw = await opts.modelsDevFetch(MODELS_DEV_URL); } catch { raw = null; }
  } else {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), MODELS_DEV_FETCH_TIMEOUT_MS);
    try {
      const response = await fetch(MODELS_DEV_URL, { signal: controller.signal });
      raw = response.ok ? await response.text() : null;
    } catch {
      raw = null;
    } finally {
      clearTimeout(timer);
    }
  }
  if (raw !== null) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (validModelsDev(parsed)) {
        const fetchedAt = new Date(now).toISOString();
        try { await writeFileAtomic(cachePath, `${JSON.stringify({ fetchedAt, body: parsed })}\n`); } catch { /* cache is best-effort */ }
        return { data: parsed, fetchedAt };
      }
    } catch { /* invalid JSON ⇒ try the cache */ }
  }
  try {
    const cached: unknown = JSON.parse(readFileSync(cachePath, 'utf8'));
    if (isPlainObject(cached) && typeof cached['fetchedAt'] === 'string') {
      const at = Date.parse(cached['fetchedAt']);
      if (Number.isFinite(at) && now - at < MODELS_DEV_CACHE_MAX_AGE_MS && validModelsDev(cached['body'])) {
        return { data: cached['body'], fetchedAt: cached['fetchedAt'], fromCache: true };
      }
    }
  } catch { /* no cache ⇒ unavailable */ }
  return null;
}

/** Strip an `@variant` suffix (`claude-x@default-fast` → `claude-x`). */
function stripVariant(id: string): string {
  return id.replace(/@[^@]*$/, '');
}

function resolveModelsDevRecord(
  registry: ModelsDevRegistry,
  id: string,
  details: Record<string, ProbeDetail>,
): { providerId: string; record: ModelsDevRecord } | null {
  let providerId: string;
  let model: string;
  if (id.startsWith('kilo/')) {
    // Kilo gateway: the CLI's own --verbose record wins when it priced the id.
    if (typeof details[id]?.priceSource === 'string') return null;
    providerId = 'kilo';
    model = id.slice('kilo/'.length);
  } else {
    const slash = id.indexOf('/');
    if (slash === -1) return null;
    providerId = id.slice(0, slash);
    model = id.slice(slash + 1);
  }
  const provider = registry[providerId];
  if (!provider || !isPlainObject(provider.models)) return null;
  const models = provider.models;
  if (isPlainObject(models[model])) return { providerId, record: models[model] };
  // One machine's OpenCode ids use `@default-fast` where the registry only has
  // `@default`: accept the unique key whose base id matches.
  const base = stripVariant(model);
  const matches = Object.keys(models).filter((key) => stripVariant(key) === base);
  return matches.length === 1 && isPlainObject(models[matches[0]]) ? { providerId, record: models[matches[0]] } : null;
}

/** True when at least one of the provider's models publishes a real price. */
function publishesPrices(provider: ModelsDevRecord): boolean {
  if (!isPlainObject(provider['models'])) return false;
  for (const value of Object.values(provider['models'])) {
    if (!isPlainObject(value) || !isPlainObject(value['cost'])) continue;
    const cost = value['cost'];
    if ((finite(cost['input']) && cost['input'] > 0) || (finite(cost['output']) && cost['output'] > 0)) return true;
  }
  return false;
}

/**
 * Merge models.dev facts into the `opencode` and `kilo` rows only. Every field
 * is filled only when still undefined, so probe/CLI metadata wins. Pricing is
 * deliberately skipped for subscription (`*-coding-plan`) providers, for
 * providers that publish no prices, and for unmarked zero-cost ids. Per-id
 * try/catch keeps one bad record from stopping the pass.
 */
export function enrichFromModelsDev(
  workers: Record<string, CatalogWorkerEntry>,
  registry: ModelsDevResult | null,
  now: number,
): void {
  for (const workerName of MODELS_DEV_WORKERS) {
    const entry = workers[workerName];
    if (!entry) continue;
    if (!registry) {
      if (entry.note === undefined) entry.note = 'models.dev unavailable; prices not refreshed';
      continue;
    }
    const details: Record<string, ProbeDetail> = { ...(entry.details ?? {}) };
    let changed = false;
    for (const id of entry.live) {
      try {
        const resolved = resolveModelsDevRecord(registry.data, id, details);
        if (!resolved) continue;
        const { providerId, record } = resolved;
        const detail: ProbeDetail = { ...(details[id] ?? {}) };
        if (detail.label === undefined && typeof record['name'] === 'string' && record['name'].length > 0) detail.label = record['name'];
        if (detail.family === undefined && typeof record['family'] === 'string' && record['family'].length > 0) detail.family = record['family'];
        if (detail.status === undefined && typeof record['status'] === 'string' && record['status'].length > 0) detail.status = record['status'];
        if (detail.releaseDate === undefined && typeof record['release_date'] === 'string' && record['release_date'].length > 0) detail.releaseDate = record['release_date'];
        const limit = isPlainObject(record['limit']) ? record['limit'] : {};
        if (detail.maxContextTokens === undefined && finite(limit['context'])) detail.maxContextTokens = limit['context'];
        if (detail.maxOutputTokens === undefined && finite(limit['output'])) detail.maxOutputTokens = limit['output'];
        if (detail.toolCall === undefined && typeof record['tool_call'] === 'boolean') detail.toolCall = record['tool_call'];
        if (detail.reasoning === undefined && typeof record['reasoning'] === 'boolean') detail.reasoning = record['reasoning'];
        if (detail.attachment === undefined && typeof record['attachment'] === 'boolean') detail.attachment = record['attachment'];

        const provider = registry.data[providerId];
        const cost = isPlainObject(record['cost']) ? record['cost'] : {};
        const i = cost['input'];
        const o = cost['output'];
        const free = detail.free === true;
        if (publishesPrices(provider) && !/-coding-plan$/.test(providerId)
            && finite(i) && finite(o) && !(i === 0 && o === 0 && !free)) {
          detail.inputPerM = i;
          detail.outputPerM = o;
          if (finite(cost['cache_read'])) detail.cachedInputPerM = cost['cache_read'];
          if (finite(cost['cache_write'])) detail.cacheWritePerM = cost['cache_write'];
          detail.priceSource = 'models.dev';
          detail.priceFetchedAt = registry.fetchedAt || new Date(now).toISOString();
          const tiers: NonNullable<ProbeDetail['priceTiers']> = [];
          if (Array.isArray(cost['tiers'])) {
            for (const raw of cost['tiers']) {
              if (!isPlainObject(raw) || !isPlainObject(raw['tier'])) continue;
              if (raw['tier']['type'] !== 'context' || !finite(raw['tier']['size'])) continue;
              if (!finite(raw['input']) || !finite(raw['output'])) continue;
              const tier: NonNullable<ProbeDetail['priceTiers']>[number] = {
                aboveContextTokens: raw['tier']['size'],
                inputPerM: raw['input'],
                outputPerM: raw['output'],
              };
              if (finite(raw['cache_read'])) tier.cachedInputPerM = raw['cache_read'];
              if (finite(raw['cache_write'])) tier.cacheWritePerM = raw['cache_write'];
              tiers.push(tier);
            }
          }
          if (tiers.length > 0) detail.priceTiers = tiers;
        }
        details[id] = detail;
        changed = true;
      } catch {
        // one bad id never stops the pass
      }
    }
    if (changed) entry.details = details;
  }
}

// ---------------------------------------------------------------------------
// Resolver-cache class (zclaude) + z.ai credit ingestion
// ---------------------------------------------------------------------------

interface ResolverCache {
  checked: number;
  flagship: string;
  flagshipCtx: string;
  flash: string;
  flashCtx: string;
  planModels: string[];
}

/** Shape validation mirrors zclaude-resolve.py's output; a bad cache is unreadable. */
export function parseResolverCache(text: string): ResolverCache | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  const flagship = parsed['flagship'];
  const flash = parsed['flash'];
  if (typeof flagship !== 'string' || !ZAI_ID_RE.test(flagship) || flagship.endsWith('-flash')) return null;
  if (typeof flash !== 'string' || !ZAI_ID_RE.test(flash)) return null;
  const flagshipCtxRaw = parsed['flagship_ctx'];
  const flashCtxRaw = parsed['flash_ctx'];
  if (flagshipCtxRaw !== undefined && typeof flagshipCtxRaw !== 'string') return null;
  if (flashCtxRaw !== undefined && typeof flashCtxRaw !== 'string') return null;
  const flagshipCtx = typeof flagshipCtxRaw === 'string' ? flagshipCtxRaw : '';
  const flashCtx = typeof flashCtxRaw === 'string' ? flashCtxRaw : '';
  if (!CTX_SUFFIXES.includes(flagshipCtx as (typeof CTX_SUFFIXES)[number])) return null;
  if (!CTX_SUFFIXES.includes(flashCtx as (typeof CTX_SUFFIXES)[number])) return null;
  const rawPlans = parsed['plan_models'] ?? [];
  if (!Array.isArray(rawPlans)) return null;
  const planModels = rawPlans.filter((v): v is string => typeof v === 'string' && ZAI_ID_RE.test(v));
  if (planModels.length !== rawPlans.length) return null; // EVERY declared plan id must be valid
  const checked = parsed['checked'];
  if (typeof checked !== 'number' || !Number.isFinite(checked)) return null;
  return { checked, flagship, flagshipCtx, flash, flashCtx, planModels };
}

function buildResolverEntry(cache: ResolverCache, now: number): CatalogWorkerEntry {
  // Operator display rule: only full-1M rows are live; bare plan ids and the
  // alias ladder stay dispatch-valid via `aliases`.
  const live = dedup([cache.flagship + cache.flagshipCtx, cache.flash + cache.flashCtx]);
  const aliases = dedup([...cache.planModels, ...ZCLAUDE_ALIAS_LADDER]);
  const stale = now - cache.checked * 1000 > 7 * DAY_MS;
  return {
    live,
    source: `zclaude resolver cache ~/.local/share/zclaude/models-resolved.json (resolver fetched docs.z.ai ${new Date(cache.checked * 1000).toISOString()})`,
    probed: false,
    default: live[0],
    aliases,
    ...(stale ? { note: 'resolver cache older than 7d' } : {}),
  };
}

/** Previous-catalog carry: live + every per-id fact that describes those ids. */
function carryPrevious(previous: CatalogWorkerEntry, source: string, note: string): CatalogWorkerEntry {
  const carried: Partial<CatalogWorkerEntry> = {};
  if (Array.isArray(previous.aliases)) carried.aliases = [...previous.aliases];
  if (isPlainObject(previous.aliasTargets)) carried.aliasTargets = { ...previous.aliasTargets };
  if (isPlainObject(previous.details)) carried.details = { ...previous.details };
  if (typeof previous.default === 'string' && previous.live.includes(previous.default)) carried.default = previous.default;
  return { live: [...previous.live], source, probed: false, note, ...carried };
}

// ---------------------------------------------------------------------------
// CLI-catalog class (claude): the catalog Claude Code itself keeps
// ---------------------------------------------------------------------------

/** The parsed subset of one `~/.claude/cache/model-catalog/<account>-cc.json`. */
export interface ClaudeModelCatalog {
  fileName: string;
  fetchedAt: number;
  staleAt: number;
  models: Array<{ id: string } & Record<string, unknown>>;
  aliasTargets: Record<string, string[]>;
  aliasWords: string[];
  stateModel?: string;
}

/** `X.Y.Z` → three numeric parts; null when the string is not a version. */
function parseCliVersion(value: unknown): [number, number, number] | null {
  if (typeof value !== 'string') return null;
  const match = value.match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function cliVersionGreater(a: [number, number, number], b: [number, number, number]): boolean {
  for (let i = 0; i < 3; i++) {
    if (a[i] > b[i]) return true;
    if (a[i] < b[i]) return false;
  }
  return false;
}

/**
 * Read the freshest Claude Code model-catalog cache file in `dir`. Sync and
 * never throwing: an unreadable dir, a corrupt file, a candidate whose every
 * model the version gate rejects (that file is skipped, never returned with an
 * empty `models` list), or a version gate that rejects every candidate yields
 * null (the caller falls back). A sibling `published-floor.json` does not match
 * `-cc.json` and is ignored.
 */
export function readClaudeModelCatalog(dir?: string, versionFile?: string): ClaudeModelCatalog | null {
  const catalogDir = dir ?? join(homedir(), '.claude', 'cache', 'model-catalog');
  const versionPath = versionFile ?? join(homedir(), '.claude', '.last-update-result.json');
  let names: string[];
  try {
    names = readdirSync(catalogDir);
  } catch {
    return null;
  }
  let installed: [number, number, number] | null = null;
  try {
    const versionDoc: unknown = JSON.parse(readFileSync(versionPath, 'utf8'));
    if (isPlainObject(versionDoc)) installed = parseCliVersion(versionDoc['version_to']);
  } catch {
    installed = null; // unreadable version file ⇒ no gate
  }
  let best: ClaudeModelCatalog | null = null;
  for (const name of names) {
    if (!/^[A-Za-z0-9-]+-cc\.json$/.test(name)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(join(catalogDir, name), 'utf8'));
    } catch {
      continue;
    }
    if (!isPlainObject(parsed)) continue;
    const fetchedAt = parsed['fetchedAt'];
    if (typeof fetchedAt !== 'number' || !Number.isFinite(fetchedAt)) continue;
    const catalog = parsed['catalog'];
    if (!isPlainObject(catalog)) continue;
    const config = catalog['config'];
    if (!isPlainObject(config)) continue;
    const rawModels = config['models'];
    if (!Array.isArray(rawModels)) continue;
    let models = rawModels.filter(
      (m): m is { id: string } & Record<string, unknown> =>
        isPlainObject(m) && typeof m['id'] === 'string' && m['id'].length > 0,
    );
    if (models.length === 0) continue;
    if (installed) {
      const gate = installed;
      models = models.filter((m) => {
        const min = parseCliVersion(m['min_claude_code_version']);
        return min === null || !cliVersionGreater(min, gate);
      });
      // A file whose every model is too new for the installed CLI is skipped as
      // a whole — the loop moves on to the next freshest qualifying file, and a
      // gate that rejects every candidate file yields null.
      if (models.length === 0) continue;
    }
    const staleAt = typeof parsed['staleAt'] === 'number' && Number.isFinite(parsed['staleAt']) ? parsed['staleAt'] : fetchedAt;
    const targets = isPlainObject(config['provider_alias_targets']) ? config['provider_alias_targets'] : {};
    const keptIds = new Set(models.map((m) => m['id']));
    const aliasTargets: Record<string, string[]> = {};
    for (const [key, value] of Object.entries(targets)) {
      const defaultId = isPlainObject(value) ? value['default'] : undefined;
      if (typeof defaultId === 'string' && keptIds.has(defaultId)) aliasTargets[key] = [defaultId];
    }
    // Only qualified alias words are dispatch-valid: an alias whose default was
    // version-gated out has no runnable target on the installed CLI, so
    // `aliasWords` mirrors the keys that resolved into `aliasTargets`.
    const aliasWords = Object.keys(aliasTargets);
    const state = catalog['state'];
    const stateModel = isPlainObject(state) && typeof state['model'] === 'string' ? state['model'] : undefined;
    const candidate: ClaudeModelCatalog = {
      fileName: name,
      fetchedAt,
      staleAt,
      models,
      aliasTargets,
      aliasWords,
      ...(stateModel !== undefined ? { stateModel } : {}),
    };
    if (best === null || fetchedAt > best.fetchedAt) best = candidate;
  }
  return best;
}

/** Build one claude entry from a parsed Claude Code catalog cache. */
function buildClaudeCatalogEntry(catalog: ClaudeModelCatalog, now: number): CatalogWorkerEntry {
  const live = dedup([...catalog.models.map((m) => m['id']), ...catalog.aliasWords, ...CLAUDE_BUILTIN_ALIASES]);
  const aliases = dedup([...catalog.aliasWords, ...CLAUDE_BUILTIN_ALIASES]);
  const opusTarget = catalog.aliasTargets['opus']?.[0];
  const selected =
    catalog.stateModel !== undefined && live.includes(catalog.stateModel)
      ? catalog.stateModel
      : opusTarget !== undefined && live.includes(opusTarget)
        ? opusTarget
        : live[0];
  const details: NonNullable<CatalogWorkerEntry['details']> = {};
  for (const model of catalog.models) {
    const id = model['id'];
    const detail: NonNullable<CatalogWorkerEntry['details']>[string] = {};
    if (typeof model['name'] === 'string') detail.label = model['name'];
    const runtime = isPlainObject(model['runtime']) ? model['runtime'] : {};
    if (typeof runtime['family'] === 'string') detail.family = runtime['family'];
    if (model['section'] === 'main' || model['section'] === 'overflow') detail.section = model['section'];
    if (typeof runtime['max_input_tokens'] === 'number' && Number.isFinite(runtime['max_input_tokens'])) detail.maxContextTokens = runtime['max_input_tokens'];
    if (typeof runtime['max_output_tokens'] === 'number' && Number.isFinite(runtime['max_output_tokens'])) detail.maxOutputTokens = runtime['max_output_tokens'];
    if (Array.isArray(runtime['effort_levels']) && runtime['effort_levels'].length > 0 && runtime['effort_levels'].every((v) => typeof v === 'string')) {
      detail.effortLevels = runtime['effort_levels'] as string[];
    }
    if (typeof runtime['default_effort'] === 'string') detail.defaultEffort = runtime['default_effort'];
    const thinking = isPlainObject(model['thinking']) ? model['thinking'] : {};
    if (typeof thinking['type'] === 'string') detail.thinking = thinking['type'];
    if (Array.isArray(runtime['capabilities']) && runtime['capabilities'].every((v) => typeof v === 'string')) {
      detail.capabilities = runtime['capabilities'] as string[];
    }
    if (typeof model['min_claude_code_version'] === 'string') detail.minCliVersion = model['min_claude_code_version'];
    if (model['fast_mode'] !== undefined) detail.fastMode = true;
    if (isPlainObject(model['notice']) && typeof model['notice']['text'] === 'string') detail.usageNotice = model['notice']['text'];
    const multipliers: Record<string, number> = {};
    let recommended: string | undefined;
    if (Array.isArray(thinking['effort_options'])) {
      for (const raw of thinking['effort_options']) {
        if (!isPlainObject(raw) || typeof raw['id'] !== 'string') continue;
        const badge = isPlainObject(raw['badge']) ? raw['badge'] : {};
        if (typeof badge['message'] !== 'string') continue;
        if (badge['message'] === 'Recommended') recommended = raw['id'];
        const match = badge['message'].match(/(\d+(?:\.\d+)?)×/);
        if (match) multipliers[raw['id']] = Number(match[1]);
      }
    }
    if (Object.keys(multipliers).length > 0) detail.usageMultiplierAtLeast = multipliers;
    if (recommended !== undefined) detail.recommendedEffort = recommended;
    details[id] = detail;
  }
  const stale = now > catalog.staleAt + 7 * DAY_MS;
  return {
    live,
    source: `Claude Code model catalog ~/.claude/cache/model-catalog/${catalog.fileName} (fetched ${new Date(catalog.fetchedAt).toISOString()})`,
    probed: false,
    ...(selected !== undefined ? { default: selected } : {}),
    aliases,
    aliasTargets: catalog.aliasTargets,
    details,
    ...(stale ? { note: 'claude model catalog older than 7d' } : {}),
  };
}

// ---------------------------------------------------------------------------
// Codex models-cache enrichment
// ---------------------------------------------------------------------------

/**
 * Merge Codex's own `models_cache.json` metadata into an already-built codex
 * entry. Never throws; an unreadable/invalid cache changes nothing. Only
 * fields still undefined are filled, so the probe's `label` always wins.
 */
export function enrichCodexFromModelsCache(entry: CatalogWorkerEntry, cachePath?: string): void {
  const path = cachePath ?? join(homedir(), '.codex', 'models_cache.json');
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return;
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed['models'])) return;
  const bySlug = new Map<string, Record<string, unknown>>();
  for (const raw of parsed['models']) {
    if (!isPlainObject(raw) || typeof raw['slug'] !== 'string' || raw['slug'].length === 0) continue;
    if (!bySlug.has(raw['slug'])) bySlug.set(raw['slug'], raw);
  }
  const details: NonNullable<CatalogWorkerEntry['details']> = { ...(entry.details ?? {}) };
  let changed = false;
  for (const slug of entry.live) {
    const record = bySlug.get(slug);
    if (!record) continue;
    const detail = { ...(details[slug] ?? {}) };
    if (detail.effortLevels === undefined && Array.isArray(record['supported_reasoning_levels'])) {
      const levels = (record['supported_reasoning_levels'] as unknown[])
        .map((r) => (isPlainObject(r) ? r['effort'] : undefined))
        .filter((v): v is string => typeof v === 'string' && v.length > 0);
      if (levels.length > 0) { detail.effortLevels = levels; changed = true; }
    }
    if (detail.defaultEffort === undefined && typeof record['default_reasoning_level'] === 'string') {
      detail.defaultEffort = record['default_reasoning_level']; changed = true;
    }
    if (detail.priority === undefined && typeof record['priority'] === 'number' && Number.isFinite(record['priority'])) {
      detail.priority = record['priority']; changed = true;
    }
    if (detail.maxContextTokens === undefined && typeof record['context_window'] === 'number' && Number.isFinite(record['context_window'])) {
      detail.maxContextTokens = record['context_window']; changed = true;
    }
    if (detail.inputModalities === undefined && Array.isArray(record['input_modalities'])) {
      const modalities = record['input_modalities'].filter((v): v is string => typeof v === 'string');
      if (modalities.length > 0) { detail.inputModalities = modalities; changed = true; }
    }
    details[slug] = detail;
  }
  if (changed) entry.details = details;
}

/** null = file unreadable/unparseable; [] = parseable but no configured keys. */
function readClaudeSettingsKeys(text: string | null): string[] | null {
  if (text === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  const modelSettings = parsed['modelSettings'];
  if (!isPlainObject(modelSettings)) return null;
  return Object.keys(modelSettings).filter((key) => !CLAUDE_EXCLUDE.includes(key)).sort();
}

interface ZaiCredits { input: number; cachedInput: number; output: number }
interface ZaiPricing { credits: Record<string, ZaiCredits>; offPeakFactor?: number; peakWindowUtc?: string }

function cleanCell(raw: string): string {
  return raw
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\u00a0/g, ' ')
    .trim();
}

/** Promotional strikethrough cells (`~~2.3~~ 1.15`) price at the LAST number. */
function parseMultiplier(cell: string): number | null {
  const numbers = cell.match(/\d+(?:\.\d+)?/g);
  return numbers && numbers.length > 0 ? Number(numbers[numbers.length - 1]) : null;
}

/** Parse the `Input Multiplier` table on the z.ai devpack overview page. */
export function parseZaiCreditTable(html: string): ZaiPricing | null {
  const tables = Array.from(html.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi), (m) => m[1]);
  const table = tables.find((inner) => /<th\b[^>]*>[^<]*Input Multiplier/i.test(inner));
  if (!table) return null;
  const credits: Record<string, ZaiCredits> = {};
  for (const row of table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    if (/<th\b/i.test(row[1])) continue;
    const cells = Array.from(row[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi), (c) => cleanCell(c[1]));
    if (cells.length < 3) continue;
    const values = cells.slice(-3).map(parseMultiplier);
    if (values.some((v) => v === null)) continue; // em-dash MCP rows are not model rows
    const productCell = cells[cells.length - 4]; // the cell right before the three multipliers
    if (productCell === undefined) continue;
    const product = productCell
      .split(/\r?\n/)[0]
      .trim()
      .replace(/\\+$/, '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, '-');
    if (!ZAI_ID_RE.test(product)) continue;
    credits[product] = { input: values[0]!, cachedInput: values[1]!, output: values[2]! };
  }
  if (Object.keys(credits).length === 0) return null;
  const pricing: ZaiPricing = { credits };
  const offPeak = html.match(/off-peak[\s\S]{0,200}?charged at\s+(\d+(?:\.\d+)?)\s*%/i);
  if (offPeak) pricing.offPeakFactor = Number(offPeak[1]) / 100;
  const peak = html.match(/(?:Monday to Friday|Mon-Fri)[^\n]*?(\d{1,2}):(\d{2})\s*[\u2013\u2014-]\s*(\d{1,2}):(\d{2})[\s\S]{0,160}?UTC\+(\d{1,2})/i);
  if (peak) {
    const offset = Number(peak[5]);
    const utcHour = (hour: number): string => String((((hour - offset) % 24) + 24) % 24).padStart(2, '0');
    pricing.peakWindowUtc = `Mon-Fri ${utcHour(Number(peak[1]))}:${peak[2]}-${utcHour(Number(peak[3]))}:${peak[4]}`;
  }
  return pricing;
}

async function fetchZaiDocs(url: string, opts: BuildCatalogOptions): Promise<string | null> {
  if (opts.zaiDocsFetch) {
    try {
      return await opts.zaiDocsFetch(url);
    } catch {
      return null;
    }
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ZAI_FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal });
    return response.ok ? await response.text() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Fetch + parse the z.ai credit table once. A failed fetch adds nothing. */
async function loadZaiPricing(opts: BuildCatalogOptions): Promise<ZaiPricing | null> {
  try {
    const body = await fetchZaiDocs(opts.zaiDocsUrl ?? ZAI_DOCS_URL, opts);
    return body === null ? null : parseZaiCreditTable(body);
  } catch {
    return null; // pricing is optional — a docs-page drift never fails the pass
  }
}

/** Per-build memo: the docs fetch happens AT MOST ONCE for every worker. */
interface ZaiPricingMemo { loaded: boolean; pricing: ZaiPricing | null }
function memoizedZaiPricing(memo: ZaiPricingMemo, opts: BuildCatalogOptions): Promise<ZaiPricing | null> {
  if (!memo.loaded) {
    memo.loaded = true;
    return loadZaiPricing(opts).then((pricing) => { memo.pricing = pricing; return pricing; });
  }
  return Promise.resolve(memo.pricing);
}

function withCredits(detail: ProbeDetail, pricing: ZaiPricing, credits: ZaiCredits): ProbeDetail {
  return {
    ...detail,
    credits,
    ...(pricing.offPeakFactor !== undefined ? { offPeakFactor: pricing.offPeakFactor } : {}),
    ...(pricing.peakWindowUtc !== undefined ? { peakWindowUtc: pricing.peakWindowUtc } : {}),
  };
}

/** zclaude: credits are keyed by bare plan id, stored on live [1m] rows + aliases. */
function applyZaiCredits(entry: CatalogWorkerEntry, pricing: ZaiPricing | null): void {
  if (!pricing) return;
  try {
    const details: Record<string, ProbeDetail> = { ...(entry.details ?? {}) };
    let changed = false;
    for (const id of dedup([...entry.live, ...(entry.aliases ?? [])])) {
      const credits = pricing.credits[stripContextVariant(id)];
      if (!credits) continue;
      details[id] = withCredits(details[id] ?? {}, pricing, credits);
      changed = true;
    }
    if (changed) entry.details = details;
  } catch {
    // optional enrichment
  }
}

/** opencode/kilo `*-coding-plan` ids: the model part after the first `/`
 *  carries the credit row; no per-token price is ever written for these. */
function applyZaiPlanCredits(workers: Record<string, CatalogWorkerEntry>, pricing: ZaiPricing | null): void {
  if (!pricing) return;
  for (const workerName of MODELS_DEV_WORKERS) {
    const entry = workers[workerName];
    if (!entry) continue;
    try {
      const details: Record<string, ProbeDetail> = { ...(entry.details ?? {}) };
      let changed = false;
      for (const id of dedup([...entry.live, ...(entry.aliases ?? [])])) {
        const slash = id.indexOf('/');
        if (slash === -1 || !/-coding-plan$/.test(id.slice(0, slash))) continue;
        const model = id.slice(slash + 1);
        const credits = pricing.credits[model] ?? pricing.credits[stripContextVariant(model)];
        if (!credits) continue;
        details[id] = withCredits(details[id] ?? {}, pricing, credits);
        changed = true;
      }
      if (changed) entry.details = details;
    } catch {
      // optional enrichment — one worker failing never stops the pass
    }
  }
}

// ---------------------------------------------------------------------------
// ONE relative-cost rule for every priced id (z.ai branch removed, 2026-11-28)
// ---------------------------------------------------------------------------

type PriceClass = 'per-token' | 'credits';

function classOf(detail: ProbeDetail | undefined): PriceClass | null {
  if (!detail) return null;
  if (finite(detail.inputPerM) && finite(detail.outputPerM)) return 'per-token';
  const c = detail.credits;
  if (c && finite(c.input) && finite(c.cachedInput) && finite(c.output)) return 'credits';
  return null;
}

function blendOf(detail: ProbeDetail): number {
  if (classOf(detail) === 'per-token') return detail.inputPerM! + 2 * detail.outputPerM!;
  return detail.credits!.input + 2 * detail.credits!.output;
}

/** Apply within-worker within-class ratios last; drop stale ratios on unpriced ids. */
export function applyRelativeCost(workers: Record<string, CatalogWorkerEntry>): void {
  for (const [worker, entry] of Object.entries(workers)) {
    const details: Record<string, ProbeDetail> = { ...(entry.details ?? {}) };
    let changed = false;
    const members = dedup([...entry.live, ...(entry.aliases ?? [])]).filter((id) => classOf(details[id]) !== null);
    for (const kind of ['per-token', 'credits'] as const) {
      const group = members.filter((id) => classOf(details[id]) === kind);
      if (group.length === 0) continue;
      const shipped = SHIPPED_PROFILES.workerDefaults[worker];
      const reference = entry.default !== undefined && group.includes(entry.default)
        ? entry.default
        : shipped !== undefined && group.includes(shipped)
          ? shipped
          : group[0];
      const denominator = blendOf(details[reference]);
      if (!finite(denominator) || denominator === 0) continue;
      for (const id of group) {
        details[id] = { ...details[id], relativeCost: Number((blendOf(details[id]) / denominator).toFixed(3)) };
        changed = true;
      }
    }
    // A stale ratio with no price behind it is never carried forward.
    for (const [id, detail] of Object.entries(details)) {
      if ('relativeCost' in detail && classOf(detail) === null) {
        const cleaned: ProbeDetail = { ...detail };
        delete cleaned.relativeCost;
        details[id] = cleaned;
        changed = true;
      }
    }
    // Never turn an absent `details` block into `{}` — shape-wrong / unpriced
    // workers must stay exactly as they were.
    if (changed) entry.details = details;
  }
}

/** Parse agy `models` output: `Fetching available models...` banner, then `<id>\t<label>` per line. */
export function parseAgyModels(stdout: string): { live: string[]; details: Record<string, { label: string }> } {
  const live: string[] = [];
  const details: Record<string, { label: string }> = {};
  const seen = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const tabIdx = trimmed.indexOf('\t');
    if (tabIdx === -1) continue; // skip lines without a TAB (banner, prose)
    const id = trimmed.slice(0, tabIdx).trim();
    const label = trimmed.slice(tabIdx + 1).trim();
    if (!id || /\s/.test(id)) continue; // skip empty or whitespace-containing ids
    if (seen.has(id)) continue; // first-seen order
    seen.add(id);
    live.push(id);
    details[id] = { label };
  }
  return { live, details };
}

/** Build the catalog file only (no skipped detail). */
export async function buildModelCatalog(opts: BuildCatalogOptions = {}): Promise<ModelCatalogFile> {
  return (await buildModelCatalogDetailed(opts)).file;
}

/** Build the catalog. Never throws: config read failures yield an empty
 * catalog; a single worker failing to resolve is skipped with a note.
 */
export async function buildModelCatalogDetailed(opts: BuildCatalogOptions = {}): Promise<BuildCatalogResult> {
  const now = opts.now ?? Date.now();
  const home = opts.home ?? paHome();
  const configPath = opts.configPath ?? join(home, 'config.yaml');
  const catalogPath = opts.catalogPath ?? join(home, 'model-catalog.json');
  const logsDir = opts.logsDir ?? join(home, 'logs');
  const generatedAt = new Date(now).toISOString();
  const skipped: Array<{ worker: string; reason: string }> = [];
  const zaiMemo: ZaiPricingMemo = { loaded: false, pricing: null };
  const getZaiPricing = (): Promise<ZaiPricing | null> => memoizedZaiPricing(zaiMemo, opts);

  const roster = readRoster(configPath);
  const previous = await readModelCatalog(catalogPath);
  const resolveProbe =
    opts.probe ??
    ((cli: string): Promise<string | null> => {
      const entry = PROBED_CLIS[cli];
      if (!entry) return Promise.resolve(null);
      return spawnProbe(cli, entry.args, entry.timeoutMs);
    });

  const workers: Record<string, CatalogWorkerEntry> = {};
  const deprecated: ModelCatalogFile['deprecated'] = {};

  for (const entry of roster) {
    try {
      const resolved = await resolveEntry(entry, resolveProbe, previous?.workers[entry.name], now, opts, getZaiPricing);
      if (resolved === undefined) continue; // no catalog for this worker — silently absent
      workers[entry.name] = resolved.entry;
      deprecated[entry.name] = await deriveDeprecated(entry, [...resolved.entry.live, ...(resolved.entry.aliases ?? [])], logsDir, now);
    } catch (err) {
      skipped.push({ worker: entry.name, reason: err instanceof Error ? err.message : String(err) });
    }
  }

  // B. models.dev enrichment (opencode + kilo only). It is fetched only when at
  // least one of those workers resolved, so a zclaude-only build never reaches
  // the network; a null registry still records an honest per-entry note.
  const modelsDev = workers.opencode || workers.kilo ? await loadModelsDev(opts, home, now) : null;
  enrichFromModelsDev(workers, modelsDev, now);

  // C. One docs fetch per build, applied to zclaude (above) AND to the coding-
  // plan ids on the opencode/kilo rows. A failed docs fetch adds nothing. No
  // coding-plan ids ⇒ no extra fetch at all (tests never reach the network).
  const hasCodingPlanIds = MODELS_DEV_WORKERS.some((name) => {
    const entry = workers[name];
    if (!entry) return false;
    return [...entry.live, ...(entry.aliases ?? [])].some((id) => {
      const slash = id.indexOf('/');
      return slash !== -1 && /-coding-plan$/.test(id.slice(0, slash));
    });
  });
  applyZaiPlanCredits(workers, hasCodingPlanIds ? await getZaiPricing() : null);

  // D. The single relative-cost rule runs LAST, after all price sources.
  applyRelativeCost(workers);

  const file: ModelCatalogFile = { version: 1, generatedAt, workers, deprecated };
  const counts: Record<string, { live: number; deprecated: number }> = {};
  for (const [worker, entry] of Object.entries(file.workers)) {
    counts[worker] = { live: entry.live.length, deprecated: Object.keys(file.deprecated[worker] ?? {}).length };
  }
  // Flag live ids no capabilities source knows — runtime overlay first, then
  // the shipped seed (read from `home` so the opts.home override is honored).
  // These degrade safely (no strengths) and need operator authoring.
  const runtime = readModelCapabilitiesFile(modelCapabilitiesPath(home));
  const uncapabilityed = uncapabilityedLiveIds(file, runtime, SHIPPED_PROFILES.models);
  return { file, skipped, detail: { counts, skipped, uncapabilityed } };
}

/** Per-worker resolution. Undefined = no catalog entry for this worker. */
async function resolveEntry(
  entry: RosterEntry,
  probe: (cli: string) => Promise<string | null>,
  previous: CatalogWorkerEntry | undefined,
  now: number,
  opts: BuildCatalogOptions,
  zaiPricing: () => Promise<ZaiPricing | null>,
): Promise<{ entry: CatalogWorkerEntry } | undefined> {
  // 1. Live probe class.
  const probedCfg = PROBED_CLIS[entry.name];
  if (probedCfg) {
    const stdout = await probe(entry.name);
    // A probe that exited 0 but parsed to NO ids (output drift, a banner
    // where the list should be) is a failed probe, not an empty lineup: an
    // empty live set would retire every model and, on the settings page,
    // drop the worker's catalog (and its free flags) entirely. It takes the
    // same stale-cache fallback as a spawn failure.
    const parsed = stdout !== null ? parseProbeStdout(stdout, probedCfg.parse) : null;
    if (parsed !== null && parsed.live.length > 0) {
      const result: CatalogWorkerEntry = {
        live: parsed.live,
        source: `live probe: ${entry.name} ${probedCfg.args.join(' ')}`,
        probed: true,
        aliases: parsed.aliases,
        details: parsed.details,
        ...(parsed.aliasTargets !== undefined ? { aliasTargets: parsed.aliasTargets } : {}),
      };
      if (entry.name === 'codex') {
        // The configured default is only authoritative when the probe actually
        // listed that model; otherwise leave `default` unset (no invented id).
        const configured = readCodexConfigModel(opts.codexConfigPath);
        if (configured !== undefined && parsed.live.includes(configured)) result.default = configured;
        enrichCodexFromModelsCache(result, opts.codexModelsCachePath);
      }
      return { entry: result };
    }
    if (previous && Array.isArray(previous.live) && previous.live.length > 0) {
      // The cached lineup keeps its per-id facts: aliases, aliasTargets and
      // details (label/family/free/pricing) describe the SAME ids as `live`.
      // Dropping them (pre-2026-11-15) turned one failed devin probe into a
      // catalog where every model read paid (no Free/Paid split on the Models
      // page, no per-effort prices), family slugs resurfaced as model rows,
      // aliases lost their free-only inheritance and isDevinPaidModelRefusal
      // lost its evidence. Only shape-valid fields are carried.
      return {
        entry: carryPrevious(
          previous,
          `stale cached lineup from the previous catalog (probe failed ${new Date(now).toISOString()})`,
          'live probe failed; showing the last known lineup rather than an empty set',
        ),
      };
    }
    return undefined; // nothing cached — no invented lineup
  }

  // 2. Resolver-cache class (zclaude). The cache is produced by the launcher's
  //    own resolver — the catalog reads the SAME file, never a separate probe.
  const resolverCfg = RESOLVER_CACHE_CLIS[entry.name];
  if (resolverCfg) {
    const cachePath = entry.name === 'zclaude' ? (opts.zclaudeCachePath ?? resolverCfg.cachePath) : resolverCfg.cachePath;
    let text: string | null = null;
    if (cachePath) {
      try {
        text = readFileSync(cachePath, 'utf8');
      } catch {
        text = null;
      }
    }
    const cache = text !== null ? parseResolverCache(text) : null;
    if (cache) {
      const built = buildResolverEntry(cache, now);
      applyZaiCredits(built, await zaiPricing());
      return { entry: built };
    }
    if (previous && Array.isArray(previous.live) && previous.live.length > 0) {
      return {
        entry: carryPrevious(
          previous,
          `stale cached lineup from the previous catalog (resolver cache unreadable ${new Date(now).toISOString()})`,
          'resolver cache unreadable; showing the last known lineup rather than an empty set',
        ),
      };
    }
    // No cache and no carry ⇒ declared config values below (no invented ids).
  }

  // 3. CLI-catalog class (claude): the model catalog cache Claude Code itself
  //    keeps. Unreadable ⇒ previous-catalog carry, then the settings.json class
  //    below as a fallback — never an empty live set.
  if (entry.name === 'claude') {
    const catalog = readClaudeModelCatalog(opts.claudeCatalogDir, opts.claudeVersionFile);
    if (catalog) {
      return { entry: buildClaudeCatalogEntry(catalog, now) };
    }
    if (previous && Array.isArray(previous.live) && previous.live.length > 0) {
      return {
        entry: carryPrevious(
          previous,
          `stale cached lineup from the previous catalog (Claude Code model catalog unreadable ${new Date(now).toISOString()})`,
          'Claude Code model catalog unreadable; showing the last known lineup rather than an empty set',
        ),
      };
    }
    // No catalog and no carry ⇒ fall through to the settings.json class below.
  }

  // 4. Settings-dynamic class (claude fallback): fresh read every run.
  if (entry.name === 'claude') {
    const settingsPath = opts.claudeSettingsPath ?? join(homedir(), '.claude', 'settings.json');
    let text: string | null = null;
    try {
      text = readFileSync(settingsPath, 'utf8');
    } catch {
      text = null;
    }
    const keys = readClaudeSettingsKeys(text);
    if (keys !== null) {
      return {
        entry: {
          live: dedup([...keys, ...CLAUDE_LADDER]),
          source: `~/.claude/settings.json modelSettings (read ${new Date(now).toISOString()}) + Claude Code alias ladder (--help-verified 2026-07-22); bonsai-2-27b excluded (never a real model)`,
          probed: false,
          default: 'opus',
        },
      };
    }
    if (previous && Array.isArray(previous.live) && previous.live.length > 0) {
      return {
        entry: carryPrevious(
          previous,
          `stale cached lineup from the previous catalog (settings.json unreadable ${new Date(now).toISOString()})`,
          'settings.json unreadable; showing the last known lineup rather than an empty set',
        ),
      };
    }
    return {
      entry: {
        live: [...CLAUDE_LADDER],
        source: `Claude Code alias ladder (--help-verified 2026-07-22); settings.json unreadable ${new Date(now).toISOString()}`,
        probed: false,
        default: 'opus',
        note: 'settings.json unreadable',
      },
    };
  }

  // 5. Static dated catalog class — copies `default` + `aliases` (Q2+Q7) so the
  //    per-worker default and aliases are resolvable from the written catalog
  //    without re-deriving.
  const staticEntry = STATIC_CATALOGS[entry.name];
  if (staticEntry)
    return {
      entry: {
        live: [...staticEntry.live],
        source: staticEntry.source,
        probed: false,
        default: staticEntry.default,
        aliases: staticEntry.aliases,
      },
    };

  // 6. Declared config values verbatim — never invent names. A worker with no
  //    declared values gets NO entry (an empty live set would deprecate everything).
  if (entry.declaredModels.length > 0) {
    return {
      entry: { live: [...entry.declaredModels], source: 'config values (unverified lineup)', probed: false },
    };
  }

  return undefined;
}

/**
 * Visible-but-not-live ids for one worker: config `values:` ∪ the
 * tunables-observed run-metadata scan, minus the resolved live set. Declared
 * beats observed for `lastSource`. A live id is never deprecated.
 */
async function deriveDeprecated(
  entry: RosterEntry,
  live: string[],
  logsDir: string,
  now: number,
): Promise<ModelCatalogFile['deprecated'][string]> {
  const out: ModelCatalogFile['deprecated'][string] = {};
  const liveSet = new Set(live);
  const lastSeenAt = new Date(now).toISOString();
  const observed = await readObservedTunableValues(
    { name: entry.name, tunables: entry.tunables } as unknown as WorkerConfig,
    'model',
    { dir: logsDir, now },
  );
  for (const id of entry.declaredModels) {
    if (!liveSet.has(id)) out[id] = { lastSeenAt, lastSource: 'declared' };
  }
  for (const id of observed) {
    if (liveSet.has(id)) continue;
    if (out[id]) continue; // declared wins
    out[id] = { lastSeenAt, lastSource: 'observed' };
  }
  return out;
}

// ---------------------------------------------------------------------------
// The declared job
// ---------------------------------------------------------------------------

export const cliModelCatalogJob: MaintenanceJob = {
  name: 'cli-model-catalog',
  host: 'pa',
  everyMs: DAY_MS,
  description:
    "Daily (idle-gated): resolve each configured CLI worker's CURRENT model lineup — live probe (opencode `models`, kilo `models --verbose` with its own per-model prices and metadata, codex `debug models`, devin `models`), models.dev prices/metadata for OpenCode and Kilo (30-day cache), resolver-cache read (zclaude, including z.ai credit multipliers from the devpack overview applied once per build to coding-plan providers), Claude Code model-catalog read (claude), codex models-cache read, or a static dated catalog — plus config values / observed run metadata, and write ~/.pa/model-catalog.json with live sets, aliases, defaults and per-worker relative costs for the Models settings page.",
  destructive: false,
  shedWhenDegraded: true,
  targets: [], // writes only its own output file — own-state, not retention
  runWhen: 'idle',
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    const { file, detail } = await buildModelCatalogDetailed({ now: ctx.now });
    // Keep the previous catalogue beside the new one so a lineup change can be
    // diffed after a refresh (2026-12-04 leftover).
    const catalogOut = modelCatalogPath();
    const previousOut = catalogOut.replace(/\.json$/, '.previous.json');
    try {
      if (existsSync(catalogOut)) copyFileSync(catalogOut, previousOut);
    } catch { /* best-effort */ }
    await writeFileAtomic(modelCatalogPath(), `${JSON.stringify(file, null, 2)}\n`);
    // F2 (2026-12-04): the job's own result carries the content-health signal, so
    // `pa maintenance status` shows what the last run actually resolved.
    return { touched: Object.keys(file.workers).length, detail: { ...detail, health: catalogContentHealth(file) } };
  },
};
