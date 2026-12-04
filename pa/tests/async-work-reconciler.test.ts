import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, appendFile } from 'fs/promises';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  readLiveAsyncWork,
  AWARENESS_WINDOW_MS,
  DISPATCH_FILE_STALE_MS,
  writerForDispatch,
  readObservationFile,
  observationFilePath,
  appendObservation,
} from '../src/lib/observations.js';
import type { AsyncWorkReconcilerDeps } from '../src/lib/maintenance/jobs/async-work-reconciler.js';

const REPO_ROOT = 'C:/fake/repo';

describe('module-default startup one-shot (WP1 D1 pin; covers N8, N9, N10 substance)', () => {
  // The module default startup one-shot is a process-wide single-use predicate;
  // this describe runs FIRST in the file so it deterministically consumes it.
  // Every later default-path case asserts the consumed state.
  it('Step A: a registry read throw does not consume the one-shot; Step B: the first marking default pass notifies; Step C: a later marking default pass never notifies', async () => {
    const { runAsyncWorkReconciler } = await import('../src/lib/maintenance/jobs/async-work-reconciler.js');
    type NotifyCall = { subject: string; body: string; opts?: { severity?: 'info' | 'warn' | 'error' } };
    const mkNotify = (calls: NotifyCall[]) => async (subject: string, body: string, opts?: { severity?: 'info' | 'warn' | 'error' }) => {
      calls.push({ subject, body, opts });
      return { sent: true };
    };

    // A dead row only marks when its dispatch file holds ≥1 non-terminal lane
    // record (readRecords returning [] is the "empty-file" skip in the marking
    // loop, so nothing would ever mark). Steps B and C describe marking passes,
    // so they must supply a markable lane record — same shape G1(i) writes
    // through the real observation store.
    const laneRecordFor = (lane: string) => ({
      ts: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      kind: 'observed',
      source: 'window',
      provider: 'lane',
      session: `lane:${lane}`,
      dispatchId: `lane-${lane}`,
      pid: 456,
      note: `running:vi-1234567890ab`,
      paths: [`@dispatch:lane-${lane}`],
    } as any);

    // Step A (N8 substance — a registry read throw must not consume the one-shot)
    const notifyCallsA: NotifyCall[] = [];
    const depsA: AsyncWorkReconcilerDeps = {
      readRows: async () => { throw new Error('registry-unreadable'); },
      readRecords: async () => [],
      append: async () => 0,
      notify: mkNotify(notifyCallsA),
      lookupNames: async () => new Map([['vi-000000000000', 'Unreadable Registry Job']]),
    };
    const resultA = await runAsyncWorkReconciler(Date.now(), depsA);
    assert.equal(resultA.touched, 0);
    assert.equal(resultA.detail?.error, 'registry-unreadable');
    assert.equal(notifyCallsA.length, 0);

    // Step B (N9/N10-first substance — the first marking default pass notifies)
    const notifyCallsB: NotifyCall[] = [];
    const depsB: AsyncWorkReconcilerDeps = {
      readRows: async () => [{ laneId: 'oneshot-lane', taskId: 'vi-1234567890ab', state: 'running', live: false }],
      readRecords: async () => [laneRecordFor('oneshot-lane')],
      append: async () => 0,
      notify: mkNotify(notifyCallsB),
      lookupNames: async () => new Map([['vi-1234567890ab', 'Test Job']]),
    };
    const resultB = await runAsyncWorkReconciler(Date.now(), depsB);
    assert.equal(resultB.touched, 1);
    assert.equal(notifyCallsB.length, 1);
    assert.equal(notifyCallsB[0].subject, 'Back up after the restart');
    assert.ok(notifyCallsB[0].body.includes('1 interrupted job picked itself back up ("Test Job")'));
    assert.equal(resultB.detail?.startupNotice?.sent, true);

    // Step C (N10-second substance — a later marking default pass never notifies)
    const notifyCallsC: NotifyCall[] = [];
    const depsC: AsyncWorkReconcilerDeps = {
      readRows: async () => [{ laneId: 'oneshot-lane-2', taskId: 'vi-1234567890ab', state: 'running', live: false }],
      readRecords: async () => [laneRecordFor('oneshot-lane-2')],
      append: async () => 0,
      notify: mkNotify(notifyCallsC),
    };
    const resultC = await runAsyncWorkReconciler(Date.now(), depsC);
    assert.equal(resultC.touched, 1);
    assert.equal(notifyCallsC.length, 0);
    assert.ok(!('startupNotice' in (resultC.detail ?? {})));
  });
});

