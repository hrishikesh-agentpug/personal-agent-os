import type { ThreadRecord } from '../../../pa/dist/src/lib/lane-engine/thread-store.js';
import type { LaneRunVerdict } from '../../../pa/dist/src/lib/lane-engine/lane-liveness.js';
import { CAP_BUSY_PARK_REASON, CONTENTION_PARK_REASON } from '../../../pa/dist/src/lib/lane-engine/park-reasons.js';
import { TERMINAL_TASK_STATES } from './ledger.js';

export const STATUS_DETAIL_TEXT = {
  'received': 'Received — deciding where it goes',
  'transcribing': 'Turning your recording into text',
  'handed-off': 'Handed off — waiting to start',
  'queued-behind-conversation': 'Waiting for your earlier message in this conversation to finish',
  'queued-lane-full': 'Waiting for a free spot — other requests are running',
  'parked-no-workers': 'Waiting to start: no assistant is available right now',
  'recovering': 'Recovering after an interruption',
  'waiting-memory': 'Waiting to start: the computer is short on memory',
  'waiting-slot': 'Waiting to start: other tasks are using every worker',
  'starting': 'Starting',
  'starting-slow': 'Starting is taking longer than usual',
  'retrying-after-failed-start': 'Starting again after a failed start',
  'redispatched': 'Starting again after the earlier run stopped',
  'working': 'Working on it',
  'finishing': 'Finishing up',
  'awaiting-answer': 'Waiting for your answer',
} as const;

function isBusySlotReason(lastError: string | undefined): boolean {
  return lastError !== undefined
    && (lastError.startsWith(CAP_BUSY_PARK_REASON) || lastError.startsWith(CONTENTION_PARK_REASON));
}

export type StatusDetailKind = keyof typeof STATUS_DETAIL_TEXT;
export type LaneStatusKind = Exclude<StatusDetailKind, 'received' | 'transcribing' | 'handed-off' | 'awaiting-answer'>;

export interface LaneTaskStatus { kind: LaneStatusKind; since: string }
export interface StatusDetail { kind: StatusDetailKind; text: string; since: string }

interface LaneStatusSlice {
  statuses: Map<string, LaneTaskStatus>;
  generation: number;
}
const laneStatusMap = new Map<string, LaneStatusSlice>();
let laneStatusGeneration = 0;

export function publishLaneStatuses(key: string, statuses: ReadonlyMap<string, LaneTaskStatus>): void {
  laneStatusGeneration += 1;
  laneStatusMap.set(key, { statuses: new Map(statuses), generation: laneStatusGeneration });
}

export function laneStatusFor(taskId: string): LaneTaskStatus | undefined {
  let best: LaneStatusSlice | undefined;
  for (const slice of laneStatusMap.values()) {
    if (slice.statuses.has(taskId)) {
      if (!best || slice.generation > best.generation) best = slice;
    }
  }
  return best?.statuses.get(taskId);
}

export function _resetLaneStatusesForTest(): void {
  laneStatusMap.clear();
  laneStatusGeneration = 0;
}

export function deriveStatusDetail(
  task: { state: string; updated_at: string },
  lane: LaneTaskStatus | undefined
): StatusDetail | null {
  if (TERMINAL_TASK_STATES.has(task.state)) return null;

  if (task.state === 'awaiting_input') {
    return { kind: 'awaiting-answer', text: STATUS_DETAIL_TEXT['awaiting-answer'], since: task.updated_at };
  }

  if (lane) {
    return { kind: lane.kind, text: STATUS_DETAIL_TEXT[lane.kind], since: lane.since };
  }

  const stateToKind: Record<string, StatusDetailKind | null> = {
    'received': 'received',
    'transcribing': 'transcribing',
    'routed': 'handed-off',
    'running': 'working',
  };
  const kind = stateToKind[task.state];
  if (kind) {
    return { kind, text: STATUS_DETAIL_TEXT[kind], since: task.updated_at };
  }
  return null;
}

export interface ComputeLaneTaskStatusesInput {
  records: ThreadRecord[];
  verdicts: ReadonlyMap<string, LaneRunVerdict>;
  conversationOf: (rec: ThreadRecord) => string | undefined;
  maxRunning: number;
  nowMs: number;
  startDeadlinePrefix: string;
}

