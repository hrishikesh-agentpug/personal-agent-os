import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, utimesSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  addWorkerPid,
  adoptOrphanedWorkers,
  cleanupOrphanedWorkers,
  ADOPTED_WORKER_MAX_AGE_MS,
} from '../src/worker-pids.js';
import type { ProcessRecord } from '../src/process-tree.js';

// 2026-11-09 re-adoption bounds (verifier pass over vi-7122501dee84's fix).
// Adoption swaps the dead spawner for a live one, which on its own would
// (a) make the entry immortal for a hung worker, (b) leave the entry behind
// forever once the worker exits (the adopter is not its executor) and (c) let
// a recycled pid be kept "supervised". Real dummy processes, real registry in
// a temp PA_HOME, captured pids only.
describe('worker-pids: re-adoption is bounded', () => {
  const MIN = 60_000;
  let dir: string;
  const spawned: number[] = [];

  beforeEach(async () => {
    dir = await createTempPaHome();
  });
  afterEach(async () => {
    for (const pid of spawned.splice(0)) {
      try { process.kill(pid); } catch { /* gone */ }
    }
    await cleanup(dir);
  });

  const isAlive = (pid: number): boolean => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  const entryFile = (pid: number) => join(dir, 'worker-pids', `${pid}.json`);
  const readEntry = (pid: number) => JSON.parse(readFileSync(entryFile(pid), 'utf8'));

  function spawnDummyWorker(): number {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: true, stdio: 'ignore', windowsHide: true,
    });
    child.unref();
    spawned.push(child.pid!);
    return child.pid!;
  }
  async function deadPid(): Promise<number> {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore', windowsHide: true });
    const pid = child.pid!;
    await new Promise((r) => child.once('exit', r));
    return pid;
  }
  async function waitDead(pid: number): Promise<boolean> {
    const end = Date.now() + 10_000;
    while (isAlive(pid) && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
    return !isAlive(pid);
  }

  const RESOURCE = 'topic--100_5-th3';

  async function seed(pid: number, spawnedBy: number, startedAtMs: number, over: Record<string, unknown> = {}): Promise<void> {
    await addWorkerPid({
      pid,
      spawnedBy,
      worker: 'claude',
      skill: RESOURCE,
      dispatchId: 'disp-adopt-bound',
      startedAt: new Date(startedAtMs).toISOString(),
      harvestUntil: new Date(startedAtMs + 50 * MIN).toISOString(),
      ...over,
    });
  }

  it('adoption stamps adoptedAt once and keeps the original stamp on re-adoption', async () => {
    const worker = spawnDummyWorker();
    await seed(worker, await deadPid(), Date.now() - 10 * MIN);
    assert.equal(await adoptOrphanedWorkers(RESOURCE, { dispatchId: 'disp-adopt-bound', snapshot: new Map() }), 1);
    const first = readEntry(worker);
    assert.equal(first.spawnedBy, process.pid);
    assert.ok(typeof first.adoptedAt === 'string' && !Number.isNaN(Date.parse(first.adoptedAt)));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(await adoptOrphanedWorkers(RESOURCE, { dispatchId: 'disp-adopt-bound', snapshot: new Map() }), 1);
    assert.equal(readEntry(worker).adoptedAt, first.adoptedAt, 'first-adoption time is preserved');
  });

  it('a worker past ADOPTED_WORKER_MAX_AGE_MS is NOT adopted (no eternal heartbeat)', async () => {
    const worker = spawnDummyWorker();
    const oldBot = await deadPid();
    await seed(worker, oldBot, Date.now() - ADOPTED_WORKER_MAX_AGE_MS - 5 * MIN);
    const before = readEntry(worker);
    assert.equal(await adoptOrphanedWorkers(RESOURCE, { snapshot: new Map() }), 0);
    assert.deepEqual(readEntry(worker), before, 'entry untouched');
  });

  it('an ADOPTED worker that outlives the cap is killed by the orphan sweep even though its spawner (the adopter) is alive', async () => {
    const worker = spawnDummyWorker();
    const startedAt = Date.now() - 10 * MIN;
    await seed(worker, await deadPid(), startedAt);
    assert.equal(await adoptOrphanedWorkers(RESOURCE, { snapshot: new Map() }), 1);

    // Inside the cap the adopter's liveness protects it (control: the bound is what kills it).
    assert.equal(await cleanupOrphanedWorkers(undefined, { now: startedAt + MIN, snapshot: new Map() }), 0);
    assert.equal(isAlive(worker), true);
    assert.equal(existsSync(entryFile(worker)), true);

    const killed = await cleanupOrphanedWorkers(undefined, {
      now: startedAt + ADOPTED_WORKER_MAX_AGE_MS + MIN,
      snapshot: new Map(),
    });
    assert.equal(killed, 1);
    assert.equal(await waitDead(worker), true, 'the hung adopted worker dies at the cap');
    assert.equal(existsSync(entryFile(worker)), false);
  });

  it('an adopted entry whose worker exited is removed by the sweep (the adopter never removes it), without touching anything', async () => {
    const worker = await deadPid();
    await seed(worker, process.pid, Date.now() - 10 * MIN, { adoptedAt: new Date().toISOString() });
    const killed = await cleanupOrphanedWorkers(undefined, { snapshot: new Map() });
    assert.equal(killed, 0);
    assert.equal(existsSync(entryFile(worker)), false, 'leftover adopted entry reaped');
  });

  it('control: a NON-adopted entry with a live spawner and dead worker is still left alone (executor owns removal)', async () => {
    const worker = await deadPid();
    await seed(worker, process.pid, Date.now() - 10 * MIN);
    assert.equal(await cleanupOrphanedWorkers(undefined, { snapshot: new Map() }), 0);
    assert.equal(existsSync(entryFile(worker)), true);
  });

  it('a recycled wrapper pid (created long after startedAt) is not adopted; a genuine one is', async () => {
    const worker = spawnDummyWorker();
    const startedAt = Date.now() - 30 * MIN;
    await seed(worker, await deadPid(), startedAt);
    const snap = (createdMs: number): ReadonlyMap<number, ProcessRecord> =>
      new Map([[worker, { parentPid: 1, cmdline: 'x', createdMs }]]);

    assert.equal(await adoptOrphanedWorkers(RESOURCE, { snapshot: snap(startedAt + 10 * MIN) }), 0, 'recycled pid');
    assert.equal(readEntry(worker).adoptedAt, undefined);
    assert.equal(await adoptOrphanedWorkers(RESOURCE, { snapshot: snap(startedAt - 500) }), 1, 'genuine wrapper');
  });

  it('the orphan sweep does not kill a recycled wrapper pid either (dead spawner, pid created after startedAt)', async () => {
    const worker = spawnDummyWorker();
    const startedAt = Date.now() - 80 * MIN; // harvest window expired
    await seed(worker, await deadPid(), startedAt);
    const snapshot = new Map<number, ProcessRecord>([[worker, { parentPid: 1, cmdline: 'x', createdMs: startedAt + 20 * MIN }]]);
    const killed = await cleanupOrphanedWorkers(undefined, { snapshot });
    assert.equal(killed, 0);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(isAlive(worker), true, 'an unrelated process holding the recycled pid survives');
  });

  it('adoption refreshes the entry mtime (the supervision heartbeat)', async () => {
    const worker = spawnDummyWorker();
    await seed(worker, await deadPid(), Date.now() - 10 * MIN);
    const old = new Date(Date.now() - 10 * MIN);
    utimesSync(entryFile(worker), old, old);
    assert.equal(await adoptOrphanedWorkers(RESOURCE, { snapshot: new Map() }), 1);
    const { statSync } = await import('node:fs');
    assert.ok(Date.now() - statSync(entryFile(worker)).mtimeMs < 60_000);
  });

  // WP-7 (2026-11-14, vi-9af0f04e5658): an output-dead orphan must not hold a
  // lane hostage. Three gates: (a) dead-wrapper refusal + the sweep's
  // harvest-expiry kill re-dispatch evidence chain, (b) the harvest window
  // binds adopted entries (re-arm on first adoption only), (c) lives on the
  // bot side (lane-watchdog ceiling — see the report).

  it('WP-7 (a): a dead-wrapper orphan is refused as dead-run evidence and the sweep kills it at harvest expiry (re-dispatch evidence chain)', async () => {
    const zombie = spawnDummyWorker(); // the surviving CLI descendant, alive but output-dead
    const wrapper = await deadPid();
    const deadBot = await deadPid();
    const startedAt = Date.now() - 10 * MIN;
    await seed(wrapper, deadBot, startedAt, { descendants: [zombie] });
    const snapshot = new Map<number, ProcessRecord>([
      [zombie, { parentPid: wrapper, cmdline: 'claude.exe --resume sess-x', createdMs: startedAt + MIN }],
    ]);

    // Refusal: no adoption, no rewrite — the entry stays in the orphan pool.
    assert.equal(await adoptOrphanedWorkers(RESOURCE, { snapshot }), 0, 'dead wrapper is never adopted');
    const entry = readEntry(wrapper);
    assert.equal(entry.spawnedBy, deadBot, 'spawnedBy stays the dead spawner');
    assert.equal(entry.adoptedAt, undefined, 'no adoption stamp, no heartbeat refresh');

    // Evidence chain for the lane re-dispatch arm: inside the window the sweep
    // still spares it; past harvestUntil the captured survivor is killed
    // (createdMs after start = a verified member) and the entry is released.
    assert.equal(await cleanupOrphanedWorkers(undefined, { now: startedAt + MIN, snapshot }), 0, 'inside the window the sweep spares');
    assert.equal(isAlive(zombie), true);
    const killed = await cleanupOrphanedWorkers(undefined, { now: startedAt + 51 * MIN, snapshot });
    assert.equal(killed, 1, 'past harvestUntil the zombie dies on the next sweep tick');
    assert.equal(await waitDead(zombie), true);
    assert.equal(existsSync(entryFile(wrapper)), false, 'entry released — the lane re-dispatch arm owns the record');
  });

  it('WP-7 (b): an adopted entry whose harvest window has expired is killed by the sweep even though its adopter is alive', async () => {
    const worker = spawnDummyWorker();
    const wrapper = await deadPid();
    const startedAt = Date.now() - 10 * MIN;
    await seed(wrapper, process.pid, startedAt, {
      adoptedAt: new Date(startedAt + MIN).toISOString(),
      descendants: [worker],
      harvestUntil: new Date(startedAt + 5 * MIN).toISOString(), // already past
    });
    const snapshot = new Map<number, ProcessRecord>([
      [worker, { parentPid: wrapper, cmdline: 'claude.exe --resume sess-x', createdMs: startedAt + MIN }],
    ]);
    const killed = await cleanupOrphanedWorkers(undefined, { snapshot });
    assert.equal(killed, 1, 'the expired window binds adopted entries — per-round re-adoption cannot extend it');
    assert.equal(await waitDead(worker), true);
    assert.equal(existsSync(entryFile(wrapper)), false);
  });

  it('WP-7 (b control): an adopted entry INSIDE its harvest window stays supervised', async () => {
    const worker = spawnDummyWorker();
    const wrapper = await deadPid();
    const startedAt = Date.now() - 10 * MIN;
    await seed(wrapper, process.pid, startedAt, {
      adoptedAt: new Date(startedAt + MIN).toISOString(),
      descendants: [worker],
      harvestUntil: new Date(startedAt + 50 * MIN).toISOString(), // future
    });
    const snapshot = new Map<number, ProcessRecord>([
      [worker, { parentPid: wrapper, cmdline: 'claude.exe --resume sess-x', createdMs: startedAt + MIN }],
    ]);
    assert.equal(await cleanupOrphanedWorkers(undefined, { snapshot }), 0);
    assert.equal(isAlive(worker), true);
    assert.equal(existsSync(entryFile(wrapper)), true);
  });

  it('WP-7 (b): first adoption RE-ARMS the harvest window; re-adoption never extends it', async () => {
    const worker = spawnDummyWorker();
    const startedAt = Date.now() - 60 * MIN; // the seeded window (startedAt + 50 min) is already past
    await seed(worker, await deadPid(), startedAt);
    assert.equal(await adoptOrphanedWorkers(RESOURCE, { snapshot: new Map() }), 1);
    const first = readEntry(worker);
    const rearmed = Date.parse(first.harvestUntil);
    assert.ok(rearmed > Date.now() + 49 * MIN, 'a legitimately adopted live-wrapper orphan gets a full fresh window');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(await adoptOrphanedWorkers(RESOURCE, { snapshot: new Map() }), 1, 're-adoption (same supervisor) still refreshes supervision');
    assert.equal(Date.parse(readEntry(worker).harvestUntil), rearmed, 'the window is never silently extended by the same adoption');
    assert.equal(readEntry(worker).adoptedAt, first.adoptedAt);
  });
});

