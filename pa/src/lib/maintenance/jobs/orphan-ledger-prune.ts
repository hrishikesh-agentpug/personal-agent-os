import { pruneOrphanLedger, orphanLedgerPath, ORPHAN_LEDGER_RETAIN_MS } from '../../orphan-ledger.js';
import { PRUNE_LEFTOVER_MS } from '../../observations.js';
import { paHome } from '../../../paths.js';
import type { MaintenanceJob } from '../types.js';

export const orphanLedgerPruneJob: MaintenanceJob = {
  name: 'orphan-ledger-prune',
  host: 'pa',
  everyMs: 24 * 60 * 60 * 1000,
  description: 'Drop ~/.pa/orphan-ledger.jsonl records older than 90 days (per-line, rename-first so concurrent appends are never lost).',
  destructive: true,
  shedWhenDegraded: true,
  targets: [{
    resolve: () => orphanLedgerPath(),
    match: /^orphan-ledger\.jsonl$/,
    maxAgeMs: ORPHAN_LEDGER_RETAIN_MS,
    action: 'delete',
    ownership: 'pa-owned',
    evidence: "PA's own orphan ledger (AI-189, 2026-09-02): append-only dispatch-close and attribution records written by worker-edit-audit and observations-prune; it had no retention (660 lines, 195,895 bytes on 2026-09-25). Readers use a 30-day window; 90 days of history are kept.",
    note: 'Row-level expiry: lines older than 90 days are removed and the file is rewritten via rename-first + re-append; the file itself is never deleted, so the file-level preview reports existence only.',
  }, {
    // The job also unlinks its own rename-first working copies; a destructive job's targets
    // must cover every file it removes (the reservation-gc `.tmp` sibling-target precedent).
    resolve: () => paHome(),
    match: /^orphan-ledger\.jsonl\.prune-\d+$/,
    maxAgeMs: PRUNE_LEFTOVER_MS,
    action: 'delete',
    ownership: 'pa-owned',
    evidence: "The orphan-ledger prune's own rename-first working copy (phase-1 awareness wave, 2026-09-25): created and unlinked inside one run; a copy left by a crashed run is re-processed on the next.",
    note: 'Never deleted blind: a leftover older than 10 minutes has its kept lines re-appended to orphan-ledger.jsonl before it is unlinked.',
  }],
  async run(ctx) {
    const r = await pruneOrphanLedger({ now: ctx.now });
    return { touched: r.dropped, detail: { ...r } };
  },
};
