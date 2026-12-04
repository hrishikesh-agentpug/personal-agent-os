// Operational switch kept on purpose (operator 2026-12-01): operational switches. Only rollout safety switches are retired.
import type { CheckDeps, CheckOutcome } from '../../integrations/store.js';
import { checkAllIntegrations } from '../../integrations/store.js';
import { syncStubs, type SyncStubsResult } from '../../integrations/stubs.js';
import { notifyUser } from '../../notify.js';
import { UNHEALTHY_DEDUP_PREFIX } from '../../integrations/names.js';
import type { MaintenanceJob, MaintenanceJobResult } from '../types.js';

export interface IntegrationsHealthDeps {
  now?: number;
  checkAllFn?: (deps?: CheckDeps) => Promise<CheckOutcome[]>;
  syncStubsFn?: () => Promise<SyncStubsResult>;
  notifyFn?: typeof notifyUser;
}

/**
 * integrations-health (phase-5a integrations layer, 2026-09-25) — daily health
 * check of every installed integration package (its health command, source
 * drift, catalog drift, skill edits), recorded in
 * ~/.pa/integrations/installed.json; pages once per unhealthy integration
 * (family `integration-unhealthy:<name>`) and refreshes the pa-<name> skill
 * stubs. Non-destructive, no targets, sheddable.
 */
export async function runIntegrationsHealth(deps?: IntegrationsHealthDeps): Promise<MaintenanceJobResult> {
  const nowMs = deps?.now ?? Date.now();
  const outcomes = await (deps?.checkAllFn ?? checkAllIntegrations)({ now: () => nowMs });

  // One alert family per integration; the dedup key carries no count, pid or
  // id (alert-substrate doctrine) — notify's unchanged-body escalation spaces
  // repeats. Fire-and-forget: a notify failure never fails the job.
  const notify = deps?.notifyFn ?? notifyUser;
  for (const o of outcomes) {
    if (o.status !== 'degraded') continue;
    notify(
      `Integration unhealthy: ${o.name}`,
      `The ${o.name} integration failed its daily health check: ${o.detail}\nCheck it: pa integration check ${o.name}`,
      { dedupKey: `${UNHEALTHY_DEDUP_PREFIX}${o.name}`, severity: 'warn' },
    ).catch(() => {});
  }

  let stubsWritten = 0;
  let stubsRemoved = 0;
  let stubsDisabled = false;
  let stubsError: string | undefined;
  try {
    const stubs = await (deps?.syncStubsFn ?? syncStubs)();
    stubsWritten = stubs.written.length;
    stubsRemoved = stubs.removed.length;
    stubsDisabled = stubs.disabled;
  } catch (err) {
    stubsError = err instanceof Error ? err.message : String(err);
  }

  const statusChanges = outcomes.filter((o) => o.previousStatus !== o.status).length;
  return {
    touched: statusChanges + stubsWritten + stubsRemoved,
    detail: {
      checked: outcomes.length,
      degraded: outcomes.filter((o) => o.status === 'degraded').length,
      stubsWritten,
      stubsRemoved,
      stubsDisabled,
      ...(stubsError !== undefined ? { stubsError } : {}),
    },
  };
}

export const integrationsHealthJob: MaintenanceJob = {
  name: 'integrations-health',
  host: 'pa',
  everyMs: 24 * 60 * 60 * 1000,
  description:
    'Daily health check of every installed integration package (its health command, source drift, catalog drift, skill edits), recorded in ~/.pa/integrations/installed.json; pages once per unhealthy integration (family integration-unhealthy:<name>) and refreshes the pa-<name> skill stubs.',
  destructive: false,
  shedWhenDegraded: true,
  targets: [], // reads packages and rewrites its own status file; deletes nothing
  async run(ctx) {
    return runIntegrationsHealth({ now: ctx.now });
  },
};