// 2026-11-11 dispatch-lock incident (plans/2026-11-11-dispatch-self-adoption-fix-briefs/):
// a bot restart left a registry entry whose `descendants` held the NEW bot's pid (Windows
// pid recycling). liveTrackedPids only checked isProcessAlive + createdMs — never WHO the
// process is — so the new bot adopted its own pid, rewrote spawnedBy, refused every
// dispatch on the resource ("worker already active") and cleanup kept the entry alive
// ~50 min. Root rule pinned here: a supervisor never counts as a live worker.
describe('supervisor self-exclusion (2026-11-11 incident)', () => {
  const MIN = 60_000;
  let dir: string;
  const spawned: number[] = [];

  beforeEach(async () => {
    dir = await createTempPaHome();
  });
  afterEach(async () => {
    for (const pid of spawned.splice(0)) {
      try { process.kill(pid); } catch { /* gone */ }
    }
    await cleanup(dir);
  });

  const isAlive = (pid: number): boolean => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  const entryFile = (pid: number) => join(dir, 'worker-pids', `${pid}.json`);
  const readEntry = (pid: number) => JSON.parse(readFileSync(entryFile(pid), 'utf8'));

  function spawnDummyWorker(): number {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: true, stdio: 'ignore', windowsHide: true,
    });
    child.unref();
    spawned.push(child.pid!);
    return child.pid!;
  }
  async function deadPid(): Promise<number> {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore', windowsHide: true });
    const pid = child.pid!;
    await new Promise((r) => child.once('exit', r));
    return pid;
  }

  const RESOURCE = 'topic--100_5-th3';

  const rec = (cmdline: string, createdMs: number): ProcessRecord => ({ parentPid: 1, cmdline, createdMs });

  async function seed(pid: number, spawnedBy: number, startedAtMs: number, over: Record<string, unknown> = {}): Promise<void> {
    await addWorkerPid({
      pid,
      spawnedBy,
      worker: 'claude',
      skill: RESOURCE,
      dispatchId: 'disp-self-exclusion',
      startedAt: new Date(startedAtMs).toISOString(),
      harvestUntil: new Date(startedAtMs + 50 * MIN).toISOString(),
      ...over,
    });
  }

  it('self-adoption refusal: a descendant that IS the adopter is never counted (verified worker cmdline, still refused)', async () => {
    const adopter = spawnDummyWorker(); // an alive pid playing the restarted bot
    const startedAt = Date.now() - 10 * MIN;
    const wrapper = await deadPid();
    await seed(wrapper, await deadPid(), startedAt, { descendants: [adopter] });
    // cmdline is a genuine verified worker: the ONLY thing that must refuse this
    // adoption is the adopter-pid exclusion, nothing else.
    const snapshot = new Map([[adopter, rec('claude.exe --session x', startedAt)]]);
    const before = JSON.parse(readFileSync(entryFile(wrapper), 'utf8'));
    assert.equal(await adoptOrphanedWorkers(RESOURCE, { adopterPid: adopter, snapshot }), 0);
    assert.deepEqual(JSON.parse(readFileSync(entryFile(wrapper), 'utf8')), before, 'entry must not be rewritten (spawnedBy stays the dead bot)');
  });

  it('a supervisor-shaped descendant (the new telegram bot) is never counted', async () => {
    const adopter = spawnDummyWorker();
    const botDescendant = spawnDummyWorker();
    const startedAt = Date.now() - 10 * MIN;
    await seed(await deadPid(), await deadPid(), startedAt, { descendants: [botDescendant] });
    const snapshot = new Map([
      [botDescendant, rec('node.exe" "C:\\example repo\\projects\\telegram-bot\\dist\\main.js', startedAt)],
    ]);
    assert.equal(await adoptOrphanedWorkers(RESOURCE, { adopterPid: adopter, snapshot }), 0);
  });

  it('a junk descendant (conhost) under a dead wrapper is never counted', async () => {
    const junk = spawnDummyWorker();
    const startedAt = Date.now() - 10 * MIN;
    await seed(await deadPid(), await deadPid(), startedAt, { descendants: [junk] });
    const snapshot = new Map([[junk, rec('conhost.exe', startedAt + 1000)]]);
    assert.equal(await adoptOrphanedWorkers(RESOURCE, { snapshot }), 0);
  });

  it('WP-7 re-anchor (vi-9af0f04e5658): a genuine live worker descendant under a DEAD wrapper is NOT adopted — dead-run evidence', async () => {
    // The incident shape: the dispatch cmd wrapper died, the CLI descendant
    // survived orphaned as an output-dead zombie. Re-anchored 2026-11-14: the
    // pre-WP-7 pin adopted exactly this shape (the 187-event adoption loop).
    const worker = spawnDummyWorker();
    const wrapper = await deadPid();
    const deadBot = await deadPid();
    const startedAt = Date.now() - 10 * MIN;
    await seed(wrapper, deadBot, startedAt, { descendants: [worker] });
    const snapshot = new Map([[worker, rec('claude.exe --session x', startedAt)]]);
    assert.equal(await adoptOrphanedWorkers(RESOURCE, { snapshot }), 0, 'dead wrapper = dead run evidence');
    assert.equal(readEntry(wrapper).spawnedBy, deadBot, 'spawnedBy never rewritten — the sweep owns the entry');
    assert.equal(readEntry(wrapper).adoptedAt, undefined, 'no adoption stamp');
    assert.equal(isAlive(worker), true, 'the descendant itself is untouched by the refusal');
  });

  it('cleanup drops an adopted entry whose only live tracked pid is the adopter itself (the 50-minute lock)', async () => {
    const wrapper = await deadPid();
    await seed(wrapper, process.pid, Date.now() - 10 * MIN, {
      adoptedAt: new Date().toISOString(),
      descendants: [process.pid], // the adopter recorded as the entry's "live" descendant
    });
    assert.equal(await cleanupOrphanedWorkers(undefined, { snapshot: new Map() }), 0);
    assert.equal(existsSync(entryFile(wrapper)), false, 'supervisor-only adopted entry is removed immediately');
  });

  it('control: cleanup keeps an adopted entry with a live verified worker descendant', async () => {
    const worker = spawnDummyWorker();
    const wrapper = await deadPid();
    const startedAt = Date.now() - 10 * MIN;
    await seed(wrapper, process.pid, startedAt, {
      adoptedAt: new Date().toISOString(),
      descendants: [worker],
    });
    const snapshot = new Map([[worker, rec('claude.exe --session x', startedAt)]]);
    assert.equal(await cleanupOrphanedWorkers(undefined, { snapshot }), 0);
    assert.equal(existsSync(entryFile(wrapper)), true, 'verified worker stays supervised');
    assert.equal(isAlive(worker), true);
  });
});
