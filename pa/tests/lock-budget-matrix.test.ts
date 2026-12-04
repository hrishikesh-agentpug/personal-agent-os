import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { lockWaitBudgetMs, lockRenewalMaxMs } from '../src/commands/run.js';
import { reapWindowMs } from '../src/blackboard.js';

// Lock-contention fix wave (tt-28a51b9020b0, 2026-09-26): the lock-wait floor,
// the blackboard reap window, and the renewal maxMs backstop form one coupling
// — every real exclusive waiter must be able to out-wait a reap of a
// FINISHED-but-leaked holder. These pins fail as a matrix when any one corner
// is changed without the others (e.g. stale/grace raised without raising the
// floor, or the floor reverted to the old 2s defensive minimum).

/** Clear the three env knobs this matrix reads, run the assertion, restore —
 *  each pin must hold against the SHIPPED defaults, not whatever the ambient
 *  environment carries (file-standard env pattern). */
async function withDefaultEnv(assertion: () => void | Promise<void>): Promise<void> {
  const stale = process.env.PA_HEARTBEAT_STALE_MS;
  const grace = process.env.PA_HEARTBEAT_GRACE_MS;
  const floor = process.env.PA_LOCK_WAIT_FLOOR_MS;
  delete process.env.PA_HEARTBEAT_STALE_MS;
  delete process.env.PA_HEARTBEAT_GRACE_MS;
  delete process.env.PA_LOCK_WAIT_FLOOR_MS;
  try {
    await assertion();
  } finally {
    if (stale === undefined) delete process.env.PA_HEARTBEAT_STALE_MS;
    else process.env.PA_HEARTBEAT_STALE_MS = stale;
    if (grace === undefined) delete process.env.PA_HEARTBEAT_GRACE_MS;
    else process.env.PA_HEARTBEAT_GRACE_MS = grace;
    if (floor === undefined) delete process.env.PA_LOCK_WAIT_FLOOR_MS;
    else process.env.PA_LOCK_WAIT_FLOOR_MS = floor;
  }
}

describe('lock-budget matrix (wait floor x reap window x renewal cap)', () => {
  it('reap-window matrix regression — every real exclusive waiter can ride reap', async () => {
    // The six real exclusive_resource skills' frontmatter timeouts (live tree
    // C:/Users/user/.pa/skills, 2026-09-26). undefined = frontmatter carries
    // no timeout and lockWaitBudgetMs falls back to its 300s default.
    const realTimeouts: (number | undefined)[] = [undefined, 900, 1800, 3600, 5400, 7200];
    await withDefaultEnv(() => {
      assert.equal(reapWindowMs(), 450_000); // stale 300s + grace 150s, shipped defaults
      for (const t of realTimeouts) {
        // Waiter budget must cover reap + worst-case heartbeat age (~82s) + poll slack.
        assert.ok(
          lockWaitBudgetMs(t) >= reapWindowMs() + 90_000,
          `timeout ${String(t)}: budget ${lockWaitBudgetMs(t)} must be >= reap ${reapWindowMs()} + 90s`,
        );
      }
    });
  });

  it('window stays inside the floor ride-time with headroom over healthy renewal', async () => {
    await withDefaultEnv(() => {
      // >= 2x the worst healthy heartbeat age (60s renew interval + ladder).
      assert.ok(reapWindowMs() >= 2 * 120_000, `reap window ${reapWindowMs()} must be >= 240s`);
      // Coupling pin: raising stale/grace without raising the wait floor fails here.
      assert.ok(
        reapWindowMs() + 90_000 <= lockWaitBudgetMs(undefined),
        `reap ${reapWindowMs()} + 90s must fit inside floor budget ${lockWaitBudgetMs(undefined)}`,
      );
    });
  });

  it('renewal maxMs backstop is bounded at ~2x skill timeout, floor 30 min', async () => {
    await withDefaultEnv(() => {
      assert.equal(lockRenewalMaxMs(undefined), 1_800_000); // default 300s x 2 < 30min floor
      assert.equal(lockRenewalMaxMs(900), 1_800_000);       // 900s x 2 = 30min, floor holds
      assert.equal(lockRenewalMaxMs(5400), 10_800_000);     // 5400s x 2 = 3h dominates
    });
  });
});
