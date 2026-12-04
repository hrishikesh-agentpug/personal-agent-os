import { runOrphanEditWatch } from '../../orphan-watch.js';
import type { MaintenanceJob } from '../types.js';

/**
 * orphan-edit-watch (AI-214, 2026-09-08) — daily operator-gated surface for
 * working-tree files dirty >= 6 h with no active reservation. Detection is
 * surface-only and NEVER auto-commits; the land-as-is commit runs only from
 * the operator's typed `pa orphan land`, which re-checks
 * reservations and the git-workflow lock at run time. Runner-driven via
 * `pa catchup`'s maintenance phase — no bare timer (timer-inventory stays
 * untouched). Kill switch: config.maintenance['orphan-edit-watch'].enabled.
 */
export const orphanEditWatchJob: MaintenanceJob = {
  name: 'orphan-edit-watch',
  host: 'pa',
  everyMs: 24 * 60 * 60 * 1000, // 24h — C5: piggybacks the maintenance phase
  description:
    'Daily disposition ladder for working-tree files dirty >=6h with no active reservation: attribute owners via the orphan ledger and Claude transcript activity, defer live owners, and alert the operator for groups still unresolved after ~48h (no completion agent is dispatched any more; earlier groups just age). Never commits itself; the operator resolves land/keep/diff via the typed CLIs (`pa orphan land|keep|diff`).',
  destructive: false,
  shedWhenDegraded: true,
  targets: [], // surface-only; own-state writes are not retention (daily-recon precedent)

  async run(ctx) {
    return runOrphanEditWatch({ now: ctx.now });
  },
};
