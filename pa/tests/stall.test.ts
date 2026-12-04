import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'fs/promises';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  withBoundedQueue,
  onStall,
  setStallHost,
  readStoreWaitMaxMs,
  stallRecordsPath,
  STALL_RECORDS_MAX_BYTES,
  _resetStallStateForTest,
  type StallRecord,
} from '../src/lib/stall.js';
import { log, flushLog, APP_LOG_QUEUE_KEY } from '../src/lib/log.js';
import { updateJobState, readLedger, maintenanceStateQueueKey, maintenanceStatePath } from '../src/lib/maintenance/state.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let tmpHome: string;

describe('lib/stall bounded queues and stall records', { concurrency: 1 }, () => {
  beforeEach(async () => {
    tmpHome = await createTempPaHome();
  });

  afterEach(async () => {
    _resetStallStateForTest();
    await cleanup(tmpHome);
  });

  it('a hung predecessor detaches the successor after maxWaitMs and writes exactly one stall record', { timeout: 15_000 }, async () => {
    void withBoundedQueue('k1', () => new Promise<void>(() => {}), { store: 'test-store', target: 'hung.json', maxWaitMs: 100 });
    const result = await withBoundedQueue('k1', async () => 'ran', { store: 'test-store', target: 'hung.json', maxWaitMs: 100 });
    assert.equal(result, 'ran');
    const lines = (await readFile(stallRecordsPath(), 'utf8')).trim().split('\n');
    assert.equal(lines.length, 1);
    const record: StallRecord = JSON.parse(lines[0]);
    assert.equal(record.store, 'test-store');
    assert.equal(record.target, 'hung.json');
    assert.equal(record.pid, process.pid);
    assert.equal(record.maxWaitMs, 100);
    assert.ok(record.waitedMs >= 90);
    assert.match(record.refId, /^s-[0-9a-f]{12}$/);
  });

  it('a successor behind a still-waiting predecessor detaches at the bound, not after the predecessor starts (AI-315)', { timeout: 15_000 }, async () => {
    // Chain: E1 hung head, E2 also never settles. Pre-AI-315 the third
    // caller awaited E2's `started` promise unbounded — E2 only starts after
    // E1's bound expires (~one bound), and E3 then waited E2's bound past
    // that (~2×). Chained, each link multiplied the bound, so a pass of
    // ~25 skip-writes could wait minutes per job and starve the list tail.
    // Now the bound runs from the PREDECESSOR's enqueue, so E3 detaches at
    // ~one bound.
    //
    // AI-427: both assertions are derived from CHAIN_BOUND_MS; no absolute
    // millisecond figure. CI run 37485189973 (windows-latest, 2026-10-06)
    // measured 687ms for this subtest against the same bound that passes in
    // ~334ms locally, and the previous run passed — the old hard-coded ~420ms
    // ceiling failed a correct implementation because the runner's event loop
    // was blocked for longer than the bound itself. The ceiling therefore has
    // two arms:
    //
    //  1. SAME-TURN PROPAGATION — the arm that has to catch the defect. The
    //     AI-315 path makes E3 resume from E2's own `markStarted` microtask
    //     and record its detach immediately, so E2's and E3's records land in
    //     the SAME event-loop turn. A successor that re-pays a full bound
    //     instead leaves a gap of ~one bound between them. A gap between two
    //     adjacent records in one process is immune to runner speed: whatever
    //     congestion blocked E2's turn also blocked E3's, and it cannot push
    //     the two timestamps apart. The only cost inside the gap is E2's own
    //     stall-record write (measured 1-68ms here), and that cost is ADDITIVE
    //     on both sides of the comparison, so the threshold sits at exactly one
    //     bound: correct stays under it however noisy the runner gets, and a
    //     re-paid bound is always at-or-over it.
    //  2. GENEROUS CEILING — keeps the "must actually detach, never wait
    //     unboundedly" property on a runner too slow for arm 1's margin. It is
    //     deliberately loose enough that a runner's additive slop cannot trip
    //     it, which means it is arm 1, not this arm, that catches the 2x chain.
    //     2.5× (the value the backlog suggested) is rejected: it is 625ms at
    //     this bound, below the 687ms the correct code already measured.
    const CHAIN_BOUND_MS = 250;
    const SAME_TURN_MAX_FACTOR = 1;
    const DETACH_CEILING_FACTOR = 4;

    void withBoundedQueue('kchain', () => new Promise<void>(() => {}), { store: 'test-store', target: 'c1', maxWaitMs: CHAIN_BOUND_MS });
    void withBoundedQueue('kchain', () => new Promise<void>(() => {}), { store: 'test-store', target: 'c2', maxWaitMs: CHAIN_BOUND_MS });
    const t0 = Date.now();
    const result = await withBoundedQueue('kchain', async () => 'done', { store: 'test-store', target: 'c3', maxWaitMs: CHAIN_BOUND_MS });
    const elapsed = Date.now() - t0;
    assert.equal(result, 'done');

    const records = (await readFile(stallRecordsPath(), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as StallRecord);
    assert.equal(records.length, 2, `expected E2's and E3's detach records only, got ${records.length}`);
    const sameTurnGapMs = Date.parse(records[1].ts) - Date.parse(records[0].ts);
    assert.ok(
      sameTurnGapMs < SAME_TURN_MAX_FACTOR * CHAIN_BOUND_MS,
      `expected the successor to inherit E2's detach in E2's own turn (~0ms gap), got a ${sameTurnGapMs}ms gap ` +
        `(bound ${CHAIN_BOUND_MS}ms) — the successor re-paid a full bound instead of inheriting the detach`,
    );
    assert.ok(
      elapsed < DETACH_CEILING_FACTOR * CHAIN_BOUND_MS,
      `expected detach near one bound (${CHAIN_BOUND_MS}ms), got ${elapsed}ms — past ${DETACH_CEILING_FACTOR}× the bound the chain is no longer bounded`,
    );
  });

  it('a slow but progressing queue records no stall', { timeout: 15_000 }, async () => {
    const order: number[] = [];
    const tasks: Promise<unknown>[] = [];
    for (let i = 0; i < 5; i++) {
      const idx = i;
      tasks.push(
        withBoundedQueue('k2', async () => {
          await sleep(60);
          order.push(idx);
        }, { store: 'test-store', target: 'k2', maxWaitMs: 100 }),
      );
    }
    await Promise.all(tasks);
    assert.deepEqual(order, [0, 1, 2, 3, 4]);
    await assert.rejects(readFile(stallRecordsPath(), 'utf8'));
  });

  it('a settled queue runs in FIFO order', { timeout: 15_000 }, async () => {
    const order: number[] = [];
    const tasks: Promise<unknown>[] = [];
    for (let i = 0; i < 10; i++) {
      const idx = i;
      tasks.push(
        withBoundedQueue('k3', async () => {
          await sleep(10 - idx);
          order.push(idx);
        }, { store: 'test-store', target: 'k3', maxWaitMs: 1000 }),
      );
    }
    await Promise.all(tasks);
    assert.deepEqual(order, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('a rejected predecessor neither blocks nor rejects its successor', { timeout: 15_000 }, async () => {
    const first = withBoundedQueue('k4', async () => {
      throw new Error('boom');
    }, { store: 'test-store', target: 'k4', maxWaitMs: 1000 });
    await assert.rejects(first, /boom/);
    const second = await withBoundedQueue('k4', async () => 'ok', { store: 'test-store', target: 'k4', maxWaitMs: 1000 });
    assert.equal(second, 'ok');
  });

  it('onStall listeners receive the record; an unsubscribed listener does not; a throwing listener does not stop the successor', { timeout: 15_000 }, async () => {
    const aRecords: StallRecord[] = [];
    const bRecords: StallRecord[] = [];
    const unsubA = onStall((r) => aRecords.push(r));
    const unsubB = onStall((r) => bRecords.push(r));
    onStall(() => {
      throw new Error('listener boom');
    });
    unsubB();
    void withBoundedQueue('k5', () => new Promise<void>(() => {}), { store: 'test-store', target: 'k5', maxWaitMs: 100 });
    const result = await withBoundedQueue('k5', async () => 'resolved', { store: 'test-store', target: 'k5', maxWaitMs: 100 });
    assert.equal(result, 'resolved');
    assert.equal(aRecords.length, 1);
    assert.equal(aRecords[0].store, 'test-store');
    assert.equal(bRecords.length, 0);
    unsubA();
  });

  it('readStoreWaitMaxMs honours PA_STORE_WAIT_MAX_MS and falls back to 180000', () => {
    const original = process.env.PA_STORE_WAIT_MAX_MS;
    try {
      delete process.env.PA_STORE_WAIT_MAX_MS;
      assert.equal(readStoreWaitMaxMs(), 180000);
      process.env.PA_STORE_WAIT_MAX_MS = '250';
      assert.equal(readStoreWaitMaxMs(), 250);
      process.env.PA_STORE_WAIT_MAX_MS = '0';
      assert.equal(readStoreWaitMaxMs(), 180000);
      process.env.PA_STORE_WAIT_MAX_MS = 'abc';
      assert.equal(readStoreWaitMaxMs(), 180000);
    } finally {
      if (original === undefined) delete process.env.PA_STORE_WAIT_MAX_MS;
      else process.env.PA_STORE_WAIT_MAX_MS = original;
    }
  });

  it('records are not appended once stall-records.jsonl reaches STALL_RECORDS_MAX_BYTES', { timeout: 15_000 }, async () => {
    await writeFile(stallRecordsPath(), 'x'.repeat(STALL_RECORDS_MAX_BYTES), 'utf8');
    void withBoundedQueue('k7', () => new Promise<void>(() => {}), { store: 'test-store', target: 'k7', maxWaitMs: 100 });
    const result = await withBoundedQueue('k7', async () => 'ok', { store: 'test-store', target: 'k7', maxWaitMs: 100 });
    assert.equal(result, 'ok');
    const { size } = await import('fs/promises').then((fs) => fs.stat(stallRecordsPath()));
    assert.equal(size, STALL_RECORDS_MAX_BYTES);
  });

  it('stall records carry the app-log trail reference (AI-361)', { timeout: 15_000 }, async () => {
    // Seed the app log so the byte position is known — the trail reference
    // must name WHERE this process's diagnostic trail lives and HOW FAR it
    // had reached at record time, so an archived stall shard correlates with
    // app.log.jsonl even when queued entries were lost in the stall window.
    const seed = '{"seed":true}\n';
    await writeFile(join(tmpHome, 'app.log.jsonl'), seed, 'utf8');
    void withBoundedQueue('ktrail', () => new Promise<void>(() => {}), { store: 'test-store', target: 'ktrail', maxWaitMs: 100 });
    const result = await withBoundedQueue('ktrail', async () => 'ok', { store: 'test-store', target: 'ktrail', maxWaitMs: 100 });
    assert.equal(result, 'ok');
    const lines = (await readFile(stallRecordsPath(), 'utf8')).trim().split('\n');
    const record: StallRecord = JSON.parse(lines[0]);
    assert.equal(record.logTrail!.file, 'app.log.jsonl', 'the trail reference names the app log file');
    assert.equal(record.logTrail!.bytes, Buffer.byteLength(seed, 'utf8'), 'the trail reference records the log byte position at record time');
  });

  it('setStallHost labels records', { timeout: 15_000 }, async () => {
    setStallHost('catchup-loop');
    void withBoundedQueue('k8', () => new Promise<void>(() => {}), { store: 'test-store', target: 'k8', maxWaitMs: 100 });
    await withBoundedQueue('k8', async () => 'ok', { store: 'test-store', target: 'k8', maxWaitMs: 100 });
    const lines = (await readFile(stallRecordsPath(), 'utf8')).trim().split('\n');
    const record: StallRecord = JSON.parse(lines[0]);
    assert.equal(record.host, 'catchup-loop');
  });

  it('log() still lands its line when the app-log queue is wedged, and the stall names store app-log', { timeout: 15_000 }, async () => {
    const original = process.env.PA_STORE_WAIT_MAX_MS;
    process.env.PA_STORE_WAIT_MAX_MS = '100';
    try {
      void withBoundedQueue(APP_LOG_QUEUE_KEY, () => new Promise<void>(() => {}), { store: 'app-log', target: 'wedge', maxWaitMs: 100 });
      log('info', 'stall-test', 'after the wedge');
      await flushLog();
      const lines = (await readFile(`${tmpHome}/app.log.jsonl`, 'utf8')).trim().split('\n');
      const entries = lines.map((l) => JSON.parse(l));
      assert.ok(entries.some((e) => e.message === 'after the wedge'));
      const stallLines = (await readFile(stallRecordsPath(), 'utf8')).trim().split('\n');
      assert.equal(stallLines.length, 1);
      const record: StallRecord = JSON.parse(stallLines[0]);
      assert.equal(record.store, 'app-log');
    } finally {
      if (original === undefined) delete process.env.PA_STORE_WAIT_MAX_MS;
      else process.env.PA_STORE_WAIT_MAX_MS = original;
    }
  });

  it('updateJobState completes when the ledger queue is wedged, and the stall names store maintenance-state', { timeout: 15_000 }, async () => {
    const original = process.env.PA_STORE_WAIT_MAX_MS;
    void withBoundedQueue(maintenanceStateQueueKey(maintenanceStatePath()), () => new Promise<void>(() => {}), { store: 'maintenance-state', target: 'maintenance-state.json', maxWaitMs: 100 });
    process.env.PA_STORE_WAIT_MAX_MS = '100';
    try {
      await updateJobState('stall-probe', (p) => ({ ...p, lastSkipAt: '2026-09-16T00:00:00.000Z' } as typeof p));
      const ledger = await readLedger();
      assert.equal(ledger.jobs['stall-probe'].lastSkipAt, '2026-09-16T00:00:00.000Z');
      const lines = (await readFile(stallRecordsPath(), 'utf8')).trim().split('\n');
      assert.equal(lines.length, 1);
      const record: StallRecord = JSON.parse(lines[0]);
      assert.equal(record.store, 'maintenance-state');
      assert.equal(record.target, 'maintenance-state.json');
    } finally {
      if (original === undefined) delete process.env.PA_STORE_WAIT_MAX_MS;
      else process.env.PA_STORE_WAIT_MAX_MS = original;
    }
  });
});
