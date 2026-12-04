/**
 * Filing state for the systemic-failure detectors (the 2026-09-28 systemic-failure spec, §3.5).
 *
 * Cross-language contract: TS writer (the self-improver process, via systemic-findings.ts),
 * TS + Python readers (D10, weekly_digest.py). File: `<paHome>/systemic-findings.json`.
 * The daily alert-census job never writes it — only the self-improver does.
 */
import { readFile } from 'fs/promises';
import { join } from 'path';
import { writeJsonAtomic } from './atomic-write.js';
import { toIST } from '../ist.js';
import type { SystemicConfig } from './systemic-types.js';

export const SYSTEMIC_STATE_FILE = 'systemic-findings.json';

export interface SystemicFamilyState {
  firstSeen?: string;
  lastSeen?: string;
  nights: string[];             // local calendar dates, unique, ascending, last 14 kept
  lastCount?: number;
  lastDisposition?: string;
  filedAt?: string;
  stem?: string;
}
export interface SystemicClusterState {
  firstComplaintAt: string;
  filedAt?: string;
  stem?: string;
}
export interface SystemicState {
  version: 1;
  lastWindowUntil?: string;
  families: Record<string, SystemicFamilyState>;
  clusters: Record<string, SystemicClusterState>;
}

export function emptySystemicState(): SystemicState {
  return { version: 1, families: {}, clusters: {} };
}

function statePath(ph: string): string {
  return join(ph, SYSTEMIC_STATE_FILE);
}

/** Missing file ⇒ empty, corrupt:false. Unparseable/version!==1/non-object ⇒ empty, corrupt:true.
 *  Never throws — a corrupt state file must not take down the nightly self-improver run. */
export async function readSystemicState(ph: string): Promise<{ state: SystemicState; corrupt: boolean }> {
  let raw: string;
  try {
    raw = await readFile(statePath(ph), 'utf8');
  } catch {
    return { state: emptySystemicState(), corrupt: false };
  }
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed) || parsed.version !== 1) {
      return { state: emptySystemicState(), corrupt: true };
    }
    return {
      state: {
        version: 1,
        lastWindowUntil: typeof parsed.lastWindowUntil === 'string' ? parsed.lastWindowUntil : undefined,
        families: typeof parsed.families === 'object' && parsed.families !== null && !Array.isArray(parsed.families) ? parsed.families : {},
        clusters: typeof parsed.clusters === 'object' && parsed.clusters !== null && !Array.isArray(parsed.clusters) ? parsed.clusters : {},
      },
      corrupt: false,
    };
  } catch {
    return { state: emptySystemicState(), corrupt: true };
  }
}

export async function writeSystemicState(ph: string, state: SystemicState): Promise<void> {
  await writeJsonAtomic(statePath(ph), state);
}

/** Window since the last SENT report, clamped to [windowHours, maxCatchupHours] before now. */
export function computeDetectorWindow(nowMs: number, lastWindowUntil: string | undefined, cfg: SystemicConfig): { sinceMs: number; untilMs: number } {
  const H = 3_600_000;
  const defaultSince = nowMs - cfg.windowHours * H;
  const floorSince = nowMs - cfg.maxCatchupHours * H;
  const last = lastWindowUntil !== undefined ? Date.parse(lastWindowUntil) : NaN;
  const sinceMs = Number.isFinite(last) ? Math.max(floorSince, Math.min(defaultSince, last)) : defaultSince;
  return { sinceMs, untilMs: nowMs };
}

/** YYYY-MM-DD in the configured timezone (default UTC) for an arbitrary epoch ms. */
export function istDateOf(ms: number): string {
  const ist = toIST(new Date(ms));
  const y = ist.getUTCFullYear();
  const m = String(ist.getUTCMonth() + 1).padStart(2, '0');
  const d = String(ist.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function previousIsoDate(dateStr: string): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const ms = Date.UTC(y, m - 1, d) - 86_400_000;
  const prev = new Date(ms);
  return `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, '0')}-${String(prev.getUTCDate()).padStart(2, '0')}`;
}

/** Counts back from `todayIst` while each previous local day is present in `nights`; 0 when
 *  `todayIst` itself is absent from `nights`. */
export function consecutiveNights(nights: readonly string[], todayIst: string): number {
  const set = new Set(nights);
  if (!set.has(todayIst)) return 0;
  let count = 1;
  let cursor = todayIst;
  for (;;) {
    const prev = previousIsoDate(cursor);
    if (!set.has(prev)) break;
    count++;
    cursor = prev;
  }
  return count;
}

/** Drops families whose lastSeen is older than 30 days and clusters whose
 *  filedAt (or firstComplaintAt when unfiled) is older than 60 days. Pure. */
export function pruneSystemicState(state: SystemicState, nowMs: number): SystemicState {
  const FAMILY_MAX_AGE_MS = 30 * 86_400_000;
  const CLUSTER_MAX_AGE_MS = 60 * 86_400_000;

  const families: Record<string, SystemicFamilyState> = {};
  for (const [key, fam] of Object.entries(state.families)) {
    const lastSeenMs = fam.lastSeen !== undefined ? Date.parse(fam.lastSeen) : NaN;
    if (Number.isFinite(lastSeenMs) && nowMs - lastSeenMs > FAMILY_MAX_AGE_MS) continue;
    families[key] = fam;
  }

  const clusters: Record<string, SystemicClusterState> = {};
  for (const [key, cl] of Object.entries(state.clusters)) {
    const anchor = cl.filedAt ?? cl.firstComplaintAt;
    const anchorMs = anchor !== undefined ? Date.parse(anchor) : NaN;
    if (Number.isFinite(anchorMs) && nowMs - anchorMs > CLUSTER_MAX_AGE_MS) continue;
    clusters[key] = cl;
  }

  return { ...state, families, clusters };
}
