import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'fs/promises';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  resolveIdleConfig,
  resolveSkillDeadlineMs,
  idleGateEnabled,
  idleGateDecision,
  recordSkillDeferral,
  recordSkillRelease,
  readSkillIdleRecord,
  openSkillDeferral,
  releasedForDue,
  formatSkillIdleNote,
  announceGatedStart,
  formatGatedStartBody,
  idleGateFromAddress,
  skillIdleRecordPath,
} from '../src/lib/idle-gate.js';
import { writeBusRegistry, touchBusCursor, busQueuePath } from '../src/lib/bus-queue.js';

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(tempDir);
});

describe('resolveIdleConfig / resolveSkillDeadlineMs', () => {
  it('applies defaults and overrides; resolveSkillDeadlineMs prefers the skill hours', () => {
    const def = resolveIdleConfig(undefined);
    assert.equal(def.idleAfterMs, 30 * 60_000);
    assert.equal(def.deadlineMs, 6 * 3_600_000);
    assert.equal(def.inputSource, 'auto');

    const custom = resolveIdleConfig({ idle_after_minutes: 45, deadline_hours: 4, input_source: 'off' });
    assert.equal(custom.idleAfterMs, 45 * 60_000);
    assert.equal(custom.deadlineMs, 4 * 3_600_000);
    assert.equal(custom.inputSource, 'off');

    assert.equal(resolveSkillDeadlineMs({}, custom), custom.deadlineMs);
    assert.equal(resolveSkillDeadlineMs({ idle_deadline_hours: 2 }, custom), 2 * 3_600_000);
  });
});

describe('idleGateEnabled', () => {
  it('reads PA_IDLE_GATE at call time', () => {
    const prev = process.env.PA_IDLE_GATE;
    try {
      process.env.PA_IDLE_GATE = '0';
      assert.equal(idleGateEnabled(), false);
      process.env.PA_IDLE_GATE = '1';
      assert.equal(idleGateEnabled(), true);
      delete process.env.PA_IDLE_GATE;
      assert.equal(idleGateEnabled(), true);
    } finally {
      if (prev === undefined) delete process.env.PA_IDLE_GATE; else process.env.PA_IDLE_GATE = prev;
    }
  });
});

describe('idleGateDecision', () => {
  it('the deadline wins over activity; idle runs; active defers; null activity defers', () => {
    const now = Date.now();
    const dueAtMs = now - 1000;
    const deadlineMs = 500; // already past deadline
    const d1 = idleGateDecision({ dueAtMs, nowMs: now, deadlineMs, activity: { active: true, reason: 'active' } });
    assert.equal(d1.action, 'run');
    assert.equal((d1 as any).gate, 'deadline');

    const far = idleGateDecision({ dueAtMs: now, nowMs: now, deadlineMs: 6 * 3_600_000, activity: { active: false, reason: 'idle' } });
    assert.equal(far.action, 'run');
    assert.equal((far as any).gate, 'idle');

    const activeDefer = idleGateDecision({ dueAtMs: now, nowMs: now, deadlineMs: 6 * 3_600_000, activity: { active: true, reason: 'busy' } });
    assert.equal(activeDefer.action, 'defer');

    const nullDefer = idleGateDecision({ dueAtMs: now, nowMs: now, deadlineMs: 6 * 3_600_000, activity: null });
    assert.equal(nullDefer.action, 'defer');
    assert.match((nullDefer as any).reason, /unknown/);
  });
});

