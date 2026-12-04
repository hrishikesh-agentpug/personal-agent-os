import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveCeiling, effectiveSlotCount, noteQuotaBurst, setStallCountProvider, memoryAdmission, commitFloorMb, readPersistedAdmissionState, DEFAULT_ADMIT_RUN_FOOTPRINT_MB, COMMIT_SAMPLE_MAX_AGE_MS, _resetForTest, _setDepsForTest, _governorForTest, _setEpisodeForTest } from '../src/lib/dynamic-slots.js';
import type { PersistedAdmissionState } from '../src/lib/dynamic-slots.js';
import { runAdmitCommand } from '../src/commands/admit.js';
import type { AdmissionClass } from '../src/types.js';
import type { MemoryAdmission } from '../src/lib/dynamic-slots.js';
import type { PressureSample } from '../src/lib/pressure-sample.js';
import { readPressureSampleCached, _setDepsForTest as _setSamplerDepsForTest, _resetForTest as _resetSamplerForTest } from '../src/lib/pressure-sample.js';

function clean(sampledAtMs: number): PressureSample {
  return { physFreeMb: 5000, cpuPct: 10, diskQueue: 0, sampledAtMs };
}
function pressuredPhys(sampledAtMs: number): PressureSample {
  return { physFreeMb: 100, cpuPct: 10, diskQueue: 0, sampledAtMs };
}
function pressuredCpu(sampledAtMs: number): PressureSample {
  return { physFreeMb: 5000, cpuPct: 95, diskQueue: 0, sampledAtMs };
}
function pressuredDisk(sampledAtMs: number): PressureSample {
  return { physFreeMb: 5000, cpuPct: 10, diskQueue: 9, sampledAtMs };
}

beforeEach(() => {
  _resetForTest();
  // Hard structural guard: no test in this file may reach the real sampler,
  // which spawns PowerShell and would make results machine-dependent.
  _setDepsForTest({ readSample: () => null, cpuCount: () => 12 });
  // The operator's Windows User env carries PA_SLOTS_MIN and PA_MAX_CONCURRENT_WORKERS,
  // which every locally spawned process inherits and DEPLOYMENT_ENV_SCRUB does not
  // strip. Delete them so the file is hermetic.
  for (const k of ['PA_SLOTS_MIN','PA_MAX_CONCURRENT_WORKERS','PA_SLOTS_PHYSICAL_BRAKE_MB','PA_SLOTS_CPU_BRAKE_PCT','PA_SLOTS_DISK_QUEUE_BRAKE','PA_ADMIT_COMMIT_FLOOR_BACKGROUND_MB','PA_ADMIT_COMMIT_FLOOR_OPERATOR_MB','PA_ADMIT_RUN_FOOTPRINT_MB','PA_SLOTS_STALL_BRAKE','PA_SLOTS_STALL_MS','PA_SLOTS_HURT_MEMORY_MS']) delete process.env[k];
  // No test in this file may write the real PA_HOME admission-state file: the
  // default writer is suppressed on every bot-path admission unless a test
  // injects its own capturing writer.
  _setDepsForTest({ persistAdmissionState: () => {}, readAdmissionStateFile: () => null });
});
afterEach(() => {
  _resetForTest();
  for (const k of ['PA_SLOTS_MIN','PA_MAX_CONCURRENT_WORKERS','PA_SLOTS_PHYSICAL_BRAKE_MB','PA_SLOTS_CPU_BRAKE_PCT','PA_SLOTS_DISK_QUEUE_BRAKE','PA_ADMIT_COMMIT_FLOOR_BACKGROUND_MB','PA_ADMIT_COMMIT_FLOOR_OPERATOR_MB','PA_ADMIT_RUN_FOOTPRINT_MB','PA_SLOTS_STALL_BRAKE','PA_SLOTS_STALL_MS','PA_SLOTS_HURT_MEMORY_MS']) delete process.env[k];
});

describe('resolveCeiling', () => {
  it('an explicit env value wins verbatim', () => {
    process.env.PA_MAX_CONCURRENT_WORKERS = '17';
    _setDepsForTest({ cpuCount: () => 12 });
    assert.deepEqual(resolveCeiling(), { ceiling: 17, origin: 'env' });
  });

  it('a non-positive env value is honored and means disabled', () => {
    process.env.PA_MAX_CONCURRENT_WORKERS = '0';
    assert.deepEqual(resolveCeiling(), { ceiling: 0, origin: 'env' });
    process.env.PA_MAX_CONCURRENT_WORKERS = '-5';
    assert.deepEqual(resolveCeiling(), { ceiling: -5, origin: 'env' });
  });

  it('unset derives from cores, clamped to at least 4', () => {
    delete process.env.PA_MAX_CONCURRENT_WORKERS;
    _setDepsForTest({ cpuCount: () => 1 });
    assert.deepEqual(resolveCeiling(), { ceiling: 4, origin: 'derived' });
  });

  it('unset derives from cores, clamped to at most 64', () => {
    delete process.env.PA_MAX_CONCURRENT_WORKERS;
    _setDepsForTest({ cpuCount: () => 64 });
    assert.deepEqual(resolveCeiling(), { ceiling: 64, origin: 'derived' });
  });

  it('garbage env falls through to the derived ceiling', () => {
    process.env.PA_MAX_CONCURRENT_WORKERS = 'nonsense';
    _setDepsForTest({ cpuCount: () => 12 });
    assert.deepEqual(resolveCeiling(), { ceiling: 48, origin: 'derived' });
  });
});

describe('no pressure means the ceiling', () => {
  it('with no sample at all the effective count is the ceiling', () => {
    _setDepsForTest({ readSample: () => null });
    assert.equal(effectiveSlotCount(48), 48);
  });

  it('a clean sample leaves the effective count at the ceiling', () => {
    _setDepsForTest({ readSample: () => clean(1) });
    assert.equal(effectiveSlotCount(48), 48);
  });

  it('off-win32 behavior (a null sample) never restricts', () => {
    // readPressureSampleCached itself returns null off win32; from the
    // governor's point of view that is indistinguishable from "no sample".
    _setDepsForTest({ readSample: () => null });
    assert.equal(effectiveSlotCount(48), 48);
  });
});

