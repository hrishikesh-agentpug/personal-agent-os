import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile, mkdir, utimes } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  ORPHAN_MIN_AGE_MS,
  SNOOZE_MS,
  STORE_PRUNE_MS,
  ALERT_AFTER_MS,
  GROUP_CAP,
  DIFF_MAX_CHARS,
  orphanGid,
  buildOrphanBody,
  readOrphanStore,
  runOrphanEditWatch,
  landOrphanGroup,
  hasTreeChurnLock,
  type OrphanWatchStore,
  type NumstatByPath,
} from '../src/lib/orphan-watch.js';
import { BUILD_LOCK_RESOURCE } from '../src/lib/build-lock.js';
import type { TreeSnapshot } from '../src/lib/worker-edit-audit.js';
import type { LiveOwner } from '../src/lib/observations.js';

const HOUR = 60 * 60 * 1000;
// Wall clock is "now", not a fixed epoch: real temp-repo files carry real
// mtimes; a past frozen epoch would misread every fresh mtime as
// recently-edited. Everything mtime-relative is constructed FROM NOW.
const NOW = Date.now();

interface NotifyCall {
  subject: string;
  body: string;
  opts?: { dedupKey?: string; severity?: string; escalate?: boolean; replyMarkup?: Record<string, unknown> };
}

type NotifyFn = (subject: string, body: string, opts?: NotifyCall['opts']) => Promise<unknown>;

function captureNotify(): { calls: NotifyCall[]; fn: NotifyFn } {
  const calls: NotifyCall[] = [];
  return {
    calls,
    fn: async (subject, body, opts) => {
      calls.push({ subject, body, opts });
      return { sent: true, suppressed: false };
    },
  };
}

function snap(entries: Record<string, { xy: string; mtimeMs: number; size: number }>): TreeSnapshot {
  return { headSha: 'deadbeef', entries };
}

function git(dir: string, args: string[]): string {
  const res = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout;
}

const emptyScan = { hitsByPath: new Map(), budgetExhausted: false, scannedFiles: 0 };

function baseDeps(paDir: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    now: NOW,
    repoRootFn: async () => paDir,
    gitRunner: async () => ({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 1 }),
    readActiveFn: async () => [],
    getActiveLocksFn: async () => [],
    scanTranscriptsFn: async () => ({ hitsByPath: new Map(), budgetExhausted: false, scannedFiles: 0 }),
    readLiveOwnersFn: async () => new Map(),
    notifyFn: async () => ({ sent: true, suppressed: false }),
    ...overrides,
  };
}

