/**
 * condition-resume-watch — the rearm-chain watchdog (G2 of
 * plans/2026-10-18-callback-intersection-DIAGNOSIS.md).
 *
 * An armed condition-resume (~/.pa/condition-resume/*.json, status "active")
 * only continues because each fired worker turn runs `rearm`/`resolve` and
 * mints the next reminder. That fired turn is a single point of silent
 * failure: a turn that dies with zero output (the AI-477 way) or is lost at
 * the pop-first injection seam leaves the row "active" with NO next reminder
 * — the loop stops permanently and silently. This job is the supervision the
 * module docstring says does not exist.
 *
 * Every 5 min it READS every state file and flags a row STALLED when its
 * newest history event is `checked` (a worker was asked to run the check and
 * reported back) older than max(2 x check_in_minutes, 120) minutes with no
 * newer `rearmed`/`resolved` event — i.e. the rearm chain broke after the
 * last check. The 120-minute floor keeps a 1-minute check interval from
 * storming the pager.
 *
 * On a stalled row it pages the operator ONCE per row per UTC day through
 * the same quiet voice-inbox card lane-progress-watch uses
 * (task_complete.py --create --quiet). Dedup state lives in
 * ~/.pa/condition-resume-watch.json (`{lastCarded: {<rowKey>: isoDate}}`);
 * a failed page still stamps the day — one page per row per day, never a
 * 5-minute retry storm when the card transport is down. Page text is plain
 * operator language: the check-in's label, that it stopped responding after
 * its last check, and that arming it again needs a word from the operator —
 * NO ids, NO paths.
 *
 * The job NEVER writes the state files (the G3 last-writer-wins hazard —
 * these files are unlocked whole-file read-modify-write, and a sweep writing
 * them concurrently with worker turns could clobber a `resolve`). Read-only
 * over them; its only write is its own dedup state file.
 *
 * Fail-open
 * per file: any unreadable/corrupt state file is skipped with a warn; the
 * pass never throws.
 */

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { paHome } from '../../../paths.js';
import { log } from '../../log.js';
import { defaultCardFn, type CardRequest } from './lane-progress-watch.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';

const MODULE = 'condition-resume-watch';
const MINUTE = 60_000;

export const JOB_EVERY_MS = 5 * MINUTE;
/** Stall threshold floor: a 1-minute check interval must not page every 5 min. */
export const STALL_FLOOR_MINUTES = 120;

/** Stall window for a row: max(2 x check_in_minutes, 120) minutes. A missing
 *  or non-positive check_in_minutes degrades to the 120-minute floor (and the
 *  caller warns) — the row stays supervised instead of being silently blind. */
export function stallThresholdMs(checkInMinutes: unknown): number {
  const n = Number(checkInMinutes);
  const scaled = Number.isFinite(n) && n > 0 ? 2 * n : 0;
  return Math.max(scaled, STALL_FLOOR_MINUTES) * MINUTE;
}

/** Tolerant timestamp parse: ISO with Z or a numeric offset — the python
 *  writer's stamped-offset shape, a non-UTC "+HH:MM" offset with 6-digit
 *  fractional seconds included, and the
 *  space-separated shape all normalize through Date.parse or one regex
 *  retry. Returns undefined when unparseable — the caller skips the row
 *  rather than paging on partial evidence. */
export function parseTsMs(value: unknown): number | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const raw = value.trim();
  const direct = Date.parse(raw);
  if (Number.isFinite(direct)) return direct;
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)\.(\d+)(Z|[+-]\d{2}:?\d{2})?$/.exec(raw);
  if (m) {
    const frac = m[3].slice(0, 3).padEnd(3, '0');
    const secs = m[2].includes(':') ? m[2] : `${m[2]}:00`;
    const zone = m[4] ?? 'Z';
    const ms = Date.parse(`${m[1]}T${secs}.${frac}${zone}`);
    if (Number.isFinite(ms)) return ms;
  }
  return undefined;
}

export interface ConditionResumeRowLike {
  id?: unknown;
  label?: unknown;
  status?: unknown;
  check_in_minutes?: unknown;
  history?: unknown;
}

export interface StalledCheckIn {
  /** Dedup key: the row id, falling back to the state-file name. */
  key: string;
  label: string;
  lastCheckedMs: number;
}

/** Evaluate ONE parsed state file. Returns the stalled-check-in descriptor
 *  when the row is stalled, undefined when it is healthy, not active, or
 *  skipped (corrupt shape, unparseable history timestamp, no history — a row
 *  with no history was never checked and still has its armed reminder in
 *  flight, so it is NEVER paged). Unparseable timestamps skip the whole row:
 *  never page on partial evidence. */