describe('macOS available-memory sample (real sampler -> real governor)', () => {
  it('a 16 GB Mac with os.freemem()=319 MB but ~4.3 GB available is NOT pressured at the default 400 MB brake', async () => {
    const vmStat = [
      'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
      'Pages free:                               25192.',
      'Pages inactive:                          228164.',
      'Pages speculative:                        24866.',
      'Pages purgeable:                           3130.',
    ].join('\n');
    let now = 1_000_000;
    _resetSamplerForTest();
    try {
      _setSamplerDepsForTest({
        clock: () => now, platform: () => 'darwin', freemem: () => 319 * 1024 * 1024,
        cpus: () => [{ model: 't', speed: 0, times: { idle: 900, user: 100, nice: 0, sys: 0, irq: 0 } }],
        vmStat: async () => vmStat,
      });
      readPressureSampleCached();
      for (let i = 0; i < 6; i++) await Promise.resolve();
      now += 61_000;
      _setDepsForTest({ readSample: () => readPressureSampleCached() });
      assert.equal(effectiveSlotCount(48), 48);
    } finally {
      _resetSamplerForTest();
    }
  });
});

describe('pressure cuts a quarter', () => {
  it('the first pressured sample cuts a quarter, rounded up', () => {
    let s: PressureSample | null = pressuredPhys(1);
    _setDepsForTest({ readSample: () => s });
    // 48 / 4 = 12 -> 48 - 12 = 36
    assert.equal(effectiveSlotCount(48), 36);
  });

  it('a cut is at least one slot', () => {
    let s: PressureSample | null = pressuredPhys(1);
    _setDepsForTest({ readSample: () => s });
    // ceiling 4: cut = max(1, ceil(4/4)) = 1 -> 3
    assert.equal(effectiveSlotCount(4), 3);
  });

  it('consecutive pressured samples cut again', () => {
    let s: PressureSample | null = pressuredPhys(1);
    _setDepsForTest({ readSample: () => s });
    assert.equal(effectiveSlotCount(48), 36);
    s = pressuredPhys(2);
    // 36 / 4 = 9 -> 36 - 9 = 27
    assert.equal(effectiveSlotCount(48), 27);
  });

  it('a cut never goes below the floor', () => {
    process.env.PA_SLOTS_MIN = '5';
    let s: PressureSample | null = pressuredPhys(1);
    _setDepsForTest({ readSample: () => s });
    assert.equal(effectiveSlotCount(6), 5); // 6 - ceil(6/4)=2 -> 4, floored to 5
  });

  it('low free physical alone trips pressure', () => {
    _setDepsForTest({ readSample: () => pressuredPhys(1) });
    assert.equal(effectiveSlotCount(48), 36);
  });

  it('high cpu alone trips pressure', () => {
    _setDepsForTest({ readSample: () => pressuredCpu(1) });
    assert.equal(effectiveSlotCount(48), 36);
  });

  it('a long disk queue alone trips pressure', () => {
    _setDepsForTest({ readSample: () => pressuredDisk(1) });
    assert.equal(effectiveSlotCount(48), 36);
  });
});

describe('pressure inputs can be disabled or absent', () => {
  it('each brake knob set to 0 disables only that input', () => {
    process.env.PA_SLOTS_PHYSICAL_BRAKE_MB = '0';
    _setDepsForTest({ readSample: () => pressuredPhys(1) });
    assert.equal(effectiveSlotCount(48), 48, 'physical brake disabled: not pressured');
    delete process.env.PA_SLOTS_PHYSICAL_BRAKE_MB;

    _resetForTest();
    _setDepsForTest({ readSample: () => null, cpuCount: () => 12 });
    process.env.PA_SLOTS_CPU_BRAKE_PCT = '0';
    _setDepsForTest({ readSample: () => pressuredCpu(1) });
    assert.equal(effectiveSlotCount(48), 48, 'cpu brake disabled: not pressured');
    delete process.env.PA_SLOTS_CPU_BRAKE_PCT;

    _resetForTest();
    _setDepsForTest({ readSample: () => null, cpuCount: () => 12 });
    process.env.PA_SLOTS_DISK_QUEUE_BRAKE = '0';
    _setDepsForTest({ readSample: () => pressuredDisk(1) });
    assert.equal(effectiveSlotCount(48), 48, 'disk queue brake disabled: not pressured');
  });

  it('a null field is never evaluated', () => {
    const sample: PressureSample = { physFreeMb: null, cpuPct: 95, diskQueue: 0, sampledAtMs: 1 };
    _setDepsForTest({ readSample: () => sample });
    // cpuPct 95 >= default 90 still trips pressure via the CPU input.
    assert.equal(effectiveSlotCount(48), 36);
  });

  it('a sample with all fields null is not pressured', () => {
    const sample: PressureSample = { physFreeMb: null, cpuPct: null, diskQueue: null, sampledAtMs: 1 };
    _setDepsForTest({ readSample: () => sample });
    assert.equal(effectiveSlotCount(48), 48);
  });

  it('pressure is evaluated at most once per distinct sample', () => {
    const s = pressuredPhys(1);
    _setDepsForTest({ readSample: () => s });
    assert.equal(effectiveSlotCount(48), 36);
    assert.equal(effectiveSlotCount(48), 36, 'the same sample changes nothing on a second call');
    assert.equal(effectiveSlotCount(48), 36);
  });
});

