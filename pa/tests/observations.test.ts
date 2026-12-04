import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, stat } from 'fs/promises';
import { join } from 'path';
import { createTempPaHome, cleanup } from './helpers.js';

const REPO_ROOT = 'C:/fake/repo';

describe('observations', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await createTempPaHome();
  });

  afterEach(async () => {
    await cleanup(dir);
  });

  describe('store', () => {
    it('appendObservation writes one \\n-terminated line with the pinned key order and repo slug', async () => {
      const { appendObservation, observationFilePath } = await import('../src/lib/observations.js');
      await appendObservation('claude+demo-repo+123', {
        source: 'hook',
        provider: 'claude',
        session: 'claude@demo-repo#123',
        bus: 'claude@demo-repo#123',
        pid: 999,
        paths: ['pa/src/lib/observations.ts'],
        repo: 'demo-repo',
      });
      const file = observationFilePath('claude+demo-repo+123');
      const raw = await readFile(file, 'utf8');
      assert.ok(raw.endsWith('\n'));
      const lines = raw.split('\n').filter((l) => l.trim());
      assert.equal(lines.length, 1);
      const obj = JSON.parse(lines[0]);
      assert.deepEqual(Object.keys(obj), ['ts', 'kind', 'source', 'provider', 'session', 'repo', 'bus', 'pid', 'paths']);
      assert.equal(obj.repo, 'demo-repo');
      assert.equal(obj.kind, 'observed');
    });

    it('appendObservation chunks a >4 KB path list into lines each <= 4096 bytes, losing no path', async () => {
      const { appendObservation, observationFilePath, OBSERVATION_MAX_LINE_BYTES } = await import('../src/lib/observations.js');
      const longPaths = Array.from({ length: 30 }, (_, i) => `very/long/prefix-${i}/${'x'.repeat(280)}.ts`);
      const written = await appendObservation('w1', { source: 'hook', provider: 'claude', session: 's1', paths: longPaths });
      assert.ok(written > 1);
      const raw = await readFile(observationFilePath('w1'), 'utf8');
      const lines = raw.split('\n').filter((l) => l.trim());
      for (const line of lines) {
        assert.ok(Buffer.byteLength(line + '\n', 'utf8') <= OBSERVATION_MAX_LINE_BYTES);
      }
      assert.deepEqual(
        lines.flatMap((l) => JSON.parse(l).paths).sort(),
        [...longPaths].sort(),
      );
    });

    it('readObservationFile skips malformed lines and keeps valid ones', async () => {
      const { observationFilePath, readObservationFile } = await import('../src/lib/observations.js');
      const file = observationFilePath('w2');
      await mkdir(join(dir, 'observations'), { recursive: true });
      const good = JSON.stringify({ ts: new Date().toISOString(), kind: 'observed', source: 'hook', provider: 'claude', session: 's2', paths: ['a.ts'] });
      await writeFile(file, `${good}\n{not json\nmissing fields\n${JSON.stringify({ kind: 'observed' })}\n`, 'utf8');
      const records = await readObservationFile(file);
      assert.equal(records.length, 1);
      assert.deepEqual(records[0].paths, ['a.ts']);
    });

    it('readObserved keeps lines inside the window and drops a 3 h-old line', async () => {
      const { appendObservation, readObserved } = await import('../src/lib/observations.js');
      const now = Date.now();
      await appendObservation('w3', {
        source: 'hook', provider: 'claude', session: 's3',
        ts: new Date(now - 3 * 60 * 60 * 1000).toISOString(),
        paths: ['old.ts'],
      });
      await appendObservation('w3', {
        source: 'hook', provider: 'claude', session: 's3',
        ts: new Date(now - 5 * 60 * 1000).toISOString(),
        paths: ['fresh.ts'],
      });
      // Force the file's own mtime to be recent so it isn't skipped by the
      // file-level stat filter (both lines share one file). No explicit
      // `repoRoot` — matches appendObservation's own real-repo default.
      const edits = await readObserved(now);
      const paths = edits.map((e) => e.path);
      assert.ok(paths.includes('fresh.ts'), 'KNOWN-BAD witness: a 5-minute-old line must survive');
      assert.ok(!paths.includes('old.ts'), 'KNOWN-BAD witness: a 3-hour-old line must be dropped');
    });

    it('readObserved collapses per (path, owner) to the newest ts', async () => {
      const { appendObservation, readObserved } = await import('../src/lib/observations.js');
      const now = Date.now();
      await appendObservation('w4', {
        source: 'hook', provider: 'claude', session: 's4',
        ts: new Date(now - 10 * 60 * 1000).toISOString(),
        paths: ['dup.ts'],
      });
      await appendObservation('w4', {
        source: 'hook', provider: 'claude', session: 's4',
        ts: new Date(now - 1 * 60 * 1000).toISOString(),
        paths: ['dup.ts'],
      });
      const edits = await readObserved(now);
      const matching = edits.filter((e) => e.path === 'dup.ts');
      assert.equal(matching.length, 1);
      assert.ok(now - matching[0].ts < 2 * 60 * 1000);
    });

    it('readObserved drops lines whose repo differs and keeps lines without repo', async () => {
      const { observationFilePath, readObserved } = await import('../src/lib/observations.js');
      await mkdir(join(dir, 'observations'), { recursive: true });
      const now = Date.now();
      const withRepo = JSON.stringify({ ts: new Date(now - 60_000).toISOString(), kind: 'observed', source: 'hook', provider: 'claude', session: 's5', repo: 'other-repo', paths: ['other.ts'] });
      const noRepo = JSON.stringify({ ts: new Date(now - 60_000).toISOString(), kind: 'observed', source: 'hook', provider: 'claude', session: 's5b', paths: ['no-repo.ts'] });
      await writeFile(observationFilePath('w5'), `${withRepo}\n${noRepo}\n`, 'utf8');
      const edits = await readObserved(now, { repoRoot: REPO_ROOT });
      const paths = edits.map((e) => e.path);
      assert.ok(!paths.includes('other.ts'));
      assert.ok(paths.includes('no-repo.ts'));
    });

    it('readObserved reads a .prune-<ms> sibling', async () => {
      const { observationFilePath, readObserved } = await import('../src/lib/observations.js');
      await mkdir(join(dir, 'observations'), { recursive: true });
      const now = Date.now();
      const rec = JSON.stringify({ ts: new Date(now - 60_000).toISOString(), kind: 'observed', source: 'hook', provider: 'claude', session: 's6', paths: ['mid-prune.ts'] });
      await writeFile(`${observationFilePath('w6')}.prune-${now}`, `${rec}\n`, 'utf8');
      const edits = await readObserved(now, { repoRoot: REPO_ROOT });
      assert.ok(edits.some((e) => e.path === 'mid-prune.ts'));
    });
  });

  describe('ownerIsLive', () => {
    it('settled dispatch (file absent) is not live; live host pid with fresh file is live; 7 h-stale file is not live', async () => {
      const { ownerIsLive, appendObservation } = await import('../src/lib/observations.js');
      const now = Date.now();
      assert.equal(await ownerIsLive({ session: 'dispatch:x', provider: 'claude', source: 'window', dispatchId: 'abc123', pid: 99999999 }, now), false);

      await appendObservation('dispatch-live1', { source: 'window', provider: 'claude', session: 'dispatch:x', dispatchId: 'live1', pid: process.pid, paths: ['@dispatch:x'] });
      assert.equal(await ownerIsLive({ session: 'dispatch:x', provider: 'claude', source: 'window', dispatchId: 'live1', pid: process.pid }, now), true);

      const staleStat = async () => ({ mtimeMs: now - 7 * 60 * 60 * 1000 });
      assert.equal(
        await ownerIsLive({ session: 'dispatch:x', provider: 'claude', source: 'window', dispatchId: 'live1', pid: process.pid }, now, { statFn: staleStat }),
        false,
      );
    });

    it('dead pid + stale cursor is not live; fresh cursor rescues a dead pid; registry pid rescues a pid-less bus owner', async () => {
      const { ownerIsLive } = await import('../src/lib/observations.js');
      const now = Date.now();
      const deadPid = 99999998;
      assert.equal(
        await ownerIsLive(
          { session: 's', provider: 'claude', source: 'hook', bus: 'claude@repo#1', pid: deadPid },
          now,
          { isProcessAliveFn: () => false, readBusCursorFn: async () => null, readBusRegistryFn: async () => ({}) },
        ),
        false,
      );
      assert.equal(
        await ownerIsLive(
          { session: 's', provider: 'claude', source: 'hook', bus: 'claude@repo#1', pid: deadPid },
          now,
          { isProcessAliveFn: () => false, readBusCursorFn: async () => ({ last_event_at: new Date(now - 60_000).toISOString() }), readBusRegistryFn: async () => ({}) },
        ),
        true,
      );
      assert.equal(
        await ownerIsLive(
          { session: 's', provider: 'claude', source: 'hook', bus: 'claude@repo#2' },
          now,
          { isProcessAliveFn: (pid: number) => pid === 555, readBusCursorFn: async () => null, readBusRegistryFn: async () => ({ 'claude@repo#2': { pid: 555 } }) },
        ),
        true,
      );
    });

    it('codex activity within 15 min is live, 16 min is not', async () => {
      const { ownerIsLive } = await import('../src/lib/observations.js');
      const now = Date.now();
      assert.equal(
        await ownerIsLive({ session: 'codex:x', provider: 'codex', source: 'codex-rollout', activityMs: now - 15 * 60 * 1000 }, now, {
          readBusCursorFn: async () => null, readBusRegistryFn: async () => ({}),
        }),
        true,
      );
      assert.equal(
        await ownerIsLive({ session: 'codex:x', provider: 'codex', source: 'codex-rollout', activityMs: now - 16 * 60 * 1000 }, now, {
          readBusCursorFn: async () => null, readBusRegistryFn: async () => ({}),
        }),
        false,
      );
    });

    it('owner with no evidence fields is live (ambiguity); a throwing dep reads live', async () => {
      const { ownerIsLive } = await import('../src/lib/observations.js');
      assert.equal(await ownerIsLive({ session: 's', provider: 'claude', source: 'hook' }), true);
      assert.equal(
        await ownerIsLive({ session: 's', provider: 'claude', source: 'hook', pid: 1 }, Date.now(), {
          isProcessAliveFn: () => {
            throw new Error('boom');
          },
        }),
        true,
      );
    });
  });

  describe('readLiveOwners', () => {
    it('returns live owners keyed by evidence path and excludes identity rows', async () => {
      const { appendObservation, readLiveOwners } = await import('../src/lib/observations.js');
      const now = Date.now();
      await appendObservation('hookw', { source: 'hook', provider: 'claude', session: 's7', pid: process.pid, ts: new Date(now - 60_000).toISOString(), paths: ['live-path.ts'] });
      await appendObservation('dispatch-idw', { source: 'window', provider: 'claude', session: 'dispatch:x', dispatchId: 'idw', pid: process.pid, ts: new Date(now - 60_000).toISOString(), paths: ['@dispatch:x'] });
      const map = await readLiveOwners(null, 2 * 60 * 60 * 1000, { now });
      assert.ok(map.has('live-path.ts'));
      assert.ok(!map.has('@dispatch:x'));
    });

    it('keys by the query path as passed, matches a dir query with a trailing slash', async () => {
      const { appendObservation, readLiveOwners } = await import('../src/lib/observations.js');
      const now = Date.now();
      await appendObservation('hookw2', { source: 'hook', provider: 'claude', session: 's8', pid: process.pid, ts: new Date(now - 60_000).toISOString(), paths: ['proj/nested/file.ts'] });
      const map = await readLiveOwners(['proj/nested/'], 2 * 60 * 60 * 1000, { now });
      assert.ok(map.has('proj/nested/'), 'the ORIGINAL query path (with its trailing slash) is the key');
      assert.ok((map.get('proj/nested/') ?? []).some((o) => o.path === 'proj/nested/file.ts'));
    });

    it('does not read the ledger when windowMs <= 2h', async () => {
      const { readLiveOwners } = await import('../src/lib/observations.js');
      let called = false;
      await readLiveOwners(null, 2 * 60 * 60 * 1000, {
        now: Date.now(),
        repoRoot: REPO_ROOT,
        deps: { readLedgerFn: async () => { called = true; return []; } },
      });
      assert.equal(called, false);
    });

    it('unions a live-owner attribution record and drops a dead-owner one (24h)', async () => {
      const { readLiveOwners } = await import('../src/lib/observations.js');
      const now = Date.now();
      const map = await readLiveOwners(null, 24 * 60 * 60 * 1000, {
        now,
        repoRoot: REPO_ROOT,
        deps: {
          readLedgerFn: async () => [
            { ts: new Date(now - 60_000).toISOString(), paths: ['live-attrib.ts'], owner_session: 's-live', owner_topic: null, source: 'window-fold', released_at: null, kind: 'attribution', owner_pid: 424242 },
            { ts: new Date(now - 60_000).toISOString(), paths: ['dead-attrib.ts'], owner_session: 's-dead', owner_topic: null, source: 'window-fold', released_at: null, kind: 'attribution', owner_pid: 424243 },
          ],
          isProcessAliveFn: (pid: number) => pid === 424242,
        },
      });
      assert.ok(map.has('live-attrib.ts'));
      assert.ok(!map.has('dead-attrib.ts'));
    });

    it('includes codex evidence only when includeCodex', async () => {
      const { readLiveOwners } = await import('../src/lib/observations.js');
      const now = Date.now();
      let called = false;
      const scanCodexFn = async () => {
        called = true;
        return { edits: [{ path: 'codex.ts', ts: now, sessionId: 'sx', rolloutFile: 'f', rolloutMtimeMs: now }], budgetExhausted: false, scannedFiles: 1 };
      };
      const withoutCodex = await readLiveOwners(null, 2 * 60 * 60 * 1000, { now, repoRoot: REPO_ROOT, deps: { scanCodexFn: scanCodexFn as any } });
      assert.equal(called, false);
      assert.ok(!withoutCodex.has('codex.ts'));

      const withCodex = await readLiveOwners(null, 2 * 60 * 60 * 1000, { now, repoRoot: REPO_ROOT, includeCodex: true, deps: { scanCodexFn: scanCodexFn as any } });
      assert.equal(called, true);
      assert.ok(withCodex.has('codex.ts'));
    });

    it('throws "readLiveOwners: ledger failed" when the ledger reader throws', async () => {
      const { readLiveOwners } = await import('../src/lib/observations.js');
      await assert.rejects(
        readLiveOwners(null, 24 * 60 * 60 * 1000, {
          now: Date.now(),
          repoRoot: REPO_ROOT,
          deps: { readLedgerFn: async () => { throw new Error('disk gone'); } },
        }),
        /readLiveOwners: ledger failed: disk gone/,
      );
    });
  });

  describe('formatOwnerAwarenessLine', () => {
    it('renders the exact bus and no-bus strings', async () => {
      const { formatOwnerAwarenessLine } = await import('../src/lib/observations.js');
      const withBus = formatOwnerAwarenessLine({
        owner: { session: 'claude@repo#1', provider: 'claude', source: 'hook', bus: 'claude@repo#1' },
        paths: ['a.ts', 'b.ts', 'c.ts', 'd.ts'],
        lastTouchMs: Date.now(),
      });
      assert.equal(
        withBus,
        '"claude@repo#1" is also working on these right now — coordinate via the bus (`pa bus send claude@repo#1`): a.ts, b.ts, c.ts (+1 more)',
      );
      const noBus = formatOwnerAwarenessLine({
        owner: { session: 'dispatch:topic-1_2', provider: 'claude', source: 'window' },
        paths: ['a.ts'],
        lastTouchMs: Date.now(),
      });
      assert.equal(
        noBus,
        '"dispatch:topic-1_2" (a dispatched worker) is also working on these right now — it settles on its own; check `pa claims` before overlapping edits: a.ts',
      );
    });
  });

  describe('readLiveDispatches', () => {
    it('lists a live dispatch identity and omits a settled one', async () => {
      const { appendObservation, readLiveDispatches, observationFilePath } = await import('../src/lib/observations.js');
      const now = Date.now();
      await appendObservation('dispatch-alive', { source: 'window', provider: 'agy', session: 'dispatch:skill-x', dispatchId: 'alive', pid: process.pid, ts: new Date(now - 60_000).toISOString(), paths: ['@dispatch:skill-x'] });
      await appendObservation('dispatch-gone', { source: 'window', provider: 'agy', session: 'dispatch:skill-y', dispatchId: 'gone', pid: 99999997, ts: new Date(now - 60_000).toISOString(), paths: ['@dispatch:skill-y'] });
      // The "gone" dispatch's own file must exist for the identity to be
      // observed at all, but ownerIsLive checks the dispatch FILE, not this
      // one — mark it stale by rewriting its mtime far in the past.
      const { utimes } = await import('fs/promises');
      await utimes(observationFilePath('dispatch-gone'), new Date(now - 7 * 60 * 60 * 1000), new Date(now - 7 * 60 * 60 * 1000));
      const dispatches = await readLiveDispatches(now);
      const resources = dispatches.map((d) => d.resource);
      assert.ok(resources.includes('skill-x'));
      assert.ok(!resources.includes('skill-y'));
    });
  });

  describe('foldObservationLines', () => {
    it('writes one attribution record per owner with every owner field', async () => {
      const { foldObservationLines } = await import('../src/lib/observations.js');
      const { readOrphanLedger } = await import('../src/lib/orphan-ledger.js');
      const now = new Date().toISOString();
      const n = await foldObservationLines(
        [
          { ts: now, kind: 'observed', source: 'hook', provider: 'claude', session: 'claude@repo#1', bus: 'claude@repo#1', pid: 1234, paths: ['a.ts'] },
          { ts: now, kind: 'observed', source: 'hook', provider: 'claude', session: 'claude@repo#1', bus: 'claude@repo#1', pid: 1234, paths: ['b.ts'] },
        ],
        { source: 'observation-fold' },
      );
      assert.equal(n, 1);
      const records = await readOrphanLedger({ kinds: ['attribution'] });
      assert.equal(records.length, 1);
      assert.deepEqual(records[0].paths.sort(), ['a.ts', 'b.ts']);
      assert.equal(records[0].owner_session, 'claude@repo#1');
      assert.equal(records[0].owner_bus, 'claude@repo#1');
      assert.equal(records[0].owner_pid, 1234);
      assert.equal(records[0].owner_provider, 'claude');
      assert.equal(records[0].kind, 'attribution');
    });
  });

  describe('pruneObservations', () => {
    it('folds a 3 h-old hook line into an attribution record and keeps the young line', async () => {
      const { appendObservation, pruneObservations, observationFilePath } = await import('../src/lib/observations.js');
      const { readOrphanLedger } = await import('../src/lib/orphan-ledger.js');
      const now = Date.now();
      await appendObservation('hookprune', { source: 'hook', provider: 'claude', session: 'claude@repo#9', ts: new Date(now - 3 * 60 * 60 * 1000).toISOString(), paths: ['old.ts'] });
      await appendObservation('hookprune', { source: 'hook', provider: 'claude', session: 'claude@repo#9', ts: new Date(now - 5 * 60 * 1000).toISOString(), paths: ['young.ts'] });
      const result = await pruneObservations({ now });
      assert.ok(result.folded >= 1);
      const remaining = await readFile(observationFilePath('hookprune'), 'utf8');
      assert.match(remaining, /young\.ts/);
      assert.doesNotMatch(remaining, /old\.ts/);
      const attribution = await readOrphanLedger({ kinds: ['attribution'] });
      assert.ok(attribution.some((r) => r.paths.includes('old.ts')));
    });

    it('folds and deletes a dispatch file whose host pid is dead; skips a live one', async () => {
      const { appendObservation, pruneObservations, observationFilePath } = await import('../src/lib/observations.js');
      const { readOrphanLedger } = await import('../src/lib/orphan-ledger.js');
      const now = Date.now();
      await appendObservation('dispatch-dead', { source: 'window', provider: 'claude', session: 'dispatch:x', dispatchId: 'dead', pid: 99999996, paths: ['@dispatch:x', 'dead-edit.ts'] });
      await appendObservation('dispatch-alive2', { source: 'window', provider: 'claude', session: 'dispatch:y', dispatchId: 'alive2', pid: process.pid, paths: ['@dispatch:y', 'alive-edit.ts'] });
      const result = await pruneObservations({ now });
      assert.ok(result.filesDeleted >= 1);
      await assert.rejects(stat(observationFilePath('dispatch-dead')));
      await assert.doesNotReject(stat(observationFilePath('dispatch-alive2')));
      const attribution = await readOrphanLedger({ kinds: ['attribution'] });
      assert.ok(attribution.some((r) => r.paths.includes('dead-edit.ts')));
    });

    it('recovers a leftover .prune-<ms> file older than 10 min', async () => {
      const { observationFilePath, pruneObservations } = await import('../src/lib/observations.js');
      const { readOrphanLedger } = await import('../src/lib/orphan-ledger.js');
      await mkdir(join(dir, 'observations'), { recursive: true });
      const now = Date.now();
      const rec = JSON.stringify({ ts: new Date(now - 3 * 60 * 60 * 1000).toISOString(), kind: 'observed', source: 'hook', provider: 'claude', session: 'claude@repo#leftover', paths: ['leftover.ts'] });
      const leftoverAge = now - 15 * 60 * 1000; // 15 min old .prune file
      await writeFile(`${observationFilePath('leftoverw')}.prune-${leftoverAge}`, `${rec}\n`, 'utf8');
      const result = await pruneObservations({ now });
      assert.ok(result.folded >= 1);
      const attribution = await readOrphanLedger({ kinds: ['attribution'] });
      assert.ok(attribution.some((r) => r.paths.includes('leftover.ts')));
    });

    it('counts skippedBusy when rename keeps failing with EPERM', async () => {
      const { appendObservation, pruneObservations } = await import('../src/lib/observations.js');
      const now = Date.now();
      await appendObservation('hookbusy', { source: 'hook', provider: 'claude', session: 'claude@repo#busy', ts: new Date(now - 3 * 60 * 60 * 1000).toISOString(), paths: ['busy.ts'] });
      const renameFn = async () => {
        const err: NodeJS.ErrnoException = new Error('busy') as NodeJS.ErrnoException;
        err.code = 'EPERM';
        throw err;
      };
      const result = await pruneObservations({ now, deps: { renameFn: renameFn as any } });
      assert.ok(result.skippedBusy >= 1);
    });

    it('a fold failure re-appends every line the RENAMED file held, including one appended after the pre-read', async () => {
      const { appendObservation, pruneObservations, observationFilePath } = await import('../src/lib/observations.js');
      const { orphanLedgerPath } = await import('../src/lib/orphan-ledger.js');
      const { rename: realRename, appendFile } = await import('fs/promises');
      const now = Date.now();
      await appendObservation('hookfoldfail', { source: 'hook', provider: 'claude', session: 'claude@repo#ff', ts: new Date(now - 3 * 60 * 60 * 1000).toISOString(), paths: ['old-ff.ts'] });
      // A directory where the ledger file belongs makes every fold append fail.
      await mkdir(orphanLedgerPath(), { recursive: true });
      const lateLine = JSON.stringify({ ts: new Date(now).toISOString(), kind: 'observed', source: 'hook', provider: 'claude', session: 'claude@repo#ff', paths: ['late-ff.ts'] }) + '\n';
      const renameFn = (async (from: string, to: string) => {
        await appendFile(from, lateLine, 'utf8'); // lands after the prune's pre-read, before the rename
        await realRename(from, to);
      }) as any;
      await pruneObservations({ now, deps: { renameFn } });
      const remaining = await readFile(observationFilePath('hookfoldfail'), 'utf8');
      assert.match(remaining, /old-ff\.ts/, 'an unfolded old line is kept for the next run');
      assert.match(remaining, /late-ff\.ts/, 'a line appended between the pre-read and the rename is never lost');
    });

    it('an unreadable renamed working copy is left in place, never unlinked as if empty', async () => {
      const { appendObservation, pruneObservations } = await import('../src/lib/observations.js');
      const fsp = require('fs/promises') as typeof import('fs/promises');
      const { readdir } = await import('fs/promises');
      const now = Date.now();
      await appendObservation('hookunread', { source: 'hook', provider: 'claude', session: 'claude@repo#ur', ts: new Date(now - 3 * 60 * 60 * 1000).toISOString(), paths: ['old-ur.ts'] });
      await appendObservation('hookunread', { source: 'hook', provider: 'claude', session: 'claude@repo#ur', ts: new Date(now - 60_000).toISOString(), paths: ['young-ur.ts'] });
      const realReadFile = fsp.readFile;
      (fsp as any).readFile = async (...args: any[]) => {
        if (typeof args[0] === 'string' && /hookunread\.jsonl\.prune-\d+$/.test(args[0])) {
          const err = new Error('busy') as NodeJS.ErrnoException;
          err.code = 'EBUSY';
          throw err;
        }
        return (realReadFile as any)(...args);
      };
      try {
        await pruneObservations({ now });
      } finally {
        (fsp as any).readFile = realReadFile;
      }
      const siblings = (await readdir(join(dir, 'observations'))).filter((n) => n.startsWith('hookunread.jsonl.prune-'));
      assert.equal(siblings.length, 1, 'the working copy survives for the leftover pass');
      const held = await readFile(join(dir, 'observations', siblings[0]), 'utf8');
      assert.match(held, /old-ur\.ts/);
      assert.match(held, /young-ur\.ts/);
    });

    it('an unreadable dead dispatch file is kept, never folded as empty and unlinked', async () => {
      const { appendObservation, pruneObservations, observationFilePath } = await import('../src/lib/observations.js');
      const fsp = require('fs/promises') as typeof import('fs/promises');
      const now = Date.now();
      await appendObservation('dispatch-unread1', { source: 'window', provider: 'claude', session: 'dispatch:u', dispatchId: 'unread1', pid: 99999996, paths: ['@dispatch:u', 'unread-edit.ts'] });
      const realReadFile = fsp.readFile;
      (fsp as any).readFile = async (...args: any[]) => {
        if (typeof args[0] === 'string' && /dispatch-unread1\.jsonl$/.test(args[0])) {
          const err = new Error('busy') as NodeJS.ErrnoException;
          err.code = 'EBUSY';
          throw err;
        }
        return (realReadFile as any)(...args);
      };
      try {
        await pruneObservations({ now });
      } finally {
        (fsp as any).readFile = realReadFile;
      }
      assert.match(await readFile(observationFilePath('dispatch-unread1'), 'utf8'), /unread-edit\.ts/);
    });

    it('deletes an empty file older than 2 h', async () => {
      const { observationFilePath, pruneObservations } = await import('../src/lib/observations.js');
      const { utimes } = await import('fs/promises');
      await mkdir(join(dir, 'observations'), { recursive: true });
      const file = observationFilePath('emptyw');
      await writeFile(file, '', 'utf8');
      const now = Date.now();
      const old = new Date(now - 3 * 60 * 60 * 1000);
      await utimes(file, old, old);
      const result = await pruneObservations({ now });
      assert.ok(result.filesDeleted >= 1);
      await assert.rejects(stat(file));
    });
  });

  // -------------------------------------------------------------------------
  // WP-3 launcher pin (2026-11-03): the launchedBy additive meta field.
  // -------------------------------------------------------------------------

  describe('WP-3 launchedBy', () => {
    it('appendObservation writes launchedBy when present and omits the key when absent', async () => {
      const { appendObservation, observationFilePath } = await import('../src/lib/observations.js');
      const withField = {
        source: 'window', provider: 'lane', session: 'lane:pin-1', pid: 1,
        note: 'started:vi-aaa000000001', launchedBy: 'zclaude',
        paths: ['@dispatch:lane-pin-1'],
        // Pre-change-adjacent shim not needed here (post-change types are in
        // the build); a plain cast keeps the record literal shape-checked on
        // every field EXCEPT the additive one.
      } as Parameters<typeof appendObservation>[1];
      await appendObservation('pin-with', withField);
      await appendObservation('pin-without', {
        source: 'window', provider: 'lane', session: 'lane:pin-2', pid: 1,
        note: 'started:vi-aaa000000002', paths: ['@dispatch:lane-pin-2'],
      });
      const raw = await readFile(observationFilePath('pin-with'), 'utf8');
      const obj = JSON.parse(raw.trim()) as Record<string, unknown>;
      assert.equal(obj.launchedBy, 'zclaude');
      assert.ok(
        Object.keys(obj).indexOf('launchedBy') > Object.keys(obj).indexOf('note'),
        'additive fields ride AFTER the pinned core keys',
      );
      const raw2 = await readFile(observationFilePath('pin-without'), 'utf8');
      const obj2 = JSON.parse(raw2.trim()) as Record<string, unknown>;
      assert.ok(!('launchedBy' in obj2), 'absent on the writer side must be absent on disk');
    });

    it('readLiveAsyncWork surfaces launchedBy from the started row, and null when absent', async () => {
      const { appendObservation, readLiveAsyncWork, writerForDispatch } = await import('../src/lib/observations.js');
      const seed = async (dispatchId: string, taskId: string, launchedBy?: string): Promise<void> => {
        const rec: Record<string, unknown> = {
          source: 'window', provider: 'lane',
          session: `lane:${dispatchId}`, dispatchId,
          pid: process.pid,
          note: `started:${taskId}`,
          paths: [`@dispatch:${dispatchId}`],
        };
        if (launchedBy !== undefined) rec.launchedBy = launchedBy;
        await appendObservation(writerForDispatch(dispatchId), rec as Parameters<typeof appendObservation>[1]);
      };
      await seed('lane-obs-pin-1', 'vi-bbb000000001', 'zclaude');
      await seed('lane-obs-pin-2', 'vi-bbb000000002');
      const rows = await readLiveAsyncWork();
      const pinned = rows.find((r) => r.taskId === 'vi-bbb000000001');
      const bare = rows.find((r) => r.taskId === 'vi-bbb000000002');
      assert.ok(pinned, 'the seeded lane row must surface');
      assert.equal(pinned!.launchedBy, 'zclaude');
      assert.ok(bare, 'the unlaunched lane row must surface');
      assert.equal(bare!.launchedBy, null);
    });
  });
});
