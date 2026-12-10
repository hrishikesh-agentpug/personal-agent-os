// Quota state, headroom and estimator (PT7, routing-policy-as-prose SPEC
// §2.10 + WP-RP4 §4.7).
//
// Per-worker quota files live at `paHome()/quota-state/<worker>.json`
// (schemaVersion 1). Writers: the quota-poll job (WP-RP6, source
// 'provider-api'), the codex stream recorder (WP-RP5, source 'stream') and
// this module's telemetry estimator (source 'estimate'). Readers: the fleet
// snapshot (WP-RP7), the audit (WP-RP15) and the CLI (WP-RP17).
//
// Headroom semantics (§2.10, decisions D3/D9): `unknown` changes NOTHING —
// scoring uses `unknown_headroom` and low headroom is a DEMOTE, never a ban,
// never a cooldown write. A FULL window (usedPct >= 100) is a different fact:
// a fresh measurement benches the worker until that window resets, in
// `worker-availability.ts` (operator directive 2026-12-04 — the measurement is
// the authority; a reading is trusted, never second-guessed).
//
// Every export is fault-tolerant: no IO fault ever throws to the caller.

import { createReadStream } from 'fs';
import { mkdir, readFile, readdir } from 'fs/promises';
import { createInterface } from 'readline';
import { join } from 'path';
import { paHome } from '../../paths.js';
import { writeFileAtomic } from '../atomic-write.js';
import { telemetryPath, type WorkerTelemetryRecord } from './telemetry.js';
import type { WorkerQuotaPlanEntry } from '../../types.js';

export interface QuotaWindow {
  /** Window length in minutes. `0` = the provider states when the window
   *  resets but not how long it is (devin's status line: "resets in 15h 57m"),
   *  so no length is invented. Readers only sort by it and test it against
   *  the weekly threshold; nothing divides by it. */
  minutes: number;
  label: string;
  usedPct: number;
  resetsAt: string | null;
  /** The quota pool this window belongs to, when one file carries several.
   *  A merged worker (agy: gemini models + claude/gpt "3p" models) has two
   *  pools with separate quotas; an unstamped window means "no pool known",
   *  which keeps the single-pool behavior. */
  pool?: 'gemini' | '3p';
  /** Which of the worker's models draw on this window. `'paid'` = only its
   *  paid models do; its free models keep running when the window is spent
   *  (devin: Free-tier models answered while the plan quota was exhausted,
   *  live probe 2026-11-07). Absent = every model draws on it. computeHeadroom
   *  discounts a SPENT paid window only when the caller asserts the worker
   *  really has a free model switched on (`{ freeModelsOn: true }`); callers
   *  that cannot assert it keep the plain max. */
  scope?: 'paid';
}

export interface QuotaStateFile {
  schemaVersion: 1;
  worker: string;
  at: string;
  source: 'provider-api' | 'stream' | 'estimate' | 'none';
  windows: QuotaWindow[];
  headroom: number | 'unknown';
  confidence: 'measured' | 'estimated' | 'unknown';
  note?: string;
  error?: string;
}

const MIN_MS = 60_000;
const DAY_MS = 86_400_000;
// Freshness limits per source (§2.10): a file older than its source's limit
// reads as 'unknown'. provider-api and estimate 60 min, stream 7 days.
const FRESH_LIMIT_MS: Record<QuotaStateFile['source'], number> = {
  'provider-api': 60 * MIN_MS,
  estimate: 60 * MIN_MS,
  stream: 7 * DAY_MS,
  none: 0,
};
// A file whose `source` is not one of the schema's values is wrong-schema:
// it reads as 'unknown' (computeHeadroom) and is skipped (readQuotaStates) —
// never freshness-exempt through an undefined FRESH_LIMIT_MS lookup.
const VALID_SOURCES: ReadonlySet<string> = new Set(['provider-api', 'stream', 'estimate', 'none']);

/** PT7 directory: `paHome()/quota-state`, resolved at RUN time. */
export function quotaStateDir(): string {
  return join(paHome(), 'quota-state');
}

/** Read every `<worker>.json` in the quota-state dir. Corrupt or
 *  wrong-schemaVersion files are skipped; a missing dir reads as {}. */