export function findStalledRow(raw: unknown, now: number, fallbackKey: string): StalledCheckIn | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const row = raw as ConditionResumeRowLike;
  if (row.status !== 'active') return undefined;
  if (!Array.isArray(row.history)) return undefined; // no history -> never paged

  const events: { event: string; atMs: number }[] = [];
  for (const h of row.history as unknown[]) {
    const ev = (h as { event?: unknown } | null)?.event;
    const atMs = parseTsMs((h as { at?: unknown } | null)?.at);
    if (typeof ev !== 'string' || atMs === undefined) {
      log('warn', MODULE, 'unparseable history event — skipping row', { id: row.id ?? fallbackKey });
      return undefined;
    }
    events.push({ event: ev, atMs });
  }
  if (events.length === 0) return undefined;

  events.sort((a, b) => b.atMs - a.atMs);
  const newest = events[0];
  if (newest.event !== 'checked') return undefined;

  const n = Number(row.check_in_minutes);
  if (!Number.isFinite(n) || n <= 0) {
    log('warn', MODULE, 'missing/invalid check_in_minutes — using the 2 h stall floor', { id: row.id ?? fallbackKey });
  }
  if (now - newest.atMs <= stallThresholdMs(row.check_in_minutes)) return undefined;

  // With newest-by-time semantics a newer rearmed/resolved cannot exist, but
  // the explicit guard keeps the predicate honest if history ever carries
  // equal/out-of-order timestamps.
  const superseded = events.some(
    (e) => (e.event === 'rearmed' || e.event === 'resolved') && e.atMs > newest.atMs
  );
  if (superseded) return undefined;

  const label =
    typeof row.label === 'string' && row.label.trim() ? row.label.trim() : 'a scheduled check-in';
  return { key: typeof row.id === 'string' && row.id ? row.id : fallbackKey, label, lastCheckedMs: newest.atMs };
}

function cardFor(s: StalledCheckIn): CardRequest {
  return {
    title: `Scheduled check-in stopped: ${s.label}`,
    short:
      `The "${s.label}" check-in stopped responding after its last check, so it will not fire again on its own. ` +
      `Nothing was changed — say the word and it can be armed again.`,
    long:
      `The scheduled check-in "${s.label}" stopped responding after its last check — ` +
      `whatever should have re-armed it did not run, so it will not fire again on its own.\n` +
      `Nothing was changed. Say the word and it can be armed again.`,
  };
}

export interface ConditionResumeWatchDeps {
  /** Directory holding the *.json state files. Default join(paHome(), 'condition-resume'). */
  conditionResumeDirFn?: () => string;
  /** Dedup state path. Default join(paHome(), 'condition-resume-watch.json'). */
  statePathFn?: () => string;
  cardFn?: (req: CardRequest) => Promise<boolean>;
}

interface WatchState {
  lastCarded: Record<string, string>;
}

function readWatchState(path: string): WatchState {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    const lastCarded = (parsed as { lastCarded?: unknown } | null)?.lastCarded;
    if (lastCarded && typeof lastCarded === 'object' && !Array.isArray(lastCarded)) {
      return { lastCarded: lastCarded as Record<string, string> };
    }
  } catch {
    /* missing/corrupt -> empty */
  }
  return { lastCarded: {} };
}

function utcDayOf(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

export async function runConditionResumeWatch(
  ctx: MaintenanceJobContext,
  deps: ConditionResumeWatchDeps = {}
): Promise<MaintenanceJobResult> {
  const dir = deps.conditionResumeDirFn?.() ?? join(paHome(), 'condition-resume');
  const statePath = deps.statePathFn?.() ?? join(paHome(), 'condition-resume-watch.json');
  const cardFn = deps.cardFn ?? ((req: CardRequest) => defaultCardFn(req, true));
  const now = ctx.now;

  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return { touched: 0, detail: { stalled: 0 } }; // absent dir — nothing armed to watch
  }

  const stalled: StalledCheckIn[] = [];
  for (const f of files) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(dir, f), 'utf8'));
      const hit = findStalledRow(parsed, now, f.replace(/\.json$/, ''));
      if (hit) stalled.push(hit);
    } catch (err) {
      log('warn', MODULE, 'unreadable condition-resume state file — skipped', {
        file: f,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (stalled.length === 0) {
    return { touched: 0, detail: { stalled: 0 } };
  }

  const state = readWatchState(statePath);
  const today = utcDayOf(now);
  let paged = 0;
  const pagedKeys: string[] = [];
  for (const s of stalled) {
    if (state.lastCarded[s.key] === today) continue;
    // Stamp BEFORE the attempt: one page per row per day even when the card
    // transport fails — the next UTC day retries naturally, never sooner.
    state.lastCarded[s.key] = today;
    pagedKeys.push(s.key);
    try {
      if (await cardFn(cardFor(s))) paged += 1;
    } catch (err) {
      log('warn', MODULE, 'card fn threw', {
        key: s.key,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (pagedKeys.length > 0) {
    try {
      writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    } catch (err) {
      log('warn', MODULE, 'failed to write the dedup state file', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { touched: paged, detail: { stalled: stalled.length, paged, keys: pagedKeys } };
}

export const conditionResumeWatchJob: MaintenanceJob = {
  name: 'condition-resume-watch',
  host: 'pa',
  everyMs: JOB_EVERY_MS,
  description:
    'Rearm-chain watchdog (G2, callback-intersection diagnosis): every 5 min, READ-ONLY over ' +
    '~/.pa/condition-resume/*.json — an active row whose newest history event is `checked` older than ' +
    'max(2 x check_in_minutes, 120) min with no newer `rearmed`/`resolved` has a broken rearm chain (its ' +
    'fired worker turn died silently) and would never fire again. On a finding it creates ONE quiet ' +
    'voice-inbox card per row per UTC day (task_complete.py --create --quiet, plain operator language, ' +
    'no ids or paths); dedup is ~/.pa/condition-resume-watch.json, a failed page still stamps the day. ' +
    'Never writes the state files (G3 last-writer-wins hazard). ' +
    'Non-destructive, never shed.',
  destructive: false,
  shedWhenDegraded: false,
  targets: [],
  runWhen: 'always',
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    return runConditionResumeWatch(ctx, {});
  },
};