describe('recovery', () => {
  it('one clean sample does not recover', () => {
    _setDepsForTest({ readSample: () => pressuredPhys(1) });
    assert.equal(effectiveSlotCount(48), 36);
    _setDepsForTest({ readSample: () => clean(2) });
    assert.equal(effectiveSlotCount(48), 36);
  });

  it('two clean samples take the first single step up from the cut level', () => {
    _setDepsForTest({ readSample: () => pressuredPhys(1) });
    assert.equal(effectiveSlotCount(48), 36); // hurtLevel = 48
    _setDepsForTest({ readSample: () => clean(2) });
    assert.equal(effectiveSlotCount(48), 36); // 1st clean: no recovery yet
    _setDepsForTest({ readSample: () => clean(3) });
    assert.equal(effectiveSlotCount(48), 37); // 2nd clean: +1, not a jump to lastCut-1
  });

  it('each further clean sample raises by exactly one', () => {
    _setDepsForTest({ readSample: () => pressuredPhys(1) });
    effectiveSlotCount(48); // -> 36
    const seen: number[] = [];
    for (let t = 2; t <= 6; t++) { _setDepsForTest({ readSample: () => clean(t) }); seen.push(effectiveSlotCount(48)); }
    assert.deepEqual(seen, [36, 37, 38, 39, 40]);
  });

  it('reaching the ceiling after the hurt memory ends the episode and clears the state', () => {
    let now = 0;
    _setDepsForTest({ clock: () => now, readSample: () => pressuredPhys(1) });
    effectiveSlotCount(6); // 4
    now += 1_800_000;
    for (let t = 2; t <= 6; t++) { _setDepsForTest({ readSample: () => clean(t) }); effectiveSlotCount(6); }
    assert.equal(effectiveSlotCount(6), 6);
    const g = _governorForTest();
    assert.equal(g.episodeActive, false);
    assert.equal(g.lastCut, null);
    assert.equal(g.cleanCount, 0);
    assert.equal(g.currentEffective, 6);
  });

  it('a new pressured sample during recovery cuts again from the current effective', () => {
    _setDepsForTest({ readSample: () => pressuredPhys(1) });
    effectiveSlotCount(48); // -> 36
    _setDepsForTest({ readSample: () => clean(2) });
    effectiveSlotCount(48);
    _setDepsForTest({ readSample: () => clean(3) });
    assert.equal(effectiveSlotCount(48), 37);
    _setDepsForTest({ readSample: () => pressuredPhys(4) });
    // ceil(37/4) = 10 -> 27
    assert.equal(effectiveSlotCount(48), 27);
  });

  it('recovery never exceeds the ceiling', () => {
    let now = 0;
    _setDepsForTest({ clock: () => now, readSample: () => pressuredPhys(1) });
    assert.equal(effectiveSlotCount(6), 4);
    now += 1_800_000;
    for (let t = 2; t <= 12; t++) { _setDepsForTest({ readSample: () => clean(t) }); assert.ok(effectiveSlotCount(6) <= 6); }
  });
});

