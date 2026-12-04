// Rung-3 fail-open worker picker (unified-routing-brain phase 0, WP-0C).
//
// Single source for the "pick the first healthy, non-manual_only, non-banned
// worker in config-order rank" rule used by the implicit fail-open floors
// AND the routing-failure fallback lane (R4). Pure, no I/O — callers own the
// single getWorkerHealthSnapshot read and pass the map in.
//
// Rule: walk `table` in config order; keep a row when its worker (1) is a
// member of `workers`, (2) is not `manual_only: true`, (3) has a health
// entry that is not cooling down and has zero consecutive failures (a
// missing entry is treated as unknown = ineligible), (4) is not in
// `banned`, and (5) is not cli-disabled in deps.prefs (WP-B 2026-11-04;
// only checked when deps is present). Dedupe by worker — the first
// surviving row wins and its `model` rides through when present. Demoted
// workers are stable-partitioned to the tail (never dropped) after the
// eligibility filter.

import type { ModelRouterPolicyRow } from '../../types.js';
import { resolveHopModel } from './model-resolution.js';
import type { ModelResolutionDeps } from './model-resolution.js';
import { isCliEnabled } from '../../model-prefs.js';

export interface FloorHealth {
  isCoolingDown: boolean;
  consecutiveFailures: number;
}

export interface FloorInput {
  /** Policy table in config order = rank. */
  table: ModelRouterPolicyRow[];
  /** config.workers — carries manual_only per worker. */
  workers: ReadonlyArray<{ name: string; manual_only?: boolean }>;
  /** ONE getWorkerHealthSnapshot result per call site. */
  health: ReadonlyMap<string, FloorHealth>;
  /** Stable-partitioned to the tail (e.g. z.ai workers inside the peak window). */
  demoted?: ReadonlySet<string>;
  /** Removed outright (constraint-rule bans, phase A). */
  banned?: ReadonlySet<string>;
}

export interface FloorPick {
  worker: string;
  model?: string;
}

/**
 * The full rung-3 chain: eligible rows in config order, deduped by worker,
 * with demoted workers stable-partitioned to the tail. Empty input or an
 * empty surviving set yields `[]`.
 */
export function floorChain(input: FloorInput, deps?: ModelResolutionDeps): FloorPick[] {
  const table = input.table ?? [];
  const manualOnly = new Set(
    (input.workers ?? []).filter((w) => w.manual_only === true).map((w) => w.name),
  );
  const memberNames = new Set((input.workers ?? []).map((w) => w.name));
  const banned = input.banned ?? new Set<string>();
  const demoted = input.demoted ?? new Set<string>();

  const seen = new Set<string>();
  const eligible: FloorPick[] = [];
  for (const row of table) {
    if (!memberNames.has(row.worker)) continue;
    if (manualOnly.has(row.worker)) continue;
    if (banned.has(row.worker)) continue;
    // CLI-level Model Settings toggle (WP-B, 2026-11-04 incident): a worker
    // whose CLI is switched off in model-prefs.json is removed outright, so
    // the fail-open floor never lands on a CLI the operator turned off.
    // deps ABSENT => the R0 compat pin (byte-identical): every production
    // entry point passes loadModelResolutionDeps(), whose prefs this reads.
    if (deps && !isCliEnabled(row.worker, deps.prefs)) continue;
    const h = input.health.get(row.worker);
    if (!h || h.isCoolingDown || h.consecutiveFailures !== 0) continue;
    if (seen.has(row.worker)) continue;
    seen.add(row.worker);
    // Rung-3 seam (SPEC 2026-10-29 WP1): needs=undefined => R3 default arm.
    // deps absent => R0 => the row's model (byte-identical to today).
    const resolution = deps
      ? resolveHopModel(row.worker, undefined, deps)
      : { model: undefined, candidates: [], source: 'none' as const, allDisabled: false };
    const model = resolution.model ?? (deps?.catalog?.workers[row.worker] ? undefined : row.model);
    eligible.push(model ? { worker: row.worker, model } : { worker: row.worker });
  }

  if (demoted.size === 0) return eligible;
  const kept = eligible.filter((p) => !demoted.has(p.worker));
  const pushed = eligible.filter((p) => demoted.has(p.worker));
  return [...kept, ...pushed];
}

/** = floorChain(input)[0] */
export function pickFloorWorker(input: FloorInput, deps?: ModelResolutionDeps): FloorPick | undefined {
  return floorChain(input, deps)[0];
}
