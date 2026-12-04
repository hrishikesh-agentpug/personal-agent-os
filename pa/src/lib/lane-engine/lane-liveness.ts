import type { ThreadRecord } from './thread-store.js';
import type { WorkerPidEntry } from '../../worker-pids.js';
import type { ProcessRecord } from '../../process-tree.js';
import { WORKER_START_DEADLINE_ERROR, resolveWorkerStartDeadlineMs } from '../worker-start.js';

export { WORKER_START_DEADLINE_ERROR, resolveWorkerStartDeadlineMs } from '../worker-start.js';

export const LANE_LIVENESS_GRACE_MS = 60_000;
export type LaneRunVerdict =
  | { kind: 'not-running' }
  | { kind: 'worker-live'; pid: number; sinceMs: number }
  | { kind: 'working'; sinceMs: number }
  | { kind: 'finishing'; sinceMs: number }
  | { kind: 'waiting'; cause: 'memory' | 'slot'; sinceMs: number; commitFreeMb?: number }
  | { kind: 'starting'; sinceMs: number }
  | { kind: 'start-overdue'; sinceMs: number }
  | { kind: 'orphan'; sinceMs: number }
  | { kind: 'unknown' };
export interface LaneRunEvidence {
  rec: ThreadRecord;
  resource: string;
  nowMs: number;
  startDeadlineMs: number;
  /** in-server truth (isThreadExecutionInFlight); undefined cross-process */
  inFlight?: boolean;
  /** findLiveWorkerPid result: number = live, null = consulted & none live, undefined = not consulted/unavailable */
  liveWorkerPid?: number | null | undefined;
}
/** '0_<n>' keys → `pwa-<key>-th<n>`; every other key → `topic-<key>-th<n>` (twin of vi laneResource and the bot's resourceFor).
 *  WP-2 (member-tenant leak fence, 2026-11-18): a member store key `0_<n>.t-<tenantId>` composes the same pwa template with
 *  the suffixed key in place (store-key grammar: lane-key.ts) — the resource STRING carries the suffix (worker-pids registry,
 *  liveness and kill all key off it); only its parsers widen. Negative-chat keys stay on the topic template, suffixed or not. */
export function laneResourceFor(key: string, n: number): string {
  const m = /^0_(\d+)(\.t-\d+)?$/.exec(key);
  if (m) return `pwa-0_${m[1]}${m[2] ?? ''}-th${n}`;
  return `topic-${key}-th${n}`;
}
/** Entries with skill === resource (and dispatchId match when both sides carry one); a pid counts when present in
 *  the snapshot AND (createdMs undefined OR createdMs >= Date.parse(entry.startedAt) - 5000). Checks entry.pid then
 *  entry.descendants. Returns the first live pid, null when none, undefined when snapshot.size === 0. */
export function findLiveWorkerPid(resource: string, dispatchId: string | undefined,
  entries: readonly WorkerPidEntry[], snapshot: ReadonlyMap<number, ProcessRecord>): number | null | undefined {
  if (snapshot.size === 0) return undefined;
  for (const entry of entries) {
    if (entry.skill !== resource) continue;
    if (dispatchId !== undefined && entry.dispatchId !== undefined && entry.dispatchId !== dispatchId) continue;
    const pid = entry.pid;
    if (pid !== undefined && snapshot.has(pid)) {
      const proc = snapshot.get(pid)!;
      if (proc.createdMs === undefined || proc.createdMs >= (entry.startedAt ? Date.parse(entry.startedAt) - 5000 : 0)) return pid;
    }
    for (const descPid of entry.descendants ?? []) {
      if (snapshot.has(descPid)) {
        const proc = snapshot.get(descPid)!;
        if (proc.createdMs === undefined || proc.createdMs >= (entry.startedAt ? Date.parse(entry.startedAt) - 5000 : 0)) return descPid;
      }
    }
  }
  return null;
}
export function classifyLaneRun(ev: LaneRunEvidence): LaneRunVerdict {
  const { rec, nowMs, startDeadlineMs, inFlight, liveWorkerPid } = ev;
  const G = LANE_LIVENESS_GRACE_MS;
  // #1
  if (rec.status !== 'running') return { kind: 'not-running' };
  // #2
  if (typeof liveWorkerPid === 'number') {
    const phase = rec.runState;
    return { kind: 'worker-live', pid: liveWorkerPid, sinceMs: phase?.runSeq === rec.runSeq ? Date.parse(phase.since) : Date.parse(rec.updatedAt) };
  }
  // #3
  const executorAlive = inFlight ?? (nowMs - Date.parse(rec.updatedAt) < G);
  if (!executorAlive) return { kind: 'orphan', sinceMs: Date.parse(rec.updatedAt) };
  // #4
  const phase = rec.runState?.runSeq === rec.runSeq ? rec.runState : undefined;
  if (!phase) return { kind: 'unknown' };
  // #5
  if (phase.phase === 'waiting-memory' || phase.phase === 'waiting-slot') {
    const cause = phase.phase === 'waiting-memory' ? 'memory' : 'slot';
    const result: any = { kind: 'waiting', cause, sinceMs: Date.parse(phase.since) };
    if (phase.commitFreeMb !== undefined) result.commitFreeMb = phase.commitFreeMb;
    return result;
  }
  // #6
  if (phase.phase === 'starting' && (startDeadlineMs === 0 || nowMs - Date.parse(phase.since) < startDeadlineMs + G)) {
    return { kind: 'starting', sinceMs: Date.parse(phase.since) };
  }
  // #7
  if (phase.phase === 'starting') {
    return { kind: 'start-overdue', sinceMs: Date.parse(phase.since) };
  }
  // #8
  if (phase.phase === 'worker-started' && liveWorkerPid === null && nowMs - Date.parse(phase.since) >= G) {
    return { kind: 'finishing', sinceMs: Date.parse(phase.since) };
  }
  // #9
  if (phase.phase === 'worker-started') {
    return { kind: 'working', sinceMs: Date.parse(phase.since) };
  }
  return { kind: 'unknown' };
}