describe('stall signal and sticky recovery (2026-11-08)', () => {
  it('two stalled dispatches cut the pool even with clean cpu/mem/disk', () => {
    _setDepsForTest({ readSample: () => clean(1) });
    setStallCountProvider(() => 2);
    assert.equal(effectiveSlotCount(30), 22); // 30 - ceil(30/4)=8
  });

  it('one stalled dispatch is below the default brake: no cut', () => {
    _setDepsForTest({ readSample: () => clean(1) });
    setStallCountProvider(() => 1);
    assert.equal(effectiveSlotCount(30), 30);
  });

  it('PA_SLOTS_STALL_BRAKE=0 disables the stall input', () => {
    process.env.PA_SLOTS_STALL_BRAKE = '0';
    _setDepsForTest({ readSample: () => clean(1) });
    setStallCountProvider(() => 9);
    assert.equal(effectiveSlotCount(30), 30);
  });

  it('a custom brake of 3 needs three stalled', () => {
    process.env.PA_SLOTS_STALL_BRAKE = '3';
    _setDepsForTest({ readSample: () => clean(1) });
    setStallCountProvider(() => 2);
    assert.equal(effectiveSlotCount(30), 30);
    _setDepsForTest({ readSample: () => clean(2) });
    setStallCountProvider(() => 3);
    assert.equal(effectiveSlotCount(30), 22);
  });

  it('a throwing provider counts as zero stalled (fail-open)', () => {
    _setDepsForTest({ readSample: () => clean(1) });
    setStallCountProvider(() => { throw new Error('boom'); });
    assert.equal(effectiveSlotCount(30), 30);
  });

  it('the pressured log line gains a stalled suffix', () => {
    const logs: string[] = [];
    _setDepsForTest({ readSample: () => clean(1), log: (m) => logs.push(m), clock: () => 0 });
    setStallCountProvider(() => 2);
    effectiveSlotCount(30);
    assert.equal(logs[0], 'dynamic-slots: effective 22/30 (pressured: physFreeMB 5000, cpu 10%, diskQ 0, stalled 2)');
  });

  it('recovery climbs +1 per clean sample, capped at hurtLevel-1 until the memory window passes', () => {
    let now = 0;
    _setDepsForTest({ clock: () => now, readSample: () => pressuredPhys(1) });
    // Enter at effective 20: drive an earlier episode down to 20 is unnecessary;
    // use ceiling 20 so the first pressured sample starts at 20 -> 15.
    assert.equal(effectiveSlotCount(20), 15);
    const seen: number[] = [];
    let t = 1;
    for (let i = 0; i < 12; i++) {
      t++; now += 60_000;
      _setDepsForTest({ readSample: () => clean(t) });
      seen.push(effectiveSlotCount(20));
    }
    // 1st clean holds 15, then +1 per clean sample, never above 19.
    assert.deepEqual(seen.slice(0, 6), [15, 16, 17, 18, 19, 19]);
    assert.ok(seen.every((v) => v <= 19), `capped at 19: ${seen}`);
    assert.equal(_governorForTest().episodeActive, true);
    // Jump the clock past the 30 min hurt memory: climbing resumes to the ceiling.
    now += 1_800_000;
    t++; _setDepsForTest({ readSample: () => clean(t) });
    assert.equal(effectiveSlotCount(20), 20);
    assert.equal(_governorForTest().episodeActive, false);
  });

  it('a pressured sample re-arms the memory window from its own timestamp', () => {
    let now = 0;
    process.env.PA_SLOTS_HURT_MEMORY_MS = '600000';
    _setDepsForTest({ clock: () => now, readSample: () => pressuredPhys(1) });
    assert.equal(effectiveSlotCount(6), 4); // hurtLevel 6
    // 2nd pressured sample at t=500s: lastPressured moves, window restarts there.
    now = 500_000; _setDepsForTest({ readSample: () => pressuredPhys(2) });
    assert.equal(effectiveSlotCount(6), 3);
    const climb: number[] = [];
    for (let t = 3; t <= 8; t++) { now += 10_000; _setDepsForTest({ readSample: () => clean(t) }); climb.push(effectiveSlotCount(6)); }
    // t=550s: 600s since the FIRST pressured sample but only 50s since the last.
    assert.deepEqual(climb, [3, 4, 5, 5, 5, 5]);
    now = 500_000 + 600_000; _setDepsForTest({ readSample: () => clean(9) });
    assert.equal(effectiveSlotCount(6), 6, 'window measured from the last pressured sample has now passed');
  });

  it('pressure after a climb lowers the remembered hurt level (no re-climb to the old one)', () => {
    let now = 0;
    _setDepsForTest({ clock: () => now, readSample: () => pressuredPhys(1) });
    assert.equal(effectiveSlotCount(20), 15); // hurtLevel 20
    let t = 1;
    const clean1 = () => { t++; now += 60_000; _setDepsForTest({ readSample: () => clean(t) }); return effectiveSlotCount(20); };
    clean1();                      // 1st clean: 15
    assert.equal(clean1(), 16);
    assert.equal(clean1(), 17);
    assert.equal(clean1(), 18);    // climbing; 18 is what hurts now
    t++; now += 60_000; _setDepsForTest({ readSample: () => pressuredPhys(t) });
    assert.equal(effectiveSlotCount(20), 13); // 18 - ceil(18/4)=5
    const seen: number[] = [];
    for (let i = 0; i < 8; i++) seen.push(clean1());
    // cap is now 18 - 1 = 17, not the original 19
    assert.ok(seen.every((v) => v <= 17), `held under the lowered hurt level: ${seen}`);
    assert.equal(seen[seen.length - 1], 17);
  });

  it('lingering pressure right after a cut does not lower the remembered hurt level', () => {
    let now = 0;
    _setDepsForTest({ clock: () => now, readSample: () => pressuredPhys(1) });
    assert.equal(effectiveSlotCount(20), 15); // hurtLevel 20
    now += 60_000; _setDepsForTest({ readSample: () => clean(2) });
    assert.equal(effectiveSlotCount(20), 15); // 1 clean, no climb yet
    now += 60_000; _setDepsForTest({ readSample: () => pressuredPhys(3) });
    assert.equal(effectiveSlotCount(20), 11); // cut again from 15: 15 - ceil(15/4)
    const seen: number[] = [];
    for (let t = 4; t <= 20; t++) { now += 60_000; _setDepsForTest({ readSample: () => clean(t) }); seen.push(effectiveSlotCount(20)); }
    assert.equal(seen[seen.length - 1], 19, 'cap stays at the original hurtLevel - 1, not the cut level');
  });

  it('noteQuotaBurst starts an episode that recovers through the same machinery', () => {
    let now = 0;
    process.env.PA_MAX_CONCURRENT_WORKERS = '30';
    _setDepsForTest({ clock: () => now, readSample: () => clean(1) });
    noteQuotaBurst(); // 30 -> 22
    assert.equal(_governorForTest().currentEffective, 22);
    assert.equal(effectiveSlotCount(30, 'env') <= 22, true);
    const seen: number[] = [];
    for (let t = 2; t <= 9; t++) { now += 60_000; _setDepsForTest({ readSample: () => clean(t) }); seen.push(effectiveSlotCount(30)); }
    assert.ok(seen.every((v) => v <= 29), `held under hurtLevel: ${seen}`);
    assert.ok(seen[seen.length - 1] > 22, 'it did recover upward');
    now += 1_800_000;
    for (let t = 10; t <= 30; t++) { _setDepsForTest({ readSample: () => clean(t) }); effectiveSlotCount(30); }
    assert.equal(effectiveSlotCount(30), 30);
  });
});

describe('log lines', () => {
  // Every test in this describe injects a fake, monotonically-advancing clock
  // stepping well past LOG_MIN_INTERVAL_MS (60s) between calls. Without it,
  // the real Date.now() barely moves within one test and the rate limit
  // would silently suppress the very lines these tests assert on.
  it('a cut logs the pressured line with all three sensor values', () => {
    const logs: string[] = [];
    _setDepsForTest({ readSample: () => pressuredDisk(1), log: (msg) => logs.push(msg), clock: () => 0 });
    effectiveSlotCount(48);
    assert.equal(logs.length, 1);
    assert.equal(logs[0], 'dynamic-slots: effective 36/48 (pressured: physFreeMB 5000, cpu 10%, diskQ 9)');
  });

  it('a null sensor renders as n a in the pressured line', () => {
    const logs: string[] = [];
    const sample: PressureSample = { physFreeMb: null, cpuPct: 95, diskQueue: null, sampledAtMs: 1 };
    _setDepsForTest({ readSample: () => sample, log: (msg) => logs.push(msg), clock: () => 0 });
    effectiveSlotCount(48);
    assert.equal(logs.length, 1);
    assert.equal(logs[0], 'dynamic-slots: effective 36/48 (pressured: physFreeMB n/a, cpu 95%, diskQ n/a)');
  });

  it('a recovery raise logs the recovering line', () => {
    const logs: string[] = [];
    let now = 0;
    _setDepsForTest({ readSample: () => pressuredPhys(1), log: (msg) => logs.push(msg), clock: () => now });
    effectiveSlotCount(48); // logs the cut
    now += 100000;
    _setDepsForTest({ readSample: () => clean(2) });
    effectiveSlotCount(48); // 1 clean: no log (no state transition line yet)
    now += 100000;
    _setDepsForTest({ readSample: () => clean(3) });
    effectiveSlotCount(48); // 2 clean: first +1 step, still under ceiling(48)
    assert.equal(logs.length, 2);
    assert.equal(logs[1], 'dynamic-slots: effective 37/48 (recovering)');
  });

  it('ending an episode logs the clear line', () => {
    const logs: string[] = [];
    let now = 0;
    _setDepsForTest({ readSample: () => pressuredPhys(1), log: (msg) => logs.push(msg), clock: () => now });
    effectiveSlotCount(4); // cut: 3
    now += 1_900_000; // past the hurt memory
    _setDepsForTest({ readSample: () => clean(2) });
    effectiveSlotCount(4); // 1 clean
    now += 100000;
    _setDepsForTest({ readSample: () => clean(3) });
    effectiveSlotCount(4); // 2 clean: reaches ceiling: clear
    assert.equal(logs.length, 2);
    assert.equal(logs[1], 'dynamic-slots: effective 4/4 (clear)');
  });
});

