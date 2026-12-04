/**
 * `relogin-runs.json` run-singularity tests (agy phone-reauth wave,
 * 2026-09-28 spec §7 T-B list). The state file lives under the temp
 * PA_HOME `auth/` dir; every mutation goes through the module's own
 * lockfile-wrapped API. No real spawns — liveness rides the injected
 * `isAlive` seam; `process.pid` is used where a genuinely live pid helps.
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  acquireRun,
  clearRunLink,
  finishRun,
  isRunLive,
  noteAutoSpawn,
  publishRunLink,
  readRunState,
  reloginRunsPath,
  RUN_MAX_AGE_MS,
  verifyRunLive,
  type ReloginRunRecord,
  type RunSnapshotFn,
  type RunState,
} from '../src/lib/auth/relogin-run-state.js';

let dir: string;

/** A snapshot that makes THIS process look like a live `pa auth relogin`
 *  child — the self-relive seam: every `acquireRun` whose prior record's
 *  pid is `process.pid` under `isAlive: () => true` must inject it, or the
 *  real `verifyRunLive` cmdline cross-check would reap the record (the test
 *  runner's own cmdline is `node --test …`, a mismatch). */
const selfRelive: RunSnapshotFn = async () =>
  new Map([[process.pid, { parentPid: 0, cmdline: 'node pa.js auth relogin --provider agy' }]]);

function seededRecord(overrides: Partial<ReloginRunRecord> = {}): ReloginRunRecord {
  return {
    provider: 'agy',
    pid: 60001,
    source: 'manual',
    started_at: new Date().toISOString(),
    ...overrides,
  };
}

function stateFilePath(): string {
  return reloginRunsPath();
}

function writeStateFile(state: Partial<RunState>): void {
  mkdirSync(dirname(stateFilePath()), { recursive: true });
  writeFileSync(stateFilePath(), JSON.stringify({ active: {}, runs: [], ...state }), 'utf8');
}

