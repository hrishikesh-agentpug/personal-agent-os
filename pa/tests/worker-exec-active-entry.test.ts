import './test-env-guard.js';
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { findActiveWorkerEntry } from '../src/worker-exec.js';
import type { WorkerPidEntry } from '../src/worker-pids.js';
import type { ProcessRecord } from '../src/process-tree.js';

// 2026-11-11 dispatch-self-adoption incident (plans/2026-11-11-dispatch-self-adoption-fix-briefs/WL-2.md):
// findActiveWorkerEntry is the DDS-C gate — it refuses a dispatch when an entry
// for the resource still looks active. The old descendant check was UNTYPED
// (`some(isProcessAlive)`): after a bot restart, Windows pid recycling put the
// NEW bot's pid inside the stale entry's `descendants`, the entry stayed
// "active" for as long as it was supervised, and the resource refused every
// follow-up dispatch for ~50 minutes. Root rule pinned here: a dead wrapper's
// entry stays active ONLY on a snapshot-verified worker descendant —
// supervisors, the executor itself, junk system images and unrecorded pids
// never keep a resource locked, and with no snapshot at all the pid-based
// exclusions still apply.
describe('worker-exec: findActiveWorkerEntry refuses only on verified live workers', () => {
  const MIN = 60_000;
  const RESOURCE = 'topic--100_5-th2';
  const spawned: number[] = [];

  afterEach(async () => {
    for (const pid of spawned.splice(0)) {
      try { process.kill(pid); } catch { /* gone */ }
    }
  });

  function spawnDummy(): number {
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

  const rec = (cmdline: string): ProcessRecord => ({ parentPid: 1, cmdline });

  /** Supervision windows hold: fresh heartbeat, live-ish recent start. The
   *  windows are UNCHANGED by the fix — every case here pins liveness-ness,
   *  not supervised-ness, so they all sit inside a valid supervision window
   *  (except case 9, which is the window control). */
  function entry(over: Partial<WorkerPidEntry> & { pid: number }): WorkerPidEntry {
    const now = Date.now();
    return {
      spawnedBy: 4_000_000_001, // nonexistent pid: dead spawner unless overridden
      worker: 'claude',
      skill: RESOURCE,
      startedAt: new Date(now - 10 * MIN).toISOString(),
      heartbeatAt: now, // inside the 2 h window
      ...over,
    };
  }

  it('control: a live wrapper keeps the entry active (unchanged shortcut)', () => {
    const wrapper = spawnDummy();
    const active = findActiveWorkerEntry(RESOURCE, [entry({ pid: wrapper })], Date.now());
    assert.ok(active, 'alive wrapper = active, exactly as today');
  });

  it('wrapper dead + a live verified-worker descendant (claude) stays active (the real worker-outlived-wrapper case)', async () => {
    const wrapper = await deadPid();
    const worker = spawnDummy();
    const snapshot = new Map([[worker, rec('claude.exe --session x')]]);
    const active = findActiveWorkerEntry(RESOURCE, [entry({ pid: wrapper, descendants: [worker] })], Date.now(), { snapshot });
    assert.ok(active, 'a genuine live worker still holds the resource');
  });

  it('incident shape: a supervisor-shaped descendant (the restarted telegram bot) never keeps the entry active', async () => {
    const wrapper = await deadPid();
    const snapshot = new Map([
      [process.pid, rec('node.exe" "C:\\example repo\\projects\\telegram-bot\\dist\\main.js')],
    ]);
    const active = findActiveWorkerEntry(RESOURCE, [entry({ pid: wrapper, descendants: [process.pid] })], Date.now(), { snapshot });
    assert.equal(active, null, 'a supervisor is never a live worker of its own resource');
  });

  it('a descendant that IS the executor (selfPids) is never counted, even with a verified-worker cmdline', async () => {
    const wrapper = await deadPid();
    const snapshot = new Map([[process.pid, rec('claude.exe --session x')]]);
    const active = findActiveWorkerEntry(
      RESOURCE,
      [entry({ pid: wrapper, descendants: [process.pid] })],
      Date.now(),
      { snapshot, selfPids: [process.pid] },
    );
    assert.equal(active, null, 'the executor itself is never its own live worker');
  });

  it('wrapper dead + only survivor is junk (conhost) never keeps the entry active', async () => {
    const wrapper = await deadPid();
    const junk = spawnDummy();
    const snapshot = new Map([[junk, rec('conhost.exe')]]);
    const active = findActiveWorkerEntry(RESOURCE, [entry({ pid: wrapper, descendants: [junk] })], Date.now(), { snapshot });
    assert.equal(active, null, 'a shell/system-image survivor set is leftover work, not a live worker');
  });

  it('a live descendant with NO snapshot record proves nothing (unrecorded pid does not hold the resource)', async () => {
    const wrapper = await deadPid();
    const unrecorded = spawnDummy();
    // non-empty snapshot that deliberately lacks the descendant's pid
    const snapshot = new Map([[wrapper, rec('claude.exe --session x')]]);
    const active = findActiveWorkerEntry(RESOURCE, [entry({ pid: wrapper, descendants: [unrecorded] })], Date.now(), { snapshot });
    assert.equal(active, null, 'no record = no proof = resource is FREE');
  });

  it('degraded (snapshot null): an alive descendant still blocks (fail-open blind contract), but pid exclusions still refuse', async () => {
    const wrapper = await deadPid();
    const worker = spawnDummy();
    // Blind: today's behavior — any alive descendant keeps the entry active.
    const blind = findActiveWorkerEntry(RESOURCE, [entry({ pid: wrapper, descendants: [worker] })], Date.now(), { snapshot: null });
    assert.ok(blind, 'no OS query = fail open to today\'s any-alive-descendant behavior');

    // ...except the pid-excluded shapes, which need no snapshot to refuse:
    const self = findActiveWorkerEntry(
      RESOURCE,
      [entry({ pid: wrapper, descendants: [process.pid] })],
      Date.now(),
      { snapshot: null, selfPids: [process.pid] },
    );
    assert.equal(self, null, 'the executor itself refuses even blind');

    const supervisorSelf = findActiveWorkerEntry(
      RESOURCE,
      [entry({ pid: wrapper, descendants: [process.pid] })],
      Date.now(),
      { snapshot: null }, // default selfPids = [process.pid]
    );
    assert.equal(supervisorSelf, null, 'the restarted bot refuses its own pid even blind (the incident, degraded mode)');
  });

  it('control: wrapper AND descendants all dead → not active (unchanged)', async () => {
    const wrapper = await deadPid();
    const corpse = await deadPid();
    const active = findActiveWorkerEntry(RESOURCE, [entry({ pid: wrapper, descendants: [corpse] })], Date.now());
    assert.equal(active, null);
  });

  it('control: supervision windows unchanged — stale heartbeat + dead spawner + no harvest + old start → not active', async () => {
    const now = Date.now();
    const wrapper = await deadPid();
    const corpse = await deadPid();
    const spawner = await deadPid();
    const active = findActiveWorkerEntry(
      RESOURCE,
      [entry({
        pid: wrapper,
        descendants: [corpse],
        spawnedBy: spawner,
        heartbeatAt: now - 3 * 60 * MIN, // outside the 2 h window
        startedAt: new Date(now - 2 * 60 * MIN).toISOString(), // outside the 30-min grace
        harvestUntil: undefined,
      })],
      now,
    );
    assert.equal(active, null);
  });
});