describe('quota burst shed (noteQuotaBurst)', () => {
  it('a burst event cuts a quarter of the current pool', () => {
    noteQuotaBurst();
    assert.equal(effectiveSlotCount(48), 36); // 48 - ceil(48/4) = 36
    const g = _governorForTest();
    assert.equal(g.episodeActive, true);
    assert.equal(g.lastCut, 48);
    assert.equal(g.cleanCount, 0);
  });

  it('each further burst event cuts again from the current pool', () => {
    noteQuotaBurst();
    assert.equal(effectiveSlotCount(48), 36);
    noteQuotaBurst(); // from the CURRENT 36: 36 - 9 = 27
    assert.equal(effectiveSlotCount(48), 27);
  });

  it('clean samples climb back one slot at a time, held under the hurt level', () => {
    noteQuotaBurst(); // 48 -> 36, lastCut = 48
    assert.equal(effectiveSlotCount(48), 36);
    _setDepsForTest({ readSample: () => clean(1) });
    assert.equal(effectiveSlotCount(48), 36); // 1st clean: no recovery yet
    _setDepsForTest({ readSample: () => clean(2) });
    assert.equal(effectiveSlotCount(48), 37); // 2nd clean: +1
    _setDepsForTest({ readSample: () => clean(3) });
    assert.equal(effectiveSlotCount(48), 38);
    const g = _governorForTest();
    assert.equal(g.episodeActive, true, 'episode stays open until the ceiling is reached after the hurt memory');
  });

  it('a burst during recovery cuts from the current effective and restarts recovery', () => {
    _setDepsForTest({ readSample: () => pressuredPhys(1) });
    effectiveSlotCount(48); // -> 36, lastCut = 48
    _setDepsForTest({ readSample: () => clean(2) });
    effectiveSlotCount(48); // 1 clean
    _setDepsForTest({ readSample: () => clean(3) });
    effectiveSlotCount(48); // 37, recovering
    noteQuotaBurst(); // from the CURRENT 37: 37 - ceil(37/4)=10 -> 27
    assert.equal(effectiveSlotCount(48), 27);
    assert.equal(_governorForTest().cleanCount, 0, 'the burst restarts the clean-sample count');
  });

  it('a burst never sheds below 2, even with a lower env floor', () => {
    process.env.PA_MAX_CONCURRENT_WORKERS = '2';
    process.env.PA_SLOTS_MIN = '1';
    noteQuotaBurst(); // ceiling 2: raw cut 2-1=1, backstopped to the burst floor 2
    assert.equal(effectiveSlotCount(2), 2);
    assert.equal(_governorForTest().episodeActive, true, 'the shed still happened');
  });

  it('a disabled (<= 0) ceiling makes a burst a no-op', () => {
    process.env.PA_MAX_CONCURRENT_WORKERS = '0';
    noteQuotaBurst();
    assert.equal(_governorForTest().episodeActive, false);
    assert.equal(effectiveSlotCount(0), 0);
  });

  it('a pressured sample after a burst cuts again from the burst level', () => {
    noteQuotaBurst(); // 48 -> 36
    assert.equal(effectiveSlotCount(48), 36);
    _setDepsForTest({ readSample: () => pressuredPhys(2) });
    assert.equal(effectiveSlotCount(48), 27); // 36 - 9
  });
});

describe('effectiveSlotCount (ceiling passthrough)', () => {
  it('ceiling <= 0 passes through without touching metrics', () => {
    let calls = 0;
    _setDepsForTest({ readSample: () => { calls++; return clean(1); } });
    assert.equal(effectiveSlotCount(0), 0);
    assert.equal(effectiveSlotCount(-3), -3);
    assert.equal(calls, 0);
  });

  it('floor never exceeds the ceiling', () => {
    process.env.PA_SLOTS_MIN = '10';
    _setDepsForTest({ readSample: () => null });
    assert.equal(effectiveSlotCount(2), 2); // floor(10) clamped down to the ceiling(2)
  });
});

// --- Memory admission (global control) ---------------------------------------
// The floors are decided ONLY here (dynamic-slots.ts); lane scripts ask via
// `pa admit`. A pressure episode tightens the floors; without one background
// never waits and operator keeps the 512 emergency brake.

const NOW = 1_000_000;

function commitSample(commitFreeMb: number | null | undefined, sampledAt?: number): PressureSample {
  return {
    physFreeMb: 5000, cpuPct: 10, diskQueue: 0,
    commitFreeMb,
    commitSampledAtMs: sampledAt ?? NOW,
    sampledAtMs: NOW,
  };
}

function liveAdmission(cls: AdmissionClass, sample: PressureSample | null): MemoryAdmission {
  _setDepsForTest({ clock: () => NOW, readSample: () => sample });
  return memoryAdmission(cls);
}

