import { pruneObservations, observationsDir, AWARENESS_WINDOW_MS } from '../../observations.js';
import type { MaintenanceJob } from '../types.js';

export const observationsPruneJob: MaintenanceJob = {
  name: 'observations-prune',
  host: 'pa',
  everyMs: 5 * 60 * 1000,
  description: 'Fold awareness observations older than the 2 h window, and every line of a settled or dead dispatch file, into orphan-ledger attribution records, then prune them from ~/.pa/observations/.',
  destructive: true,
  shedWhenDegraded: true,
  targets: [{
    resolve: () => observationsDir(),
    match: /^[A-Za-z0-9@#+._-]+\.jsonl(\.prune-\d+)?$/,
    maxAgeMs: AWARENESS_WINDOW_MS,
    action: 'delete',
    ownership: 'pa-owned',
    evidence: "PA's own per-writer awareness observation files (phase-1 awareness publication, 2026-09-25): written append-only by the bus hooks, the opencode plugin and dispatch windows; PA is the sole reader. Lines older than the 2 h awareness window are folded into orphan-ledger attribution records before removal, so no owner attribution is lost.",
    note: 'Selection is PER-LINE: expired lines are folded and removed, the file keeps its young lines (rename-first, never a lock). dispatch-<id>.jsonl files are folded whole once their host pid is dead or they are untouched for 6 h. The mtime-based dry-run preview therefore understates what is removed.',
  }],
  async run(ctx) {
    const r = await pruneObservations({ now: ctx.now });
    return { touched: r.folded + r.filesDeleted, detail: { ...r } };
  },
};
