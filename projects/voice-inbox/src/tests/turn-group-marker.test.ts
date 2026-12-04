/**
 * Annotation-comments WP-B4 (D6/D7): the engine writes the turn marker at
 * dispatch. `prepareDispatch` computes the turn's ids and fires ONE `turn`
 * op when two or more are open; the non-seam resumed arm appends the pa
 * `oneTurnContract`. Drives the REAL adapter over the REAL pa thread store.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makePwaThreadAdapter, type PwaThreadDeps } from '../pwa-thread-adapter.js';
import { _setLaneLedgerSyncMarkForTest, _setLaneLedgerSyncResumableForTest, _setLaneLedgerSyncSelectForTest } from '../lane-ledger-sync.js';
import { isSteerMarker } from '../contracts.js';
import type { LaneExecutorDeps, LaneExecutorPa } from '../lane-executor.js';

const store = await import('../../../../pa/dist/src/lib/lane-engine/thread-store.js');
const engine = await import('../../../../pa/dist/src/lib/lane-engine/executor.js');
const pwaLanes = await import('../../../../pa/dist/src/lib/lane-engine/pwa-lanes.js');
const entries = await import('../../../../pa/dist/src/lib/voice-inbox-entries.js');
const steerCompose = await import('../../../../pa/dist/src/lib/steer-compose.js');

const A = 'vi-0123456789ab';
const B = 'vi-0123456789cd';
const C = 'vi-0123456789ef';
let DIR = '';
type OpsArg = Parameters<NonNullable<LaneExecutorPa['recordConversationOps']>>[0];

function makePa(ops: OpsArg[], over: Partial<LaneExecutorPa> = {}): LaneExecutorPa {
  return {
    runWithFailover: async () => ({ result: { output: 'ok' }, worker: 'w' }),
    loadSecrets: async () => ({}),
    listWorkerPids: async () => [],
    parsePaMeta: (output: string) => ({ cleaned: output, meta: null }),
    PA_META_PROTECTED_SKILLS: new Set(),
    validateWatchInput: () => ({ ok: false, error: 'stub' }),
    addWatchJob: async () => ({ ok: false, error: 'stub' }),
    appendKbNote: async () => false,
    readTopicRegistry: () => [],
    extractVoiceInboxTaskIds: entries.extractVoiceInboxTaskIds,
    PWA_WORKER_RULES: 'rules',
    recordConversationOps: async (o) => { ops.push(o); },
    oneTurnContract: steerCompose.oneTurnContract,
    // The resume gate: a valid captured session on a resume-capable CLI.
    isLaneSessionValid: async () => true,
    laneResumeArgsFor: () => ['--resume', 'sess-1'],
    ...over,
  };
}

function makeDeps(pa: LaneExecutorPa, over: Partial<LaneExecutorDeps> = {}): PwaThreadDeps {
  const laneDeps: LaneExecutorDeps = {
    pa,
    voiceInboxDir: join(DIR, 'voice-inbox'),
    paHomeDir: join(DIR, 'pa-home'),
    repoRoot: DIR,
    logFn: () => {},
    ...over,
  };
  return { laneDeps, store, engine, pwaLanes, log: () => {} };
}

async function seed(voiceTaskIds: string[], session?: string) {
  const created = await store.createThread('0_5', {
    title: 'Lane turn rq-1',
    goal: 'hello',
    workdir: join(DIR, 'pa-home', 'topic-brains', '0_5'),
    voiceTaskIds,
    startQueued: true,
    pwa: { qId: 'rq-1', queuedTs: '2026-09-29T00:00:00.000Z' },
  });
  assert.ok(created.ok, JSON.stringify(created));
  if (session !== undefined) await store.updateThread('0_5', 't-1', { session: { session_id: session, worker: 'claude', started_at: '2026-09-29T00:00:00.000Z' } });
  const row = await store.getThread('0_5', 't-1');
  assert.ok(row);
  return row!;
}

const input = (rec: Awaited<ReturnType<typeof seed>>, mode: 'fresh' | 'resumed', drainedText: string) => ({
  rec, mode, drainedText, upstream: '', resource: 'pwa-0_5-th1', isCancelled: () => false,
});

describe('WP-B4 turn marker at dispatch', () => {
  beforeEach(() => {
    DIR = mkdtempSync(join(tmpdir(), 'turn-group-'));
    store.configureThreadStore({
      channel: 'pwa', rootDir: () => join(DIR, 'lane-threads'),
      maxGoalChars: 1_000_000, maxVoiceTaskIds: 200, emitTopicEvents: false,
    });
    _setLaneLedgerSyncSelectForTest((ids) => [...ids]);
  });
  afterEach(async () => {
    await engine._waitForThreadExecutionsForTest();
    _setLaneLedgerSyncSelectForTest(undefined);
    _setLaneLedgerSyncResumableForTest(undefined);
    _setLaneLedgerSyncMarkForTest(undefined);
    store._resetThreadStoreConfigForTest();
    store._clearThreadsForTest();
    rmSync(DIR, { recursive: true, force: true });
  });

  it('TG1: a fresh claim with two open ids writes ONE turn op (also under runTurnFn)', async () => {
    const rec = await seed([A, B]);
    for (const seam of [true, false]) {
      const ops: OpsArg[] = [];
      const deps = makeDeps(makePa(ops), seam ? { runTurnFn: async () => ({ output: 'ok', worker: 'w' }) } : {});
      await makePwaThreadAdapter('0_5', deps).prepareDispatch(input(rec, 'fresh', ''));
      assert.equal(ops.length, 1, `seam=${seam}: one recordConversationOps call, got ${JSON.stringify(ops)}`);
      assert.equal(ops[0].length, 1);
      const op = ops[0][0] as { op: string; taskIds: string[]; turnId: string };
      assert.equal(op.op, 'turn');
      assert.deepEqual(op.taskIds, [A, B]);
      assert.match(op.turnId, /^pwa-0_5-th1@\d{4}-\d{2}-\d{2}T/);
    }
  });

  it('TG2: a resumed turn takes its ids from the drained text and ends with the contract', async () => {
    const rec = await seed([A], 'sess-1');
    const ops: OpsArg[] = [];
    const deps = makeDeps(makePa(ops));
    const drained = `[Voice inbox task ${A}] one

[Voice inbox task ${B}] two`;
    const ids = entries.extractVoiceInboxTaskIds(drained);
    assert.equal(ids.length, 2, `fixture must carry two ids, got ${JSON.stringify(ids)}`);
    const prepared = await makePwaThreadAdapter('0_5', deps).prepareDispatch(input(rec, 'resumed', drained));
    assert.equal(ops.length, 1);
    assert.deepEqual((ops[0][0] as { taskIds: string[] }).taskIds, ids);
    assert.ok(prepared.prompt.endsWith(steerCompose.oneTurnContract(ids)), 'prompt ends with the contract');
  });

  it('TG3: a single id writes no op and no contract', async () => {
    const rec = await seed([A], 'sess-1');
    const ops: OpsArg[] = [];
    const deps = makeDeps(makePa(ops));
    const fresh = await makePwaThreadAdapter('0_5', deps).prepareDispatch(input(rec, 'fresh', ''));
    const resumed = await makePwaThreadAdapter('0_5', deps).prepareDispatch(input(rec, 'resumed', `[Voice inbox task ${A}] only`));
    assert.equal(ops.length, 0, JSON.stringify(ops));
    assert.ok(!fresh.prompt.includes('are ONE turn'));
    assert.ok(!resumed.prompt.includes('are ONE turn'));
  });

  const item = (id: string, kind: 'queue' | 'redirect', runSeq: number | undefined) => ({
    id, kind, text: 'x', taskIds: [id], at: '2026-11-30T00:00:00.000Z', takenRunSeq: runSeq,
  });

  it('TG5: a resumed turn delivering a redirect item carries the stopped turn\'s live tasks first, stamps the item tasks running, then writes ONE op', async () => {
    const rec = await seed([A], 'sess-1');
    const withItem = { ...rec, voiceTaskIds: [B, A], pendingItems: [item(B, 'redirect', rec.runSeq)] } as typeof rec;
    const calls: string[] = [];
    const ops: OpsArg[] = [];
    _setLaneLedgerSyncResumableForTest((ids) => ids.filter((id) => id === A));
    _setLaneLedgerSyncMarkForTest((ids, resource, _d, opts) => {
      calls.push(`mark:${ids.join(',')}:${resource}:${(opts?.from ?? []).join('|')}`);
      return ids.length;
    });
    const deps = makeDeps(makePa(ops, { recordConversationOps: async (o) => { calls.push('turn'); ops.push(o); } }));
    const prepared = await makePwaThreadAdapter('0_5', deps).prepareDispatch(input(withItem, 'resumed', `[Voice task ${B}] also add a pricing table`));
    assert.deepEqual(calls, [`mark:${B}:pwa-0_5-th1:received|routed`, 'turn']);
    assert.deepEqual((ops[0][0] as { taskIds: string[] }).taskIds, [A, B]);
    assert.ok(prepared.prompt.endsWith(steerCompose.oneTurnContract([A, B])));
  });

  it('TG6: queue-only items keep their ids from the drained text, carry nothing and stamp nothing', async () => {
    const rec = await seed([A], 'sess-1');
    const withItems = { ...rec, voiceTaskIds: [A, B, C], pendingItems: [item(B, 'queue', rec.runSeq), item(C, 'queue', rec.runSeq)] } as typeof rec;
    const calls: string[] = [];
    const ops: OpsArg[] = [];
    _setLaneLedgerSyncResumableForTest((ids) => [...ids]);
    _setLaneLedgerSyncMarkForTest((ids) => { calls.push('mark'); return ids.length; });
    const deps = makeDeps(makePa(ops));
    await makePwaThreadAdapter('0_5', deps).prepareDispatch(input(withItems, 'resumed', `[Voice task ${B}] one\n\n[Voice task ${C}] two`));
    assert.deepEqual(calls, []);
    assert.equal(ops.length, 1);
    assert.deepEqual((ops[0][0] as { taskIds: string[] }).taskIds, [B, C]);
  });

  it('TG7: a redirect whose stopped turn already ended carries nothing', async () => {
    const rec = await seed([A], 'sess-1');
    const withItem = { ...rec, voiceTaskIds: [B, A], pendingItems: [item(B, 'redirect', rec.runSeq)] } as typeof rec;
    const calls: string[] = [];
    const ops: OpsArg[] = [];
    _setLaneLedgerSyncResumableForTest(() => []);
    _setLaneLedgerSyncMarkForTest((ids) => { calls.push('mark'); return ids.length; });
    const deps = makeDeps(makePa(ops));
    await makePwaThreadAdapter('0_5', deps).prepareDispatch(input(withItem, 'resumed', `[Voice task ${B}] also add a pricing table`));
    assert.deepEqual(calls, []);
    assert.equal(ops.length, 0);
  });

  it('TG8: an id the operator quoted inside a redirect message is never stamped; only the taken item tasks move', async () => {
    const rec = await seed([A], 'sess-1');
    const withItem = { ...rec, voiceTaskIds: [B, A], pendingItems: [item(B, 'redirect', rec.runSeq)] } as typeof rec;
    const marks: string[][] = [];
    _setLaneLedgerSyncResumableForTest((ids) => ids.filter((id) => id === A));
    _setLaneLedgerSyncMarkForTest((ids) => { marks.push([...ids]); return ids.length; });
    const deps = makeDeps(makePa([]));
    await makePwaThreadAdapter('0_5', deps).prepareDispatch(input(withItem, 'resumed', `[Voice task ${B}] also redo what [Voice task ${C}] asked`));
    assert.deepEqual(marks, [[B]]);
  });

  it('TG4: isSteerMarker is true for a turn_group payload, false for a plain step', () => {
    assert.equal(isSteerMarker({ turn_group: 'x' }), true);
    assert.equal(isSteerMarker({ turn_group: 3 }), false);
    assert.equal(isSteerMarker({ step: 'x' }), false);
  });
});