describe('commitFloorMb (episode-gated, env wins incl. 0)', () => {
  it('healthy: background 0, operator 512', () => {
    _setEpisodeForTest(false);
    assert.equal(commitFloorMb('background'), 0);
    assert.equal(commitFloorMb('operator'), 512);
  });

  it('episode: background = footprint default 800, operator = max(512, 800)', () => {
    _setEpisodeForTest(true);
    assert.equal(commitFloorMb('background'), DEFAULT_ADMIT_RUN_FOOTPRINT_MB);
    assert.equal(commitFloorMb('background'), 800);
    assert.equal(commitFloorMb('operator'), 800);
  });

  it('episode with a raised footprint env: both classes take it', () => {
    process.env.PA_ADMIT_RUN_FOOTPRINT_MB = '1200';
    _setEpisodeForTest(true);
    assert.equal(commitFloorMb('background'), 1200);
    assert.equal(commitFloorMb('operator'), 1200);
  });

  it('explicit env 0 wins even during an episode', () => {
    process.env.PA_ADMIT_COMMIT_FLOOR_BACKGROUND_MB = '0';
    process.env.PA_ADMIT_COMMIT_FLOOR_OPERATOR_MB = '0';
    _setEpisodeForTest(true);
    assert.equal(commitFloorMb('background'), 0);
    assert.equal(commitFloorMb('operator'), 0);
  });

  it('explicit env value wins on a healthy machine too', () => {
    process.env.PA_ADMIT_COMMIT_FLOOR_BACKGROUND_MB = '2000';
    _setEpisodeForTest(false);
    assert.equal(commitFloorMb('background'), 2000);
  });
});

describe('memoryAdmission', () => {
  it('healthy machine, low commit: background admits, operator denies at 512', () => {
    _setEpisodeForTest(false);
    const s = commitSample(100);
    assert.deepEqual(liveAdmission('background', s), { admit: true });
    assert.deepEqual(liveAdmission('operator', s), { admit: false, commitFreeMb: 100, floorMb: 512 });
  });

  it('episode: background denies at floor 800 when commitFree is 500, admits at 900', () => {
    _setEpisodeForTest(true);
    assert.deepEqual(liveAdmission('background', commitSample(500)), { admit: false, commitFreeMb: 500, floorMb: 800 });
    assert.deepEqual(liveAdmission('background', commitSample(900)), { admit: true });
  });

  it('episode: operator floor is max(512, footprint)', () => {
    _setEpisodeForTest(true);
    assert.deepEqual(liveAdmission('operator', commitSample(600)), { admit: false, commitFreeMb: 600, floorMb: 800 });
  });

  it('explicit background floor 0 admits during an episode', () => {
    process.env.PA_ADMIT_COMMIT_FLOOR_BACKGROUND_MB = '0';
    _setEpisodeForTest(true);
    assert.deepEqual(liveAdmission('background', commitSample(5)), { admit: true });
  });

  it('explicit background floor 2000 denies on a healthy machine', () => {
    process.env.PA_ADMIT_COMMIT_FLOOR_BACKGROUND_MB = '2000';
    _setEpisodeForTest(false);
    assert.deepEqual(liveAdmission('background', commitSample(1500)), { admit: false, commitFreeMb: 1500, floorMb: 2000 });
  });

  it('a stale commit reading admits in every case', () => {
    const stale = NOW - (COMMIT_SAMPLE_MAX_AGE_MS + 1);
    _setEpisodeForTest(false);
    assert.deepEqual(liveAdmission('background', commitSample(0, stale)), { admit: true });
    assert.deepEqual(liveAdmission('operator', commitSample(0, stale)), { admit: true });
    _setEpisodeForTest(true);
    assert.deepEqual(liveAdmission('background', commitSample(0, stale)), { admit: true });
    assert.deepEqual(liveAdmission('operator', commitSample(0, stale)), { admit: true });
  });

  it('existing admit paths do not regress: no sample, null commitFree', () => {
    _setEpisodeForTest(true);
    assert.deepEqual(liveAdmission('background', null), { admit: true });
    assert.deepEqual(liveAdmission('operator', commitSample(null)), { admit: true });
  });
});

describe('runAdmitCommand (pa admit)', () => {
  interface Harness { exits: number[]; lines: string[]; calls: AdmissionClass[] }
  function harness(result: MemoryAdmission | Error, args: string[]): Harness {
    const h: Harness = { exits: [], lines: [], calls: [] };
    runAdmitCommand(args, {
      memoryAdmission: (cls) => { h.calls.push(cls); if (result instanceof Error) throw result; return result; },
      // A fresh benign state: non-null so the injected memoryAdmission stays
      // the decision-maker and these tests keep their original meaning.
      readPersistedAdmissionState: () => ({ savedAtMs: NOW, episodeActive: false, commitFreeMb: 1_000_000, commitSampledAtMs: NOW }),
      exit: (code) => { h.exits.push(code); },
      print: (line) => { h.lines.push(line); },
    });
    return h;
  }

  it('admitted exits 0', () => {
    const h = harness({ admit: true }, ['--class', 'background']);
    assert.deepEqual(h.exits, [0]);
    assert.match(h.lines[0]!, /ADMIT: true/);
  });

  it('denied exits 1', () => {
    const h = harness({ admit: false, commitFreeMb: 500, floorMb: 800 }, ['--class', 'background']);
    assert.deepEqual(h.exits, [1]);
    assert.match(h.lines[0]!, /DENY/);
  });

  // --json shape
  it('--json (equals form) prints the admit shape', () => {
    const h = harness({ admit: false, commitFreeMb: 500, floorMb: 800 }, ['--class=operator', '--json']);
    assert.deepEqual(h.exits, [1]);
    assert.deepEqual(JSON.parse(h.lines[0]!), { class: 'operator', admit: false, commitFreeMb: 500, floorMb: 800, pressured: true });
  });

  it('--json=true (space-parsed boolean) works too', () => {
    const h = harness({ admit: true }, ['--json=true']);
    assert.deepEqual(h.exits, [0]);
    assert.deepEqual(JSON.parse(h.lines[0]!), { class: 'background', admit: true, commitFreeMb: null, floorMb: null, pressured: false });
  });

  it('space-form --class background reaches memoryAdmission', () => {
    const h = harness({ admit: true }, ['--class', 'background']);
    assert.deepEqual(h.calls, ['background']);
  });

  it('space-form --class operator reaches memoryAdmission', () => {
    const h = harness({ admit: true }, ['--class', 'operator']);
    assert.deepEqual(h.calls, ['operator']);
  });

  it('equals-form --class=operator still works', () => {
    const h = harness({ admit: true }, ['--class=operator']);
    assert.deepEqual(h.calls, ['operator']);
  });

  it('a throwing memoryAdmission fails OPEN: admit line, exit 0', () => {
    const h = harness(new Error('sampler exploded'), ['--class', 'background', '--json']);
    assert.deepEqual(h.exits, [0]);
    const parsed = JSON.parse(h.lines[0]!);
    assert.equal(parsed.admit, true);
  });
});

