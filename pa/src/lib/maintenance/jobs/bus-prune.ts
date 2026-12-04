/**
  * bus-prune — expire bus-queue envelopes past the retention bound.
  *
  * Since soft-read inboxes (2026-09-17, operator directive) a `pa bus inbox`
  * read marks a `readBy` receipt instead of deleting — an accidental foreign
  * read can no longer destroy the owner's mail. The consequence: NOTHING else
  * removes an envelope short of explicit pop/ack, so this job is the only
  * bound — every queue, including phantom/unregistered addresses nobody ever
  * reads, expires at 24h / 200 entries, once per day.
  *
  * Cursor hygiene (audit 2026-10-30): read cursors (`*.cursor.json`) for
  * reaped or absent addresses, and stale cursors older than the 24h envelope
  * bound, are orphaned debris. These are pruned in the same pass, AFTER
  * registry reaping so reaped addresses surface as registry-absent.
  */
import { existsSync } from 'fs';
import { readdir } from 'fs/promises';
import { join } from 'path';
import { paHome } from '../../../paths.js';
import { BUS_QUARANTINE_TTL_MS, BUS_LEDGER_TTL_MS, pruneLedger } from '../../bus-acks.js';
import { busAddressKind } from '../../bus-addresses.js';
import { recordInboundExpired } from '../../bus-ingest.js';
import { busLedgerPath, busQuarantineDir } from '../../bus-machines.js';
import { BUS_CARD_READER, pruneBusQueue, pruneBusCursors, reapBusRegistry } from '../../bus-queue.js';
import { log } from '../../log.js';
import { addressFromQueueFilename, sendSenderNotice } from './bus-drain.js';
import type { MaintenanceJob, MaintenanceJobResult } from '../types.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** An expired envelope the queue's owner never read. */
function unreadByOwner(address: string, readBy: string[] | undefined): boolean {
  const kind = busAddressKind(address);
  const owner = kind === 'conversation' || kind === 'lane' ? BUS_CARD_READER : address;
  return !(readBy ?? []).includes(owner);
}

export const busPruneJob: MaintenanceJob = {
  name: 'bus-prune',
  host: 'pa',
  everyMs: DAY_MS,
  description:
    'Expire ~/.pa/queues/*.jsonl envelopes past the 24h/200-entry bound and age-prune orphaned .cursor.json read cursors. Soft-read inboxes (2026-09-17) never delete on read, so this is the only expiry bound — covers phantom/unregistered queues nobody reads and stale cursor debris.',
  destructive: true,
  shedWhenDegraded: true,
  targets: [
    {
      resolve: () => join(paHome(), 'queues'),
      match: /\.jsonl$/,
      maxAgeMs: DAY_MS,
      action: 'delete',
      ownership: 'pa-owned',
      evidence:
        "PA's own inter-agent bus queues — PA is the sole writer. Soft-read readBy receipts (2026-09-17) mean reads no longer remove envelopes; this job is the only expiry bound, and also reaps phantom-address queues.",
      note: 'Selection is PER-ENVELOPE inside each queue file: expired JSONL lines are removed in place and the file is kept. The file-level dry-run preview (by mtime) therefore understates what is removed.',
    },
    {
      resolve: () => join(paHome(), 'queues'),
      match: /\.cursor\.json$/,
      maxAgeMs: DAY_MS,
      action: 'delete',
      ownership: 'pa-owned',
      evidence:
        "PA's own bus read cursors — PA is the sole writer. Cursor files for reaped or absent addresses accumulate without bound (audit 2026-10-30: 2,193 stale *.cursor.json never pruned).",
      note: 'A cursor file is pruned when its decoded address is absent from the bus registry (including undecodable filenames like legacy debris) OR its mtime is older than the 24h envelope bound. registry reaping runs first so reaped addresses surface as registry-absent.',
    },
    {
      resolve: () => busQuarantineDir(),
      match: /^bus-[0-9a-f]{12}\.json$/,
      maxAgeMs: BUS_QUARANTINE_TTL_MS,
      action: 'delete',
      ownership: 'pa-owned',
      evidence:
        "PA's own cross-machine quarantine (bus-unify P7, 2026-11-30) — the ingest gate is the sole writer. A refused envelope is kept 7 days for the operator to inspect and is never shown to a session.",
    },
  ],
  async run(): Promise<MaintenanceJobResult> {
    let pruned = 0;
    // Terminal ledger records older than 7 days (only when a ledger exists —
    // the prune must not create one).
    let ledgerPruned = 0;
    if (existsSync(busLedgerPath())) {
      try {
        ledgerPruned = (await pruneLedger({ maxAgeMs: BUS_LEDGER_TTL_MS })).pruned;
      } catch (err) {
        log('warn', 'bus-prune', `bus-prune: ledger prune failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    let files: string[] = [];
    try {
      files = await readdir(join(paHome(), 'queues'));
    } catch {
      return { touched: ledgerPruned }; // no queues dir — nothing else to prune
    }
    for (const file of files) {
      const address = addressFromQueueFilename(file);
      if (!address) continue;
      try {
        const res = await pruneBusQueue(address);
        pruned += res.pruned;
        // Tell the sender (or the other computer) what became of unread mail.
        for (const env of res.removed) {
          if (!unreadByOwner(address, env.readBy)) continue;
          try {
            if (env.origin) {
              await recordInboundExpired(env);
            } else if (env.sender_profile && typeof env.from === 'string') {
              await sendSenderNotice(env, 'expiry');
            }
          } catch (err) {
            log('warn', 'bus-prune', `bus-prune: expiry notice for ${env.id} failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      } catch {
        // a corrupt queue file is not this job's problem — skip it
      }
    }
    // Registry hygiene (2026-09-17): registry rows are TTL-free, so dead
    // sessions' addresses lingered forever — sends to provider@repo fanned
    // out to dead addresses and reused pids could mis-resolve. Reap rows
    // whose host pid is dead (or superseded by a different live identity on
    // the same pid); queue files are untouched — the envelope bound above
    // still expires them.
    let reaped = 0;
    try {
      reaped = (await reapBusRegistry()).reaped.length;
    } catch {
      // registry unreadable — not this job's problem
    }
    // Cursor hygiene (audit 2026-10-30): prune orphaned/stale .cursor.json
    // files. Runs AFTER registry reaping so cursors for reaped addresses
    // surface as registry-absent and are pruned in the same pass.
    let cursorPruned = 0;
    try {
      cursorPruned = (await pruneBusCursors()).pruned;
    } catch {
      // cursor dir unreadable — not this job's problem
    }
    return { touched: pruned + reaped + cursorPruned + ledgerPruned };
  },
};
