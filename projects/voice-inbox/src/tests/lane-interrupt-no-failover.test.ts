/**
 * WP1 (2026-11-24) — a killed run must never fail over, and a ledger-cancelled
 * row must never spawn a worker.
 *
 * Incident (2026-11-24 00:09 UTC, ~/.pa-work/logs/voice-inbox-server.log):
 * a steer-interrupt killed the running claude turn, a redirect was queued on
 * the SAME thread record (same `pwa-<key>-th<n>` resource), and the killed
 * turn's failover cascade went on to codex (401) and devin while the redirect's
 * own claude waited ~240s behind the resource lock. Root cause: the interrupt
 * signal was keyed by RESOURCE, so the redirect's runSeq bump made the dying
 * run's signal look stale and it was dropped before the cascade polled it.
 *
 * These tests drive the REAL unified executor (pa/dist/src/lib/lane-engine/
 * executor.js) with a fake adapter and a fake dispatch that emulates
 * runWithFailover's per-hop contract (workers.ts): before each candidate it
 * polls `isCancelled`, and before each hop it polls `isAbandoned`. Both are
 * the executor's own closures, so the assertions exercise the production
 * cancellation/abandonment wiring, not a reimplementation of it.
 *
 * Can-fail: on the pre-WP1 executor, test 1 sees codex invoked (the redirect
 * cleared the dying run's signal) and test 2 sees claude spawned for an
 * already-cancelled row. Both pass only with the per-dispatch token + the
 * ledger abandonment gate.
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

import {
  executeLaneThread,
  fireLaneThread,
  signalThreadInterrupt,
  _waitForThreadExecutionsForTest,
  _resetThreadInterruptsForTest,
  type LaneDispatchFn,
  type LaneThreadAdapter,
} from '../../../../pa/dist/src/lib/lane-engine/executor.js';
import {
  bumpRunSeq,
  configureThreadStore,
  createThread,
  getThread,
  _clearThreadsForTest,
  _resetThreadStoreConfigForTest,
  _setStoreDirForTest,
} from '../../../../pa/dist/src/lib/lane-engine/thread-store.js';

const KEY = '0_0';
const TASK_A = 'vi-aaaaaaaaaaaa';
const TASK_B = 'vi-bbbbbbbbbbbb';

const OK = { success: true, output: 'done', exitCode: 0 } as const;
const KILLED = { success: false, output: '', error: 'killed by operator', exitCode: 143 } as const;

let workDir: string;
let homeDir: string;
let priorPaHome: string | undefined;
let fireRef: { adapter: LaneThreadAdapter; dispatch: LaneDispatchFn } | undefined;

function makeAdapter(resourceFor: (n: number) => string): LaneThreadAdapter {
  return {
    logModule: 'channel-engine',
    resourceFor,
    onStart: async () => {},
    prepareDispatch: async (input) => ({
      prompt: input.drainedText || 'wp1-test-prompt',
      options: { resource: input.resource, isCancelled: input.isCancelled },
    }),
    parseOutput: (output) => ({ cleaned: output, meta: null, premature: false }),
    emptyOutputIsFailure: false,
    onParked: async () => {},
    onRetry: async () => {},
    onFailed: async () => {},
    captureSession: async () => undefined,
    onDone: async () => {},
    fire: (claimed) => {
      if (!fireRef) return;
      for (const rec of claimed) fireLaneThread({ key: KEY, thread: rec, adapter: fireRef.adapter, dispatch: fireRef.dispatch });
    },
    claimOptions: () => ({}),
    canClaim: () => true,
    releaseReservationsOnTerminal: false,
  };
}

function writeLedger(state: string, taskId: string): void {
  const dir = join(homeDir, 'voice-inbox');
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, 'ledger.sqlite'));
  db.exec('CREATE TABLE IF NOT EXISTS tasks (task_id TEXT PRIMARY KEY, state TEXT NOT NULL)');
  db.prepare('INSERT OR REPLACE INTO tasks (task_id, state) VALUES (?, ?)').run(taskId, state);
  db.close();
}

function setLedgerState(state: string, taskId: string): void {
  const db = new Database(join(homeDir, 'voice-inbox', 'ledger.sqlite'));
  try {
    db.prepare('UPDATE tasks SET state = ? WHERE task_id = ?').run(state, taskId);
  } finally {
    db.close();
  }
}

async function makeThread(voiceTaskIds: string[] | undefined) {
  const created = await createThread(KEY, {
    title: 'wp1 test thread',
    goal: 'prove the killed run never fails over',
    workdir: workDir,
    voiceTaskIds,
  });
  assert.equal(created.ok, true, created.ok ? '' : created.reason);
  return created.thread;
}

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'wp1-vi-work-'));
  homeDir = mkdtempSync(join(tmpdir(), 'wp1-vi-home-'));
  priorPaHome = process.env.PA_HOME;
  process.env.PA_HOME = homeDir;
  _resetThreadInterruptsForTest();
  _clearThreadsForTest();
  _setStoreDirForTest(workDir);
  configureThreadStore({ channel: 'pwa', emitTopicEvents: false });
  fireRef = undefined;
});

afterEach(() => {
  if (priorPaHome === undefined) delete process.env.PA_HOME;
  else process.env.PA_HOME = priorPaHome;
  _resetThreadInterruptsForTest();
  _setStoreDirForTest(undefined);
  _resetThreadStoreConfigForTest();
  rmSync(workDir, { recursive: true, force: true });
  rmSync(homeDir, { recursive: true, force: true });
});

test('WP1-T1: a steer-interrupt + redirect on the same resource never fails the killed run over', async () => {
  const rec = await makeThread([TASK_A]);
  const resource = `pwa-${KEY}-th${rec.n}`;
  const adapter = makeAdapter((n) => `pwa-${KEY}-th${n}`);

  let codexInvoked = false;
  let redirectStarted = false;
  let releaseRedirect: () => void = () => {};
  const redirectStartedP = new Promise<void>((resolve) => {
    releaseRedirect = resolve;
  });

  // The redirect's own turn: the corrected prompt, which must run and succeed.
  const redirectDispatch: LaneDispatchFn = async () => {
    redirectStarted = true;
    releaseRedirect();
    return { worker: 'claude', result: OK };
  };
  fireRef = { adapter, dispatch: redirectDispatch };

  // The killed turn over a fake worker chain [claude, codex], mirroring
  // workers.ts: poll isCancelled BEFORE spawning each candidate.
  const firstDispatch: LaneDispatchFn = async (_prompt, opts) => {
    const chain = ['claude', 'codex'] as const;
    for (const worker of chain) {
      if (opts.isCancelled?.() === true) return { worker, result: KILLED };
      if (worker === 'claude') {
        // claude starts; the operator steers mid-run (signal + bump + a
        // redirect refire on the SAME record), then claude exits 143.
        const before = await getThread(KEY, rec.id);
        assert.ok(before, 'record must exist');
        signalThreadInterrupt(resource, before.runSeq);
        await bumpRunSeq(KEY, rec.id);
        const fresh = await getThread(KEY, rec.id);
        assert.ok(fresh, 'record must exist after the bump');
        fireLaneThread({ key: KEY, thread: fresh, adapter, dispatch: redirectDispatch });
        // Wait until the redirect is genuinely dispatching: by now the
        // pre-WP1 executor has already swept the (resource-keyed) stale signal.
        await redirectStartedP;
        continue;
      }
      codexInvoked = true;
      return { worker, result: { success: false, output: '', error: 'codex 401', exitCode: 1 } };
    }
    return { worker: 'claude', result: KILLED };
  };

  fireLaneThread({ key: KEY, thread: rec, adapter, dispatch: firstDispatch });
  await _waitForThreadExecutionsForTest();

  assert.equal(codexInvoked, false, 'the killed run must not hop to codex after a redirect on the same resource');
  assert.equal(redirectStarted, true, 'the redirect must run');
  const after = await getThread(KEY, rec.id);
  assert.equal(after?.status, 'done', 'the redirect turn must complete');
});

test('WP1-T2: a ledger-cancelled row spawns nothing and never fails over', async () => {
  // (a) Already terminal before the dispatch starts: the pre-dispatch gate.
  writeLedger('cancelled', TASK_A);
  const rec = await makeThread([TASK_A]);
  const adapter = makeAdapter((n) => `pwa-${KEY}-th${n}`);

  let spawned = false;
  const neverDispatch: LaneDispatchFn = async () => {
    spawned = true;
    return { worker: 'claude', result: OK };
  };
  await executeLaneThread({ key: KEY, thread: rec, adapter, dispatch: neverDispatch });
  await _waitForThreadExecutionsForTest();

  assert.equal(spawned, false, 'a row whose only task is already cancelled must not spawn a worker');
  const after = await getThread(KEY, rec.id);
  assert.equal(after?.status, 'cancelled', 'the abandoned record must be closed cancelled');

  // (b) Cancelled WHILE claude runs (no lane-level signal — the ledger-only
  // cancel that caused the incident): the failover hop must not spawn codex.
  writeLedger('running', TASK_B);
  const rec2 = await makeThread([TASK_B]);
  let codexInvoked = false;
  const dispatch: LaneDispatchFn = async (_prompt, opts) => {
    setLedgerState('cancelled', TASK_B);
    // workers.ts's per-hop contract: poll isAbandoned before the next candidate.
    // Cast so this file also compiles against the PRE-WP1 RunOptions (no
    // `isAbandoned` field) for the can-fail run: the field is absent at
    // runtime there, which is exactly the defect this test pins.
    const probe = (opts as { isAbandoned?: () => Promise<boolean> | boolean }).isAbandoned;
    const abandoned = probe ? (await probe()) === true : false;
    if (!abandoned) {
      codexInvoked = true;
      return { worker: 'codex', result: { success: false, output: '', error: 'codex 401', exitCode: 1 } };
    }
    return { worker: 'claude', result: KILLED };
  };
  fireLaneThread({ key: KEY, thread: rec2, adapter, dispatch });
  await _waitForThreadExecutionsForTest();

  assert.equal(codexInvoked, false, 'a task cancelled mid-run must not fail the turn over to codex');
  // And the record must be SETTLED: a ledger-only cancel has no other owner,
  // so the executor closes it cancelled instead of leaving it `running` on a
  // maxRunning slot until reconcile's grace elapses.
  const after2 = await getThread(KEY, rec2.id);
  assert.equal(after2?.status, 'cancelled', 'a mid-run-cancelled record must be settled cancelled, not left running');
});
