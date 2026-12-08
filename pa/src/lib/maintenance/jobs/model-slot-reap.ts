import { join } from 'path';
import { paHome } from '../../../paths.js';
import { reapStaleModelSlots } from '../../model-concurrency.js';
import type { MaintenanceJob } from '../types.js';

const MINUTE = 60_000;

export const modelSlotReapJob: MaintenanceJob = {
  name: 'model-slot-reap',
  host: 'pa',
  everyMs: 5 * MINUTE,
  description: 'Reap model-concurrency slot claims whose holder process is dead and whose heartbeat ts is stale.',
  destructive: true,
  shedWhenDegraded: true,
  targets: [
    {
      resolve: () => join(paHome(), 'model-concurrency-slots'),
      // Tags may contain dots (e.g. opencode-opencode_deepseek-v4.1-flash-free.1),
      // so the fail-closed anchor is the trailing dot-digits slot index only.
      match: /\.\d+$/,
      maxAgeMs: 600_000, // PA_MODEL_CAP_STALE_SLOT_MS default (dry-run preview only)
      action: 'delete',
      ownership: 'pa-owned',
      evidence:
        'model-concurrency.ts is the sole writer of model-concurrency-slots/<tag>.<k>/ ' +
        '(claim pid/ts/writer files, heartbeat ts, release rm); the slots dir exists only for that module.',
      note:
        'Selection is PID-LIVENESS-based like orphan-worker-reap: a slot is reaped only when its holder ' +
        'process is dead AND its heartbeat ts is stale. The mtime-vs-maxAgeMs dry-run preview matches on ' +
        'staleness alone, so it OVER-reports (a stale-ts dir with a live holder is previewed but never ' +
        'reaped — the safe direction for a delete preview) and under-reports only transient .reaping ' +
        'and .staging siblings, which this match pattern never names; a claimant killed mid-staging ' +
        'leaves an orphan that this name-agnostic run() still collects once its pid is dead and its ' +
        'mtime is stale.',
    },
  ],
  async run(ctx) {
    return { touched: (await reapStaleModelSlots({ nowMs: ctx.now })).length };
  },
};
