import type { MaintenanceJob, MaintenanceJobContext, MaintenanceJobResult } from '../types.js';
import { runBusDeliver } from '../../bus-deliver.js';

export const busDeliverJob: MaintenanceJob = {
  name: 'bus-deliver',
  host: 'pa',
  everyMs: 30_000,
  description: 'Bus delivery fallback. Card arm: deliver conversation and lane mail as operator cards, stamped read by pa:card; mail from the operator\'s other profile then starts a turn in its conversation (bounded, pa:turn). Claude-family ladder: mail the session wake hook never handled within 120 s is injected through the messaging pipe where one exists, else paged once. Opencode rows are injected via POST /session/{id}/prompt_async. Never spawns workers. Also owns the cross-machine ssh transport (deliverToMachineSpool: one forced-command ssh per send; the receiver fixes the spool), which the send path drives at send time, not on this sweep.',
  destructive: false,
  shedWhenDegraded: true,
  targets: [],
  async run(ctx: MaintenanceJobContext): Promise<MaintenanceJobResult> {
    return runBusDeliver(ctx);
  },
};
