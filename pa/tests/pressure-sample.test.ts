import './test-env-guard.js';

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { CpuInfo } from 'node:os';
import {
  parsePressureSample,
  readPressureSampleCached,
  _setDepsForTest,
  _resetForTest,
  _cacheForTest,
  parseVmStatAvailableMb,
  type ExecFn,
} from '../src/lib/pressure-sample.js';

// Disk queue is the only field left in the WMI leg's JSON (2026-09-13);
// RAM/CPU now come from Node and never appear in this payload.
const GOLDEN = '{"CurrentDiskQueueLength":1}\n';

// The disk-queue refresh is asynchronous (execFn(...).then(...).catch(...).finally(...)),
// so a triggering read needs several microtask turns to flush before the
// cache reflects it.
async function flush(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

// A single fake core whose times sum to `total` ticks, `idle` of them idle.
// computeCpuPct sums idle/total across all cores, so one core is enough to
// drive a deterministic delta.
function cpuInfo(idle: number, total: number): CpuInfo[] {
  return [{ model: 'test', speed: 0, times: { idle, user: total - idle, nice: 0, sys: 0, irq: 0 } }];
}

beforeEach(() => _resetForTest());

describe('parsePressureSample', () => {
  it('parses the disk-queue-only shape (RAM/CPU no longer come from WMI)', () => {
    const s = parsePressureSample(GOLDEN, 1000);
    assert.deepEqual(s, { physFreeMb: null, cpuPct: null, diskQueue: 1, commitFreeMb: null, commitSampledAtMs: null, sampledAtMs: 1000 });
  });

  it('unwraps a single-element array', () => {
    const s = parsePressureSample('[{"CurrentDiskQueueLength":1}]', 1000);
    assert.deepEqual(s, { physFreeMb: null, cpuPct: null, diskQueue: 1, commitFreeMb: null, commitSampledAtMs: null, sampledAtMs: 1000 });
  });

  it('returns null on empty stdout', () => {
    assert.equal(parsePressureSample('', 1000), null);
    assert.equal(parsePressureSample('   \n', 1000), null);
  });

  it('returns null on non-JSON garbage', () => {
    assert.equal(parsePressureSample('not json {{{', 1000), null);
  });

  it('keeps a missing or unparseable diskQueue field null instead of zero', () => {
    const missing = parsePressureSample('{}', 1000);
    assert.deepEqual(missing, { physFreeMb: null, cpuPct: null, diskQueue: null, commitFreeMb: null, commitSampledAtMs: null, sampledAtMs: 1000 });

    const explicitNull = parsePressureSample('{"CurrentDiskQueueLength":null}', 1000);
    assert.deepEqual(explicitNull, { physFreeMb: null, cpuPct: null, diskQueue: null, commitFreeMb: null, commitSampledAtMs: null, sampledAtMs: 1000 });
  });

  it('accepts a digits-only string field and rejects a non-digit string', () => {
    const s = parsePressureSample('{"CurrentDiskQueueLength":"3"}', 1000);
    assert.deepEqual(s, { physFreeMb: null, cpuPct: null, diskQueue: 3, commitFreeMb: null, commitSampledAtMs: null, sampledAtMs: 1000 });

    const bad = parsePressureSample('{"CurrentDiskQueueLength":"abc"}', 1000);
    assert.deepEqual(bad, { physFreeMb: null, cpuPct: null, diskQueue: null, commitFreeMb: null, commitSampledAtMs: null, sampledAtMs: 1000 });
  });

  it('PS-C1: parses FreeVirtualMemory (KB) into commitFreeMb (MB, rounded)', () => {
    const s = parsePressureSample('{"CurrentDiskQueueLength":1,"FreeVirtualMemory":2097152}', 1000);
    assert.equal(s?.commitFreeMb, 2048, '2097152 KB / 1024 = 2048 MB');
  });

  it('PS-C2: the existing GOLDEN (no FreeVirtualMemory) parses with commitFreeMb null', () => {
    const s = parsePressureSample(GOLDEN, 1000);
    assert.equal(s?.commitFreeMb, null);
  });

  it('PS-C3: a non-numeric FreeVirtualMemory is rejected (null)', () => {
    const s = parsePressureSample('{"CurrentDiskQueueLength":1,"FreeVirtualMemory":"abc"}', 1000);
    assert.equal(s?.commitFreeMb, null);
  });

  it('PS-C4: a parsed commit reading carries its own measurement time', () => {
    const s = parsePressureSample('{"CurrentDiskQueueLength":1,"FreeVirtualMemory":2097152}', 1234);
    assert.equal(s?.commitSampledAtMs, 1234);
  });
});

describe('commit reading age (predeploy deep-recheck 2026-10-22)', () => {
  it('PS-C5: a failed WMI refresh advances sampledAtMs but NOT commitSampledAtMs', async () => {
    let now = 0;
    const good: ExecFn = async () => ({ stdout: '{"CurrentDiskQueueLength":1,"FreeVirtualMemory":512000}', stderr: '' });
    _setDepsForTest({
      platform: () => 'win32',
      clock: () => now,
      exec: good,
      freemem: () => 4 * 1024 * 1024 * 1024,
      cpus: () => cpuInfo(900, 1000),
    });
    readPressureSampleCached();
    await flush();
    const first = readPressureSampleCached();
    assert.equal(first?.commitFreeMb, 500);
    assert.equal(first?.commitSampledAtMs, 0);

    now = 600_000; // ten TTLs later, and every refresh since has failed
    _setDepsForTest({ exec: async () => { throw new Error('wmi timeout'); } });
    const later = readPressureSampleCached();
    await flush();
    const after = readPressureSampleCached();
    assert.equal(later?.sampledAtMs, 600_000, 'the sample tick itself moved on');
    assert.equal(after?.commitFreeMb, 500, 'the last reading is carried forward');
    assert.equal(after?.commitSampledAtMs, 0, 'but it keeps the time it was measured, so it can age out');
  });
});

describe('readPressureSampleCached', () => {
  it('returns a live sample on the first call (cpuPct null pending history) and fires exactly one refresh', () => {
    let calls = 0;
    const exec: ExecFn = () => { calls++; return new Promise(() => { /* never resolves */ }); };
    _setDepsForTest({
      platform: () => 'win32',
      exec,
      freemem: () => 4 * 1024 * 1024 * 1024,
      cpus: () => cpuInfo(900, 1000),
    });
    const s = readPressureSampleCached();
    assert.notEqual(s, null);
    assert.equal(s?.physFreeMb, 4096, 'physFreeMb is live from Node on the very first call');
    assert.equal(s?.cpuPct, null, 'no prior tick snapshot to diff against yet');
    assert.equal(s?.diskQueue, null, 'the WMI refresh has not resolved yet');
    assert.equal(calls, 1);
  });

  it('serves the cached sample without spawning or recomputing again inside the 60s TTL', async () => {
    let now = 0;
    let calls = 0;
    const exec: ExecFn = async () => { calls++; return { stdout: GOLDEN, stderr: '' }; };
    _setDepsForTest({
      platform: () => 'win32',
      clock: () => now,
      exec,
      freemem: () => 4 * 1024 * 1024 * 1024,
      cpus: () => cpuInfo(900, 1000),
    });

    const seed = readPressureSampleCached(); // fires the disk-queue refresh
    assert.equal(seed?.diskQueue, null, 'diskQueue not resolved yet');
    await flush();
    const first = readPressureSampleCached(); // same TTL tick, now reflects the resolved diskQueue
    assert.equal(first?.diskQueue, 1);
    assert.equal(calls, 1);

    now = 59999; // still inside the 60s TTL from sampledAtMs 0
    const second = readPressureSampleCached();
    assert.equal(calls, 1, 'no re-spawn before the TTL elapses');
    assert.deepEqual(second, first, 'no recompute before the TTL elapses either');
  });

  it('fires a second refresh once the TTL has elapsed', async () => {
    let now = 0;
    let calls = 0;
    const exec: ExecFn = async () => { calls++; return { stdout: GOLDEN, stderr: '' }; };
    _setDepsForTest({
      platform: () => 'win32',
      clock: () => now,
      exec,
      freemem: () => 4 * 1024 * 1024 * 1024,
      cpus: () => cpuInfo(900, 1000),
    });

    readPressureSampleCached();
    await flush();
    const first = readPressureSampleCached();
    assert.equal(calls, 1);

    now = 60000; // TTL elapsed (sampledAtMs was 0)
    const stale = readPressureSampleCached();
    assert.equal(calls, 2, 'a second refresh fires once the TTL elapses');
    assert.equal(stale?.diskQueue, first?.diskQueue, 'diskQueue carried forward while the new refresh is pending');
  });

  it('computes CPU busy % from the tick delta between TTL ticks (golden 50%, F5)', () => {
    let now = 0;
    let cpuCall = 0;
    const cpuSeq = [cpuInfo(900, 1000), cpuInfo(950, 1100)];
    const exec: ExecFn = async () => ({ stdout: GOLDEN, stderr: '' });
    _setDepsForTest({
      platform: () => 'win32',
      clock: () => now,
      exec,
      freemem: () => 4 * 1024 * 1024 * 1024,
      cpus: () => cpuSeq[Math.min(cpuCall++, cpuSeq.length - 1)],
    });

    const first = readPressureSampleCached();
    assert.equal(first?.cpuPct, null, 'first-ever sample has no prior tick snapshot to diff against');

    now = 60000; // TTL elapsed -> second Node-native tick
    const second = readPressureSampleCached();
    assert.equal(second?.cpuPct, 50, 'idle 900->950 of total 1000->1100 is 50% busy');
  });

  it('does not spawn a second time while a refresh is in flight', () => {
    let calls = 0;
    const exec: ExecFn = () => { calls++; return new Promise(() => { /* never resolves */ }); };
    _setDepsForTest({ platform: () => 'win32', exec });

    readPressureSampleCached();
    readPressureSampleCached();
    readPressureSampleCached();
    assert.equal(calls, 1, 'the in-flight guard allows at most one outstanding spawn');
  });

  it('keeps the previous diskQueue when a refresh fails, but physFreeMb and cpuPct stay live', async () => {
    let now = 0;
    const good: ExecFn = async () => ({ stdout: GOLDEN, stderr: '' });
    _setDepsForTest({
      platform: () => 'win32',
      clock: () => now,
      exec: good,
      freemem: () => 4 * 1024 * 1024 * 1024,
      cpus: () => cpuInfo(900, 1000),
    });

    readPressureSampleCached();
    await flush();
    const first = readPressureSampleCached();
    assert.equal(first?.diskQueue, 1);

    now = 60000; // TTL elapsed, trigger a refresh that will fail
    const failing: ExecFn = async () => { throw new Error('exec failed'); };
    _setDepsForTest({ exec: failing, cpus: () => cpuInfo(950, 1100) });
    const afterFailure = readPressureSampleCached();
    assert.equal(afterFailure?.diskQueue, 1, 'a failed refresh keeps the previous diskQueue value');
    assert.equal(afterFailure?.physFreeMb, 4096, 'physFreeMb stays live from Node despite the WMI failure');
    assert.equal(afterFailure?.cpuPct, 50, 'cpuPct stays live from Node despite the WMI failure');
    await flush(); // let the rejection settle so it never surfaces as an unhandled rejection
  });

  it('a failing/timeout exec leaves diskQueue null but physFreeMb and cpuPct populate live (F5)', async () => {
    let now = 0;
    let cpuCall = 0;
    const cpuSeq = [cpuInfo(900, 1000), cpuInfo(950, 1100)];
    const failing: ExecFn = async () => { throw new Error('timeout'); };
    _setDepsForTest({
      platform: () => 'win32',
      clock: () => now,
      exec: failing,
      freemem: () => 4 * 1024 * 1024 * 1024,
      cpus: () => cpuSeq[Math.min(cpuCall++, cpuSeq.length - 1)],
    });

    readPressureSampleCached(); // first tick: seeds cpu history; the WMI leg never succeeds
    await flush();

    now = 60000; // second tick: exec fails again, but cpuPct now has a delta to compute
    const second = readPressureSampleCached();
    assert.equal(second?.diskQueue, null, 'the WMI leg never succeeded, so there is nothing to carry forward');
    assert.equal(second?.physFreeMb, 4096, 'physFreeMb is live from Node, unaffected by the WMI failure');
    assert.equal(second?.cpuPct, 50, 'cpuPct is live from Node, unaffected by the WMI failure');
    await flush();
  });

  it('off win32: physFree/cpu stay live from Node, diskQueue stays null, and it never spawns', () => {
    let calls = 0;
    const exec: ExecFn = () => { calls++; return new Promise(() => { /* never resolves */ }); };
    _setDepsForTest({ platform: () => 'linux', exec, freemem: () => 4 * 1024 * 1024 * 1024, cpus: () => cpuInfo(900, 1000) });
    const s = readPressureSampleCached();
    assert.notEqual(s, null);
    assert.equal(s?.physFreeMb, 4096);
    assert.equal(s?.diskQueue, null);
    assert.equal(calls, 0);
  });

  it('_resetForTest clears the cache, the in-flight flag, and the cpu tick history', () => {
    let calls1 = 0;
    const pending: ExecFn = () => { calls1++; return new Promise(() => { /* never resolves */ }); };
    _setDepsForTest({
      platform: () => 'win32',
      exec: pending,
      freemem: () => 4 * 1024 * 1024 * 1024,
      cpus: () => cpuInfo(900, 1000),
    });
    const before = readPressureSampleCached(); // fires a refresh that never resolves; in-flight stays true
    assert.equal(calls1, 1);
    assert.equal(before?.cpuPct, null, 'first-ever sample: no tick history yet');

    _resetForTest();
    assert.equal(_cacheForTest(), null);

    let calls2 = 0;
    const pending2: ExecFn = () => { calls2++; return new Promise(() => { /* never resolves */ }); };
    _setDepsForTest({
      platform: () => 'win32',
      exec: pending2,
      freemem: () => 4 * 1024 * 1024 * 1024,
      cpus: () => cpuInfo(950, 1100),
    });
    const result = readPressureSampleCached();
    assert.notEqual(result, null, 'a live sample is produced immediately after reset');
    assert.equal(result?.cpuPct, null, 'the cpu tick history was cleared by the reset, so this reads as a first sample again');
    assert.equal(calls2, 1, 'the in-flight flag was cleared by the reset, so a new refresh can fire');
  });
});

// ---- macOS: physFreeMb is AVAILABLE memory from vm_stat, not os.freemem() ----
// Measured 2026-11-29 on a 16 GB arm64 Mac: os.freemem() = 319-393 MB while
// memory_pressure reported 52% free and swap was 22 MB, so the governor braked
// (physFreeMb < 400) on a healthy machine.
const VM_STAT_FIXTURE = [
  'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
  'Pages free:                               25192.',
  'Pages active:                            180000.',
  'Pages inactive:                          228164.',
  'Pages speculative:                        24866.',
  'Pages throttled:                              0.',
  'Pages wired down:                         90000.',
  'Pages purgeable:                           3130.',
  '',
].join('\n');
// (25192 + 228164 + 24866 + 3130) pages * 16384 B / 1048576 = 4396.125 MB
const DARWIN_AVAILABLE_MB = Math.round(((25192 + 228164 + 24866 + 3130) * 16384) / 1048576);
const LOW_FREEMEM = 319 * 1024 * 1024; // what os.freemem() reported while the machine was fine

describe('macOS physFreeMb (vm_stat available memory)', () => {
  it('the fixture sums free+inactive+speculative+purgeable pages at the header page size', () => {
    assert.equal(DARWIN_AVAILABLE_MB, 4396);
    assert.equal(parseVmStatAvailableMb(VM_STAT_FIXTURE), 4396);
  });

  it('darwin: after a vm_stat refresh lands, physFreeMb is available memory, not os.freemem()', async () => {
    let now = 1_000_000;
    let calls = 0;
    _setDepsForTest({
      clock: () => now, platform: () => 'darwin', freemem: () => LOW_FREEMEM, cpus: () => cpuInfo(900, 1000),
      vmStat: async () => { calls++; return VM_STAT_FIXTURE; },
    });
    const first = readPressureSampleCached();
    assert.equal(first?.physFreeMb, 319, 'no vm_stat value yet: falls back to freemem on the very first read');
    await flush();
    assert.equal(calls, 1);
    now += 61_000; // next TTL tick
    const second = readPressureSampleCached();
    assert.equal(second?.physFreeMb, 4396);
  });

  it('darwin: vm_stat rejecting or returning garbage falls back to freemem and never throws', async () => {
    let now = 1_000_000;
    for (const vmStat of [
      async () => { throw new Error('spawn vm_stat ENOENT'); },
      async () => 'complete garbage',
      async () => 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 5.\n', // missing fields
      async () => 'Mach Virtual Memory Statistics: (page size of 0 bytes)\nPages free: 1.\nPages inactive: 1.\nPages speculative: 1.\nPages purgeable: 1.\n',
    ]) {
      _resetForTest();
      _setDepsForTest({ clock: () => now, platform: () => 'darwin', freemem: () => LOW_FREEMEM, cpus: () => cpuInfo(900, 1000), vmStat });
      readPressureSampleCached();
      await flush();
      now += 61_000;
      assert.equal(readPressureSampleCached()?.physFreeMb, 319);
    }
  });

  it('darwin: a cached vm_stat value older than the staleness bound falls back to freemem', async () => {
    let now = 1_000_000;
    let fail = false;
    _setDepsForTest({
      clock: () => now, platform: () => 'darwin', freemem: () => LOW_FREEMEM, cpus: () => cpuInfo(900, 1000),
      vmStat: async () => { if (fail) throw new Error('boom'); return VM_STAT_FIXTURE; },
    });
    readPressureSampleCached();
    await flush();
    now += 61_000;
    assert.equal(readPressureSampleCached()?.physFreeMb, 4396, 'fresh value is used');
    fail = true; // every later refresh fails, so the cached 4396 only ages
    await flush();
    now += 61_000;
    readPressureSampleCached(); // refresh fails
    await flush();
    now += 1_000_000; // far past the staleness bound
    assert.equal(readPressureSampleCached()?.physFreeMb, 319, 'stale darwin value is NOT served');
  });

  it('darwin: the first read after a multi-minute idle gap still serves the last good vm_stat value, not os.freemem()', async () => {
    let now = 1_000_000;
    _setDepsForTest({
      clock: () => now, platform: () => 'darwin', freemem: () => LOW_FREEMEM, cpus: () => cpuInfo(900, 1000),
      vmStat: async () => VM_STAT_FIXTURE,
    });
    readPressureSampleCached();
    await flush();
    now += 300_000; // 5 min with no slot request
    assert.equal(readPressureSampleCached()?.physFreeMb, 4396);
  });

  it('darwin: vm_stat is refreshed at most once per 5 s however often it is read', async () => {
    let now = 1_000_000;
    let calls = 0;
    _setDepsForTest({
      clock: () => now, platform: () => 'darwin', freemem: () => LOW_FREEMEM, cpus: () => cpuInfo(900, 1000),
      vmStat: async () => { calls++; return VM_STAT_FIXTURE; },
    });
    readPressureSampleCached();
    await flush();
    assert.equal(calls, 1);
    now += 61_000; readPressureSampleCached(); await flush();
    assert.equal(calls, 2, 'a TTL tick > 5 s later refreshes again');
  });

  it('non-darwin: physFreeMb is os.freemem() and the vm_stat runner is never called', async () => {
    for (const plat of ['win32', 'linux']) {
      _resetForTest();
      let calls = 0;
      let now = 1_000_000;
      _setDepsForTest({
        clock: () => now, platform: () => plat, freemem: () => LOW_FREEMEM, cpus: () => cpuInfo(900, 1000),
        exec: () => new Promise(() => { /* win32 disk leg never resolves */ }),
        vmStat: async () => { calls++; return VM_STAT_FIXTURE; },
      });
      readPressureSampleCached();
      await flush();
      now += 61_000;
      assert.equal(readPressureSampleCached()?.physFreeMb, 319, plat);
      assert.equal(calls, 0, plat);
    }
  });
});
