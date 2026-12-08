/** Public-write lock of the Mac publisher (build-spec 2.3): `<PA_HOME>/flow/public-write.lock` =
 *  `{holder, pid, host, atMs}`. Created atomically (temp file + hard link, so a reader never sees a partial
 *  file), stale when the pid is not alive or `atMs` is over 8 h old, released only by the same holder,
 *  re-entrant for the same holder string. */
import { linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import { hostname } from 'os';
import { join } from 'path';
import { flowDir } from './ledger.js';
import { sleepMs } from './run-git.js';

export interface LockInfo { holder: string; pid: number; host: string; atMs: number }
export const LOCK_STALE_MS = 8 * 3_600_000;
export const lockPath = (paHome: string): string => join(flowDir(paHome), 'public-write.lock');

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

function readLock(paHome: string): LockInfo | null | 'corrupt' {
  let raw: string;
  try { raw = readFileSync(lockPath(paHome), 'utf8'); } catch { return null; }
  try {
    const o = JSON.parse(raw) as LockInfo;
    if (typeof o.holder === 'string' && typeof o.pid === 'number' && typeof o.atMs === 'number') return { holder: o.holder, pid: o.pid, host: String(o.host ?? ''), atMs: o.atMs };
  } catch { /* corrupt */ }
  return 'corrupt';
}

export function isStale(l: LockInfo | 'corrupt', nowMs: number): boolean {
  if (l === 'corrupt') return true;
  if (nowMs - l.atMs > LOCK_STALE_MS) return true;
  // A pid is only meaningful on the host that wrote it.
  return l.host === hostname() || l.host === '' ? !pidAlive(l.pid) : false;
}

export type AcquireResult = { ok: true; reentrant: boolean } | { ok: false; holder: string; pid: number };

function tryCreate(paHome: string, info: LockInfo): boolean {
  mkdirSync(flowDir(paHome), { recursive: true });
  const tmp = `${lockPath(paHome)}.${process.pid}.${Math.floor(Math.random() * 1e9)}.tmp`;
  writeFileSync(tmp, JSON.stringify(info));
  try { linkSync(tmp, lockPath(paHome)); return true; } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  } finally { try { unlinkSync(tmp); } catch { /* gone */ } }
}

/** Replace the lock file in one step (temp file + rename), so a reader never sees a partial file. */
function rewriteLock(paHome: string, info: LockInfo): void {
  const tmp = `${lockPath(paHome)}.${process.pid}.${Math.floor(Math.random() * 1e9)}.tmp`;
  writeFileSync(tmp, JSON.stringify(info));
  try { renameSync(tmp, lockPath(paHome)); } finally { try { unlinkSync(tmp); } catch { /* renamed */ } }
}

/** Remove a lock file judged stale (content `judged`). It is first moved aside under a unique name; when the
 *  moved file is not the judged one (another process replaced the lock meanwhile), it is put back. */
function removeStale(paHome: string, judged: LockInfo | 'corrupt'): void {
  const aside = `${lockPath(paHome)}.stale-${process.pid}-${Math.floor(Math.random() * 1e9)}`;
  try { renameSync(lockPath(paHome), aside); } catch { return; /* raced: gone already */ }
  let moved: LockInfo | null | 'corrupt' = 'corrupt';
  try {
    const raw = readFileSync(aside, 'utf8');
    try {
      const o = JSON.parse(raw) as LockInfo;
      moved = typeof o.holder === 'string' && typeof o.pid === 'number' && typeof o.atMs === 'number' ? { holder: o.holder, pid: o.pid, host: String(o.host ?? ''), atMs: o.atMs } : 'corrupt';
    } catch { moved = 'corrupt'; }
  } catch { moved = null; }
  if (moved !== null && JSON.stringify(moved) !== JSON.stringify(judged)) {
    try { linkSync(aside, lockPath(paHome)); } catch { /* a new lock exists: it stands */ }
  }
  try { unlinkSync(aside); } catch { /* gone */ }
}

/** Acquire the lock for `holder`, waiting up to `waitSec`. A stale lock is taken over. Re-entry by the same
 *  holder string refreshes the stamp only: the pid stays the outer holder's, so the lock does not turn stale
 *  when an inner process (`pa flow publish --lock-holder <h>`) exits. */
export async function acquireLock(paHome: string, holder: string, pid: number, waitSec: number, nowMs: () => number = Date.now): Promise<AcquireResult> {
  const end = nowMs() + waitSec * 1000;
  for (;;) {
    const info: LockInfo = { holder, pid, host: hostname(), atMs: nowMs() };
    if (tryCreate(paHome, info)) return { ok: true, reentrant: false };
    const cur = readLock(paHome);
    if (cur !== null && cur !== 'corrupt' && cur.holder === holder && !isStale(cur, nowMs())) {
      rewriteLock(paHome, { ...cur, atMs: nowMs() });
      return { ok: true, reentrant: true };
    }
    if (cur === null) continue; // released meanwhile
    if (cur === 'corrupt' || isStale(cur, nowMs())) {
      // Take over: only remove the file when it still holds the stale content just judged.
      removeStale(paHome, cur);
      continue;
    }
    if (nowMs() >= end) return { ok: false, holder: cur.holder, pid: cur.pid };
    await sleepMs(Math.min(1000, Math.max(50, end - nowMs())));
  }
}

export type ReleaseResult = 'released' | 'not-held';
/** Release only when `holder` holds it. */
export function releaseLock(paHome: string, holder: string): ReleaseResult {
  const cur = readLock(paHome);
  if (cur === null || cur === 'corrupt' || cur.holder !== holder) return 'not-held';
  try { unlinkSync(lockPath(paHome)); } catch { return 'not-held'; }
  return 'released';
}

export type LockStatus = { held: false } | { held: true; info: LockInfo; ageMin: number };
/** A stale lock reads as not held. */
export function lockStatus(paHome: string, nowMs: number = Date.now()): LockStatus {
  const cur = readLock(paHome);
  if (cur === null || isStale(cur, nowMs)) return { held: false };
  if (cur === 'corrupt') return { held: false };
  return { held: true, info: cur, ageMin: Math.max(0, Math.floor((nowMs - cur.atMs) / 60_000)) };
}
