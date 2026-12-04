/**
 * claim() / claimCommand / claimsCommand — the `alsoWorking` awareness surface
 * (phase-1 awareness publication, 2026-09-25, WP-D). Seeds observation lines
 * with WP-A's `appendObservation` (the real writer) and reads them back
 * through the real `readLiveOwners` unless a case needs to inject a failure.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTempPaHome, cleanup } from './helpers.js';

// A pid that (barring an astronomically unlikely coincidence) is not alive on
// this machine — the same convention WP-A's own observations.test.ts uses
// (e.g. `const deadPid = 99999998`) rather than spawning and reaping a real
// child process just to get a dead pid.
const DEAD_PID = 99999997;

describe('claim() alsoWorking (phase-1 awareness)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await createTempPaHome();
  });

  afterEach(async () => {
    await cleanup(dir);
  });

  it('claim reports a live foreign owner on an overlapping path in alsoWorking and still succeeds', async () => {
    const { appendObservation } = await import('../src/lib/observations.js');
    const { claim } = await import('../src/lib/reservations.js');

    await appendObservation('claude+demo-repo+2', {
      source: 'hook',
      provider: 'claude',
      session: 'claude@demo-repo#2',
      bus: 'claude@demo-repo#2',
      pid: process.pid,
      paths: ['pa/src/shared.ts'],
    });

    const result = await claim({ paths: ['pa/src/shared.ts'], session: 'me', note: 'working on it' });

    assert.equal(result.ok, true);
    assert.equal(result.alsoWorking?.length, 1);
    assert.equal(result.alsoWorking![0].session, 'claude@demo-repo#2');
    assert.equal(result.alsoWorking![0].bus, 'claude@demo-repo#2');
    assert.deepEqual(result.alsoWorking![0].paths, ['pa/src/shared.ts']);
  });

  it('claim excludes its own bus address and its own dispatch id', async () => {
    const { appendObservation } = await import('../src/lib/observations.js');
    const { claim } = await import('../src/lib/reservations.js');

    // Same bus as the claimant — must be excluded.
    await appendObservation('claude+demo-repo+1', {
      source: 'hook',
      provider: 'claude',
      session: 'claude@demo-repo#1',
      bus: 'claude@demo-repo#1',
      pid: process.pid,
      paths: ['pa/src/own-bus.ts'],
    });
    // Same dispatch id as the claimant — must be excluded.
    await appendObservation('dispatch-mine', {
      source: 'window',
      provider: 'claude',
      session: 'dispatch:skill-x',
      dispatchId: 'mine123',
      pid: process.pid,
      paths: ['pa/src/own-dispatch.ts'],
    });
    // A genuine foreign owner — must survive.
    await appendObservation('claude+demo-repo+9', {
      source: 'hook',
      provider: 'claude',
      session: 'claude@demo-repo#9',
      bus: 'claude@demo-repo#9',
      pid: process.pid,
      paths: ['pa/src/foreign.ts'],
    });

    const result = await claim({
      paths: ['pa/src/own-bus.ts', 'pa/src/own-dispatch.ts', 'pa/src/foreign.ts'],
      session: 'me',
      note: 'working on it',
      bus: 'claude@demo-repo#1',
      dispatchId: 'mine123',
    });

    assert.equal(result.ok, true);
    assert.equal(result.alsoWorking?.length, 1);
    assert.equal(result.alsoWorking![0].session, 'claude@demo-repo#9');
    assert.deepEqual(result.alsoWorking![0].paths, ['pa/src/foreign.ts']);
  });

  it('claim ignores a dead owner', async () => {
    const { appendObservation } = await import('../src/lib/observations.js');
    const { claim } = await import('../src/lib/reservations.js');

    await appendObservation('dead-owner', {
      source: 'hook',
      provider: 'claude',
      session: 's-dead',
      pid: DEAD_PID,
      paths: ['pa/src/contested.ts'],
    });
    // Positive control: a second, LIVE owner on the same path must still
    // appear — proves the dead one was filtered by liveness, not lost by
    // some unrelated bug.
    await appendObservation('live-owner', {
      source: 'hook',
      provider: 'claude',
      session: 's-live',
      pid: process.pid,
      paths: ['pa/src/contested.ts'],
    });

    const result = await claim({ paths: ['pa/src/contested.ts'], session: 'me', note: 'working on it' });

    assert.equal(result.ok, true);
    const sessions = (result.alsoWorking ?? []).map((e) => e.session);
    assert.ok(sessions.includes('s-live'), `expected s-live in ${JSON.stringify(sessions)}`);
    assert.ok(!sessions.includes('s-dead'), `expected s-dead excluded from ${JSON.stringify(sessions)}`);
  });

  it('a logical-only @build claim never calls readLiveOwnersFn and has no alsoWorking', async () => {
    const { claim } = await import('../src/lib/reservations.js');
    let called = false;
    const readLiveOwnersFn = async () => {
      called = true;
      return new Map();
    };

    const result = await claim({ paths: ['@build'], session: 'me', note: 'building', readLiveOwnersFn });

    assert.equal(result.ok, true);
    assert.equal(called, false, 'readLiveOwnersFn must never be called for a logical-only claim');
    assert.equal(result.alsoWorking, undefined);
  });

  it('a throwing readLiveOwnersFn leaves the claim ok with alsoWorking []', async () => {
    const { claim } = await import('../src/lib/reservations.js');
    const readLiveOwnersFn = async () => {
      throw new Error('observation store unreadable');
    };

    const result = await claim({
      paths: ['pa/src/whatever.ts'],
      session: 'me',
      note: 'working on it',
      readLiveOwnersFn,
    });

    assert.equal(result.ok, true);
    assert.deepEqual(result.alsoWorking, []);
  });

  it('a conflicting claim still carries alsoWorking', async () => {
    const { appendObservation } = await import('../src/lib/observations.js');
    const { claim } = await import('../src/lib/reservations.js');

    const first = await claim({ paths: ['pa/src/locked.ts'], session: 'holder', note: 'holding it' });
    assert.equal(first.ok, true);

    await appendObservation('claude+demo-repo+3', {
      source: 'hook',
      provider: 'claude',
      session: 'claude@demo-repo#3',
      bus: 'claude@demo-repo#3',
      pid: process.pid,
      paths: ['pa/src/locked.ts'],
    });

    const second = await claim({ paths: ['pa/src/locked.ts'], session: 'challenger', note: 'want it too' });

    assert.equal(second.ok, false);
    assert.equal(second.conflicts?.length, 1);
    assert.equal(second.alsoWorking?.length, 1);
    assert.equal(second.alsoWorking![0].session, 'claude@demo-repo#3');
  });
});

describe('pa claims / pa claim CLI (phase-1 awareness)', () => {
  let dir: string;
  let origLog: typeof console.log;
  let logLines: string[];

  beforeEach(async () => {
    dir = await createTempPaHome();
    logLines = [];
    origLog = console.log;
    console.log = (...a: unknown[]) => { logLines.push(a.join(' ')); };
  });

  afterEach(async () => {
    console.log = origLog;
    await cleanup(dir);
  });

  it('pa claims prints the Observed edits line and the Dispatches in flight line', async () => {
    const { claimsCommand } = await import('../src/commands/claim.js');
    const exitCode = await claimsCommand([]);
    assert.equal(exitCode, 0);
    assert.ok(
      logLines.some((l) => l.startsWith('Observed edits (published automatically')),
      `expected an "Observed edits (published automatically…" line, got ${JSON.stringify(logLines)}`
    );
    assert.ok(
      logLines.some((l) => l === 'Dispatches in flight:'),
      `expected a "Dispatches in flight:" line, got ${JSON.stringify(logLines)}`
    );
  });

  it('pa claim prints the also-working note', async () => {
    const { appendObservation } = await import('../src/lib/observations.js');
    await appendObservation('claude+demo-repo+4', {
      source: 'hook',
      provider: 'claude',
      session: 'claude@demo-repo#4',
      bus: 'claude@demo-repo#4',
      pid: process.pid,
      paths: ['pa/src/announced.ts'],
    });

    const { claimCommand } = await import('../src/commands/claim.js');
    const exitCode = await claimCommand(['pa/src/announced.ts', '--session', 'me', '--note', 'testing']);
    assert.equal(exitCode, 0);
    assert.ok(
      logLines.some((l) => l.startsWith('Note — also working on these paths right now')),
      `expected the also-working note, got ${JSON.stringify(logLines)}`
    );
  });
});