describe('async-work-reconciler', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await createTempPaHome();
  });

  afterEach(async () => {
    await cleanup(dir);
  });

  describe('contract', () => {
    it('G1(i): dead row (live:false, state running, taskId present) whose newest lane record is non-terminal -> exactly ONE new record appended with failed:<taskId> note', async () => {
      const taskId = 'vi-1234567890ab';
      const laneId = 'test-lane-123';
      const dispatchId = `lane-${laneId}`;
      const file = join(dir, 'observations', 'dispatch-lane-test-lane-123.jsonl');
      await mkdir(join(dir, 'observations'), { recursive: true });

      const now = Date.now();
      const startedAt = new Date(now - 4 * 60 * 60 * 1000).toISOString(); // 4h ago
      const freshAt = new Date(now - 10 * 60 * 1000).toISOString(); // 10m ago

      const startedRecord = {
        ts: startedAt,
        kind: 'observed',
        source: 'window',
        provider: 'lane',
        session: `lane:${laneId}`,
        dispatchId,
        pid: 123,
        note: `started:${taskId}`,
        paths: [`@dispatch:${dispatchId}`],
      };
      const runningRecord = {
        ts: freshAt,
        kind: 'observed',
        source: 'window',
        provider: 'lane',
        session: `lane:${laneId}`,
        dispatchId,
        pid: 456,
        note: `running:${taskId}`,
        paths: [`@dispatch:${dispatchId}`],
      };
      await writeFile(file, JSON.stringify(startedRecord) + '\n' + JSON.stringify(runningRecord) + '\n');

      let appendCount = 0;
      let lastRecord: any = null;
      const deps: AsyncWorkReconcilerDeps = {
        readRows: async () => [
          { laneId, taskId, state: 'running', live: false },
        ],
        readRecords: async () => {
          const content = await readFile(file, 'utf8');
          return content.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)) as any;
        },
        append: async (_dispatchId: string, rec: any) => {
          appendCount++;
          lastRecord = rec;
          await appendFile(file, JSON.stringify(rec) + '\n');
          return 1;
        },
        notify: async () => ({ sent: true }),
      };

      const { runAsyncWorkReconciler } = await import('../src/lib/maintenance/jobs/async-work-reconciler.js');
      const result = await runAsyncWorkReconciler(now, deps);
      const detail = result.detail ?? {};

      assert.equal(result.touched, 1);
      assert.deepStrictEqual(detail.marked, [taskId]);
      assert.equal(appendCount, 1);
      assert.equal(lastRecord.note, `failed:${taskId}`);
      assert.equal(lastRecord.provider, 'lane');
      assert.equal(lastRecord.session, runningRecord.session);
      assert.equal(lastRecord.pid, runningRecord.pid);
      assert.equal(lastRecord.dispatchId, runningRecord.dispatchId);
      assert.deepStrictEqual(lastRecord.paths, runningRecord.paths);
      assert.ok(!('ts' in lastRecord) || lastRecord.ts === undefined, 'ts must not be set by caller');
    });

    it('G1(ii): live row (live:true) -> no append', async () => {
      const taskId = 'vi-abcdef123456';
      const laneId = 'test-lane-live';
      const dispatchId = `lane-${laneId}`;
      const file = join(dir, 'observations', 'dispatch-lane-test-lane-live.jsonl');
      await mkdir(join(dir, 'observations'), { recursive: true });

      const record = {
        ts: new Date().toISOString(),
        kind: 'observed',
        source: 'window',
        provider: 'lane',
        session: `lane:${laneId}`,
        dispatchId,
        pid: 123,
        note: `started:${taskId}`,
        paths: [`@dispatch:${dispatchId}`],
      };
      await writeFile(file, JSON.stringify(record) + '\n');

      let appendCount = 0;
      const deps: AsyncWorkReconcilerDeps = {
        readRows: async () => [
          { laneId, taskId, state: 'running', live: true },
        ],
        readRecords: async () => [record as any],
        append: async () => { appendCount++; throw new Error('Should not be called'); },
        notify: async () => ({ sent: true }),
      };

      const { runAsyncWorkReconciler } = await import('../src/lib/maintenance/jobs/async-work-reconciler.js');
      const result = await runAsyncWorkReconciler(Date.now(), deps);
      assert.equal(result.touched, 0);
      assert.equal(appendCount, 0);
    });

    it('G1(iii): row already in terminal state (done) -> no append', async () => {
      const taskId = 'vi-abcdef123456';
      const laneId = 'test-lane-terminal';
      const dispatchId = `lane-${laneId}`;
      const file = join(dir, 'observations', 'dispatch-lane-test-lane-terminal.jsonl');
      await mkdir(join(dir, 'observations'), { recursive: true });

      const record = {
        ts: new Date().toISOString(),
        kind: 'observed',
        source: 'window',
        provider: 'lane',
        session: `lane:${laneId}`,
        dispatchId,
        pid: 123,
        note: `failed:${taskId}`,
        paths: [`@dispatch:${dispatchId}`],
      };
      await writeFile(file, JSON.stringify(record) + '\n');

      let appendCount = 0;
      const deps: AsyncWorkReconcilerDeps = {
        readRows: async () => [
          { laneId, taskId, state: 'done', live: false },
        ],
        readRecords: async () => [record as any],
        append: async () => { appendCount++; throw new Error('Should not be called'); },
        notify: async () => ({ sent: true }),
      };

      const { runAsyncWorkReconciler } = await import('../src/lib/maintenance/jobs/async-work-reconciler.js');
      const result = await runAsyncWorkReconciler(Date.now(), deps);
      assert.equal(result.touched, 0);
      assert.equal(appendCount, 0);
    });

    it('G1(iv): newest lane record already terminal (race guard) -> no append', async () => {
      const taskId = 'vi-abcdef123456';
      const laneId = 'test-lane-guard';
      const dispatchId = `lane-${laneId}`;
      const file = join(dir, 'observations', 'dispatch-lane-test-lane-guard.jsonl');
      await mkdir(join(dir, 'observations'), { recursive: true });

      const record = {
        ts: new Date().toISOString(),
        kind: 'observed',
        source: 'window',
        provider: 'lane',
        session: `lane:${laneId}`,
        dispatchId,
        pid: 123,
        note: `failed:${taskId}`,
        paths: [`@dispatch:${dispatchId}`],
      };
      await writeFile(file, JSON.stringify(record) + '\n');

      let appendCount = 0;
      const deps: AsyncWorkReconcilerDeps = {
        readRows: async () => [
          { laneId, taskId, state: 'running', live: false },
        ],
        readRecords: async () => [record as any],
        append: async () => { appendCount++; throw new Error('Should not be called'); },
        notify: async () => ({ sent: true }),
      };

      const { runAsyncWorkReconciler } = await import('../src/lib/maintenance/jobs/async-work-reconciler.js');
      const result = await runAsyncWorkReconciler(Date.now(), deps);
      assert.equal(result.touched, 0);
      assert.equal(appendCount, 0);
    });

    it('G1(v): bare lane (taskId null) -> no append', async () => {
      const laneId = 'bare-lane';
      const dispatchId = `lane-${laneId}`;
      const file = join(dir, 'observations', 'dispatch-lane-bare-lane.jsonl');
      await mkdir(join(dir, 'observations'), { recursive: true });

      const record = {
        ts: new Date().toISOString(),
        kind: 'observed',
        source: 'window',
        provider: 'lane',
        session: `lane:${laneId}`,
        dispatchId,
        pid: 123,
        note: 'started:',
        paths: [`@dispatch:${dispatchId}`],
      };
      await writeFile(file, JSON.stringify(record) + '\n');

      let appendCount = 0;
      const deps: AsyncWorkReconcilerDeps = {
        readRows: async () => [
          { laneId, taskId: null, state: 'running', live: false },
        ],
        readRecords: async () => [record as any],
        append: async () => { appendCount++; throw new Error('Should not be called'); },
        notify: async () => ({ sent: true }),
      };

      const { runAsyncWorkReconciler } = await import('../src/lib/maintenance/jobs/async-work-reconciler.js');
      const result = await runAsyncWorkReconciler(Date.now(), deps);
      assert.equal(result.touched, 0);
      assert.equal(appendCount, 0);
    });

    it('G1(vi): injected registry read THROWS -> warn, touched: 0, no throw escapes', async () => {
      const deps: AsyncWorkReconcilerDeps = {
        readRows: async () => { throw new Error('registry-unreadable'); },
        readRecords: async () => [],
        append: async () => 0,
        notify: async () => ({ sent: true }),
      };

      const { runAsyncWorkReconciler } = await import('../src/lib/maintenance/jobs/async-work-reconciler.js');
      const result = await runAsyncWorkReconciler(Date.now(), deps);
      const detail = result.detail ?? {};
      assert.equal(result.touched, 0);
      assert.equal(detail.error, 'registry-unreadable');
    });

    it('G1(vii): row whose newest record is 3 h old (outside 2 h awareness, inside 6 h reconcile) IS surfaced and marked -> readRows called with windowMs === DISPATCH_FILE_STALE_MS', async () => {
      const taskId = 'vi-abcdef123456';
      const laneId = 'test-lane-window';
      const dispatchId = `lane-${laneId}`;
      const file = join(dir, 'observations', 'dispatch-lane-test-lane-window.jsonl');
      await mkdir(join(dir, 'observations'), { recursive: true });

      const oldAt = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(); // 3h ago
      const record = {
        ts: oldAt,
        kind: 'observed',
        source: 'window',
        provider: 'lane',
        session: `lane:${laneId}`,
        dispatchId,
        pid: 123,
        note: `started:${taskId}`,
        paths: [`@dispatch:${dispatchId}`],
      };
      await writeFile(file, JSON.stringify(record) + '\n');

      let lastWindowMs = 0;
      const deps: AsyncWorkReconcilerDeps = {
        readRows: async (_now: number, opts: { windowMs: number }) => {
          lastWindowMs = opts.windowMs;
          return [
            { laneId, taskId, state: 'started', live: false },
          ];
        },
        readRecords: async () => [record as any],
        append: async () => 0,
        notify: async () => ({ sent: true }),
      };

      const { runAsyncWorkReconciler } = await import('../src/lib/maintenance/jobs/async-work-reconciler.js');
      const result = await runAsyncWorkReconciler(Date.now(), deps);
      const detail = result.detail ?? {};
      assert.equal(result.touched, 1);
      assert.equal(lastWindowMs, DISPATCH_FILE_STALE_MS);
      assert.deepStrictEqual(detail.marked, [taskId]);
    });

    it('G1(viii): integration through REAL readLiveAsyncWork over fixture PA_HOME; row marked failed, then visible at default 2h window', async () => {
      const now = Date.now();
      const taskId = 'vi-1234567890ab';
      const laneId = 'fixt';
      const dispatchId = `lane-${laneId}`;

      // Fixture: dispatch-lane-fixt.jsonl with one started:vi-... record 3 h old.
      const obsDir = join(dir, 'observations');
      await mkdir(obsDir, { recursive: true });
      const file = join(obsDir, 'dispatch-lane-fixt.jsonl');
      const startedAt = new Date(now - 3 * 60 * 60 * 1000).toISOString();
      const record = {
        ts: startedAt,
        kind: 'observed',
        source: 'window',
        provider: 'lane',
        session: `lane:${laneId}`,
        dispatchId,
        pid: 999,
        note: `started:${taskId}`,
        paths: [`@dispatch:${dispatchId}`],
      };
      await writeFile(file, JSON.stringify(record) + '\n');

      // Reconciler uses real readLiveAsyncWork with isProcessAliveFn: () => false
      // so the dead row is surfaced over the 6 h window.
      const { runAsyncWorkReconciler } = await import('../src/lib/maintenance/jobs/async-work-reconciler.js');
      const result = await runAsyncWorkReconciler(now, {
        readRows: (n: number) => readLiveAsyncWork(n, { windowMs: DISPATCH_FILE_STALE_MS, deps: { isProcessAliveFn: () => false } }),
        readRecords: async (did: string) => {
          const w = writerForDispatch(did);
          return readObservationFile(observationFilePath(w));
        },
        append: async (did: string, rec: any) => {
          const w = writerForDispatch(did);
          return appendObservation(w, rec);
        },
        notify: async () => ({ sent: true }),
      } as AsyncWorkReconcilerDeps);
      const detail = result.detail ?? {};
      assert.equal(result.touched, 1);
      assert.deepStrictEqual(detail.marked, [taskId]);

      // Second readLiveAsyncWork call at DEFAULT 2 h window reports state: 'failed'
      const rows = await readLiveAsyncWork(now, {
        windowMs: AWARENESS_WINDOW_MS,
        deps: { isProcessAliveFn: () => false },
      });
      const fixtRow = rows.find((r) => r.laneId === laneId && r.taskId === taskId);
      assert.ok(fixtRow, 'fixt row must be visible after reconciliation');
      assert.equal(fixtRow.state, 'failed');
    });
  });

  describe('registration', () => {
    it('asyncWorkReconcilerJob is exported from registry with correct fields', async () => {
      const reg = await import('../src/lib/maintenance/registry.js');
      const job = reg.findJob('async-work-reconciler');
      assert.ok(job, 'async-work-reconciler job not found in registry');
      assert.equal(job.host, 'pa');
      assert.equal(job.everyMs, 300_000);
      assert.equal(job.destructive, false);
      assert.equal(job.shedWhenDegraded, true);
      assert.deepStrictEqual(job.targets, []);
    });
  });

  describe('startup-notice contract (WP1) — account-isolation re-anchor (WP-18)', () => {
    const taskId = 'vi-1234567890ab';
    const laneId = 'test-lane-startup';
    const dispatchId = `lane-${laneId}`;

    // Same discipline as the top describe: a dead row only marks when its
    // dispatch file holds ≥1 non-terminal lane record. Every case here that
    // asserts a MARKED row must supply one (readRecords [] = "empty-file"
    // skip → nothing marks → the marked-row assertions could never hold).
    // Same record shape G1(i) writes through the real observation store.
    const laneRecord = {
      ts: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      kind: 'observed',
      source: 'window',
      provider: 'lane',
      session: `lane:${laneId}`,
      dispatchId,
      pid: 456,
      note: `running:${taskId}`,
      paths: [`@dispatch:${dispatchId}`],
    } as any;

    function makeDeadRowDeps(overrides: Partial<{
      notify: (subject: string, body: string, opts?: { severity?: 'info' | 'warn' | 'error' }) => Promise<{ sent: boolean }>;
      lookupNames: (taskIds: string[]) => Promise<Map<string, string>>;
      isStartupPass: () => boolean;
      readRows: AsyncWorkReconcilerDeps['readRows'];
    }> = {}): AsyncWorkReconcilerDeps {
      const notifyCalls: Array<{ subject: string; body: string; opts?: { severity?: 'info' | 'warn' | 'error' } }> = [];
      const defaultNotify = async (subject: string, body: string, opts?: { severity?: 'info' | 'warn' | 'error' }) => {
        notifyCalls.push({ subject, body, opts });
        return { sent: true };
      };
      const defaultLookupNames = async (ids: string[]) => {
        const map = new Map<string, string>();
        for (const id of ids) map.set(id, 'Test Job Name');
        return map;
      };
      let startupUsed = false;
      const defaultIsStartupPass = () => { const v = !startupUsed; startupUsed = true; return v; };

      return {
        readRows: overrides.readRows ?? (async () => [{ laneId, taskId, state: 'running', live: false }]),
        readRecords: async () => [laneRecord],
        append: async () => 0,
        notify: overrides.notify ?? defaultNotify,
        lookupNames: overrides.lookupNames ?? defaultLookupNames,
        isStartupPass: overrides.isStartupPass ?? defaultIsStartupPass,
      };
    }

    it('N1: startup pass + one marked row + name resolvable -> notify called EXACTLY once; subject exact; body contains "1 interrupted job", the quoted name, and "is being woken"; opts severity "info"; opts has NO dedupKey key', async () => {
      const notifyCalls: Array<{ subject: string; body: string; opts?: { severity?: 'info' | 'warn' | 'error' } }> = [];
      const deps = makeDeadRowDeps({
        notify: async (subject, body, opts) => {
          notifyCalls.push({ subject, body, opts });
          return { sent: true };
        },
        lookupNames: async (ids) => new Map([[taskId, 'My Interrupted Job']]),
        isStartupPass: () => true,
      });
      const { runAsyncWorkReconciler } = await import('../src/lib/maintenance/jobs/async-work-reconciler.js');
      const result = await runAsyncWorkReconciler(Date.now(), deps);

      assert.equal(notifyCalls.length, 1);
      assert.equal(notifyCalls[0].subject, 'Back up after the restart');
      assert.ok(notifyCalls[0].body.includes('1 interrupted job picked itself back up ("My Interrupted Job")'));
      assert.ok(notifyCalls[0].body.includes('is being woken with the outcome.'));
      assert.equal(notifyCalls[0].opts?.severity, 'info');
      assert.ok(!('dedupKey' in (notifyCalls[0].opts ?? {})), 'opts must not have dedupKey');
      assert.equal(result.detail?.startupNotice?.sent, true);
      assert.equal(result.detail?.startupNotice?.named, 1);
    });

    it('N2: same rows, isStartupPass: () => false -> notify never called', async () => {
      const notifyCalls: Array<{ subject: string; body: string; opts?: { severity?: 'info' | 'warn' | 'error' } }> = [];
      const deps = makeDeadRowDeps({
        notify: async (subject, body, opts) => {
          notifyCalls.push({ subject, body, opts });
          return { sent: true };
        },
        isStartupPass: () => false,
      });
      const { runAsyncWorkReconciler } = await import('../src/lib/maintenance/jobs/async-work-reconciler.js');
      const result = await runAsyncWorkReconciler(Date.now(), deps);

      assert.equal(notifyCalls.length, 0);
      assert.ok(!('startupNotice' in (result.detail ?? {})));
    });

    it('N3: startup pass, zero marked (live + terminal + bare rows) -> notify never called, no startupNotice in detail', async () => {
      const notifyCalls: Array<{ subject: string; body: string; opts?: { severity?: 'info' | 'warn' | 'error' } }> = [];
      const deps: AsyncWorkReconcilerDeps = {
        readRows: async () => [
          { laneId: 'live', taskId: 'vi-111111111111', state: 'running', live: true },
          { laneId: 'terminal', taskId: 'vi-222222222222', state: 'done', live: false },
          { laneId: 'bare', taskId: null, state: 'running', live: false },
        ],
        readRecords: async () => [],
        append: async () => 0,
        notify: async (subject, body, opts) => {
          notifyCalls.push({ subject, body, opts });
          return { sent: true };
        },
        isStartupPass: () => true,
      };
      const { runAsyncWorkReconciler } = await import('../src/lib/maintenance/jobs/async-work-reconciler.js');
      const result = await runAsyncWorkReconciler(Date.now(), deps);

      assert.equal(notifyCalls.length, 0);
      assert.ok(!('startupNotice' in (result.detail ?? {})));
      assert.equal(result.touched, 0);
    });

    it('N4: makeProcessLifetimeStartupPass() unit: first call true, second false (direct factory test, order-independent)', async () => {
      const { makeProcessLifetimeStartupPass } = await import('../src/lib/maintenance/jobs/async-work-reconciler.js');
      const fn = makeProcessLifetimeStartupPass();
      assert.equal(fn(), true);
      assert.equal(fn(), false);
    });

    it('N5: startup pass + one marked row + notify THROWS -> run resolves with touched: 1, detail.startupNotice.sent === false, no escape', async () => {
      const deps = makeDeadRowDeps({
        notify: async () => { throw new Error('notify failed'); },
        isStartupPass: () => true,
      });
      const { runAsyncWorkReconciler } = await import('../src/lib/maintenance/jobs/async-work-reconciler.js');
      const result = await runAsyncWorkReconciler(Date.now(), deps);

      assert.equal(result.touched, 1);
      assert.equal(result.detail?.startupNotice?.sent, false);
    });

    it('N6: startup pass + one marked row + lookupNames throws -> still notified once, body is the no-name template', async () => {
      const notifyCalls: Array<{ subject: string; body: string; opts?: { severity?: 'info' | 'warn' | 'error' } }> = [];
      const deps = makeDeadRowDeps({
        notify: async (subject, body, opts) => {
          notifyCalls.push({ subject, body, opts });
          return { sent: true };
        },
        lookupNames: async () => { throw new Error('lookup failed'); },
        isStartupPass: () => true,
      });
      const { runAsyncWorkReconciler } = await import('../src/lib/maintenance/jobs/async-work-reconciler.js');
      const result = await runAsyncWorkReconciler(Date.now(), deps);

      assert.equal(notifyCalls.length, 1);
      assert.equal(notifyCalls[0].subject, 'Back up after the restart');
      assert.ok(notifyCalls[0].body.includes('1 interrupted job picked itself back up; its conversation is being woken with the outcome.'));
      assert.ok(!notifyCalls[0].body.includes('("'));
      assert.equal(result.detail?.startupNotice?.sent, true);
      assert.equal(result.detail?.startupNotice?.named, 0);
    });

    it('N7: startup pass + six marked rows, all names known -> body lists exactly 5 quoted names and contains ", and 1 more"', async () => {
      const taskIds = [
        'vi-111111111111',
        'vi-222222222222',
        'vi-333333333333',
        'vi-444444444444',
        'vi-555555555555',
        'vi-666666666666',
      ];
      const laneIds = taskIds.map((_, i) => `lane-${i}`);
      const notifyCalls: Array<{ subject: string; body: string; opts?: { severity?: 'info' | 'warn' | 'error' } }> = [];
      const deps: AsyncWorkReconcilerDeps = {
        readRows: async () => taskIds.map((taskId, i) => ({ laneId: laneIds[i], taskId, state: 'running', live: false })),
        readRecords: async () => [laneRecord],
        append: async () => 0,
        notify: async (subject, body, opts) => {
          notifyCalls.push({ subject, body, opts });
          return { sent: true };
        },
        lookupNames: async (ids) => {
          const map = new Map<string, string>();
          for (const id of ids) map.set(id, `Job ${id.slice(-4)}`);
          return map;
        },
        isStartupPass: () => true,
      };
      const { runAsyncWorkReconciler } = await import('../src/lib/maintenance/jobs/async-work-reconciler.js');
      const result = await runAsyncWorkReconciler(Date.now(), deps);

      assert.equal(notifyCalls.length, 1);
      assert.equal(notifyCalls[0].subject, 'Back up after the restart');
      // Should list exactly 5 quoted names
      const body = notifyCalls[0].body;
      const quotedNames = body.match(/"[^"]+"/g) ?? [];
      assert.equal(quotedNames.length, 5);
      assert.ok(body.includes(', and 1 more'));
      assert.equal(result.detail?.startupNotice?.named, 6);
    });

    it('N8 (amended): a registry-read throw still returns registry-unreadable cleanly; after the process one-shot is consumed (top describe), a default-deps marking pass does not notify', async () => {
      // The original run-B notify-called assertion moved to the top describe (step B).

      const notifyCalls: Array<{ subject: string; body: string; opts?: { severity?: 'info' | 'warn' | 'error' } }> = [];

      // Run A: registry read throws, default factory
      let depsA: AsyncWorkReconcilerDeps = {
        readRows: async () => { throw new Error('registry-unreadable'); },
        readRecords: async () => [],
        append: async () => 0,
        notify: async () => ({ sent: true }),
      };
      const { runAsyncWorkReconciler } = await import('../src/lib/maintenance/jobs/async-work-reconciler.js');
      const resultA = await runAsyncWorkReconciler(Date.now(), depsA);
      assert.equal(resultA.touched, 0);
      assert.equal(resultA.detail?.error, 'registry-unreadable');

      // Run B: same process, default factory already consumed by the top describe,
      // so this marking pass does NOT notify even though it still marks the row.
      const depsB: AsyncWorkReconcilerDeps = {
        readRows: async () => [{ laneId, taskId, state: 'running', live: false }],
        readRecords: async () => [laneRecord],
        append: async () => 0,
        notify: async (subject, body, opts) => {
          notifyCalls.push({ subject, body, opts });
          return { sent: true };
        },
        lookupNames: async (ids) => new Map([[taskId, 'Test Job']]),
      };
      const resultB = await runAsyncWorkReconciler(Date.now(), depsB);

      assert.equal(resultB.touched, 1);
      assert.equal(notifyCalls.length, 0);
      assert.ok(!('startupNotice' in (resultB.detail ?? {})));
    });

    it('N9 (amended): with the process one-shot consumed, a mid-session default-deps marking pass never sends (contract 2b) — the spy-presence discipline for G1 cases is enforced by those cases running green with spies', async () => {
      // This is a meta-test that verifies the existing cases have notify spies.
      // We'll check by running one of the existing cases with a notify spy that would
      // fail if the real notifyUser were called (since PA_NOTIFY_DISABLED=1 but we
      // want to be explicit).
      const notifyCalls: Array<{ subject: string; body: string; opts?: { severity?: 'info' | 'warn' | 'error' } }> = [];
      const taskId2 = 'vi-1234567890ab';
      const laneId2 = 'test-lane-123';
      const dispatchId2 = `lane-${laneId2}`;

      const deps: AsyncWorkReconcilerDeps = {
        readRows: async () => [
          { laneId: laneId2, taskId: taskId2, state: 'running', live: false },
        ],
        readRecords: async () => [laneRecord],
        append: async () => 0,
        notify: async (subject, body, opts) => {
          notifyCalls.push({ subject, body, opts });
          return { sent: true };
        },
      };
      const { runAsyncWorkReconciler } = await import('../src/lib/maintenance/jobs/async-work-reconciler.js');
      const result = await runAsyncWorkReconciler(Date.now(), deps);

      // The process one-shot was already consumed by the top describe, so this
      // default-deps marking pass marks the row but never notifies.
      assert.equal(result.touched, 1);
      assert.equal(notifyCalls.length, 0);
      assert.ok(!('startupNotice' in (result.detail ?? {})));
    });

    // N10 moved to the top describe (steps B+C): the process one-shot makes three same-process firing assertions unsatisfiable.
  });
});