export async function readQuotaStates(dir?: string): Promise<Record<string, QuotaStateFile>> {
  const target = dir ?? quotaStateDir();
  const out: Record<string, QuotaStateFile> = {};
  let names: string[];
  try {
    names = (await readdir(target, { withFileTypes: true }))
      .filter((e) => e.isFile() && e.name.endsWith('.json'))
      .map((e) => e.name);
  } catch {
    return out;
  }
  for (const name of names) {
    try {
      const parsed = JSON.parse(await readFile(join(target, name), 'utf8')) as QuotaStateFile;
      if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== 1) continue;
      if (!VALID_SOURCES.has(parsed.source as string)) continue;
      const stem = name.slice(0, -'.json'.length);
      out[typeof parsed.worker === 'string' && parsed.worker ? parsed.worker : stem] = parsed;
    } catch {
      // corrupt file — skipped, never thrown
    }
  }
  return out;
}

/** Write one worker's PT7 file (mkdir -p). Fire-and-forget safe: an IO fault
 *  is swallowed, quota state is never load-bearing. */
export async function writeQuotaState(file: QuotaStateFile, dir?: string): Promise<void> {
  try {
    const target = dir ?? quotaStateDir();
    await mkdir(target, { recursive: true });
    await writeFileAtomic(join(target, `${file.worker}.json`), JSON.stringify(file));
  } catch {
    // best-effort — a failed quota write must never surface
  }
}

/**
 * Headroom = clamp(1 − max(live usedPct)/100, 0, 1), rounded to 2 decimals.
 * Windows whose `resetsAt` is non-null and ≤ now are dropped first; none
 * remaining → 'unknown'. A file older than its source's freshness limit
 * (provider-api/estimate 60 min, stream 7 days) or with an unparseable `at`
 * is 'unknown'. `source: 'none'` is always 'unknown'.
 *
 * POOLED files (2026-10-26): when every live window carries a `pool`, the max
 * is taken PER POOL and the best pool wins — headroom means "the share the
 * worker can still spend", and one exhausted pool does not bench a worker
 * whose other pool has room. Any live window without a pool keeps the plain
 * max-over-all-windows rule.
 *
 * PAID-SCOPE windows (2026-11-16 devin alignment): a SPENT (usedPct >= 100)
 * window stamped `scope: 'paid'` stops binding when `opts.freeModelsOn` is
 * true — the worker's free models keep answering, so scoring must not demote
 * what the Models page shows Ready. Only EXHAUSTED paid windows lose their
 * force (a partially used one is a real signal, mirroring statusFor); an
 * unscoped spent window is never discounted. If nothing remains after the
 * discount the answer is 'unknown' — the free capacity is real but unmetered,
 * and unknown changes nothing (D3/D9). Callers that cannot assert the
 * free-model state omit the flag and get the plain max, byte-identical.
 */
export interface ComputeHeadroomOpts {
  /** The worker's catalog knows a free model and prefs leave it on. */
  freeModelsOn?: boolean;
}

/**
 * True when `file` is a live measurement of the kind every consumer may trust:
 * a real source, a parseable stamp, and younger than that source's freshness
 * limit. The single freshness gate — computeHeadroom and the availability
 * seam's measured-exhaustion bench both read it, so the two can never disagree
 * about whether a file still speaks for the provider.
 */
export function quotaFileFresh(file: QuotaStateFile, nowMs: number): boolean {
  if (!file || typeof file !== 'object' || file.source === 'none') return false;
  const atMs = Date.parse(typeof file.at === 'string' ? file.at : '');
  if (Number.isNaN(atMs)) return false;
  const freshLimit = FRESH_LIMIT_MS[file.source];
  return freshLimit !== undefined && nowMs - atMs <= freshLimit;
}

