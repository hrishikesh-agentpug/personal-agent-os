/** Detector memory of the release flow (build-spec 2.9, 10.3): `<PA_HOME>/flow/detector-state.json`.
 *  It carries what a detector must remember between cycles: which alarms stood at the last evaluation (the
 *  ladder pages when one still stands), failed-fetch counters, last-evaluation times, the saved ruleset
 *  `updated_at` values and the backup times the watch observed. The file is rewritten atomically. */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { flowDir } from './ledger.js';

export interface AlarmMemo { since: string; last: string; paged: boolean }

export interface DetectorState {
  v: 1;
  /** Alarms standing at the last evaluation, key `<detector>:<reason>`. */
  alarms: Record<string, AlarmMemo>;
  /** Consecutive failed reads per detector (off-host, freshness, public-state, rulesets). */
  failedFetches: Record<string, number>;
  /** Time (ISO) of the last evaluation per detector. */
  lastEval: Record<string, string>;
  /** Local date of the last daily run per daily check. */
  lastDay: Record<string, string>;
  /** Saved `updated_at` of each live ruleset, by expected short name. */
  rulesetsUpdatedAt: Record<string, string>;
  /** Time (ISO) of the last write-path probe. */
  lastProbe: string | null;
  /** Time (ISO) of the last `backup-done` status the watch saw, per machine. */
  backupSeen: Record<string, string>;
  /** Time (ms) a scan was last spawned, per approval tag. */
  scanSpawnedAtMs: Record<string, number>;
  /** Last peer-alive status write (ISO). */
  lastPeerAlive: string | null;
  /** Public shas already judged explained (bounded). */
  explained: string[];
  /** Last tip of each public ref the public-state detector judged explained. */
  seenTips: Record<string, string>;
}

export const detectorStatePath = (paHome: string): string => join(flowDir(paHome), 'detector-state.json');

export function emptyState(): DetectorState {
  return { v: 1, alarms: {}, failedFetches: {}, lastEval: {}, lastDay: {}, rulesetsUpdatedAt: {}, lastProbe: null, backupSeen: {}, scanSpawnedAtMs: {}, lastPeerAlive: null, explained: [], seenTips: {} };
}

const isRec = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** The saved state; a missing or damaged file reads as empty (a detector then starts its counters over). */
export function loadState(paHome: string): DetectorState {
  const out = emptyState();
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(detectorStatePath(paHome), 'utf8')); } catch { return out; }
  if (!isRec(raw)) return out;
  const rec = (k: string): Record<string, any> => (isRec(raw[k]) ? (raw[k] as Record<string, any>) : {});
  out.alarms = rec('alarms') as DetectorState['alarms'];
  out.failedFetches = rec('failedFetches');
  out.lastEval = rec('lastEval');
  out.lastDay = rec('lastDay');
  out.rulesetsUpdatedAt = rec('rulesetsUpdatedAt');
  out.backupSeen = rec('backupSeen');
  out.scanSpawnedAtMs = rec('scanSpawnedAtMs');
  out.lastProbe = typeof raw.lastProbe === 'string' ? raw.lastProbe : null;
  out.lastPeerAlive = typeof raw.lastPeerAlive === 'string' ? raw.lastPeerAlive : null;
  out.seenTips = rec('seenTips');
  out.explained = Array.isArray(raw.explained) ? raw.explained.filter((s): s is string => typeof s === 'string').slice(-500) : [];
  return out;
}

export function saveState(paHome: string, s: DetectorState): void {
  const p = detectorStatePath(paHome);
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...s, explained: s.explained.slice(-500) }, null, 2));
  renameSync(tmp, p);
}

export const stateExists = (paHome: string): boolean => existsSync(detectorStatePath(paHome));