describe('orphan-watch', () => {
  let paDir: string;

  beforeEach(async () => {
    paDir = await createTempPaHome();
  });

  afterEach(async () => {
    await cleanup(paDir);
  });

  describe('pure helpers', () => {
    it('orphanGid is stable across runs and order-insensitive, 12 hex', () => {
      const a = orphanGid(['b.ts', 'a.ts']);
      const b = orphanGid(['a.ts', 'b.ts']);
      assert.equal(a, b);
      assert.match(a, /^[0-9a-f]{12}$/);
      assert.notEqual(a, orphanGid(['a.ts']));
    });

    it('telegram-residue sweep (2026-11-17): the orphan keyboard is excised — no ow: reply_markup emitter', async () => {
      // The pwa card door strips keyboard envelopes, so the telegram-era ow:
      // inline keyboard was dead payload; the sweep removes the emitter and
      // every replyMarkup plumb in this module. This pin fails if either
      // comes back (compiled dist twin — the grep constrains comments too,
      // so keep the module's tombstone prose free of the pinned tokens).
      const mod = (await import('../src/lib/orphan-watch.js')) as Record<string, unknown>;
      assert.equal(mod.orphanKeyboard, undefined,
        'orphanKeyboard (telegram-era ow: reply_markup emitter) must stay excised');
      const compiled = readFileSync(
        join(__dirname, '..', 'src', 'lib', 'orphan-watch.js'), 'utf8');
      assert.ok(!compiled.includes('replyMarkup'),
        'orphan-watch must not attach replyMarkup — the card door drops it');
      assert.ok(!compiled.includes('orphanKeyboard'),
        'the orphan keyboard emitter must stay excised');
    });

    it('buildOrphanBody renders the lane-3 body (stored-agent line, no-agent line, cap, ref)', () => {
      const numstat: NumstatByPath = new Map([
        ['tracked.ts', { added: 3, removed: 1 }],
        ['new.txt', { added: null, removed: null, bytes: 42 }],
      ]);
      const body = buildOrphanBody(
        {
          gid: '0123abcd4567',
          paths: ['tracked.ts', 'new.txt'],
          agent: { dispatchedAt: NOW - HOUR, topicKey: '1_2', taskIds: ['tt-x'] },
          ref: 's-abcdef123456',
        },
        numstat,
      );
      assert.ok(body.includes('**Orphaned working-tree edits need your decision**'));
      assert.ok(
        body.includes(
          `A completion agent was dispatched ${new Date(NOW - HOUR).toISOString()}, topic 1_2 and the paths are still dirty after 48h — it declined or could not complete them.`,
        ),
      );
      assert.ok(body.includes('tracked.ts  (+3/-1)'));
      assert.ok(body.includes('new.txt  (new file, 42 bytes)'));
      assert.ok(body.includes('Stable ≥6h, no active reservation.'));
      assert.ok(body.includes('Land as-is commits verbatim. Keep dirty snoozes this family 24h.'));
      assert.ok(body.includes('_Ref: s-abcdef123456_'));

      const never = buildOrphanBody(
        { gid: '0123abcd4567', paths: ['tracked.ts'], agent: null, ref: 's-abcdef123456' },
        new Map(),
      );
      assert.ok(never.includes('The paths are still dirty after 48h and no live session owns them.'));
      assert.ok(!never.includes('completion agent'), 'the no-agent body no longer mentions the retired agent');
    });

  });

  describe('hasTreeChurnLock (self-pid exclusion — the catchup self-skip bug)', () => {
    it('a catchup lock held by THIS process does not stand the job down (regression pin)', async () => {
      const held = await hasTreeChurnLock(async () => [{ resource: 'catchup', pid: process.pid }]);
      assert.equal(held, false, 'the caller\'s own catchup tick lock must never self-skip the job it invoked');
    });

    it('a catchup lock held by a FOREIGN process still stands the job down', async () => {
      const held = await hasTreeChurnLock(async () => [{ resource: 'catchup', pid: process.pid + 1 }]);
      assert.equal(held, true);
    });

    it('the topic-suffixed catchup:topic:* prefix follows the same self-pid rule', async () => {
      const own = await hasTreeChurnLock(async () => [{ resource: 'catchup:topic:default', pid: process.pid }]);
      assert.equal(own, false);
      const foreign = await hasTreeChurnLock(async () => [
        { resource: 'catchup:topic:default', pid: process.pid + 1 },
      ]);
      assert.equal(foreign, true);
    });

    it('the maintenance lane lock (catchup:maintenance) follows the same self-pid rule (2026-09-11)', async () => {
      const own = await hasTreeChurnLock(async () => [{ resource: 'catchup:maintenance', pid: process.pid }]);
      assert.equal(own, false);
      const foreign = await hasTreeChurnLock(async () => [
        { resource: 'catchup:maintenance', pid: process.pid + 1 },
      ]);
      assert.equal(foreign, true);
    });

    it('git-workflow / git-public-workflow / @build rows stand the job down regardless of pid (unchanged)', async () => {
      const rows = [
        { resource: 'skill-exclusive:git-workflow', pid: process.pid },
        { resource: 'skill-exclusive:git-public-workflow', pid: process.pid },
        { resource: BUILD_LOCK_RESOURCE, pid: process.pid },
      ];
      for (const row of rows) {
        const held = await hasTreeChurnLock(async () => [row]);
        assert.equal(held, true, `${row.resource} must still stand the job down even when pid === self`);
      }
    });

    it('a row with no pid at all is treated as foreign (defaults preserve pre-fix behavior)', async () => {
      const held = await hasTreeChurnLock(async () => [{ resource: 'catchup' }]);
      assert.equal(held, true);
    });

    it('the selfPid parameter is injectable, so a test never depends on the real process.pid', async () => {
      const held = await hasTreeChurnLock(async () => [{ resource: 'catchup', pid: 999999 }], 999999);
      assert.equal(held, false);
      const foreign = await hasTreeChurnLock(async () => [{ resource: 'catchup', pid: 1 }], 999999);
      assert.equal(foreign, true);
    });
  });

  describe('runOrphanEditWatch — ladder', () => {
    function row(paths: string[], firstSeenAt: number, extra: Partial<OrphanWatchStore['groups'][string]> = {}) {
      return {
        paths,
        firstSeenAt,
        lastAlertedAt: 0,
        snoozedUntil: 0,
        landedAt: 0,
        landedSha: '',
        alertRef: '',
        agent: null,
        ...extra,
      };
    }

    it('age gate boundary: 5h59m59s excluded, 6h00m01s included', async () => {
      const { calls, fn } = captureNotify();
      const young = snap({ 'young.ts': { xy: ' M', mtimeMs: NOW - ORPHAN_MIN_AGE_MS + 1000, size: 10 } });
      const youngRes = await runOrphanEditWatch(baseDeps(paDir, { snapshotFn: async () => young, notifyFn: fn }));
      assert.equal(youngRes.touched, 0);

      const old = snap({ 'old.ts': { xy: ' M', mtimeMs: NOW - ORPHAN_MIN_AGE_MS - 1000, size: 10 } });
      const oldRes = await runOrphanEditWatch(
        baseDeps(paDir, {
          snapshotFn: async () => old,
          notifyFn: fn,
        }),
      );
      // Included in a group (a fresh family, firstSeenAt = now); lane 2 is
      // retired, so nothing is dispatched and nothing is alerted yet.
      assert.equal(oldRes.touched, 0);
      assert.equal((oldRes.detail as { groups: number }).groups, 1);
      assert.equal(calls.length, 0);
    });

    it('reservation-overlapping paths are excluded silently; mtimeMs=0 excluded and counted', async () => {
      const scanSpyCalls: string[][] = [];
      const s = snap({
        'claimed.ts': { xy: ' M', mtimeMs: NOW - 8 * HOUR, size: 10 },
        'nostat.ts': { xy: ' M', mtimeMs: 0, size: -1 },
        'free.ts': { xy: ' M', mtimeMs: NOW - 8 * HOUR, size: 10 },
      });
      const res = await runOrphanEditWatch(
        baseDeps(paDir, {
          snapshotFn: async () => s,
          readActiveFn: async () => [{ paths: ['claimed.ts'], session: 'bot-session' }],
          scanTranscriptsFn: async (_r: string, paths: string[]) => {
            scanSpyCalls.push(paths);
            return { hitsByPath: new Map(), budgetExhausted: false, scannedFiles: 0 };
          },
        }),
      );
      assert.equal(res.touched, 0);
      assert.equal((res.detail as { groups: number }).groups, 1);
      assert.equal((res.detail as { statFailed: number }).statFailed, 1);
      assert.deepEqual(scanSpyCalls, [['free.ts']], 'scan sees only unreserved candidates');
    });

    it('transcript scan is never invoked when there are no candidates', async () => {
      let scanCalls = 0;
      const res = await runOrphanEditWatch(
        baseDeps(paDir, {
          snapshotFn: async () => snap({}),
          scanTranscriptsFn: async () => {
            scanCalls++;
            return { hitsByPath: new Map(), budgetExhausted: false, scannedFiles: 0 };
          },
        }),
      );
      assert.equal(res.touched, 0);
      assert.equal(scanCalls, 0);
    });

    it('a live-owned candidate is dropped and counted in detail.liveOwned', async () => {
      const { calls, fn } = captureNotify();
      const s = snap({
        'owned.ts': { xy: ' M', mtimeMs: NOW - 8 * HOUR, size: 10 },
        'free.ts': { xy: ' M', mtimeMs: NOW - 8 * HOUR, size: 10 },
      });
      const liveOwner: LiveOwner = {
        path: 'owned.ts',
        lastTouchMs: NOW - 60_000,
        evidence: 'observed',
        owner: { session: 'claude@demo-repo#1', provider: 'claude', source: 'hook', bus: 'claude@demo-repo#1' },
      };
      const res = await runOrphanEditWatch(
        baseDeps(paDir, {
          snapshotFn: async () => s,
          notifyFn: fn,
          readLiveOwnersFn: async () => new Map([['owned.ts', [liveOwner]]]),
        }),
      );
      assert.equal((res.detail as { liveOwned: number }).liveOwned, 1);
      assert.equal((res.detail as { groups: number }).groups, 1, 'only free.ts forms a group');
      assert.equal(res.touched, 0, 'the still-orphaned free.ts is not yet alertable');
      assert.equal(calls.length, 0);
    });

    it('a throwing readLiveOwnersFn drops every candidate this run and sets liveOwnersError', async () => {
      const s = snap({ 'old.ts': { xy: ' M', mtimeMs: NOW - 8 * HOUR, size: 10 } });
      const res = await runOrphanEditWatch(
        baseDeps(paDir, {
          snapshotFn: async () => s,
          readLiveOwnersFn: async () => {
            throw new Error('boom');
          },
        }),
      );
      assert.equal(res.touched, 0, 'every candidate dropped this run — fail-safe');
      assert.equal((res.detail as { liveOwned: number }).liveOwned, 1);
      assert.equal((res.detail as { liveOwnersError?: boolean }).liveOwnersError, true);
      assert.equal((res.detail as { groups: number }).groups, 0);
    });

    it('readLiveOwnersFn is not called on a clean tree', async () => {
      let calls = 0;
      const res = await runOrphanEditWatch(
        baseDeps(paDir, {
          snapshotFn: async () => snap({}),
          readLiveOwnersFn: async () => {
            calls++;
            return new Map();
          },
        }),
      );
      assert.equal(res.touched, 0);
      assert.equal(calls, 0);
    });

    it('lane 1: all paths owned by an ALIVE owner defer silently (no alert)', async () => {
      const { calls, fn } = captureNotify();
      const s = snap({ 'old.ts': { xy: ' M', mtimeMs: NOW - 8 * HOUR, size: 10 } });
      const res = await runOrphanEditWatch(
        baseDeps(paDir, {
          snapshotFn: async () => s,
          notifyFn: fn,
          scanTranscriptsFn: async () => ({
            hitsByPath: new Map([['old.ts', [{ file: 't.jsonl', fileMtimeMs: NOW - 60_000, newestMatchTs: NOW - 60_000 }]]]),
            budgetExhausted: false,
            scannedFiles: 1,
          }),
        }),
      );
      assert.equal(res.touched, 0);
      assert.equal((res.detail as { deferredAlive: number }).deferredAlive, 1);
      assert.equal(calls.length, 0);
    });

    it('lane 2 is retired: a dead-owner group younger than 48 h claims nothing and files nothing', async () => {
      const { calls, fn } = captureNotify();
      const s = snap({ 'old.ts': { xy: ' M', mtimeMs: NOW - 8 * HOUR, size: 10 } });
      const gid = orphanGid(['old.ts']);
      const seed: OrphanWatchStore = { version: 2, groups: { [gid]: row(['old.ts'], NOW - HOUR) } };
      let writes = 0;
      const deps = () =>
        baseDeps(paDir, {
          snapshotFn: async () => s,
          notifyFn: fn,
          readStoreFn: async () => seed,
          writeStoreFn: async () => {
            writes++;
          },
        });

      const res = await runOrphanEditWatch(deps());
      assert.equal(res.touched, 0);
      assert.equal((res.detail as { groups: number }).groups, 1);
      assert.equal((res.detail as { alerted: number }).alerted, 0);
      assert.equal('dispatched' in (res.detail as object), false, 'the dispatch counter is gone');
      assert.equal(seed.groups[gid].agent, null, 'no dispatch record is written');
      assert.equal(calls.length, 0, 'no alert before the lane-3 age');
      assert.equal(writes, 0, 'nothing to persist');

      // Re-run: still a no-op.
      const res2 = await runOrphanEditWatch(deps());
      assert.equal(res2.touched, 0);
      assert.equal(calls.length, 0);
    });

    it('lane 3: ALERT_AFTER_MS boundary fires the operator alert with dedupKey', async () => {
      const { calls, fn } = captureNotify();
      const s = snap({ 'old.ts': { xy: ' M', mtimeMs: NOW - 8 * HOUR, size: 10 } });
      const gid = orphanGid(['old.ts']);
      const seed: OrphanWatchStore = { version: 2, groups: { [gid]: row(['old.ts'], NOW - ALERT_AFTER_MS) } };
      const res = await runOrphanEditWatch(
        baseDeps(paDir, {
          snapshotFn: async () => s,
          notifyFn: fn,
          readStoreFn: async () => seed,
        }),
      );
      assert.equal((res.detail as { alerted: number }).alerted, 1);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].subject, 'Orphaned working-tree edits unresolved: 1 path(s)');
      assert.equal(calls[0].opts?.dedupKey, `orphan-edit:${gid}`);
      assert.equal(calls[0].opts?.severity, 'warn');
      // telegram-residue sweep (2026-11-17) re-anchor: lane 3 attaches no
      // button envelope (it died with the telegram transport; the retired
      // keyboard substrate was deleted 2026-11-18, wave kbtn).
      assert.equal(calls[0].opts?.replyMarkup, undefined);
      const after = await readOrphanStore();
      assert.equal(after.groups[gid].lastAlertedAt, NOW);
      assert.equal(after.groups[gid].alertRef, calls[0].body.match(/_Ref: (s-[0-9a-f]{12})_/)![1]);

      // 1s before the boundary (a row written before lane 2 retired may still
      // carry an agent record) → defer, no alert.
      const { calls: calls2, fn: fn2 } = captureNotify();
      const seed2: OrphanWatchStore = {
        version: 2,
        groups: { [gid]: row(['old.ts'], NOW - ALERT_AFTER_MS + 1000, { agent: { dispatchedAt: NOW - HOUR, topicKey: '5_6', taskIds: ['tt-x'] } }) },
      };
      const res2 = await runOrphanEditWatch(
        baseDeps(paDir, {
          snapshotFn: async () => s,
          notifyFn: fn2,
          readStoreFn: async () => seed2,
        }),
      );
      assert.equal(res2.touched, 0);
      assert.equal(calls2.length, 0);
    });

    it('an unattributed group dispatches nothing and ages to the lane-3 alert', async () => {
      const s = snap({ 'old.ts': { xy: ' M', mtimeMs: NOW - 8 * HOUR, size: 10 } });
      const { calls, fn } = captureNotify();
      const res = await runOrphanEditWatch(baseDeps(paDir, { snapshotFn: async () => s, notifyFn: fn }));
      assert.equal(res.touched, 0);
      assert.equal(calls.length, 0);

      // After ALERT_AFTER_MS the same gid alerts, with the no-owner body line.
      const gid = orphanGid(['old.ts']);
      const seed: OrphanWatchStore = { version: 2, groups: { [gid]: row(['old.ts'], NOW - ALERT_AFTER_MS) } };
      const { calls: calls2, fn: fn2 } = captureNotify();
      await runOrphanEditWatch(
        baseDeps(paDir, {
          snapshotFn: async () => s,
          notifyFn: fn2,
          readStoreFn: async () => seed,
        }),
      );
      assert.equal(calls2.length, 1);
      assert.ok(calls2[0].body.includes('The paths are still dirty after 48h and no live session owns them.'));
    });

    it('lock stand-down: any tree-churn holder skips the whole pass without notifying', async () => {
      const { calls, fn } = captureNotify();
      const res = await runOrphanEditWatch(
        baseDeps(paDir, {
          snapshotFn: async () => snap({ 'old.ts': { xy: ' M', mtimeMs: NOW - 8 * HOUR, size: 10 } }),
          getActiveLocksFn: async () => [{ resource: 'skill-exclusive:git-workflow' }],
          notifyFn: fn,
        }),
      );
      assert.equal(res.touched, 0);
      assert.equal((res.detail as { skipped: { lockHeld: number } }).skipped.lockHeld, 1);
      assert.equal(calls.length, 0);
    });

    it('GROUP_CAP processes at most 10 gids per run; overflow counted, not thrown', async () => {
      const { calls, fn } = captureNotify();
      const paths = Array.from({ length: GROUP_CAP + 1 }, (_, i) => `p${i}.ts`);
      const entries: Record<string, { xy: string; mtimeMs: number; size: number }> = {};
      const seed: OrphanWatchStore = { version: 2, groups: {} };
      for (const p of paths) {
        entries[p] = { xy: ' M', mtimeMs: NOW - 8 * HOUR, size: 10 };
        seed.groups[orphanGid([p])] = row([p], NOW - ALERT_AFTER_MS); // lane 3
      }
      const res = await runOrphanEditWatch(
        baseDeps(paDir, {
          snapshotFn: async () => snap(entries),
          notifyFn: fn,
          readStoreFn: async () => seed,
        }),
      );
      assert.equal(res.touched, GROUP_CAP);
      assert.equal((res.detail as { overflow: number }).overflow, 1);
      assert.equal(calls.length, GROUP_CAP);
    });

    it('snooze suppresses re-alerts until expired; store row keeps firstSeenAt and gains lastAlertedAt/alertRef', async () => {
      const { calls, fn } = captureNotify();
      const gid = orphanGid(['old.ts']);
      const s = snap({ 'old.ts': { xy: ' M', mtimeMs: NOW - 8 * HOUR, size: 10 } });
      const seed: OrphanWatchStore = {
        version: 2,
        groups: {
          [gid]: row(['old.ts'], NOW - 3 * 24 * HOUR, { snoozedUntil: NOW + HOUR, lastAlertedAt: NOW - 3 * 24 * HOUR, alertRef: 's-old00000000' }),
        },
      };
      const snoozedRes = await runOrphanEditWatch(
        baseDeps(paDir, { snapshotFn: async () => s, notifyFn: fn, readStoreFn: async () => seed }),
      );
      assert.equal(snoozedRes.touched, 0);
      assert.equal(calls.length, 0);

      const expired = structuredClone(seed);
      expired.groups[gid].snoozedUntil = NOW - HOUR;
      const res = await runOrphanEditWatch(
        baseDeps(paDir, { snapshotFn: async () => s, notifyFn: fn, readStoreFn: async () => expired }),
      );
      assert.equal(res.touched, 1);
      const after = await readOrphanStore();
      assert.equal(after.groups[gid].firstSeenAt, NOW - 3 * 24 * HOUR);
      assert.equal(after.groups[gid].lastAlertedAt, NOW);
      assert.equal(after.groups[gid].alertRef, calls[0].body.match(/_Ref: (s-[0-9a-f]{12})_/)![1]);
    });

    it('prune drops rows whose paths all went clean, or whose snooze expired +7d', async () => {
      const { calls, fn } = captureNotify();
      const gidClean = orphanGid(['clean.ts']);
      const gidPruneAge = orphanGid(['still-dirty.ts']);
      const seed: OrphanWatchStore = {
        version: 2,
        groups: {
          [gidClean]: row(['clean.ts'], NOW - 2 * 24 * HOUR),
          [gidPruneAge]: row(['still-dirty.ts'], NOW - 2 * 24 * HOUR, { snoozedUntil: NOW - STORE_PRUNE_MS - 1000 }),
        },
      };
      const s = snap({ 'still-dirty.ts': { xy: ' M', mtimeMs: NOW - 8 * HOUR, size: 10 } });
      const res = await runOrphanEditWatch(
        baseDeps(paDir, { snapshotFn: async () => s, notifyFn: fn, readStoreFn: async () => seed }),
      );
      // v2's pinned detail shape carries no `pruned` key — pruning is
      // asserted through the store state below.
      assert.equal(res.touched, 0);
      const after = await readOrphanStore();
      // Prune runs BEFORE the ladder (§1.2 bookkeeping; the §1.9 last-place
      // order crashes against its own upsert — reported): the clean-path row
      // is gone for good; the still-dirty path's row was pruned and then
      // RE-CREATED as a fresh family (same path set ⇒ same gid) whose
      // firstSeenAt restarts — a snooze long expired re-surfaces rather than
      // staying silent, on later cycles.
      assert.equal(calls.length, 0, 'the re-created fresh family defers this run');
      assert.equal(after.groups[gidClean], undefined);
      assert.ok(after.groups[gidPruneAge]);
      assert.equal(after.groups[gidPruneAge].firstSeenAt, NOW);
      assert.equal(after.groups[gidPruneAge].snoozedUntil, 0);
    });

    it('budget exhaustion is counted in detail.skipped.budget', async () => {
      const s = snap({ 'old.ts': { xy: ' M', mtimeMs: NOW - 8 * HOUR, size: 10 } });
      const res = await runOrphanEditWatch(
        baseDeps(paDir, {
          snapshotFn: async () => s,
          scanTranscriptsFn: async () => ({ hitsByPath: new Map(), budgetExhausted: true, scannedFiles: 0 }),
        }),
      );
      assert.equal((res.detail as { skipped: { budget: number } }).skipped.budget, 1);
    });
  });

  describe('landOrphanGroup — disposition (real temp git repos)', () => {
    let repo: string;

    beforeEach(async () => {
      repo = await mkdtemp(join(tmpdir(), 'orphan-watch-repo-'));
      git(repo, ['init', '-q', '-b', 'main']);
      git(repo, ['config', 'user.email', 'test@example.com']);
      git(repo, ['config', 'user.name', 'test']);
      await writeFile(join(repo, 'a.ts'), 'base\n', 'utf8');
      await mkdir(join(repo, 'sub'), { recursive: true });
      await writeFile(join(repo, 'sub', 'b.ts'), 'base\n', 'utf8');
      git(repo, ['add', '-A']);
      git(repo, ['commit', '-q', '-m', 'base']);
    });

    afterEach(async () => {
      await rm(repo, { recursive: true, force: true });
    });

    function storeWith(paths: string[]): { store: OrphanWatchStore; gid: string } {
      const gid = orphanGid(paths);
      return {
        gid,
        store: {
          version: 2,
          groups: {
            [gid]: {
              paths,
              firstSeenAt: NOW - 2 * 24 * HOUR,
              lastAlertedAt: 0,
              snoozedUntil: 0,
              landedAt: 0,
              landedSha: '',
              alertRef: '',
              agent: null,
            },
          },
        },
      };
    }

    it('keep writes snoozedUntil and sends NO notify', async () => {
      const { calls, fn } = captureNotify();
      const { gid, store } = storeWith(['a.ts']);
      await landOrphanGroup('keep', gid, {
        now: NOW,
        repoRootFn: async () => repo,
        readStoreFn: async () => store,
        writeStoreFn: async () => {},
        notifyFn: fn,
      });
      assert.equal(store.groups[gid].snoozedUntil, NOW + SNOOZE_MS);
      assert.equal(calls.length, 0);
    });

    it('land refusals: unknown-gid, reserved (incl. a leftover claim by the retired agent session), lock-held, all-clean', async () => {
      const { store, gid } = storeWith(['a.ts']);
      const base = {
        now: NOW,
        repoRootFn: async () => repo,
        readStoreFn: async () => store,
        writeStoreFn: async () => {},
        readActiveFn: async () => [] as Array<{ paths: string[]; session: string }>,
        getActiveLocksFn: async () => [] as Array<{ resource: string }>,
        notifyFn: async () => ({}),
      };
      await assert.rejects(landOrphanGroup('land', '000000000000', base), /unknown-gid/);
      const covering: Array<{ paths: string[]; session: string }> = [
        { paths: ['a.ts'], session: 'orphan-edit-watch' },
      ];
      await assert.rejects(
        landOrphanGroup('land', gid, { ...base, readActiveFn: async () => covering }),
        /reserved:orphan-edit-watch/,
      );
      const other: Array<{ paths: string[]; session: string }> = [{ paths: ['a.ts'], session: 'bot-session' }];
      await assert.rejects(
        landOrphanGroup('land', gid, { ...base, readActiveFn: async () => other }),
        /reserved:bot-session/,
      );
      await assert.rejects(
        landOrphanGroup('land', gid, {
          ...base,
          getActiveLocksFn: async () => [{ resource: 'skill-exclusive:git-workflow' }],
        }),
        /lock-held/,
      );
      const { gid: cleanGid, store: cleanStore } = storeWith(['nothing-dirty.ts']);
      await assert.rejects(
        landOrphanGroup('land', cleanGid, { ...base, readStoreFn: async () => cleanStore }),
        /clean/,
      );
    });

    it('land happy path: exact commit message, untracked added first, sha + store row, outcome notify', async () => {
      const { calls, fn } = captureNotify();
      await writeFile(join(repo, 'a.ts'), 'changed\n', 'utf8');
      await writeFile(join(repo, 'new.txt'), 'hello\n', 'utf8');
      const { gid, store } = storeWith(['a.ts', 'new.txt']);
      const res = await landOrphanGroup('land', gid, {
        now: NOW,
        repoRootFn: async () => repo,
        readStoreFn: async () => store,
        writeStoreFn: async () => {},
        readActiveFn: async () => [],
        getActiveLocksFn: async () => [],
        notifyFn: fn,
      });

      const message = git(repo, ['log', '-1', '--format=%B']).replace(/\s+$/, '\n');
      assert.equal(
        message,
        `chore: land orphaned working-tree edits (${gid})\n` +
          `\na.ts\nnew.txt\n\n` +
          `These edits sat uncommitted with no active reservation and no live owner\n` +
          `(stable >=6h); landed verbatim from the orphan-edit alert for preservation.\n` +
          `\nCo-Authored-By: Claude Code <noreply@anthropic.com>\n`,
      );
      assert.equal(git(repo, ['status', '--porcelain']).trim(), '');
      assert.equal(res.sha, git(repo, ['rev-parse', '--short', 'HEAD']).trim());
      assert.equal(res.skipped.length, 0);
      assert.equal(store.groups[gid].landedAt, NOW);
      assert.equal(store.groups[gid].landedSha, res.sha);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].subject, `Orphaned edits landed: ${gid}`);
      assert.equal(calls[0].opts?.dedupKey, `orphan-edit-outcome:${gid}`);
      assert.equal(calls[0].opts?.escalate, false);
      assert.ok(calls[0].body.includes(res.sha!));
    });

    it('diff: truncated body names the full-patch option, dedupKey + escalate:false', async () => {
      const { calls, fn } = captureNotify();
      await writeFile(join(repo, 'a.ts'), 'x\n'.repeat(2000), 'utf8');
      const { gid, store } = storeWith(['a.ts']);
      await landOrphanGroup('diff', gid, {
        now: NOW,
        repoRootFn: async () => repo,
        readStoreFn: async () => store,
        writeStoreFn: async () => {},
        notifyFn: fn,
      });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].subject, `Orphaned edits diff: ${gid}`);
      assert.equal(calls[0].opts?.dedupKey, `orphan-edit-diff:${gid}`);
      assert.equal(calls[0].opts?.escalate, false);
      assert.ok(calls[0].body.length > DIFF_MAX_CHARS);
      assert.ok(calls[0].body.length < DIFF_MAX_CHARS + 400);
      assert.ok(calls[0].body.includes('truncated at 3200 chars'));
    });

    it('diff notes untracked paths as new file with bytes (git diff HEAD skips them)', async () => {
      const { calls, fn } = captureNotify();
      await writeFile(join(repo, 'new.txt'), 'hello\n', 'utf8');
      const { gid, store } = storeWith(['new.txt']);
      await landOrphanGroup('diff', gid, {
        now: NOW,
        repoRootFn: async () => repo,
        readStoreFn: async () => store,
        writeStoreFn: async () => {},
        notifyFn: fn,
      });
      assert.equal(calls.length, 1);
      assert.ok(calls[0].body.includes('new.txt — new file, 6 bytes'));
    });
  });
});