describe('deferral / release records', () => {
  it('recordSkillDeferral opens an episode, counts deferrals, and opens a new episode when the last success changes', async () => {
    const now = Date.now();
    const r1 = await recordSkillDeferral('sk', { lastSuccessAt: null, dueAtMs: now, deadlineAtMs: now + 1000, reason: 'r1', now });
    assert.equal(r1.firstOfEpisode, true);
    assert.equal(r1.record.deferrals, 1);

    const r2 = await recordSkillDeferral('sk', { lastSuccessAt: null, dueAtMs: now, deadlineAtMs: now + 1000, reason: 'r2', now: now + 10 });
    assert.equal(r2.firstOfEpisode, false);
    assert.equal(r2.record.deferrals, 2);

    const r3 = await recordSkillDeferral('sk', { lastSuccessAt: '2026-01-01T00:00:00.000Z', dueAtMs: now, deadlineAtMs: now + 1000, reason: 'r3', now: now + 20 });
    assert.equal(r3.firstOfEpisode, true);
    assert.equal(r3.record.deferrals, 1);
  });

  it("recordSkillRelease carries the episode's first deferral and count into lastRelease and closes the deferral", async () => {
    const now = Date.now();
    await recordSkillDeferral('sk2', { lastSuccessAt: null, dueAtMs: now, deadlineAtMs: now + 1000, reason: 'r', now });
    await recordSkillDeferral('sk2', { lastSuccessAt: null, dueAtMs: now, deadlineAtMs: now + 1000, reason: 'r', now: now + 10 });
    const rec = await recordSkillRelease('sk2', { lastSuccessAt: null, dueAtMs: now, deadlineAtMs: now + 1000, gate: 'deadline', now: now + 20 });
    assert.equal(rec.lastRelease?.gate, 'deadline');
    assert.equal(rec.lastRelease?.deferrals, 2);
    assert.notEqual(rec.lastRelease?.firstDeferredAt, null);
    assert.equal(rec.firstDeferredAt, null);
    assert.equal(rec.deferrals, 0);
  });

  it('openSkillDeferral is false after a newer success; releasedForDue matches only the same due time and success', async () => {
    const now = Date.now();
    const { record } = await recordSkillDeferral('sk3', { lastSuccessAt: null, dueAtMs: now, deadlineAtMs: now + 1000, reason: 'r', now });
    assert.equal(openSkillDeferral(record, null), true);
    assert.equal(openSkillDeferral(record, '2026-01-01T00:00:00.000Z'), false);

    const released = await recordSkillRelease('sk3', { lastSuccessAt: null, dueAtMs: now, deadlineAtMs: now + 1000, gate: 'idle', now: now + 5 });
    assert.equal(releasedForDue(released, null, now), 'idle');
    assert.equal(releasedForDue(released, null, now + 999), null);
    assert.equal(releasedForDue(released, 'other', now), null);
    assert.equal(releasedForDue(null, null, now), null);
  });

  it('formatSkillIdleNote renders all five exact strings', async () => {
    assert.equal(formatSkillIdleNote({ run_when: 'always' }, null, null, true), '');
    assert.equal(formatSkillIdleNote({ run_when: 'idle' }, null, null, false), '  [idle-gated; gate off]');
    const now = Date.now();
    const { record: deferred } = await recordSkillDeferral('sk4', { lastSuccessAt: null, dueAtMs: now, deadlineAtMs: now + 1000, reason: 'r', now });
    assert.equal(
      formatSkillIdleNote({ run_when: 'idle' }, deferred, null, true),
      `  [idle-gated; deferred since ${deferred.firstDeferredAt}; runs by ${deferred.deadlineAt}]`,
    );
    const released = await recordSkillRelease('sk4', { lastSuccessAt: null, dueAtMs: now, deadlineAtMs: now + 1000, gate: 'deadline', now: now + 10 });
    assert.equal(
      formatSkillIdleNote({ run_when: 'idle' }, released, null, true),
      `  [idle-gated; last released ${released.lastRelease!.at} at deadline]`,
    );
    assert.equal(formatSkillIdleNote({ run_when: 'idle' }, null, null, true), '  [idle-gated]');
  });

  it('readSkillIdleRecord treats a corrupt file as absent and warns once', async () => {
    const { mkdir, writeFile } = await import('fs/promises');
    const { dirname } = await import('path');
    const path = skillIdleRecordPath('corrupt-sk');
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, 'not json', 'utf8');
    const rec1 = await readSkillIdleRecord('corrupt-sk');
    assert.equal(rec1, null);
    const rec2 = await readSkillIdleRecord('corrupt-sk');
    assert.equal(rec2, null);
  });
});

describe('announceGatedStart', () => {
  it('sends one envelope per live-arm hooks/acp session with the exact body; none to dead-pid, spawn-only or stale-cursor rows', async () => {
    await writeBusRegistry({
      'live@repo': { capabilities: ['hooks'], pid: process.pid, createdAt: new Date().toISOString() },
      'stale@repo': { capabilities: ['acp'], pid: process.pid, createdAt: new Date().toISOString() },
      'dead@repo': { capabilities: ['hooks'], pid: 999999, createdAt: new Date().toISOString() },
      'spawnonly@repo': { capabilities: ['spawn'], pid: process.pid, createdAt: new Date().toISOString() },
    });
    await touchBusCursor('live@repo', 'evt', process.pid);
    const now = Date.now();
    const result = await announceGatedStart(
      { kind: 'skill', name: 'sk', gate: 'idle', holds: ['a/b'], now },
      { isProcessAliveFn: (pid: number) => pid === process.pid },
    );
    assert.equal(result.sent, 1);
    assert.equal(result.failed, 0);
    const raw = await readFile(busQueuePath("live@repo"), 'utf8');
    const env = JSON.parse(raw.trim().split('\n')[0]);
    assert.equal(
      env.body,
      `[pa idle gate] Skill "sk" started at ${new Date(now).toISOString()} because the operator is idle. It may write: a/b. Its repo edits are published as awareness (\`pa claims\` lists them). If you are editing the same files, finish or pause those edits; no reply is needed.`,
    );
  });

  it('never throws: a throwing append counts failed', async () => {
    await writeBusRegistry({
      'live@repo': { capabilities: ['hooks'], pid: process.pid, createdAt: new Date().toISOString() },
    });
    await touchBusCursor('live@repo', 'evt', process.pid);
    const result = await announceGatedStart(
      { kind: 'job', name: 'j', gate: 'deadline', holds: [] },
      {
        isProcessAliveFn: () => true,
        appendBusMessageFn: async () => { throw new Error('boom'); },
      },
    );
    assert.equal(result.sent, 0);
    assert.equal(result.failed, 1);
  });
});

// AI-363 witness: the wording ternary (idle-gate.ts) has TWO arms and the
// integration pin covers only the deadline arm. Pin the idle arm here too, so
// a wording drift or a wrong-gate input is visible at the unit level.
describe('formatGatedStartBody', () => {
  const now = 1_700_000_000_000;
  it("gate 'idle' renders the operator-idle reason", () => {
    const body = formatGatedStartBody({ kind: 'skill', name: 'sk', gate: 'idle', holds: ['a/b'], now });
    assert.ok(body.includes('because the operator is idle'), body);
    assert.ok(!body.includes('idle deadline passed'), body);
  });
  it("gate 'deadline' renders the deadline reason", () => {
    const body = formatGatedStartBody({ kind: 'job', name: 'j', gate: 'deadline', holds: [], now });
    assert.ok(body.includes('its idle deadline passed'), body);
    assert.ok(!body.includes('the operator is idle'), body);
  });
});

describe('idleGateFromAddress', () => {
  it('stays within 64 chars and matches the bus address pattern for a 70-char repo name', () => {
    const longName = 'x'.repeat(70);
    const addr = idleGateFromAddress(`/some/${longName}`);
    assert.ok(addr.length <= 64);
    assert.match(addr, /^[a-z0-9@#:._-]{1,64}$/i);
  });
});