// --- Persisted admission state (ga-05): the long-running bot is the only
// process that can measure memory and know the episode state; it persists both
// and `pa admit` (a fresh CLI process) reads the file instead of sampling.

describe('memoryAdmission overrides (CLI path)', () => {
  it('over {sample low, episodeActive true} denies at floor 800 even with a healthy bot episode', () => {
    _setEpisodeForTest(false); // bot state says healthy — the override must win
    _setDepsForTest({ clock: () => NOW, readSample: () => { throw new Error('CLI path must not sample'); } });
    assert.deepEqual(
      memoryAdmission('background', { sample: commitSample(500), episodeActive: true }),
      { admit: false, commitFreeMb: 500, floorMb: 800 },
    );
  });

  it('over {sample high, episodeActive true} admits', () => {
    _setDepsForTest({ clock: () => NOW, readSample: () => { throw new Error('CLI path must not sample'); } });
    assert.deepEqual(
      memoryAdmission('background', { sample: commitSample(900), episodeActive: true }),
      { admit: true },
    );
  });

  it('over {sample low, episodeActive false} admits: healthy background floor is 0', () => {
    _setEpisodeForTest(true); // bot mid-episode; override says healthy
    _setDepsForTest({ clock: () => NOW, readSample: () => { throw new Error('CLI path must not sample'); } });
    assert.deepEqual(
      memoryAdmission('background', { sample: commitSample(500), episodeActive: false }),
      { admit: true },
    );
  });

  it('over {sample: null} admits even mid-episode (unknown means admit)', () => {
    _setDepsForTest({ clock: () => NOW, readSample: () => { throw new Error('CLI path must not sample'); } });
    assert.deepEqual(memoryAdmission('background', { sample: null, episodeActive: true }), { admit: true });
  });
});

