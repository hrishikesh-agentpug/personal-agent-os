import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { stopWorkerByResource, type StopDeps } from '../src/lib/worker-stop-core.js';
import type { WorkerPidEntry } from '../src/worker-pids.js';
import type { ProcessRecord } from '../src/process-tree.js';

function makeDeps(entries: WorkerPidEntry[], opts: { alivePids?: Set<number> } = {}) {
  const killed: number[] = [];
  const removed: number[] = [];
  const alive = opts.alivePids ?? new Set(entries.flatMap((e) => [e.pid, ...(e.descendants ?? [])]));
  const deps: StopDeps = {
    list: async () => entries,
    alive: (pid) => alive.has(pid),
    kill: (pid) => { killed.push(pid); },
    removeEntry: async (pid) => { removed.push(pid); },
  };
  return { deps, killed, removed };
}

function makeDepsWithSnapshot(
  entries: WorkerPidEntry[],
  snapshot: ReadonlyMap<number, ProcessRecord>,
  opts: { alivePids?: Set<number> } = {},
) {
  const base = makeDeps(entries, opts);
  base.deps.snapshot = async () => snapshot;
  return base;
}

function rec(over: Partial<WorkerPidEntry>): WorkerPidEntry {
  return { pid: 1, spawnedBy: 0, worker: 'claude', skill: '', startedAt: new Date().toISOString(), ...over };
}

describe('stopWorkerByResource', () => {
  it('empty resource returns 0 without touching the registry', async () => {
    let listed = false;
    const killed = await stopWorkerByResource('', {
      list: async () => { listed = true; return []; },
      alive: () => true,
      kill: () => {},
      removeEntry: async () => {},
    });
    assert.equal(killed, 0);
    assert.equal(listed, false);
  });

  it('kills exactly the registered wrapper + descendants of an exact skill match', async () => {
    const entries = [
      rec({ pid: 10, skill: 'topic--100_5', descendants: [11, 12] }),
      rec({ pid: 20, skill: 'topic--100_5-th1' }),           // prefix-similar, must NOT die
      rec({ pid: 30, skill: 'pwa-0_5-th2', descendants: [31] }), // unrelated lane, must NOT die
    ];
    const { deps, killed, removed } = makeDeps(entries);
    const n = await stopWorkerByResource('topic--100_5', deps);
    assert.equal(n, 3);
    assert.deepEqual(killed.sort((a, b) => a - b), [10, 11, 12]);
    assert.deepEqual(removed, [10]); // only the matched entry is deregistered
  });

  it('a dead registered pid is deregistered but not counted as killed', async () => {
    const entries = [rec({ pid: 10, skill: 'pwa-0_5-th2', descendants: [11] })];
    const { deps, killed, removed } = makeDeps(entries, { alivePids: new Set() });
    const n = await stopWorkerByResource('pwa-0_5-th2', deps);
    assert.equal(n, 0);
    assert.deepEqual(killed, []);
    assert.deepEqual(removed, [10]);
  });

  it('expectedDispatchId gates the kill: a mismatched id kills nothing and keeps the entry', async () => {
    const entries = [rec({ pid: 10, skill: 'topic--100_5', dispatchId: 'dispatch-B' })];
    const { deps, killed, removed } = makeDeps(entries);
    const n = await stopWorkerByResource('topic--100_5', deps, 'dispatch-A');
    assert.equal(n, 0);
    assert.deepEqual(killed, []);
    assert.deepEqual(removed, []);
  });

  it('expectedDispatchId match kills; omitted id on the entry never matches', async () => {
    const entries = [
      rec({ pid: 10, skill: 'r', dispatchId: 'd-1' }),
      rec({ pid: 20, skill: 'r' /* no dispatchId */ }),
    ];
    const { deps, killed, removed } = makeDeps(entries);
    const n = await stopWorkerByResource('r', deps, 'd-1');
    assert.equal(n, 1);
    assert.deepEqual(killed, [10]);
    assert.deepEqual(removed, [10]); // the id-less entry was skipped entirely
  });

  it('no expectedDispatchId keeps the lane kill working for one-per-dispatch resources', async () => {
    const entries = [rec({ pid: 10, skill: 'pwa-0_7-th3' })];
    const { deps, killed } = makeDeps(entries);
    const n = await stopWorkerByResource('pwa-0_7-th3', deps);
    assert.equal(n, 1);
    assert.deepEqual(killed, [10]);
  });

  it('a failing registry list returns 0 (never throws)', async () => {
    const n = await stopWorkerByResource('topic--100_5', {
      list: async () => { throw new Error('registry gone'); },
      alive: () => true,
      kill: () => {},
      removeEntry: async () => {},
    });
    assert.equal(n, 0);
  });

  it('R2: a descendant pid reused by a process created before the worker started is NOT killed (AI-328)', async () => {
    const now = Date.now();
    const startedAt = new Date(now - 60_000).toISOString();
    const entries = [rec({ pid: 100, skill: 'pwa-0_0-th5', descendants: [101, 102], startedAt })];
    const snapshot = new Map<number, ProcessRecord>([
      [100, { parentPid: 50, cmdline: 'cmd', createdMs: now - 60_000 }],
      [101, { parentPid: 100, cmdline: 'claude', createdMs: now - 59_000 }],      // real child
      [102, { parentPid: 4, cmdline: 'svchost', createdMs: now - 600_000 }],      // reused pid, predates the run
    ]);
    const { deps, killed, removed } = makeDepsWithSnapshot(entries, snapshot);
    const n = await stopWorkerByResource('pwa-0_0-th5', deps);
    assert.deepEqual(killed.sort((a, b) => a - b), [100, 101], 'the reused pid 102 must survive');
    assert.equal(n, 2);
    assert.deepEqual(removed, [100]);
  });

  it('R2: a live grandchild under a DEAD intermediate parent is still killed (orphan case)', async () => {
    const now = Date.now();
    const startedAt = new Date(now - 60_000).toISOString();
    // 100 cmd wrapper (alive) -> 101 tee (exited) -> 102 claude (alive, orphaned)
    const entries = [rec({ pid: 100, skill: 'pwa-0_0-th6', descendants: [101, 102], startedAt })];
    const alivePids = new Set([100, 102]);
    const snapshot = new Map<number, ProcessRecord>([
      [100, { parentPid: 50, cmdline: 'cmd', createdMs: now - 60_000 }],
      [102, { parentPid: 101, cmdline: 'claude', createdMs: now - 58_000 }],
    ]);
    const { deps, killed } = makeDepsWithSnapshot(entries, snapshot, { alivePids });
    const n = await stopWorkerByResource('pwa-0_0-th6', deps);
    assert.deepEqual(killed.sort((a, b) => a - b), [100, 102], 'the orphaned grandchild 102 must be killed');
    assert.equal(n, 2);
  });

  it('R2: an empty snapshot falls back to the alive-filter kill (never kills nothing on a blind read)', async () => {
    const entries = [rec({ pid: 100, skill: 'pwa-0_0-th7', descendants: [101] })];
    const { deps, killed } = makeDepsWithSnapshot(entries, new Map());
    const n = await stopWorkerByResource('pwa-0_0-th7', deps);
    assert.equal(n, 2);
    assert.deepEqual(killed.sort((a, b) => a - b), [100, 101]);
  });
});
