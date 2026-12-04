import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  memoryAdmission,
  admissionClassFor,
  commitFloorMb,
  COMMIT_SAMPLE_MAX_AGE_MS,
  _setDepsForTest,
  _resetForTest,
} from '../src/lib/dynamic-slots.js';
import type { PressureSample } from '../src/lib/pressure-sample.js';

const ADMISSION_ENV_VARS = [
  'PA_ADMIT_COMMIT_FLOOR_OPERATOR_MB',
  'PA_ADMIT_COMMIT_FLOOR_BACKGROUND_MB',
];

function sampleWithCommit(commitFreeMb: number, sampledAtMs: number): PressureSample {
  return { physFreeMb: null, cpuPct: null, diskQueue: null, commitFreeMb, sampledAtMs };
}

function sampleNullCommit(sampledAtMs: number): PressureSample {
  return { physFreeMb: null, cpuPct: null, diskQueue: null, commitFreeMb: null, sampledAtMs };
}

beforeEach(() => {
  _resetForTest();
  for (const k of ADMISSION_ENV_VARS) delete process.env[k];
  // Gate-mechanics cases run against the PRE-2026-10-23 floors, pinned
  // explicitly; the shipped defaults (512 / 0) are pinned in 'commitFloorMb'.
  process.env.PA_ADMIT_COMMIT_FLOOR_OPERATOR_MB = '1024';
  process.env.PA_ADMIT_COMMIT_FLOOR_BACKGROUND_MB = '3072';
});

afterEach(() => {
  _resetForTest();
  for (const k of ADMISSION_ENV_VARS) delete process.env[k];
});

describe('memoryAdmission', () => {
  it('operator floor 1024: 500 MB commit denies', () => {
    _setDepsForTest({ readSample: () => sampleWithCommit(500, 0) });
    const result = memoryAdmission('operator');
    assert.deepEqual(result, { admit: false, commitFreeMb: 500, floorMb: 1024 });
  });

  it('operator floor 1024: 1500 MB commit admits', () => {
    _setDepsForTest({ readSample: () => sampleWithCommit(1500, 0) });
    const result = memoryAdmission('operator');
    assert.deepEqual(result, { admit: true });
  });

  it('background floor 3072: 1500 MB commit denies', () => {
    _setDepsForTest({ readSample: () => sampleWithCommit(1500, 0) });
    const result = memoryAdmission('background');
    assert.deepEqual(result, { admit: false, commitFreeMb: 1500, floorMb: 3072 });
  });

  it('background floor 3072: 4000 MB commit admits', () => {
    _setDepsForTest({ readSample: () => sampleWithCommit(4000, 0) });
    const result = memoryAdmission('background');
    assert.deepEqual(result, { admit: true });
  });

  it('null sample admits (no evidence)', () => {
    _setDepsForTest({ readSample: () => null });
    const result = memoryAdmission('operator');
    assert.deepEqual(result, { admit: true });
  });

  it('MA-STALE: a 500 MB reading measured more than COMMIT_SAMPLE_MAX_AGE_MS ago admits; a fresh one denies', () => {
    const now = 10_000_000;
    _setDepsForTest({
      clock: () => now,
      readSample: () => ({ ...sampleWithCommit(500, now), commitSampledAtMs: now - COMMIT_SAMPLE_MAX_AGE_MS - 1 }),
    });
    assert.deepEqual(memoryAdmission('operator'), { admit: true }, 'a dead WMI number must not deny');
    _setDepsForTest({
      readSample: () => ({ ...sampleWithCommit(500, now), commitSampledAtMs: now - 60_000 }),
    });
    assert.deepEqual(memoryAdmission('operator'), { admit: false, commitFreeMb: 500, floorMb: 1024 });
  });

  it('commitFreeMb null admits (field unreadable)', () => {
    _setDepsForTest({ readSample: () => sampleNullCommit(0) });
    const result = memoryAdmission('operator');
    assert.deepEqual(result, { admit: true });
  });

  it('PA_ADMIT_COMMIT_FLOOR_BACKGROUND_MB=0 admits background at 100 MB', () => {
    process.env.PA_ADMIT_COMMIT_FLOOR_BACKGROUND_MB = '0';
    _setDepsForTest({ readSample: () => sampleWithCommit(100, 0) });
    const result = memoryAdmission('background');
    assert.deepEqual(result, { admit: true });
  });
});

describe('admissionClassFor', () => {
  it('pwa-... resource is operator', () => {
    assert.equal(admissionClassFor('pwa-0_0-th3'), 'operator');
  });

  it('topic-... resource with thN suffix is operator', () => {
    assert.equal(admissionClassFor('topic--100_5-th2'), 'operator');
  });

  it('topic-... resource without thN suffix is operator', () => {
    assert.equal(admissionClassFor('topic--100_5'), 'operator');
  });

  it('skill-... resource is background', () => {
    assert.equal(admissionClassFor('skill-daily-mail-brief'), 'background');
  });

  it('undefined resource with routing priority is operator', () => {
    assert.equal(admissionClassFor(undefined, 'routing'), 'operator');
  });

  it('explicit override is respected even for a background-looking resource', () => {
    assert.equal(admissionClassFor('skill-x', undefined, 'operator'), 'operator');
  });

  it('normal priority with no special resource is background', () => {
    assert.equal(admissionClassFor('skill-x', 'normal'), 'background');
  });
});

describe('commitFloorMb', () => {
  it('defaults to 512 for operator (operator decision 2026-10-23: emergency brake only)', () => {
    delete process.env.PA_ADMIT_COMMIT_FLOOR_OPERATOR_MB;
    assert.equal(commitFloorMb('operator'), 512);
  });

  it('defaults to 0 for background (never waits on commit headroom)', () => {
    delete process.env.PA_ADMIT_COMMIT_FLOOR_BACKGROUND_MB;
    assert.equal(commitFloorMb('background'), 0);
  });

  it('DEFAULTS PIN: with no env, background admits at 1 MB free and operator denies below 512 only', () => {
    delete process.env.PA_ADMIT_COMMIT_FLOOR_OPERATOR_MB;
    delete process.env.PA_ADMIT_COMMIT_FLOOR_BACKGROUND_MB;
    _setDepsForTest({ readSample: () => sampleWithCommit(1, 0) });
    assert.deepEqual(memoryAdmission('background'), { admit: true });
    assert.deepEqual(memoryAdmission('operator'), { admit: false, commitFreeMb: 1, floorMb: 512 });
    _setDepsForTest({ readSample: () => sampleWithCommit(512, 0) });
    assert.deepEqual(memoryAdmission('operator'), { admit: true });
  });

  it('env override works for operator', () => {
    process.env.PA_ADMIT_COMMIT_FLOOR_OPERATOR_MB = '2048';
    assert.equal(commitFloorMb('operator'), 2048);
  });

  it('env override works for background', () => {
    process.env.PA_ADMIT_COMMIT_FLOOR_BACKGROUND_MB = '5120';
    assert.equal(commitFloorMb('background'), 5120);
  });

  it('0 means gate off', () => {
    process.env.PA_ADMIT_COMMIT_FLOOR_OPERATOR_MB = '0';
    assert.equal(commitFloorMb('operator'), 0);
  });
});
