import './test-env-guard.js';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'fs/promises';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  recordWorkerFault,
  clearWorkerFaultStreak,
  getWorkerFaultStreak,
  workerFaultCooldownForStreak,
  isWorkerCoolingDown,
  getWorkerCooldown,
  recordRateLimit,
  clearWorkerCooldown,
  clearRateLimitCache,
  getWorkerHealthSnapshot,
  WORKER_FAULT_MAX_COOLDOWN_MINUTES,
  WORKER_FAULT_STREAK_WINDOW_MS,
} from '../src/rate-limits.js';

/**
 * 2026-09-21 NO_WORKERS_AVAILABLE fix: worker-fault kills (agy-error-loop /
 * agy-no-progress) used to re-stamp the SAME flat cooldown per kill — during a
 * multi-hour account outage the dead worker was re-tried every ~10 min and the
 * failover ladder ground for hours. The cooldown now doubles per consecutive
 * kill (bounded), keyed on a fault streak in worker-fault-streaks.json —
 * deliberately NOT on the cooldown entry, which the bot's poll-tick expiry
 * evictor (clearWorkerCooldown) deletes every drain. The streak resets on a
 * successful run and decays after WORKER_FAULT_STREAK_WINDOW_MS.
 */

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  clearRateLimitCache();
});

afterEach(async () => {
  await cleanup(tempDir);
  delete process.env.PA_WORKER_FAULT_COOLDOWN_MS;
});

describe('workerFaultCooldownForStreak — the escalation ladder', () => {
  it('doubles the base per streak step', () => {
    assert.equal(workerFaultCooldownForStreak(1), 10);
    assert.equal(workerFaultCooldownForStreak(2), 20);
    assert.equal(workerFaultCooldownForStreak(3), 40);
    assert.equal(workerFaultCooldownForStreak(4), 80);
  });

  it('caps at WORKER_FAULT_MAX_COOLDOWN_MINUTES', () => {
    assert.equal(workerFaultCooldownForStreak(10), WORKER_FAULT_MAX_COOLDOWN_MINUTES);
    assert.equal(workerFaultCooldownForStreak(100), WORKER_FAULT_MAX_COOLDOWN_MINUTES);
  });

  it('honors PA_WORKER_FAULT_COOLDOWN_MS as the ladder base', () => {
    process.env.PA_WORKER_FAULT_COOLDOWN_MS = '60000'; // 1 min base
    assert.equal(workerFaultCooldownForStreak(1), 1);
    assert.equal(workerFaultCooldownForStreak(3), 4);
  });
});

