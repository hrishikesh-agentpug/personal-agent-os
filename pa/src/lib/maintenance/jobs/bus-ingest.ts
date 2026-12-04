/**
 * bus-ingest — the cross-machine link's recurring pass (bus-unify P7).
 *
 * Reads mail the other computer's receiver landed in `<PA_HOME>/bus/spool/<peer>/`,
 * applies the privacy fence, queues accepted mail, quarantines the rest, and
 * sends and collects delivery receipts. All logic lives in `bus-ingest.ts`
 * (lib); this file only declares the job. `shedWhenDegraded` is false because
 * a sender blocks on its receipt and a pass is cheap.
 */
import { runBusIngest } from '../../bus-ingest.js';
import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';

export const busIngestJob: MaintenanceJob = {
  name: 'bus-ingest',
  host: 'pa',
  everyMs: 30_000,
  destructive: false,
  shedWhenDegraded: false,
  targets: [],
  description:
    'Read mail delivered by the other computer, apply the privacy fence, queue accepted mail, quarantine the rest, and send and collect delivery receipts.',
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    return runBusIngest(ctx);
  },
};