describe('relogin-run-state — per-provider run singularity (T-B)', () => {
  beforeEach(async () => {
    dir = await createTempPaHome();
  });

  afterEach(async () => {
    await cleanup(dir);
  });

  it('T-B1 acquire writes active[provider] with the holder pid and source', async () => {
    const res = await acquireRun('agy', { pid: process.pid, source: 'manual' });
    assert.deepEqual(res, { ok: true });
    const state = await readRunState();
    assert.equal(state.active['agy']?.pid, process.pid);
    assert.equal(state.active['agy']?.source, 'manual');
    assert.equal(state.active['agy']?.provider, 'agy');
    assert.ok(typeof state.active['agy']?.started_at === 'string');
  });

  it('T-B2 a second acquire on a live holder refuses busy and names the holder', async () => {
    await acquireRun('agy', { pid: process.pid, source: 'manual' });
    // the live-looking record must survive verifyRunLive's pid-identity
    // cross-check — the self-relive snapshot proves this pid really is a
    // relogin child (WP2 seam)
    const res = await acquireRun('agy', { pid: 424242, source: 'auto' }, { isAlive: () => true, snapshotFn: selfRelive });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.reason, 'busy');
      assert.equal(res.holder.pid, process.pid);
      assert.equal(res.holder.source, 'manual');
    }
    // the original holder survives — no clobber
    const state = await readRunState();
    assert.equal(state.active['agy']?.pid, process.pid);
  });

  it('T-B3 a dead holder pid lets a new acquire take over (record replaced)', async () => {
    writeStateFile({
      active: {
        agy: { provider: 'agy', pid: 999999, source: 'manual', started_at: new Date().toISOString() },
      },
    });
    const res = await acquireRun('agy', { pid: process.pid, source: 'auto' }, { isAlive: () => false });
    assert.equal(res.ok, true);
    const state = await readRunState();
    assert.equal(state.active['agy']?.pid, process.pid);
    assert.equal(state.active['agy']?.source, 'auto', 'dead/stale records are replaced, never merged');
  });

  it('T-B4 a holder older than RUN_MAX_AGE_MS is stale even with a live pid', async () => {
    writeStateFile({
      active: {
        agy: {
          provider: 'agy',
          pid: process.pid,
          source: 'manual',
          started_at: new Date(Date.now() - RUN_MAX_AGE_MS - 5 * 60_000).toISOString(), // 50 min old
        },
      },
    });
    const res = await acquireRun('agy', { pid: process.pid, source: 'auto' }, { isAlive: () => true });
    assert.equal(res.ok, true, 'age alone expires a run record (RUN_MAX_AGE_MS bound)');
    assert.equal((await readRunState()).active['agy']?.source, 'auto');
  });

  it('T-B5 finishRun clears active and appends the run record with status + ended_at', async () => {
    await acquireRun('agy', { pid: process.pid, source: 'manual' });
    await finishRun('agy', process.pid, { status: 'completed', request_id: 'ir-x1' });
    const state = await readRunState();
    assert.equal(state.active['agy'], undefined);
    assert.equal(state.runs.length, 1);
    assert.equal(state.runs[0].pid, process.pid);
    assert.equal(state.runs[0].source, 'manual');
    assert.equal(state.runs[0].status, 'completed');
    assert.equal(state.runs[0].request_id, 'ir-x1');
    assert.ok(typeof state.runs[0].ended_at === 'string');
  });

  it('T-B6 finishRun from a DIFFERENT pid leaves the foreign active record but still appends', async () => {
    writeStateFile({
      active: {
        agy: { provider: 'agy', pid: 55555, source: 'auto', started_at: new Date().toISOString() },
      },
    });
    await finishRun('agy', 66666, { status: 'failed' });
    const state = await readRunState();
    assert.equal(state.active['agy']?.pid, 55555, 'a foreign wedged record is left for its own expiry path');
    assert.equal(state.runs.length, 1, 'the run row appends regardless');
    assert.equal(state.runs[0].pid, 66666);
  });

  it('T-B7 runs history prunes to the last 50 on every write', async () => {
    const seeded: RunState = {
      active: {},
      runs: Array.from({ length: 60 }, (_, i) => ({
        provider: 'agy',
        pid: 1000 + i,
        source: 'auto' as const,
        started_at: new Date(Date.now() - (60 - i) * 60_000).toISOString(),
        ended_at: new Date(Date.now() - (60 - i) * 60_000 + 1000).toISOString(),
        status: 'timeout',
      })),
    };
    writeStateFile(seeded);
    await finishRun('agy', process.pid, { status: 'completed' });
    const state = await readRunState();
    assert.ok(state.runs.length <= 50, `runs pruned to 50, got ${state.runs.length}`);
    assert.equal(state.runs.length, 50);
    assert.equal(state.runs[49].status, 'completed', 'the newest record is kept');
  });

  it('T-B8 a corrupt state file is treated as empty — no throw', async () => {
    mkdirSync(dirname(stateFilePath()), { recursive: true });
    writeFileSync(stateFilePath(), '{{{ not json', 'utf8');
    const state = await readRunState();
    assert.deepEqual(state, { active: {}, runs: [] });
    const res = await acquireRun('agy', { pid: process.pid, source: 'manual' });
    assert.equal(res.ok, true);
  });

  it('T-B9 providers are independent: an active agy run does not block claude', async () => {
    await acquireRun('agy', { pid: process.pid, source: 'manual' });
    const res = await acquireRun('claude', { pid: 424243, source: 'manual' });
    assert.equal(res.ok, true);
    const state = await readRunState();
    assert.equal(state.active['agy']?.pid, process.pid);
    assert.equal(state.active['claude']?.pid, 424243);
  });

  it('T-B10 isRunLive is the shared predicate: dead pid, stale age, and live all classify', () => {
    const rec = {
      provider: 'agy',
      pid: 1,
      source: 'auto' as const,
      started_at: new Date().toISOString(),
    };
    assert.equal(isRunLive(rec, { isAlive: () => false }), false, 'dead pid is not live');
    assert.equal(
      isRunLive(
        { ...rec, started_at: new Date(Date.now() - RUN_MAX_AGE_MS - 1).toISOString() },
        { isAlive: () => true }
      ),
      false,
      'age beyond RUN_MAX_AGE_MS is stale'
    );
    assert.equal(isRunLive(rec, { isAlive: () => true }), true);
    assert.equal(isRunLive(undefined, { isAlive: () => true }), false);
  });

  it('T-B11 noteAutoSpawn stamps last_auto_spawn_at and NEVER writes active', async () => {
    await noteAutoSpawn('agy', undefined);
    const state = await readRunState();
    assert.ok(typeof state.last_auto_spawn_at === 'string', 'spacing stamp recorded');
    assert.deepEqual(state.active, {}, 'active is seeded by the spawned child, never by the spawner');
    // and the stamped file parses as the canonical shape
    const raw = JSON.parse(readFileSync(stateFilePath(), 'utf8'));
    assert.ok(Array.isArray(raw.runs));
  });
});