export function computeHeadroom(file: QuotaStateFile, nowMs: number, opts?: ComputeHeadroomOpts): number | 'unknown' {
  if (!quotaFileFresh(file, nowMs)) return 'unknown';
  const live = (Array.isArray(file.windows) ? file.windows : []).filter(
    (w) => w && (w.resetsAt == null || Date.parse(w.resetsAt) > nowMs),
  );
  if (live.length === 0) return 'unknown';
  const effective = opts?.freeModelsOn === true
    ? live.filter((w) => !(w.scope === 'paid' && w.usedPct >= 100))
    : live;
  if (effective.length === 0) return 'unknown';
  let maxPct: number;
  const pooled = effective.every((w) => w.pool === 'gemini' || w.pool === '3p');
  if (pooled) {
    const perPool = new Map<string, number>();
    for (const w of effective) {
      const prev = perPool.get(w.pool as string);
      perPool.set(w.pool as string, prev === undefined ? w.usedPct : Math.max(prev, w.usedPct));
    }
    maxPct = Math.min(...perPool.values());
  } else {
    maxPct = Math.max(...effective.map((w) => w.usedPct));
  }
  if (typeof maxPct !== 'number' || Number.isNaN(maxPct)) return 'unknown';
  return Math.round(Math.min(1, Math.max(0, 1 - maxPct / 100)) * 100) / 100;
}

/** `<n>m|<n>h|<n>d` → minutes; anything else → undefined. */
export function parseWindowMinutes(s: string): number | undefined {
  const m = /^(\d+)(m|h|d)$/.exec(typeof s === 'string' ? s : '');
  if (!m) return undefined;
  const n = Number(m[1]);
  if (m[2] === 'm') return n;
  if (m[2] === 'h') return n * 60;
  return n * 1440;
}

// UTC anchor reset specs: `rolling`, `weekly:<0-6>@<HH>`, `monthly:<1-28>@<HH>`.
const WEEKLY_RE = /^weekly:([0-6])@(\d{1,2})$/;
const MONTHLY_RE = /^monthly:([1-9]|1\d|2[0-8])@(\d{1,2})$/;

function parseAnchorSpec(reset: string): { kind: 'weekly'; day: number; hour: number } | { kind: 'monthly'; dom: number; hour: number } | undefined {
  const w = WEEKLY_RE.exec(reset);
  if (w) {
    const hour = Number(w[2]);
    if (hour > 23) return undefined;
    return { kind: 'weekly', day: Number(w[1]), hour };
  }
  const mo = MONTHLY_RE.exec(reset);
  if (mo) {
    const hour = Number(mo[2]);
    if (hour > 23) return undefined;
    return { kind: 'monthly', dom: Number(mo[1]), hour };
  }
  return undefined;
}

/** Window start for a plan entry's reset spec at `nowMs`: `now − minutes` for
 *  `rolling` (minutes from `entry.window`), else the most recent UTC anchor
 *  (`weekly:<d>@<HH>`, `monthly:<dom>@<HH>`) ≤ now. Unparseable → undefined. */
export function planWindowStart(entry: WorkerQuotaPlanEntry, nowMs: number): number | undefined {
  const reset = typeof entry?.reset === 'string' ? entry.reset : '';
  if (reset === 'rolling') {
    const minutes = parseWindowMinutes(entry.window);
    return minutes === undefined ? undefined : nowMs - minutes * MIN_MS;
  }
  const spec = parseAnchorSpec(reset);
  if (!spec) return undefined;
  const now = new Date(nowMs);
  if (spec.kind === 'weekly') {
    const daysSince = (now.getUTCDay() - spec.day + 7) % 7;
    let start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysSince, spec.hour, 0, 0, 0);
    if (start > nowMs) start -= 7 * DAY_MS;
    return start;
  }
  let start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), spec.dom, spec.hour, 0, 0, 0);
  if (start > nowMs) start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, spec.dom, spec.hour, 0, 0, 0);
  return start;
}

/** When the plan window next resets: `null` for `rolling`, the next UTC anchor
 *  otherwise. Unparseable → undefined. */
