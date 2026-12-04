// Operational switch kept on purpose (operator 2026-12-01): operational switches. Only rollout safety switches are retired.
import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runIntegrationsHealth, integrationsHealthJob } from '../src/lib/maintenance/jobs/integrations-health.js';
import { validateRegistry } from '../src/lib/maintenance/policy.js';
import type { CheckOutcome } from '../src/lib/integrations/store.js';
import type { notifyUser } from '../src/lib/notify.js';

function outcome(partial: Partial<CheckOutcome>): CheckOutcome {
  return { name: 'demo', status: 'healthy', detail: 'ok', warnings: [], previousStatus: 'healthy', ...partial };
}

interface NotifyCall {
  subject: string;
  body: string;
  opts: { dedupKey?: string; severity?: 'info' | 'warn' | 'error' };
}

interface Harness {
  deps(...overrides: Partial<import('../src/lib/maintenance/jobs/integrations-health.js').IntegrationsHealthDeps>[]): import('../src/lib/maintenance/jobs/integrations-health.js').IntegrationsHealthDeps;
  calls: NotifyCall[];
  stubCount(): number;
}

function makeHarness(checkOutcomes: CheckOutcome[]): Harness {
  const calls: NotifyCall[] = [];
  let stubCount = 0;
  const base: import('../src/lib/maintenance/jobs/integrations-health.js').IntegrationsHealthDeps = {
    checkAllFn: async () => checkOutcomes,
    syncStubsFn: async () => {
      stubCount++;
      return { written: [], removed: [], skipped: [], disabled: false };
    },
    notifyFn: (async (subject: string, body: string, opts?: { dedupKey?: string; severity?: 'info' | 'warn' | 'error' }) => {
      calls.push({ subject, body, opts: opts ?? {} });
      return { sent: true, suppressed: false, reason: undefined };
    }) as unknown as typeof notifyUser,
  };
  return {
    calls,
    stubCount: () => stubCount,
    deps(...overrides) {
      return Object.assign({}, base, ...overrides) as import('../src/lib/maintenance/jobs/integrations-health.js').IntegrationsHealthDeps;
    },
  };
}

describe('integrations-health maintenance job', () => {
  it('no installed integrations: touched 0, no notify, stubs synced once', async () => {
    const h = makeHarness([]);
    const res = await runIntegrationsHealth(h.deps());
    assert.equal(res.touched, 0);
    assert.equal(h.calls.length, 0);
    assert.equal(h.stubCount(), 1);
  });

  it('a degraded integration pages once with the exact subject, dedup key and severity', async () => {
    const h = makeHarness([
      outcome({ name: 'demo', status: 'degraded', detail: 'exit 1: boom', previousStatus: 'healthy' }),
    ]);
    const res = await runIntegrationsHealth(h.deps());
    assert.equal(h.calls.length, 1, 'exactly one page');
    const c = h.calls[0]!;
    assert.equal(c.subject, 'Integration unhealthy: demo');
    assert.equal(
      c.body,
      'The demo integration failed its daily health check: exit 1: boom\nCheck it: pa integration check demo',
    );
    // KNOWN-BAD witness: the dedup key must equal 'integration-unhealthy:demo'
    // EXACTLY — no count, no timestamp, no pid.
    assert.equal(c.opts.dedupKey, 'integration-unhealthy:demo');
    assert.equal(c.opts.severity, 'warn');
    assert.ok(res.detail);
  });

  it('a healthy integration never pages', async () => {
    const h = makeHarness([
      outcome({ name: 'demo', status: 'healthy', previousStatus: 'healthy' }),
    ]);
    await runIntegrationsHealth(h.deps());
    assert.equal(h.calls.length, 0);
  });

  it('touched counts status changes plus stub writes and removals', async () => {
    const h = makeHarness([
      outcome({ name: 'a', status: 'degraded', previousStatus: 'healthy' }), // change
      outcome({ name: 'b', status: 'degraded', previousStatus: 'degraded' }), // no change
      outcome({ name: 'c', status: 'healthy', previousStatus: 'degraded' }), // change
      outcome({ name: 'd', status: 'healthy', previousStatus: 'healthy' }), // no change
    ]);
    const res = await runIntegrationsHealth(h.deps({
      syncStubsFn: async () => ({ written: ['p1', 'p2'], removed: ['p3'], skipped: [], disabled: false }),
    }));
    assert.equal(res.touched, 2 + 2 + 1);
    assert.equal((res.detail as { stubsWritten: number }).stubsWritten, 2);
    assert.equal((res.detail as { stubsRemoved: number }).stubsRemoved, 1);
    assert.equal((res.detail as { degraded: number }).degraded, 2);
    assert.equal((res.detail as { checked: number }).checked, 4);
    assert.equal((res.detail as { stubsDisabled: boolean }).stubsDisabled, false);
  });

  it('a throwing stub sync is reported as stubsError and does not fail the job', async () => {
    const h = makeHarness([]);
    const res = await runIntegrationsHealth(h.deps({
      syncStubsFn: async () => {
        throw new Error('stub boom');
      },
    }));
    assert.equal((res.detail as { stubsError?: string }).stubsError, 'stub boom');
    assert.equal(res.touched, 0);
  });

  it('validates against policy.ts', () => {
    assert.doesNotThrow(() => validateRegistry([integrationsHealthJob]));
  });
});