export function computeLaneTaskStatuses(input: ComputeLaneTaskStatusesInput): Map<string, LaneTaskStatus> {
  const { records, verdicts, conversationOf, maxRunning, nowMs, startDeadlinePrefix } = input;
  const result = new Map<string, LaneTaskStatus>();

  // THREAD-RECORD statuses (running|queued|done|failed|cancelled), not task states: the thread-record wave owns this set (allowlisted in src/tests/task-state-copies.test.ts).
  const terminalStates = new Set(['done', 'failed', 'cancelled', 'transcribe_failed']);
  const nonTerminalNonChat = records.filter(
    (rec) => !terminalStates.has(rec.status) && rec.lane !== 'chat'
  );

  const sorted = [...nonTerminalNonChat].sort((a, b) => b.n - a.n);

  const covered = new Set<string>();

  for (const rec of sorted) {
    for (const taskId of rec.voiceTaskIds ?? []) {
      if (covered.has(taskId)) continue;
      covered.add(taskId);

      if (rec.status === 'queued') {
        const parkedUntil = rec.parkedUntil ? (Date.parse(rec.parkedUntil) || 0) : 0;
        const unavailableParks = rec.unavailableParks ?? 0;

        if (parkedUntil > nowMs && unavailableParks > 0) {
          // Busy-slot parks (cap / contention) are NOT "no assistant": workers
          // are healthy, every slot is taken. Legacy records (no parkKind)
          // classify by the park reason the executor wrote into lastError.
          const busySlot = rec.parkKind !== undefined
            ? rec.parkKind !== 'wall'
            : isBusySlotReason(rec.lastError);
          result.set(taskId, { kind: busySlot ? 'waiting-slot' : 'parked-no-workers', since: rec.updatedAt });
        } else if (parkedUntil > nowMs && rec.lastError?.startsWith('restart-parked:')) {
          result.set(taskId, { kind: 'recovering', since: rec.updatedAt });
        } else {
           const convKey = conversationOf(rec);
           if (convKey !== undefined) {
             const hasRunningSameConv = records.some(
               (r) => r.status === 'running' && r.lane !== 'chat' && conversationOf(r) === convKey
             );
            if (hasRunningSameConv) {
              result.set(taskId, { kind: 'queued-behind-conversation', since: rec.createdAt });
              continue;
            }
          }
          if (rec.redispatchOf) {
            result.set(taskId, { kind: 'redispatched', since: rec.createdAt });
          } else if (rec.attempts >= 1 && rec.lastError?.startsWith(startDeadlinePrefix)) {
            result.set(taskId, { kind: 'retrying-after-failed-start', since: rec.createdAt });
          } else {
            const runningNonChatCount = records.filter(
              (r) => r.status === 'running' && r.lane !== 'chat'
            ).length;
            if (runningNonChatCount >= maxRunning) {
              result.set(taskId, { kind: 'queued-lane-full', since: rec.createdAt });
            } else {
              result.set(taskId, { kind: 'starting', since: rec.createdAt });
            }
          }
        }
      } else if (rec.status === 'running') {
        const verdict = verdicts.get(rec.id);
        if (verdict) {
          switch (verdict.kind) {
            case 'worker-live':
            case 'working': {
              const since = verdict.sinceMs !== undefined ? new Date(verdict.sinceMs).toISOString() : rec.updatedAt;
              result.set(taskId, { kind: 'working', since });
              break;
            }
            case 'finishing': {
              const since = verdict.sinceMs !== undefined ? new Date(verdict.sinceMs).toISOString() : rec.updatedAt;
              result.set(taskId, { kind: 'finishing', since });
              break;
            }
            case 'waiting': {
              const kind = verdict.cause === 'memory' ? 'waiting-memory' : 'waiting-slot';
              const since = verdict.sinceMs !== undefined ? new Date(verdict.sinceMs).toISOString() : rec.updatedAt;
              result.set(taskId, { kind, since });
              break;
            }
            case 'starting': {
              const kind = (rec.attempts >= 1 && rec.lastError?.startsWith(startDeadlinePrefix))
                ? 'retrying-after-failed-start'
                : rec.redispatchOf
                ? 'redispatched'
                : 'starting';
              const since = verdict.sinceMs !== undefined ? new Date(verdict.sinceMs).toISOString() : rec.updatedAt;
              result.set(taskId, { kind, since });
              break;
            }
            case 'start-overdue': {
              const since = verdict.sinceMs !== undefined ? new Date(verdict.sinceMs).toISOString() : rec.updatedAt;
              result.set(taskId, { kind: 'starting-slow', since });
              break;
            }
            case 'orphan': {
              const since = verdict.sinceMs !== undefined ? new Date(verdict.sinceMs).toISOString() : rec.updatedAt;
              result.set(taskId, { kind: 'recovering', since });
              break;
            }
            case 'unknown': {
              const sinceMs = (verdict as { sinceMs?: number }).sinceMs;
              const since = sinceMs !== undefined ? new Date(sinceMs).toISOString() : rec.updatedAt;
              result.set(taskId, { kind: 'working', since });
              break;
            }
            case 'not-running': {
              const sinceMs = (verdict as { sinceMs?: number }).sinceMs;
              const since = sinceMs !== undefined ? new Date(sinceMs).toISOString() : rec.updatedAt;
              result.set(taskId, { kind: 'working', since });
              break;
            }
          }
        } else {
          const since = rec.updatedAt;
          result.set(taskId, { kind: 'working', since });
        }
      }
    }
  }

  return result;
}