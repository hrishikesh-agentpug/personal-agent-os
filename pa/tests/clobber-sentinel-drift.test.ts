import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runClobberSentinel, makeTimedGitRunner, GIT_CALL_TIMEOUT_MS, type HistoryMapCache } from '../src/lib/maintenance/jobs/clobber-sentinel.js';
import type { DriftFinding, GitRunner, GitRunResult } from '../src/lib/tree-drift.js';

// AI-445 (2026-10-19) + operator amendment: the sentinel's history walk is
// incremental against a persisted drift-watermark, and an unchanged-HEAD tick
// still runs the LIVE working-tree scan against a CACHED history map (zero
// git-log invocations). Tests drive the job over the injected seams —
// GitRunner (observing rev-parse/merge-base/diff/log args), the watermark
// store, the history-map cache, detectDriftFn — with the REAL
// detectRangeDrift engine on the range path, so producer and consumer meet
// across the real seam.

const SHA_WATERMARK = '3'.repeat(40); // last cleanly-scanned HEAD (the watermark)
const SHA_NEW_HEAD = '4'.repeat(40);  // HEAD after a new commit landed

function finding(path: string): DriftFinding {
  return {
    path,
    kind: 'reverted-to-ancestor',
    ancestorSha: 'a'.repeat(40),
    headSha: SHA_WATERMARK,
    blobSha: 'c'.repeat(40),
  };
}

function gitRes(stdout = '', code = 0): GitRunResult {
  return { stdout: Buffer.from(stdout, 'utf8'), stderr: Buffer.alloc(0), code };
}

interface RecordedCall { args: string[] }

/** Fake GitRunner that routes on args[0]; records every call's args. */
function fakeGit(routes: Record<string, (args: string[]) => GitRunResult | Error>): { runner: GitRunner; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const runner: GitRunner = (_repoRoot, args) => {
    calls.push({ args: [...args] });
    const route = routes[args[0]];
    if (!route) return Promise.resolve(gitRes('', 1));
    const out = route(args);
    if (out instanceof Error) return Promise.reject(out);
    return Promise.resolve(out);
  };
  return { runner, calls };
}

/** Fresh isolated history-map cache (never the module singleton). */
function makeCache(seed?: { sha: string; map: Map<string, string[]> }): { cache: HistoryMapCache; store: Map<string, Map<string, string[]>> } {
  const store = new Map<string, Map<string, string[]>>();
  if (seed) store.set(seed.sha, seed.map);
  return {
    store,
    cache: {
      get: (sha) => store.get(sha),
      set: (sha, map) => { store.set(sha, map); },
    },
  };
}

function depsWith(extra: Parameters<typeof runClobberSentinel>[0] = {}) {
  return {
    readActiveFn: async () => [],
    getActiveLocksFn: async () => [],
    ...extra,
  } as Parameters<typeof runClobberSentinel>[0];
}