export function planWindowResetsAt(entry: WorkerQuotaPlanEntry, nowMs: number): number | null | undefined {
  const reset = typeof entry?.reset === 'string' ? entry.reset : '';
  if (reset === 'rolling') return null;
  const spec = parseAnchorSpec(reset);
  if (!spec) return undefined;
  const start = planWindowStart(entry, nowMs);
  if (start === undefined) return undefined;
  const sd = new Date(start);
  if (spec.kind === 'weekly') return start + 7 * DAY_MS;
  return Date.UTC(sd.getUTCFullYear(), sd.getUTCMonth() + 1, spec.dom, spec.hour, 0, 0, 0);
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/**
 * §2.10 estimate row: sum this worker's telemetry lines inside each plan
 * window. `dispatches` = line count; `wall_minutes` = Σ durationMs / 60000;
 * `tokens` = Σ (inputTokens + outputTokens). `usedPct` is rounded to 1 dp;
 * `source: 'estimate'`, `confidence: 'estimated'`, and `note: 'lower bound'`
 * when any counted entry's unit is `wall_minutes`. A malformed plan entry
 * (unparseable window or reset, non-positive limit) is skipped, never
 * guessed. No plan (or an empty one) → `source: 'none'`.
 */
export function estimateQuota(
  worker: string,
  plan: WorkerQuotaPlanEntry[] | undefined,
  telemetryLines: WorkerTelemetryRecord[],
  nowMs: number,
): QuotaStateFile {
  const base: QuotaStateFile = {
    schemaVersion: 1,
    worker,
    at: new Date(nowMs).toISOString(),
    source: 'estimate',
    windows: [],
    headroom: 'unknown',
    confidence: 'estimated',
  };
  if (!Array.isArray(plan) || plan.length === 0) {
    return { ...base, source: 'none', headroom: 'unknown', confidence: 'unknown' };
  }
  const windows: QuotaWindow[] = [];
  let wallMinutesBound = false;
  for (const entry of plan) {
    if (!entry || typeof entry !== 'object') continue;
    const minutes = parseWindowMinutes(entry.window);
    if (minutes === undefined) continue;
    if (!(typeof entry.limit === 'number') || !(entry.limit > 0)) continue;
    const startMs = planWindowStart(entry, nowMs);
    if (startMs === undefined) continue;
    let dispatches = 0;
    let wallMinutes = 0;
    let tokens = 0;
    for (const line of Array.isArray(telemetryLines) ? telemetryLines : []) {
      if (!line || typeof line !== 'object' || line.worker !== worker) continue;
      const at = Date.parse(typeof line.at === 'string' ? line.at : '');
      if (Number.isNaN(at) || at < startMs || at > nowMs) continue;
      dispatches += 1;
      if (typeof line.durationMs === 'number') wallMinutes += line.durationMs / 60_000;
      if (typeof line.inputTokens === 'number') tokens += line.inputTokens;
      if (typeof line.outputTokens === 'number') tokens += line.outputTokens;
    }
    const used = entry.unit === 'dispatches' ? dispatches : entry.unit === 'wall_minutes' ? wallMinutes : tokens;
    const usedPct = round1((100 * used) / entry.limit);
    const resetsAtMs = planWindowResetsAt(entry, nowMs);
    windows.push({ minutes, label: entry.window, usedPct, resetsAt: resetsAtMs == null ? null : new Date(resetsAtMs).toISOString() });
    if (entry.unit === 'wall_minutes') wallMinutesBound = true;
  }
  const file: QuotaStateFile = {
    ...base,
    windows,
    headroom: computeHeadroom({ ...base, windows }, nowMs),
    ...(wallMinutesBound ? { note: 'lower bound' } : {}),
  };
  return file;
}

/**
 * Stream `model-router-telemetry.jsonl` (or `path`) and keep the parsed
 * `WorkerTelemetryRecord` lines whose `at` ≥ `sinceMs`. Malformed lines are
 * skipped. A missing or unreadable file yields [].
 */
export async function readTelemetryLines(sinceMs: number, path?: string): Promise<WorkerTelemetryRecord[]> {
  const target = path ?? telemetryPath();
  const out: WorkerTelemetryRecord[] = [];
  try {
    const rl = createInterface({ input: createReadStream(target, 'utf8'), crlfDelay: Infinity });
    for await (const line of rl) {
      const t = line.trim();
      if (!t) continue;
      try {
        const rec = JSON.parse(t) as WorkerTelemetryRecord;
        if (!rec || typeof rec !== 'object' || typeof rec.at !== 'string') continue;
        const at = Date.parse(rec.at);
        if (Number.isNaN(at) || at < sinceMs) continue;
        out.push(rec);
      } catch {
        // malformed line — skipped
      }
    }
  } catch {
    return out;
  }
  return out;
}