describe('recordWorkerFault — consecutive kills escalate', () => {
  it('first fault stamps the base cooldown; second doubles it', async () => {
    const first = await recordWorkerFault('agy', '[worker-fault] Killed: agy-error-loop');
    assert.equal(first, 10);

    let entry = await getWorkerCooldown('agy');
    assert.ok(entry, 'cooldown entry must exist after a fault');
    assert.equal(await getWorkerFaultStreak('agy'), 1);
    assert.equal(await isWorkerCoolingDown('agy'), true);
    const firstRemainingMs = new Date(entry!.cooldown_until).getTime() - Date.now();
    assert.ok(firstRemainingMs > 5 * 60_000 && firstRemainingMs <= 10 * 60_000, `first cooldown ~10min, got ${firstRemainingMs}ms`);

    const second = await recordWorkerFault('agy', '[worker-fault] Killed: agy-no-progress');
    assert.equal(second, 20);

    entry = await getWorkerCooldown('agy');
    assert.equal(await getWorkerFaultStreak('agy'), 2);
    const secondRemainingMs = new Date(entry!.cooldown_until).getTime() - Date.now();
    assert.ok(secondRemainingMs > 10 * 60_000, `second cooldown must exceed the first, got ${secondRemainingMs}ms`);
    assert.match(entry!.reason, /agy-no-progress/, 'reason carries the real kill, not a frozen string');
  });

  it('the streak survives the cooldown entry being evicted (the poll-tick expiry path that killed the old design)', async () => {
    // Seed a live streak + an already-EXPIRED cooldown entry — the exact shape
    // the moment after cooldown_until passes. The bot's wall-park evictor and
    // the daily normalize job both delete expired entries via
    // clearWorkerCooldown; the streak file must be untouched by that.
    await writeFile(
      join(tempDir, 'worker-fault-streaks.json'),
      JSON.stringify({ agy: { streak: 2, last_event: new Date().toISOString() } }),
      'utf8',
    );
    const expired = new Date(Date.now() - 60_000).toISOString();
    await writeFile(
      join(tempDir, 'rate-limit-state.json'),
      JSON.stringify({
        agy: { cooldown_until: expired, last_event: expired, reason: 'prior fault' },
      }),
      'utf8',
    );
    clearRateLimitCache();

    assert.equal(await clearWorkerCooldown('agy'), true, 'expired entry evicted');
    assert.equal(await getWorkerFaultStreak('agy'), 2, 'streak survives cooldown eviction');

    // Third consecutive fault escalates off the retained streak.
    const third = await recordWorkerFault('agy', '[worker-fault] Killed: agy-error-loop');
    assert.equal(third, 40, 'streak 3 → base × 4');
    assert.equal(await getWorkerFaultStreak('agy'), 3);
  });

  it('a stale streak (last fault older than the window) restarts at the base rung', async () => {
    const staleIso = new Date(Date.now() - WORKER_FAULT_STREAK_WINDOW_MS - 60_000).toISOString();
    await writeFile(
      join(tempDir, 'worker-fault-streaks.json'),
      JSON.stringify({ agy: { streak: 9, last_event: staleIso } }),
      'utf8',
    );
    clearRateLimitCache();
    assert.equal(await getWorkerFaultStreak('agy'), 0, 'a stale streak reads as 0');

    const applied = await recordWorkerFault('agy', '[worker-fault] Killed: agy-error-loop');
    assert.equal(applied, 10, 'a fault older than the streak window resets the ladder to rung 1');
    assert.equal(await getWorkerFaultStreak('agy'), 1);
  });
});

describe('clearWorkerFaultStreak — a successful run resets the ladder', () => {
  it('clears the streak but keeps a live cooldown', async () => {
    await recordWorkerFault('agy', '[worker-fault] Killed: agy-error-loop');
    await recordWorkerFault('agy', '[worker-fault] Killed: agy-error-loop');

    assert.equal(await clearWorkerFaultStreak('agy'), true);
    const entry = await getWorkerCooldown('agy');
    assert.ok(entry, 'the cooldown itself stays — only the streak resets');
    assert.equal(await getWorkerFaultStreak('agy'), 0);

    // Next fault restarts at the base rung.
    const applied = await recordWorkerFault('agy', '[worker-fault] Killed: agy-error-loop');
    assert.equal(applied, 10);
  });

  it('is a no-op for a worker with no streak', async () => {
    assert.equal(await clearWorkerFaultStreak('never-faulted'), false);
    await recordRateLimit('codex', 60, 'provider quota', 'quota-daily');
    assert.equal(await clearWorkerFaultStreak('codex'), false, 'a plain rate-limit entry has no streak to clear');
  });
});

describe('recordRateLimit — provider events do not touch the fault ledger', () => {
  it('a quota stamp does not erase an in-flight streak', async () => {
    await recordWorkerFault('agy', '[worker-fault] Killed: agy-error-loop');
    // quota-daily: a stated-window class — avoids the quota-per-minute burst
    // path (which sheds dynamic slots as a side effect irrelevant here).
    await recordRateLimit('agy', 30, 'provider 429', 'quota-daily');

    assert.equal(await getWorkerFaultStreak('agy'), 1, 'the streak must survive a provider rate-limit stamp');
    const entry = await getWorkerCooldown('agy');
    assert.equal(entry!.classification, 'quota-daily');
  });
});

describe('getWorkerHealthSnapshot — consecutiveFailures reads the streak', () => {
  it('reports the live streak instead of the hardcoded 0', async () => {
    await recordWorkerFault('agy', '[worker-fault] Killed: agy-error-loop');
    await recordWorkerFault('agy', '[worker-fault] Killed: agy-no-progress');

    const snap = await getWorkerHealthSnapshot(['agy', 'codex']);
    assert.equal(snap.get('agy')!.consecutiveFailures, 2);
    assert.equal(snap.get('agy')!.isCoolingDown, true);
    assert.equal(snap.get('codex')!.consecutiveFailures, 0);
    assert.equal(snap.get('codex')!.isCoolingDown, false);
  });
});
