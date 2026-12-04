/**
 * lane-adoption-state — the WP-I adoption store (2026-11-05, uniform-lane-lines
 * WP-I). An UNBOUND lane run (no tt-/vi- task binding in its registry line) is
 * surfaced once into the operator's inbox conversation and then ADOPTED: the
 * minted turn becomes the run's reporting turn, so the lane's subsequent
 * progress lines and its terminal outcome land in a conversation instead of
 * running invisibly. This file is that runId→turn binding.
 *
 * `~/.pa/lane-adoption.jsonl`, append-only, one JSON object per line:
 *
 *     {"laneId":"01-lane-filelock","taskId":"vi-00adopted0001","conversation":"0_0","startedAt":"...","adoptedAt":"...","refId":"s-..."}
 *
 * `laneId` is the registry's run identity (`LANE_LOG_DIR` basename) and is the
 * FIRST key on every line — the lane-side reader (lane.sh/lane-v2.sh's
 * `adopted_task_id`) finds its line with one plain `grep "\"laneId\":\"<id>\""`
 * and takes the LAST match (latest adoption wins: a relaunched run re-adopts,
 * and its newer line supersedes the dead run's).
 *
 * Why JSONL and not the escalation dedup's JSON-map idiom: this store has TWO
 * readers in TWO languages. A bash twin shares the format, so the format
 * belongs to the simplest reader — one grep per line — not to JSON.parse. The
 * escalation dedup (async-escalation-router-state.ts) is pa-only and keeps its
 * atomic-rewrite map.
 *
 * Frozen behaviours:
 *  - A missing or unreadable file reads as an empty map, never an error (the
 *    first run of a fresh install; a lost store costs at most one re-surface).
 *  - A malformed line is SKIPPED, never fatal, never guessed — and because the
 *    file is append-only, skipping a bad tail cannot lose earlier entries.
 *  - The latest line per laneId wins; there is no prune. Unbound runs are rare
 *    by construction (every conversation-bound launcher passes LANE_TASK_ID),
 *    so the store grows one line per defect-class run — pruning it would
 *    re-surface long-stable lane ids for no benefit.
 *  - `appendLaneAdoption` is a single small append (the repo's JSONL idiom),
 *    not an atomic rewrite: a crash mid-append costs at most a torn last line,
 *    which the tolerant reader skips.
 */

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { paHome } from '../../../paths.js';

/** One adoption: an unbound run bound to the turn its surface line minted. */
export interface LaneAdoptionEntry {
  /** The registry's laneId (the run identity). */
  laneId: string;
  /** The minted turn (`vi-<12 hex>`), or '' when the surface delivery carried
   *  no task id (attempt-not-success — the delivery DLQ owns the replay). */
  taskId: string;
  /** The conversation key the run was adopted into (the inbox lane). */
  conversation: string;
  /** The run's newest started-token ts AT ADOPTION — the identity witness the
   *  dedup compares a later registry read against (a strictly newer witness is
   *  a NEW run and surfaces again). '' when unknown at adoption. */
  startedAt: string;
  /** ISO instant of the adoption. */
  adoptedAt: string;
  /** The surface line's ref (`s-<12 hex>`), for `pa ref` traceability. */
  refId: string;
}

/** Resolved at CALL time, never import time — PA_HOME is a per-test
 *  override (the escalation-state convention). */
export function laneAdoptionStatePath(): string {
  return join(paHome(), 'lane-adoption.jsonl');
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asString(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** Tolerant read: latest line per laneId wins. Never throws. */
export function readLaneAdoptions(path: string): Map<string, LaneAdoptionEntry> {
  const map = new Map<string, LaneAdoptionEntry>();
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return map; // missing/unreadable — first run
  }
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj: unknown;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue; // torn or hand-mangled line — skipped, never fatal
    }
    if (!isPlainRecord(obj)) continue;
    const laneId = asString(obj.laneId);
    if (laneId === '') continue;
    map.set(laneId, {
      laneId,
      taskId: asString(obj.taskId),
      conversation: asString(obj.conversation),
      startedAt: asString(obj.startedAt),
      adoptedAt: asString(obj.adoptedAt),
      refId: asString(obj.refId),
    });
  }
  return map;
}

/** Append one adoption line. Fixed key order — `laneId` first, so the bash
 *  twin's `grep "\"laneId\":\"…\""` and this reader agree on the shape. */
export function appendLaneAdoption(path: string, entry: LaneAdoptionEntry): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(
    path,
    `${JSON.stringify({
      laneId: entry.laneId,
      taskId: entry.taskId,
      conversation: entry.conversation,
      startedAt: entry.startedAt,
      adoptedAt: entry.adoptedAt,
      refId: entry.refId,
    })}\n`,
    'utf8',
  );
}