describe('clobber-sentinel incremental drift watermark (AI-445)', () => {
  it('(a) first tick (no watermark) full-scans and stores the watermark', async () => {
    const { runner, calls } = fakeGit({
      'rev-parse': () => gitRes(SHA_NEW_HEAD + '\n'),
    });
    const scannedRoots: string[] = [];
    const saved: string[] = [];
    const result = await runClobberSentinel(depsWith({
      gitRunner: runner,
      loadWatermarkFn: async () => null,
      saveWatermarkFn: async (sha) => { saved.push(sha); },
      detectDriftFn: async (repoRoot) => { scannedRoots.push(repoRoot); return []; },
    }));

    assert.deepEqual(result.detail, { findings: 0 });
    assert.equal(scannedRoots.length, 1, 'full scan must run on the first tick');
    assert.equal(saved.length, 1, 'watermark must be stored after the clean full scan');
    assert.equal(saved[0], SHA_NEW_HEAD, 'stored watermark is the scanned HEAD, not the fallback');
    assert.ok(calls.some((c) => c.args[0] === 'rev-parse'), 'HEAD resolved via git rev-parse');
    assert.equal(calls.filter((c) => c.args[0] === 'log').length, 0, 'the job itself issues no git log (the engine owns it)');
  });

  it('(b) HEAD unchanged since watermark: live scan reuses the cached map — NO git log, no scan engines, no watermark write', async () => {
    const { runner, calls } = fakeGit({
      'rev-parse': () => gitRes(SHA_WATERMARK + '\n'),
      'merge-base': () => { throw new Error('merge-base must not be called on an unchanged HEAD'); },
      'diff': () => { throw new Error('diff must not be called on an unchanged HEAD'); },
      'log': () => { throw new Error('git log must not run on an unchanged HEAD with a cached map'); },
    });
    const { cache } = makeCache({ sha: SHA_WATERMARK, map: new Map([['pa/src/x.ts', [SHA_WATERMARK]]]) });
    const saved: string[] = [];
    const historySeen: Array<Map<string, string[]> | undefined> = [];
    const result = await runClobberSentinel(depsWith({
      gitRunner: runner,
      loadWatermarkFn: async () => SHA_WATERMARK,
      saveWatermarkFn: async (sha) => { saved.push(sha); },
      historyCache: cache,
      detectDriftFn: async (_repoRoot, opts) => {
        historySeen.push(opts?.history);
        return []; // clean working tree
      },
      detectRangeDriftFn: async () => { throw new Error('range scan must not run on an unchanged HEAD'); },
    }));

    assert.equal(result.touched, 0);
    assert.deepEqual(result.detail, { findings: 0, notified: 0, scan: 'live-cached' });
    assert.equal(calls.length, 1, 'exactly one git call (rev-parse) on an unchanged HEAD');
    assert.equal(calls[0].args[0], 'rev-parse');
    assert.equal(historySeen.length, 1, 'the live working-tree scan still runs on an unchanged HEAD');
    assert.ok(historySeen[0], 'the scan receives the cached history map');
    assert.equal(historySeen[0]!.get('pa/src/x.ts')![0], SHA_WATERMARK, 'the cached map is the seeded one, not a fresh walk');
    assert.equal(saved.length, 0, 'an unchanged HEAD never rewrites the watermark');
  });

  it('(b2) unchanged HEAD with a COLD cache: map rebuilt once via buildHistoryMapFn, then reused on the next tick', async () => {
    const { runner, calls } = fakeGit({
      'rev-parse': () => gitRes(SHA_WATERMARK + '\n'),
      'log': () => { throw new Error('the job must walk history via buildHistoryMapFn, never a direct git log'); },
    });
    const { cache } = makeCache();
    const builtMaps: Map<string, string[]>[] = [];
    const historySeen: Array<Map<string, string[]> | undefined> = [];
    const deps = () => depsWith({
      gitRunner: runner,
      loadWatermarkFn: async () => SHA_WATERMARK,
      saveWatermarkFn: async () => {},
      historyCache: cache,
      buildHistoryMapFn: async (_repoRoot, headSha) => {
        const map = new Map<string, string[]>([['built-for', [headSha]]]);
        builtMaps.push(map);
        return map;
      },
      detectDriftFn: async (_repoRoot, opts) => {
        historySeen.push(opts?.history);
        return [];
      },
    });

    const first = await runClobberSentinel(deps());
    assert.deepEqual(first.detail, { findings: 0, notified: 0, scan: 'live-map-rebuilt' });
    assert.equal(builtMaps.length, 1, 'cold cache: exactly one map build');
    assert.equal(historySeen[0], builtMaps[0], 'the scan runs against the freshly built map');

    const second = await runClobberSentinel(deps());
    assert.deepEqual(second.detail, { findings: 0, notified: 0, scan: 'live-cached' });
    assert.equal(builtMaps.length, 1, 'warm cache: NO second map build');
    assert.equal(historySeen[1], builtMaps[0], 'the second tick reuses the same map');
    assert.equal(calls.filter((c) => c.args[0] === 'log').length, 0, 'the job itself never issues a direct git log');
  });

  it("(e) unchanged HEAD + mutated working tree: the finding IS produced and the git-log call count is still 0", async () => {
    const { runner, calls } = fakeGit({
      'rev-parse': () => gitRes(SHA_WATERMARK + '\n'),
      'log': () => { throw new Error('git log must not run on an unchanged HEAD'); },
    });
    const { cache } = makeCache({ sha: SHA_WATERMARK, map: new Map() });
    const notifyCalls: Array<{ subject: string; body: string; opts?: Record<string, unknown> }> = [];
    const saved: string[] = [];
    const result = await runClobberSentinel(depsWith({
      gitRunner: runner,
      loadWatermarkFn: async () => SHA_WATERMARK,
      saveWatermarkFn: async (sha) => { saved.push(sha); },
      historyCache: cache,
      // The mutated working tree: the live scan (against the cached map) finds the reversion.
      detectDriftFn: async () => [finding('pa/src/clobbered.ts')],
      detectRangeDriftFn: async () => { throw new Error('range scan must not run on an unchanged HEAD'); },
      notifyFn: async (subject, body, opts) => {
        notifyCalls.push({ subject, body, opts });
        return { sent: true, suppressed: false };
      },
    }));

    assert.equal(result.touched, 1, 'the working-tree-only clobber IS caught on an unchanged HEAD');
    assert.deepEqual(result.detail, { findings: 1, notified: 1, scan: 'live-cached' });
    assert.equal(calls.filter((c) => c.args[0] === 'log').length, 0, 'git-log call count is 0');
    assert.equal(calls.filter((c) => c.args[0] === 'rev-parse').length, 1);
    assert.equal(notifyCalls.length, 1);
    assert.ok(notifyCalls[0].body.includes('pa/src/clobbered.ts'));
    assert.equal(saved.length, 0, 'an unchanged HEAD never rewrites the watermark');
  });

  it('(c) new commit since watermark: range scan runs with the WATERMARK as base, not HEAD', async () => {
    // Real detectRangeDrift engine over the fake GitRunner: merge-base → wm,
    // empty range diff → clean scan with no history walk.
    const { runner, calls } = fakeGit({
      'rev-parse': () => gitRes(SHA_NEW_HEAD + '\n'),
      'merge-base': () => gitRes(SHA_WATERMARK + '\n'),
      'diff': () => gitRes(''), // empty range diff — no new committed paths
    });
    const saved: string[] = [];
    const result = await runClobberSentinel(depsWith({
      gitRunner: runner,
      loadWatermarkFn: async () => SHA_WATERMARK,
      saveWatermarkFn: async (sha) => { saved.push(sha); },
      detectDriftFn: async () => { throw new Error('full scan must not run when the range scan succeeds'); },
    }));

    const mergeBase = calls.find((c) => c.args[0] === 'merge-base');
    assert.ok(mergeBase, 'range engine resolved the base via merge-base');
    assert.equal(mergeBase.args[2], SHA_WATERMARK, 'range base ref is the watermark');
    assert.notEqual(mergeBase.args[2], SHA_NEW_HEAD, 'range base ref is NOT HEAD');
    const diff = calls.find((c) => c.args[0] === 'diff');
    assert.ok(diff, 'range diff ran');
    assert.equal(diff.args[4], SHA_WATERMARK, 'range diff starts at the watermark (args[4] = baseSha)');
    assert.equal(calls.filter((c) => c.args[0] === 'log').length, 0, 'empty range diff skips the history walk entirely');

    assert.equal(result.touched, 0);
    assert.deepEqual(result.detail, { findings: 0, notified: 0, scan: 'range' });
    assert.equal(saved.length, 1);
    assert.equal(saved[0], SHA_NEW_HEAD, 'watermark advanced to the new HEAD after the clean range scan');
  });

  it('(d) git failure: watermark NOT advanced, job pages, next tick retries and advances', async () => {
    const notifyCalls: Array<{ subject: string; body: string; opts?: Record<string, unknown> }> = [];
    const saved: string[] = [];

    // Tick 1: rev-parse OK, range engine fails (merge-base exits 1), and the
    // full-scan floor fails too → failed scan, no watermark advance.
    const failing = fakeGit({
      'rev-parse': () => gitRes(SHA_NEW_HEAD + '\n'),
      'merge-base': () => gitRes('', 128),
    });
    await assert.rejects(
      () => runClobberSentinel(depsWith({
        gitRunner: failing.runner,
        loadWatermarkFn: async () => SHA_WATERMARK,
        saveWatermarkFn: async (sha) => { saved.push(sha); },
        detectDriftFn: async () => { throw new Error('full scan boom'); },
        notifyFn: async (subject, body, opts) => {
          notifyCalls.push({ subject, body, opts });
          return { sent: true, suppressed: false };
        },
      })),
      /full scan boom/
    );
    assert.equal(saved.length, 0, 'a failed scan never advances the watermark');
    assert.equal(notifyCalls.length, 1, 'failure surfaces via the existing job-failure page');
    assert.equal(notifyCalls[0].opts?.dedupKey, 'clobber-sentinel-detect-failed');

    // Tick 2: git healthy again → range scan from the SAME watermark succeeds
    // and the watermark advances (the failed tick left no half-processed state).
    const retry = fakeGit({
      'rev-parse': () => gitRes(SHA_NEW_HEAD + '\n'),
      'merge-base': () => gitRes(SHA_WATERMARK + '\n'),
      'diff': () => gitRes(''),
    });
    const result = await runClobberSentinel(depsWith({
      gitRunner: retry.runner,
      loadWatermarkFn: async () => SHA_WATERMARK,
      saveWatermarkFn: async (sha) => { saved.push(sha); },
      detectDriftFn: async () => { throw new Error('full scan must not run when the retry range scan succeeds'); },
      notifyFn: async () => ({ sent: true, suppressed: false }),
    }));
    assert.deepEqual(result.detail, { findings: 0, notified: 0, scan: 'range' });
    assert.deepEqual(saved, [SHA_NEW_HEAD], 'next tick retries and advances the watermark');
  });

  it('range-scan git error with a SUCCESSFUL full-scan floor: findings delivered and watermark advances', async () => {
    const { runner } = fakeGit({
      'rev-parse': () => gitRes(SHA_NEW_HEAD + '\n'),
      'merge-base': () => gitRes('', 128), // range engine fails
    });
    const saved: string[] = [];
    const result = await runClobberSentinel(depsWith({
      gitRunner: runner,
      loadWatermarkFn: async () => SHA_WATERMARK,
      saveWatermarkFn: async (sha) => { saved.push(sha); },
      detectDriftFn: async () => [], // correctness floor succeeds
      notifyFn: async () => ({ sent: true, suppressed: false }),
    }));
    assert.deepEqual(result.detail, { findings: 0, notified: 0, scan: 'full-fallback' });
    assert.deepEqual(saved, [SHA_NEW_HEAD], 'clean fallback scan earns the watermark advance');
  });

  it('timed git runner: a call over the wall-time budget rejects (and the healthy path passes through)', async () => {
    // Budget of 1 ms: a real git child cannot spawn+exit that fast, so the
    // guard must fire — proving the cap can FAIL, not just pass through.
    await assert.rejects(
      () => makeTimedGitRunner(1)(process.cwd(), ['rev-parse', 'HEAD']),
      /exceeded 1ms/
    );
    // Healthy path: the real repo resolves HEAD within the default budget.
    const res = await makeTimedGitRunner(GIT_CALL_TIMEOUT_MS)(process.cwd(), ['rev-parse', 'HEAD']);
    assert.equal(res.code, 0);
    assert.match(res.stdout.toString('utf8').trim(), /^[0-9a-f]{40}$/);
  });
});