describe('persist (bot path only)', () => {
  function captureWriter(): PersistedAdmissionState[] {
    const writes: PersistedAdmissionState[] = [];
    _setDepsForTest({ persistAdmissionState: (s) => writes.push(s) });
    return writes;
  }

  it('bot path persists {savedAtMs, episodeActive, commitFreeMb, commitSampledAtMs}', () => {
    const writes = captureWriter();
    _setEpisodeForTest(true);
    liveAdmission('background', commitSample(500));
    assert.deepEqual(writes, [{ savedAtMs: NOW, episodeActive: true, commitFreeMb: 500, commitSampledAtMs: NOW }]);
  });

  it('throttle: an immediate unchanged second call does NOT write', () => {
    const writes = captureWriter();
    _setEpisodeForTest(true);
    liveAdmission('background', commitSample(500));
    liveAdmission('background', commitSample(500));
    assert.equal(writes.length, 1);
  });

  it('throttle: changed values write immediately', () => {
    const writes = captureWriter();
    _setEpisodeForTest(true);
    liveAdmission('background', commitSample(500));
    liveAdmission('background', commitSample(900));
    assert.equal(writes.length, 2);
  });

  it('unchanged values write again once the 15 s heartbeat elapses', () => {
    let t = NOW;
    const writes = captureWriter();
    _setDepsForTest({ clock: () => t, readSample: () => commitSample(500) });
    _setEpisodeForTest(true);
    memoryAdmission('background');
    t = NOW + 15_000;
    memoryAdmission('background');
    assert.equal(writes.length, 2);
  });

  it('a throwing writer never reaches the caller', () => {
    _setDepsForTest({ persistAdmissionState: () => { throw new Error('disk full'); } });
    _setEpisodeForTest(true);
    assert.deepEqual(liveAdmission('background', commitSample(500)), { admit: false, commitFreeMb: 500, floorMb: 800 });
  });

  it('over passed → never persists (the CLI must not clobber bot state)', () => {
    const writes = captureWriter();
    _setDepsForTest({ clock: () => NOW, readSample: () => commitSample(500) });
    memoryAdmission('background', { sample: commitSample(500), episodeActive: true });
    assert.equal(writes.length, 0);
  });

  it('default writer: PA_HOME unset writes NOWHERE; temp PA_HOME lands the file via tmp+rename', () => {
    _resetForTest(); // restore the REAL default writer (beforeEach suppressed it)
    _setDepsForTest({ readSample: () => null, cpuCount: () => 12 });
    const guardHome = process.env.PA_HOME!; // test-env-guard's per-run temp home
    try {
      delete process.env.PA_HOME;
      memoryAdmission('background'); // bot path, PA_HOME unset → must write nowhere
      assert.ok(guardHome && !existsSync(join(guardHome, 'pressure-admission-state.json')),
        'unset-PA_HOME admission must not create a state file in the ambient home');
      const dir = mkdtempSync(join(tmpdir(), 'pa-admit-state-'));
      try {
        _setDepsForTest({ readSample: () => commitSample(500) }); // changed values defeat the throttle
        process.env.PA_HOME = dir;
        memoryAdmission('background'); // bot path → real writer → tmp+rename into dir
        const onDisk = JSON.parse(readFileSync(join(dir, 'pressure-admission-state.json'), 'utf8')) as PersistedAdmissionState;
        assert.equal(typeof onDisk.savedAtMs, 'number');
        assert.equal(onDisk.episodeActive, false);
        assert.equal(onDisk.commitFreeMb, 500);
        assert.ok(!existsSync(`${join(dir, 'pressure-admission-state.json')}.tmp`), 'tmp must be renamed away');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    } finally {
      if (guardHome === undefined) delete process.env.PA_HOME; else process.env.PA_HOME = guardHome;
    }
  });
});

describe('readPersistedAdmissionState', () => {
  const good = { savedAtMs: NOW, episodeActive: true, commitFreeMb: 100, commitSampledAtMs: NOW - 5000 };

  it('missing file → null', () => {
    _setDepsForTest({ clock: () => NOW, readAdmissionStateFile: () => null });
    assert.equal(readPersistedAdmissionState(COMMIT_SAMPLE_MAX_AGE_MS), null);
  });

  it('corrupt JSON → null', () => {
    _setDepsForTest({ clock: () => NOW, readAdmissionStateFile: () => '{not json' });
    assert.equal(readPersistedAdmissionState(COMMIT_SAMPLE_MAX_AGE_MS), null);
  });

  it('fresh state → parsed fields', () => {
    _setDepsForTest({ clock: () => NOW, readAdmissionStateFile: () => JSON.stringify(good) });
    assert.deepEqual(readPersistedAdmissionState(COMMIT_SAMPLE_MAX_AGE_MS), good);
  });

  it('older than maxAge → null', () => {
    const stale = { ...good, savedAtMs: NOW - COMMIT_SAMPLE_MAX_AGE_MS - 1 };
    _setDepsForTest({ clock: () => NOW, readAdmissionStateFile: () => JSON.stringify(stale) });
    assert.equal(readPersistedAdmissionState(COMMIT_SAMPLE_MAX_AGE_MS), null);
  });

  it('wrong-typed fields → null (never trust a hand-edited file)', () => {
    _setDepsForTest({ clock: () => NOW, readAdmissionStateFile: () => JSON.stringify({ ...good, commitFreeMb: 'low' }) });
    assert.equal(readPersistedAdmissionState(COMMIT_SAMPLE_MAX_AGE_MS), null);
    _setDepsForTest({ readAdmissionStateFile: () => JSON.stringify({ ...good, episodeActive: 1 }) });
    assert.equal(readPersistedAdmissionState(COMMIT_SAMPLE_MAX_AGE_MS), null);
  });
});

describe('runAdmitCommand over persisted state (real decision path)', () => {
  interface StateHarness { exits: number[]; lines: string[] }
  // No memoryAdmission injection: the REAL control runs over the state, with
  // the live sampler rigged to explode if the CLI path ever touches it.
  function stateHarness(state: PersistedAdmissionState | null, args: string[]): StateHarness {
    const h: StateHarness = { exits: [], lines: [] };
    _setDepsForTest({ clock: () => NOW, readSample: () => { throw new Error('CLI path must not sample'); } });
    runAdmitCommand(args, {
      readPersistedAdmissionState: () => state,
      exit: (code) => { h.exits.push(code); },
      print: (line) => { h.lines.push(line); },
    });
    return h;
  }

  it('fresh LOW state with episode active → DENY, exit 1 (today the deny is impossible)', () => {
    const h = stateHarness({ savedAtMs: NOW, episodeActive: true, commitFreeMb: 100, commitSampledAtMs: NOW }, ['--class', 'background', '--json']);
    assert.deepEqual(h.exits, [1]);
    assert.deepEqual(JSON.parse(h.lines[0]!), { class: 'background', admit: false, commitFreeMb: 100, floorMb: 800, pressured: true });
  });

  it('fresh healthy state admits (override floor 0, exit 0)', () => {
    const h = stateHarness({ savedAtMs: NOW, episodeActive: false, commitFreeMb: 100, commitSampledAtMs: NOW }, ['--class', 'background', '--json']);
    assert.deepEqual(h.exits, [0]);
    assert.equal(JSON.parse(h.lines[0]!).admit, true);
  });

  it('missing state → fail OPEN, exit 0, line notes unmeasured', () => {
    const h = stateHarness(null, ['--class', 'background']);
    assert.deepEqual(h.exits, [0]);
    assert.match(h.lines[0]!, /ADMIT: true/);
    assert.match(h.lines[0]!, /unmeasured/i);
  });

  it('stale state (reader returns null) → fail OPEN, exit 0', () => {
    const h = stateHarness(null, ['--class', 'background', '--json']);
    assert.deepEqual(h.exits, [0]);
    assert.equal(JSON.parse(h.lines[0]!).admit, true);
  });

  it('corrupt state (reader returns null) → fail OPEN, exit 0', () => {
    const h = stateHarness(null, ['--class', 'background']);
    assert.deepEqual(h.exits, [0]);
  });
});

describe('lane scripts defer to the global control', () => {
  // Resolved from THIS file (compiled to dist/tests), never a hardcoded
  // machine path — CI's ubuntu/macos runners have no C:/example repo
  // (2026-11-01 CI red, run 41283135188: bash -n ENOENT on both POSIX legs).
  const lanes = [
    join(__dirname, '..', '..', 'scripts', 'free-stack', 'lane.sh'),
    join(__dirname, '..', '..', 'scripts', 'free-stack', 'lane-v2.sh'),
  ];
  it('both lane scripts parse (bash -n)', () => {
    for (const f of lanes) execFileSync('bash', ['-n', f]);
  });
  it('neither lane script carries a memory gate of its own', () => {
    // legacy var spelled in pieces so the repo-wide straggler grep (which
    // asserts this exact literal appears NOWHERE) does not match this test.
    const legacyGateVar = ['LANE_MIN', '_COMMIT_MB'].join('');
    for (const f of lanes) {
      const text = readFileSync(f, 'utf8');
      assert.equal(text.includes(legacyGateVar), false, `${f} still references the legacy gate var`);
      assert.ok(text.includes('pa admit --class background'), `${f} never asks the global control`);
      assert.ok(text.includes('admit_gate'), `${f} has no admit_gate`);
      // The WAIT-retry loop must stay bounded: this exact bound line in both
      // files. Mutation proof 2026-10-28 (ga-04): deleting the bound line left
      // every other assertion here green — an unbounded `while :` retry loop
      // (denied control -> lane stalls forever) was invisible to this suite.
      assert.ok(text.includes('[ $n -gt 30 ] && return 0'), `${f} lost the admit_gate retry bound (unbounded WAIT loop)`);
    }
  });
});
