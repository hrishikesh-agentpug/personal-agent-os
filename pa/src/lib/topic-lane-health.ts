/**
 * Bot <-> pa cross-process contract for topic lane health (topic-lane wedge
 * wave, 2026-09-27). The Telegram bot's lane watchdog (projects/telegram-bot/
 * src/lane-watchdog.ts) writes this file on abandonment (mark) and on the
 * next completed turn in a marked lane (clear); the pa voice-inbox-fallback
 * job reads it to defer replays into a lane that is currently stalled. This
 * module is the ONLY reader and writer of the file's shape — the bot imports
 * its compiled pa/dist copy rather than re-implementing the parser.
 *
 * See plans/2026-09-27-topic-lane-wedge-SPEC.md §3.1 for the binding contract.
 */
import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { paHome } from '../paths.js';
import { writeJsonAtomic } from './atomic-write.js';
import { log } from './log.js';

export const TOPIC_LANE_HEALTH_FILENAME = 'topic-lane-health.json';
export const DEFAULT_LANE_STALL_HOLD_MS = 1_800_000; // 30 min
export const LANE_HEALTH_PRUNE_MS = 86_400_000; // 24 h — older entries dropped on every write

export interface TopicLaneStall {
  stalledAt: string; // ISO time the bot abandoned the turn
  stage: string; // lane-watchdog stage name at abandonment (spec §3.6)
  updateId: number;
  abandonments: number; // consecutive abandonments since the lane last completed a turn (>= 1)
}

export interface TopicLaneHealth {
  version: 1;
  lanes: Record<string, TopicLaneStall>;
}

function emptyHealth(): TopicLaneHealth {
  return { version: 1, lanes: {} };
}

/** join(paHome(), TOPIC_LANE_HEALTH_FILENAME) — evaluated per call (tests swap PA_HOME). */
export function topicLaneHealthPath(): string {
  return join(paHome(), TOPIC_LANE_HEALTH_FILENAME);
}

function parseEntry(raw: unknown): TopicLaneStall | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const stalledAt = r.stalledAt;
  const stage = r.stage;
  const updateId = r.updateId;
  if (typeof stalledAt !== 'string' || !Number.isFinite(Date.parse(stalledAt))) return undefined;
  if (typeof stage !== 'string') return undefined;
  if (typeof updateId !== 'number' || !Number.isFinite(updateId)) return undefined;
  const rawAbandonments = r.abandonments;
  const abandonments =
    typeof rawAbandonments === 'number' && Number.isFinite(rawAbandonments) ? rawAbandonments : 1;
  return { stalledAt, stage, updateId, abandonments };
}

function parseHealth(raw: string): TopicLaneHealth {
  const parsed = JSON.parse(raw);
  // §3.1: "Unreadable / corrupt / non-object -> the same empty value plus ONE
  // warn." A non-object top-level value (null, a string, a number, a
  // boolean) must therefore be treated the same as unparseable JSON — throw
  // so both callers' catch blocks log the single warn, instead of silently
  // returning empty.
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('topic lane health file is not an object');
  }
  const lanesRaw = (parsed as Record<string, unknown>).lanes;
  const lanes: Record<string, TopicLaneStall> = {};
  if (lanesRaw && typeof lanesRaw === 'object') {
    for (const [key, value] of Object.entries(lanesRaw as Record<string, unknown>)) {
      const entry = parseEntry(value);
      if (entry) lanes[key] = entry;
    }
  }
  return { version: 1, lanes };
}

/**
 * SYNC tolerant read (the fallback's replay arms read synchronously, like
 * readTopicThreadsFile). Missing file -> { version: 1, lanes: {} } with no
 * log. Unreadable / corrupt / non-object -> the same empty value plus ONE
 * warn. Per entry: dropped unless `stalledAt` parses (Date.parse finite),
 * `stage` is a string and `updateId` is a finite number; missing/invalid
 * `abandonments` reads as 1. Unknown top-level fields are ignored.
 */
export function readTopicLaneHealth(path?: string): TopicLaneHealth {
  const target = path ?? topicLaneHealthPath();
  if (!existsSync(target)) return emptyHealth();
  try {
    const raw = readFileSync(target, 'utf8');
    return parseHealth(raw);
  } catch {
    log('warn', 'topic-lane-health', 'topic lane health file unreadable; treating as empty');
    return emptyHealth();
  }
}

