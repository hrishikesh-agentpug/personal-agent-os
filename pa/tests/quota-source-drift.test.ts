import { describe, it, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'fs/promises';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { log, flushLog } from '../src/lib/log.js';

/**
 * WP-1 of the quota contract-drift self-heal SPEC
 * (plans/2026-10-05-quota-contract-drift-selfheal-SPEC.md).
 *
 * Two layers:
 *  - the PURE evaluator over synthetic per-tick entries (window, threshold,
 *    clean-poll reset, not-implemented neutrality, kept-last-good failures);
 *  - E2E cases that drive the real job over REAL producer output: quota-poll
 *    run lines written through the real `log()` into a temp PA_HOME's
 *    app.log.jsonl, exactly the shape the maintenance runner emits for a
 *    quota-poll tick (`{ job: 'quota-poll', polled, errors }`).
 */

type DriftMod = typeof import('../src/lib/maintenance/jobs/quota-source-drift.js');

describe('quota-source-drift (AI-413 WP-1)', () => {
  let mod: DriftMod;

  before(async () => {
    mod = await import('../src/lib/maintenance/jobs/quota-source-drift.js');
  });

  const NOW = Date.now();
  const MIN = 60_000;

  function entry(tsMs: number, polled: Record<string, string>, errors: Record<string, string>): import('../src/lib/maintenance/jobs/quota-source-drift.js').QuotaPollRunEntry {
    return { timestamp: new Date(tsMs).toISOString(), timestampMs: tsMs, polled, errors };
  }

  const OPTS = { nowMs: NOW, windowMs: 30 * MIN, minFailures: 3 };

  function driftOf(evals: ReturnType<DriftMod['evaluateQuotaSourceDrift']>, worker: string) {
    return evals.find((e) => e.worker === worker);
  }

  it('declaration: observe-only shape, 5m cadence, pa host, no targets', () => {
    const job = mod.quotaSourceDriftJob;
    assert.equal(job.name, 'quota-source-drift');
    assert.equal(job.host, 'pa');
    assert.equal(job.everyMs, 5 * 60_000);
    assert.equal(job.destructive, false);
    assert.equal(job.shedWhenDegraded, true);
    assert.deepEqual(job.targets, []);
    assert.ok(job.description.includes('quota-source-drift'), 'description names the family');
    assert.ok(job.description.includes('2026-10-05'), 'description carries dated evidence');
  });

  // --- pure evaluator ---

  it('eval: 3 consecutive failures inside the window reach the threshold', () => {
    const evals = mod.evaluateQuotaSourceDrift(
      [
        entry(NOW - 15 * MIN, { agy: 'agy-usage-kept-last-good' }, { agy: 'unexpected shape' }),
        entry(NOW - 10 * MIN, { agy: 'agy-usage-kept-last-good' }, { agy: 'unexpected shape' }),
        entry(NOW - 5 * MIN, { agy: 'agy-usage-kept-last-good' }, { agy: 'unexpected shape' }),
      ],
      OPTS,
    );
    const d = driftOf(evals, 'agy');
    assert.ok(d, 'agy evaluated');
    assert.equal(d!.consecutive, 3, 'kept-last-good failure ticks count');
    assert.equal(d!.lastError, 'unexpected shape');
    assert.equal(d!.newestOutcome, 'failed');
    assert.ok(d!.consecutive >= OPTS.minFailures);
  });

  it('eval: 2 consecutive failures stay below the threshold', () => {
    const evals = mod.evaluateQuotaSourceDrift(
      [
        entry(NOW - 10 * MIN, { agy: 'agy-usage-kept-last-good' }, { agy: 'parse failed' }),
        entry(NOW - 5 * MIN, { agy: 'agy-usage-kept-last-good' }, { agy: 'parse failed' }),
      ],
      OPTS,
    );
    assert.equal(driftOf(evals, 'agy')!.consecutive, 2);
  });

  it('eval: a clean poll resets the streak no matter where it sits', () => {
    const evals = mod.evaluateQuotaSourceDrift(
      [
        entry(NOW - 20 * MIN, { agy: 'agy-usage' }, { agy: 'parse failed' }),
        entry(NOW - 15 * MIN, { agy: 'agy-usage' }, {}), // clean
        entry(NOW - 10 * MIN, { agy: 'agy-usage-kept-last-good' }, { agy: 'parse failed' }),
        entry(NOW - 5 * MIN, { agy: 'agy-usage-kept-last-good' }, { agy: 'parse failed' }),
      ],
      OPTS,
    );
    assert.equal(driftOf(evals, 'agy')!.consecutive, 2, 'only post-clean failures count');
    assert.equal(driftOf(evals, 'agy')!.newestOutcome, 'failed');
  });

  it('eval: failures older than the window do not count', () => {
    const evals = mod.evaluateQuotaSourceDrift(
      [
        entry(NOW - 90 * MIN, { agy: 'agy-usage-kept-last-good' }, { agy: 'parse failed' }),
        entry(NOW - 75 * MIN, { agy: 'agy-usage-kept-last-good' }, { agy: 'parse failed' }),
        entry(NOW - 60 * MIN, { agy: 'agy-usage-kept-last-good' }, { agy: 'parse failed' }),
      ],
      OPTS,
    );
    assert.equal(driftOf(evals, 'agy')!.consecutive, 0);
  });

  it('eval: not-implemented is neutral — never counts, never resets', () => {
    const evals = mod.evaluateQuotaSourceDrift(
      [
        entry(NOW - 15 * MIN, { 'codex-app': 'none' }, { 'codex-app': 'not-implemented' }),
        entry(NOW - 10 * MIN, { 'codex-app': 'none' }, { 'codex-app': 'not-implemented' }),
        entry(NOW - 5 * MIN, { 'codex-app': 'none' }, { 'codex-app': 'not-implemented' }),
      ],
      OPTS,
    );
    const d = driftOf(evals, 'codex-app');
    assert.equal(d!.consecutive, 0, 'RP-C9 honest record is not a drift signal');
    assert.equal(d!.newestOutcome, 'neutral');
  });

  it('eval: a not-implemented-only worker is silent, a mixed-tail worker keeps its streak', () => {
    const evals = mod.evaluateQuotaSourceDrift(
      [
        entry(NOW - 20 * MIN, { agy: 'agy-usage-kept-last-good' }, { agy: 'parse failed' }),
        entry(NOW - 15 * MIN, { agy: 'agy-usage-kept-last-good' }, { agy: 'parse failed' }),
        // codex-app's permanent not-implemented tick does not disturb agy's streak
        entry(NOW - 12 * MIN, { 'codex-app': 'none' }, { 'codex-app': 'not-implemented' }),
        entry(NOW - 10 * MIN, { agy: 'agy-usage-kept-last-good' }, { agy: 'parse failed' }),
      ],
      OPTS,
    );
    assert.equal(driftOf(evals, 'agy')!.consecutive, 3);
    assert.equal(driftOf(evals, 'codex-app')!.consecutive, 0);
  });

  it('eval: newestOutcome is clean after a recovery even when failures aged out', () => {
    const evals = mod.evaluateQuotaSourceDrift(
      [
        entry(NOW - 90 * MIN, { agy: 'agy-usage-kept-last-good' }, { agy: 'parse failed' }),
        entry(NOW - 45 * MIN, { agy: 'agy-usage' }, {}), // recovered, now outside window
      ],
      OPTS,
    );
    const d = driftOf(evals, 'agy');
    assert.equal(d!.consecutive, 0);
    assert.equal(d!.newestOutcome, 'clean', 'recovery evidence survives window aging');
  });

  it('parse: non-quota-poll lines and malformed JSON are skipped, output ascends', () => {
    const lines = [
      JSON.stringify({ timestamp: new Date(NOW - MIN).toISOString(), level: 'info', module: 'notify', message: 'x' }),
      'not json at all',
      JSON.stringify({ timestamp: new Date(NOW - 3 * MIN).toISOString(), level: 'info', module: 'maintenance', job: 'quota-poll', polled: { zai: 'zai' }, errors: {} }),
      JSON.stringify({ timestamp: new Date(NOW - 2 * MIN).toISOString(), level: 'info', module: 'maintenance', job: 'quota-poll', polled: { zai: 'zai-kept-last-good' }, errors: { zai: 'bad body' } }),
      JSON.stringify({ timestamp: 'not-a-date', level: 'info', module: 'maintenance', job: 'quota-poll', polled: { x: 'x' }, errors: {} }),
    ];
    const parsed = mod.parseQuotaPollRunLines(lines.join('\n'));
    assert.equal(parsed.length, 2);
    assert.ok(parsed[0].timestampMs <= parsed[1].timestampMs, 'ascending');
    assert.deepEqual(parsed[0].errors, {});
    assert.equal(parsed[1].errors['zai'], 'bad body');
  });

  // --- E2E over real producer output (log() into a temp PA_HOME) ---

  let origPaHome: string | undefined;
  let paHomeDir: string;

  beforeEach(() => {
    origPaHome = process.env.PA_HOME;
    paHomeDir = mkdtempSync(join(tmpdir(), 'pa-quota-drift-home-'));
    process.env.PA_HOME = paHomeDir;
  });

  afterEach(async () => {
    await flushLog();
    if (origPaHome === undefined) delete process.env.PA_HOME;
    else process.env.PA_HOME = origPaHome;
    rmSync(paHomeDir, { recursive: true, force: true });
  });

  /** One quota-poll tick line, byte-shape identical to what the maintenance
   *  runner logs for the real job (runner.ts's touched>0 log call). */
  function quotaPollTick(polled: Record<string, string>, errors: Record<string, string>): void {
    log('info', 'maintenance', `quota-poll: ${Object.keys(polled).length} item(s)`, {
      job: 'quota-poll',
      host: 'pa',
      touched: Object.keys(polled).length,
      durationMs: 1200,
      ...{ polled, errors },
    });
  }

  interface NotifyCall { subject: string; body: string; opts: any }

  function deps() {
    const notifyCalls: NotifyCall[] = [];
    const saved: { current: import('../src/lib/maintenance/jobs/quota-source-drift.js').QuotaSourceDriftState | null } = { current: null };
    const fixes: import('../src/lib/fix-ledger.js').FixRecord[] = [];
    return {
      d: {
        notifyFn: async (subject: string, body: string, opts: any) => {
          notifyCalls.push({ subject, body, opts });
          return { sent: true, suppressed: false };
        },
        readStateFn: async () => saved.current,
        writeStateFn: async (s: import('../src/lib/maintenance/jobs/quota-source-drift.js').QuotaSourceDriftState) => {
          saved.current = s;
        },
        appendFixRecordFn: async (rec: import('../src/lib/fix-ledger.js').FixRecord) => {
          fixes.push(rec);
        },
      },
      notifyCalls,
      saved,
      fixes,
    };
  }

  const ctx = (now = Date.now()) => ({ now, everyMs: 5 * 60_000 });

  it('E2E: a clean poll history produces NO alert (can-fail half 1)', async () => {
    quotaPollTick({ agy: 'agy-usage', zai: 'zai' }, {});
    quotaPollTick({ agy: 'agy-usage', zai: 'zai' }, {});
    quotaPollTick({ agy: 'agy-usage', zai: 'zai' }, {});
    await flushLog();

    const { d, notifyCalls, saved } = deps();
    const result = await mod.runQuotaSourceDrift(ctx(), d as any);
    assert.equal(result.touched, 0);
    assert.equal(notifyCalls.length, 0, 'clean history is silent');
    assert.equal(Object.keys(saved.current?.workers ?? {}).length, 0);
  });

  it('E2E: 3 consecutive failed polls file EXACTLY ONE family alert (can-fail half 2)', async () => {
    quotaPollTick({ agy: 'agy-usage-kept-last-good' }, { agy: 'unexpected response body' });
    quotaPollTick({ agy: 'agy-usage-kept-last-good' }, { agy: 'unexpected response body' });
    quotaPollTick({ agy: 'agy-usage-kept-last-good' }, { agy: 'unexpected response body' });
    await flushLog();

    const { d, notifyCalls, saved } = deps();
    const result = await mod.runQuotaSourceDrift(ctx(), d as any);
    assert.equal(result.touched, 1);
    assert.equal(notifyCalls.length, 1, 'one family alert, not one per tick');
    assert.equal(notifyCalls[0].opts.dedupKey, 'quota-source-drift');
    assert.equal(notifyCalls[0].opts.dedupInstance, 'agy', 'instance-scoped per the alert substrate');
    assert.equal(notifyCalls[0].opts.severity, 'warn');
    assert.ok(notifyCalls[0].body.includes('agy'), 'body names the drifted worker');
    assert.equal(saved.current?.workers['agy']?.wasAlerting, true);

    // Second tick over the same streak: rising-edge gate — no second alert.
    quotaPollTick({ agy: 'agy-usage-kept-last-good' }, { agy: 'unexpected response body' });
    await flushLog();
    const second = await mod.runQuotaSourceDrift(ctx(), d as any);
    assert.equal(second.touched, 0);
    assert.equal(notifyCalls.length, 1, 'no re-page while the streak continues');
  });

  it('E2E: 2 failed polls stay silent', async () => {
    quotaPollTick({ agy: 'agy-usage-kept-last-good' }, { agy: 'parse failed' });
    quotaPollTick({ agy: 'agy-usage-kept-last-good' }, { agy: 'parse failed' });
    await flushLog();

    const { d, notifyCalls } = deps();
    const result = await mod.runQuotaSourceDrift(ctx(), d as any);
    assert.equal(result.touched, 0);
    assert.equal(notifyCalls.length, 0);
  });

  it('E2E: a clean poll after an alert files ONE fix-ledger record and clears the flag', async () => {
    quotaPollTick({ agy: 'agy-usage-kept-last-good' }, { agy: 'unexpected response body' });
    quotaPollTick({ agy: 'agy-usage-kept-last-good' }, { agy: 'unexpected response body' });
    quotaPollTick({ agy: 'agy-usage-kept-last-good' }, { agy: 'unexpected response body' });
    await flushLog();

    const { d, notifyCalls, saved, fixes } = deps();
    await mod.runQuotaSourceDrift(ctx(), d as any);
    assert.equal(notifyCalls.length, 1);
    assert.equal(saved.current?.workers['agy']?.wasAlerting, true);

    quotaPollTick({ agy: 'agy-usage' }, {});
    await flushLog();
    const after = await mod.runQuotaSourceDrift(ctx(), d as any);
    assert.equal(after.touched, 1, 'recovery is recorded work');
    assert.equal(notifyCalls.length, 1, 'recovery never re-pages');
    assert.equal(fixes.length, 1, 'one fix-ledger record (regressedAfterFix semantics)');
    assert.equal(fixes[0].family, 'quota-source-drift');
    assert.ok(fixes[0].note.includes('agy'));
    assert.equal(fixes[0].source, 'quota-source-drift');
    assert.equal(saved.current?.workers['agy']?.wasAlerting, false, 'flag cleared by the clean poll');

    // A clean tail on the next tick is idempotent — no second fix record.
    quotaPollTick({ agy: 'agy-usage' }, {});
    await flushLog();
    const again = await mod.runQuotaSourceDrift(ctx(), d as any);
    assert.equal(again.touched, 0);
    assert.equal(fixes.length, 1);
  });

  it('E2E: the streak aging out of the window is NOT a recovery (no fix record)', async () => {
    // Drive the evaluator's window small so the seeded failures age out
    // while the tail still holds them — the flag must persist.
    quotaPollTick({ agy: 'agy-usage-kept-last-good' }, { agy: 'parse failed' });
    await flushLog();

    const { d, notifyCalls, saved, fixes } = deps();
    saved.current = { workers: { agy: { wasAlerting: true, lastAlertedAt: new Date(Date.now() - 40 * MIN).toISOString() } } };
    process.env.PA_QUOTA_SOURCE_DRIFT_WINDOW_MS = String(30 * 1000); // 30 s — the logged tick is now outside it
    try {
      const result = await mod.runQuotaSourceDrift(ctx(), d as any);
      assert.equal(result.touched, 0);
      assert.equal(notifyCalls.length, 0);
      assert.equal(fixes.length, 0, 'no fix record without a clean poll');
      assert.equal(saved.current?.workers['agy']?.wasAlerting, true, 'flag persists');
    } finally {
      delete process.env.PA_QUOTA_SOURCE_DRIFT_WINDOW_MS;
    }
  });

  it('E2E: the real fix-ledger default writer lands the record under PA_HOME', async () => {
    quotaPollTick({ agy: 'agy-usage-kept-last-good' }, { agy: 'parse failed' });
    await flushLog();

    const notifyCalls: NotifyCall[] = [];
    // Real readStateFn (missing file -> null), real appendFixRecordFn — only
    // notify is captured.
    const result = await mod.runQuotaSourceDrift(ctx(), {
      notifyFn: async (subject: string, body: string, opts: any) => {
        notifyCalls.push({ subject, body, opts });
        return { sent: true, suppressed: false };
      },
      writeStateFn: async () => {},
    } as any);
    assert.equal(result.touched, 0, 'single failure with no prior alert state: silent');
    const ledgerRaw = await readFile(join(paHomeDir, 'fix-ledger.json'), 'utf8').catch(() => undefined);
    assert.equal(ledgerRaw, undefined, 'no fix ledger is created on a quiet tick');

    // Now the recovery leg: pre-existing alert state + clean poll -> real
    // fix-ledger.json exists with the record.
    quotaPollTick({ agy: 'agy-usage' }, {});
    await flushLog();
    await mod.runQuotaSourceDrift(ctx(Date.now() + MIN), {
      notifyFn: async () => ({ sent: true, suppressed: false }),
      readStateFn: async () => ({ workers: { agy: { wasAlerting: true } } }),
      writeStateFn: async () => {},
    } as any);
    const ledger = JSON.parse(await readFile(join(paHomeDir, 'fix-ledger.json'), 'utf8'));
    assert.ok(Array.isArray(ledger) && ledger.length === 1, 'fix-ledger.json written under PA_HOME');
    assert.equal(ledger[0].family, 'quota-source-drift');
  });
});