describe('relogin-run-state — verifyRunLive pid-identity + family fields + clearRunLink (WP2)', () => {
  beforeEach(async () => {
    dir = await createTempPaHome();
  });

  afterEach(async () => {
    await cleanup(dir);
  });

  const aliveRec = (overrides: Partial<ReloginRunRecord> = {}): ReloginRunRecord =>
    seededRecord({ pid: process.pid, started_at: new Date().toISOString(), ...overrides });

  it('W2-a dead pid is not live (isRunLive pre-filter, no snapshot needed)', async () => {
    const rec = seededRecord({ pid: 999999 });
    assert.equal(await verifyRunLive(rec, { isAlive: () => false }), false);
  });

  it('W2-b alive pid whose snapshot cmdline is a relogin child verifies LIVE', async () => {
    const rec = aliveRec();
    assert.equal(
      await verifyRunLive(rec, { isAlive: () => true, snapshotFn: selfRelive }),
      true,
      'cmdline match is authoritative-live'
    );
  });

  it('W2-c alive pid with a foreign cmdline verifies DEAD (pid reuse)', async () => {
    const rec = aliveRec({ pid: 60002 });
    const svchost: RunSnapshotFn = async () => new Map([[60002, { parentPid: 0, cmdline: 'svchost.exe' }]]);
    assert.equal(await verifyRunLive(rec, { isAlive: () => true, snapshotFn: svchost }), false, 'svchost.exe is not a relogin child');
    const testRunner: RunSnapshotFn = async () => new Map([[60002, { parentPid: 0, cmdline: 'node --test foo.test.js' }]]);
    assert.equal(await verifyRunLive(rec, { isAlive: () => true, snapshotFn: testRunner }), false, 'a test runner is not a relogin child (the dropped |relogin alternative would match it — D8)');
  });

  it('W2-d empty cmdline + createdMs within 120s of holder_start_ms verifies LIVE, beyond does not', async () => {
    const holderStart = Date.now() - 10 * 60_000; // holder process up 10 min
    const rec = aliveRec({ pid: 60003, holder_start_ms: holderStart });
    const snapAt = (createdMs: number): RunSnapshotFn =>
      async () => new Map([[60003, { parentPid: 0, cmdline: '', createdMs }]]);
    assert.equal(
      await verifyRunLive(rec, { isAlive: () => true, snapshotFn: snapAt(holderStart + 60_000) }),
      true,
      'createdMs within the 120s slack of holder_start_ms'
    );
    assert.equal(
      await verifyRunLive(rec, { isAlive: () => true, snapshotFn: snapAt(holderStart + 121_000) }),
      false,
      'createdMs beyond 120s from holder_start_ms — pid now belongs to a different process'
    );
  });

  it('W2-e legacy record (no holder_start_ms) arms the 300s started_at slack', async () => {
    const startedAt = new Date(Date.now() - 30 * 60_000);
    const rec = aliveRec({ pid: 60004, started_at: startedAt.toISOString() });
    const snapAt = (createdMs: number): RunSnapshotFn =>
      async () => new Map([[60004, { parentPid: 0, cmdline: '', createdMs }]]);
    assert.equal(
      await verifyRunLive(rec, { isAlive: () => true, snapshotFn: snapAt(Date.parse(rec.started_at) + 299_000) }),
      true,
      'within the legacy 300s slack'
    );
    assert.equal(
      await verifyRunLive(rec, { isAlive: () => true, snapshotFn: snapAt(Date.parse(rec.started_at) + 301_000) }),
      false,
      'beyond the legacy 300s slack'
    );
  });

  it('W2-f snapshotFn throwing fail-opens to live', async () => {
    const rec = aliveRec();
    const boom: RunSnapshotFn = async () => {
      throw new Error('WMI dead');
    };
    assert.equal(await verifyRunLive(rec, { isAlive: () => true, snapshotFn: boom }), true, 'no data never reaps');
  });

  it('W2-g pid absent from the snapshot fail-opens to live', async () => {
    const rec = aliveRec({ pid: 60005 });
    const other: RunSnapshotFn = async () => new Map([[1, { parentPid: 0, cmdline: 'svchost.exe' }]]);
    assert.equal(await verifyRunLive(rec, { isAlive: () => true, snapshotFn: other }), true, 'torn/absent row proves nothing (D4)');
  });

  it('W2-h acquireRun reaps a live-looking record whose pid was reused', async () => {
    writeStateFile({
      active: {
        agy: seededRecord({ pid: 60006, started_at: new Date().toISOString() }),
      },
    });
    const svchost: RunSnapshotFn = async () => new Map([[60006, { parentPid: 0, cmdline: 'svchost.exe' }]]);
    const res = await acquireRun('agy', { pid: process.pid, source: 'manual' }, { isAlive: () => true, snapshotFn: svchost });
    assert.deepEqual(res, { ok: true }, 'a reused pid must not busy-block (pre-change this returned busy)');
    const state = await readRunState();
    assert.equal(state.active['agy']?.pid, process.pid, 'stale record reaped, new holder stored');
  });

  it('W2-i requested_by and holder_start_ms are stored and finishRun propagates them to runs[]', async () => {
    const res = await acquireRun('agy', { pid: process.pid, source: 'manual' }, { requestedBy: 'other-member', snapshotFn: selfRelive });
    assert.deepEqual(res, { ok: true });
    const held = (await readRunState()).active['agy'];
    assert.equal(held?.requested_by, 'other-member');
    assert.ok(typeof held?.holder_start_ms === 'number');
    assert.ok(Math.abs((held?.holder_start_ms ?? 0) - Date.now()) <= 60_000, 'holder_start_ms approximates the process start');
    await finishRun('agy', process.pid, { status: 'completed' });
    const state = await readRunState();
    assert.equal(state.active['agy'], undefined);
    assert.equal(state.runs.length, 1);
    assert.equal(state.runs[0].requested_by, 'other-member', 'terminal row carries the triggering member');
    assert.equal(state.runs[0].holder_start_ms, held?.holder_start_ms, 'terminal row carries the holder start estimate');
  });

  it('W2-k clearRunLink clears the URL fields for the holder and keeps the rest', async () => {
    await acquireRun('agy', { pid: process.pid, source: 'manual' });
    await publishRunLink('agy', process.pid, 'https://accounts.example.com/authorize?x=1');
    const before = (await readRunState()).active['agy'];
    assert.ok(before?.auth_url, 'precondition: URL published');
    await clearRunLink('agy', process.pid);
    const after = (await readRunState()).active['agy'];
    assert.equal(after?.auth_url, undefined);
    assert.equal(after?.link_rotated_at, undefined);
    assert.equal(after?.pid, before?.pid);
    assert.equal(after?.source, before?.source);
    assert.equal(after?.started_at, before?.started_at);
    assert.equal(after?.provider, 'agy');
  });

  it('W2-l clearRunLink from a foreign pid is a no-op', async () => {
    await acquireRun('agy', { pid: process.pid, source: 'manual' });
    await publishRunLink('agy', process.pid, 'https://accounts.example.com/authorize?x=1');
    await clearRunLink('agy', 777777);
    const after = (await readRunState()).active['agy'];
    assert.equal(after?.auth_url, 'https://accounts.example.com/authorize?x=1', 'the live URL survives a foreign clear');
  });

  it('W2-m clearRunLink on a record with no URL is a no-op that does not rewrite', async () => {
    await acquireRun('agy', { pid: process.pid, source: 'manual' });
    const before = JSON.parse(readFileSync(stateFilePath(), 'utf8'));
    await clearRunLink('agy', process.pid);
    const after = JSON.parse(readFileSync(stateFilePath(), 'utf8'));
    assert.deepEqual(after, before, 'nothing published — the file is untouched');
  });
});