/**
 * Pure. Returns the entry iff holdMs > 0, the key exists, and
 * (nowMs - Date.parse(entry.stalledAt)) < holdMs (STRICT). Otherwise
 * undefined.
 */
export function activeLaneStall(
  h: TopicLaneHealth,
  topicKey: string,
  nowMs: number,
  holdMs: number,
): TopicLaneStall | undefined {
  if (holdMs <= 0) return undefined;
  const entry = h.lanes[topicKey];
  if (!entry) return undefined;
  const stalledAtMs = Date.parse(entry.stalledAt);
  if (!Number.isFinite(stalledAtMs)) return undefined;
  return nowMs - stalledAtMs < holdMs ? entry : undefined;
}

// Serialized read-modify-write through ONE module-level FIFO promise chain
// (calls land in call order).
let tail: Promise<void> = Promise.resolve();

async function readHealthAsync(target: string): Promise<TopicLaneHealth> {
  let raw: string;
  try {
    raw = await readFile(target, 'utf8');
  } catch {
    return emptyHealth();
  }
  try {
    return parseHealth(raw);
  } catch {
    log('warn', 'topic-lane-health', 'topic lane health file unreadable; treating as empty');
    return emptyHealth();
  }
}

function pruneOtherEntries(
  lanes: Record<string, TopicLaneStall>,
  keepKey: string,
  nowMs: number,
): Record<string, TopicLaneStall> {
  const pruned: Record<string, TopicLaneStall> = {};
  for (const [key, entry] of Object.entries(lanes)) {
    if (key === keepKey) continue;
    const stalledAtMs = Date.parse(entry.stalledAt);
    if (Number.isFinite(stalledAtMs) && nowMs - stalledAtMs >= LANE_HEALTH_PRUNE_MS) continue;
    pruned[key] = entry;
  }
  return pruned;
}

/**
 * Same FIFO. Sets lanes[topicKey] = { stalledAt, stage, updateId,
 * abandonments: prev + 1 }; drops every OTHER entry older than
 * LANE_HEALTH_PRUNE_MS; writes writeJsonAtomic(path, data, { spaces: 2 }).
 * NEVER rejects — any failure logs warn.
 */
export function markTopicLaneStalled(
  topicKey: string,
  stall: { stage: string; updateId: number; at?: Date },
): Promise<void> {
  const next = tail.then(async () => {
    const target = topicLaneHealthPath();
    try {
      const current = await readHealthAsync(target);
      const nowMs = Date.now();
      const prev = current.lanes[topicKey];
      const stalledAt = (stall.at ?? new Date()).toISOString();
      const lanes = pruneOtherEntries(current.lanes, topicKey, nowMs);
      lanes[topicKey] = {
        stalledAt,
        stage: stall.stage,
        updateId: stall.updateId,
        abandonments: (prev?.abandonments ?? 0) + 1,
      };
      const data: TopicLaneHealth = { version: 1, lanes };
      await writeJsonAtomic(target, data, { spaces: 2 });
    } catch (error) {
      log('warn', 'topic-lane-health', 'topic lane health write failed', { topicKey, op: 'mark', error });
    }
  });
  // Keep the tail alive regardless of outcome so later calls still queue
  // behind this one in call order.
  tail = next.catch(() => {});
  return next;
}

/**
 * Same FIFO. Deletes lanes[topicKey]; performs NO write (and never creates
 * the file) when the file is missing or the key is absent. Never rejects.
 */
export function clearTopicLaneStall(topicKey: string): Promise<void> {
  const next = tail.then(async () => {
    const target = topicLaneHealthPath();
    try {
      if (!existsSync(target)) return;
      const current = await readHealthAsync(target);
      if (!Object.prototype.hasOwnProperty.call(current.lanes, topicKey)) return;
      const lanes: Record<string, TopicLaneStall> = {};
      for (const [key, entry] of Object.entries(current.lanes)) {
        if (key !== topicKey) lanes[key] = entry;
      }
      const data: TopicLaneHealth = { version: 1, lanes };
      await writeJsonAtomic(target, data, { spaces: 2 });
    } catch (error) {
      log('warn', 'topic-lane-health', 'topic lane health write failed', { topicKey, op: 'clear', error });
    }
  });
  tail = next.catch(() => {});
  return next;
}

/** Test-only: reset the FIFO tail. */
export function _resetTopicLaneHealthForTest(): void {
  tail = Promise.resolve();
}
