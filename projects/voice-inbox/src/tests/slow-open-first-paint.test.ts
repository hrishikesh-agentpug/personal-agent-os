/**
 * Settings / About / System open without waiting on the network (2026-11-23).
 *
 * Measured on the real box (requests.log): /system/status median 1 ms but p90
 * 5.9 s / max 29 s (cold collection after a restart), /system/attention max
 * 39 s (cold lane-registry read), /settings/models ~1 s. Root causes proven
 * here:
 *  - CLIENT: the System surface awaited Promise.all of all three feeds before
 *    its first paint (Settings rows live inside it), its 3 s poll stacked a new
 *    request per tick behind a slow one, and loadSettings replaced EVERY
 *    settings pane (About included) with "Loading…" until /settings/models
 *    answered.
 *  - SERVER: the lane-registry read had no cache/bound; system status had no
 *    failure backoff and no boot warm-up; the models read re-statted thousands
 *    of run-meta files per call.
 * APP_JS overrides the source under test (pre-change copy => these fail).
 */

import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { describe, it, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  getSystemStatus, prewarmSystemStatus, __resetSystemStatusForTests,
  CACHE_TTL_MS, MIN_RETRY_AFTER_FAILURE_MS, type SystemStatus,
} from '../system-status.js';
import {
  cachedLaneRows, __resetLaneRowsCacheForTests, LANE_CACHE_FRESH_MS, type SystemLaneRow,
  handleSystemAttention, handleSystemFailure, type SystemSurfaceDeps,
} from '../system-surface.js';
import { buildSettingsModelsSnapshot, __resetObservedModelsCacheForTests } from '../settings-models.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = join(TEST_DIR, '..', '..');
const APP_SRC = readFileSync(process.env.APP_JS || join(PKG_ROOT, 'public', 'app.js'), 'utf8');

function sliceFn(name: string): string {
  const plain = APP_SRC.indexOf(`\nfunction ${name}(`);
  const asy = APP_SRC.indexOf(`\nasync function ${name}(`);
  assert.ok(plain !== -1 || asy !== -1, `function ${name} not found in app.js`);
  const at = asy !== -1 ? asy : plain;
  const end = APP_SRC.indexOf('\n}', at + 1);
  return APP_SRC.slice(at + 1, end + 2);
}
function sliceLine(prefix: string): string {
  const at = APP_SRC.indexOf(prefix);
  assert.ok(at !== -1, `not found: ${prefix}`);
  return APP_SRC.slice(at, APP_SRC.indexOf(';', at) + 1);
}
const tick = (): Promise<void> => new Promise((r) => setImmediate(r));
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('client — Settings panes never wait on /settings/models', () => {
  function harness(subview: string) {
    const log: string[] = [];
    let release!: (v: unknown) => void;
    const slow = new Promise((r) => { release = r; });
    const state: Record<string, unknown> = { settingsModels: null, settingsError: null, settingsSubview: subview, view: 'settings' };
    const factory = new Function('state', 'api', 'settingsShellBody', 'renderSettingsBody', 'adaptSettingsSnapshot',
      `${sliceFn('loadSettings')}\n; return loadSettings;`);
    const loadSettings = factory(
      state,
      () => slow,
      (m: string) => log.push('shell:' + m),
      () => log.push('render'),
      (b: unknown) => b,
    ) as (force?: boolean) => Promise<void>;
    return { state, log, release, loadSettings };
  }

  it('About: no loading line, no re-render, yet the payload still lands in state', async () => {
    const h = harness('about');
    const p = h.loadSettings();
    await tick();
    assert.deepEqual(h.log, [], 'About keeps its first paint while the request is in flight');
    h.release({ ok: true });
    await p;
    assert.deepEqual(h.log, [], 'About is not re-rendered when the models arrive');
    assert.ok(h.state['settingsModels'], 'the models are still cached for the Models page');
  });

  it('Models: shows the loading line first, then renders when the payload arrives', async () => {
    const h = harness('models');
    const p = h.loadSettings();
    await tick();
    assert.deepEqual(h.log, ['shell:loading']);
    h.release({ ok: true });
    await p;
    assert.deepEqual(h.log, ['shell:loading', 'render']);
  });
});

describe('client — the System surface paints feed by feed', () => {
  function harness(statusNever: boolean) {
    const rendered: Array<[unknown, unknown, unknown]> = [];
    const calls: string[] = [];
    const state: Record<string, unknown> = { view: 'system' };
    const api = (path: string) => {
      calls.push(path);
      if (path === '/system/status') return statusNever ? new Promise(() => {}) : Promise.resolve({ status: { generated_at: 1 } });
      if (path === '/system/attention') return Promise.resolve({ attention: [{ id: 'a' }] });
      return Promise.resolve({ activity: [{ id: 'b' }] });
    };
    const src = [
      sliceLine('const systemFeeds = '), sliceLine('const systemFeedBusy = '), sliceLine('const systemFeedSeq = '), sliceLine('const SYSTEM_FEED_TIMEOUT_MS = '),
      sliceFn('paintSystemFeeds'), sliceFn('refreshSystemFeed'), sliceFn('refreshSystemStatus'),
      'return refreshSystemStatus;',
    ].join('\n');
    const refresh = new Function('state', 'api', 'renderSystemBody', src)(
      state, api, (s: unknown, a: unknown, b: unknown) => rendered.push([s, a, b]),
    ) as () => Promise<void>;
    return { refresh, rendered, calls };
  }

  it('a status request that never answers does not hold back attention or activity', async () => {
    const h = harness(true);
    void h.refresh();
    await sleep(5);
    const last = h.rendered[h.rendered.length - 1];
    assert.equal(last[0], null, 'status block still waiting');
    assert.deepEqual(last[1], [{ id: 'a' }], 'attention painted');
    assert.deepEqual(last[2], [{ id: 'b' }], 'activity painted');
    assert.deepEqual(h.rendered[0], [null, null, null], 'the very first paint is immediate and empty-handed');
  });

  it('one request per feed at a time — a 3 s tick never stacks behind a slow feed', async () => {
    const h = harness(true);
    void h.refresh(); void h.refresh(); void h.refresh();
    await sleep(5);
    assert.equal(h.calls.filter((c) => c === '/system/status').length, 1);
  });
});

describe('client — a partial attention answer is NOT YET LOADED', () => {
  function feedHarness(attentionBody: Record<string, unknown>) {
    const rendered: Array<[unknown, unknown, unknown]> = [];
    const state: Record<string, unknown> = { view: 'system' };
    const api = (path: string) => (path === '/system/attention' ? Promise.resolve(attentionBody) : new Promise(() => {}));
    const src = [sliceLine('const systemFeeds = '), sliceLine('const systemFeedBusy = '), sliceLine('const systemFeedSeq = '), sliceLine('const SYSTEM_FEED_TIMEOUT_MS = '),
      sliceFn('paintSystemFeeds'), sliceFn('refreshSystemFeed'), 'return { refreshSystemFeed, systemFeeds };'].join('\n');
    const out = new Function('state', 'api', 'renderSystemBody', src)(
      state, api, (s: unknown, a: unknown, b: unknown) => rendered.push([s, a, b]),
    ) as { refreshSystemFeed: (k: string, f: string) => Promise<void>; systemFeeds: Record<string, unknown> };
    return { ...out, rendered };
  }

  it('partial:true leaves the feed null, so the body paints Loading… and never the all-clear', async () => {
    const h = feedHarness({ ok: true, attention: [], partial: true });
    await h.refreshSystemFeed('attention', 'attention');
    assert.equal(h.systemFeeds['attention'], null);
    assert.equal(h.rendered[h.rendered.length - 1][1], null);
  });

  it('a settled empty answer (no partial) IS the all-clear', async () => {
    const h = feedHarness({ ok: true, attention: [] });
    await h.refreshSystemFeed('attention', 'attention');
    assert.deepEqual(h.systemFeeds['attention'], []);
  });

  it('partial:true never zeroes the topbar badge', async () => {
    const state: Record<string, unknown> = { view: 'list', offline: false, systemAttention: [{ id: 'a' }] };
    const notified: unknown[] = [];
    const src = `let sysBadgeLastMs = 0;\n${sliceFn('maybeRefreshSystemBadge')}\nreturn maybeRefreshSystemBadge;`;
    const fn = new Function('state', 'api', 'updateSystemBadge', 'maybeNotifySystem', src)(
      state, async () => ({ ok: true, attention: [], partial: true }), () => {}, (x: unknown) => notified.push(x),
    ) as () => Promise<void>;
    await fn();
    assert.deepEqual(state['systemAttention'], [{ id: 'a' }]);
    assert.deepEqual(notified, []);
  });
});

describe('client — a hung or stale feed request cannot wedge or poison the feed', () => {
  type Deferred = { resolve: (v: unknown) => void };
  function feedHarness() {
    const rendered: Array<[unknown, unknown, unknown]> = [];
    const state: Record<string, unknown> = { view: 'system' };
    const pending: Deferred[] = [];
    const api = (_path: string) => new Promise((resolve) => { pending.push({ resolve }); });
    const src = [sliceLine('const systemFeeds = '), sliceLine('const systemFeedBusy = '), sliceLine('const systemFeedSeq = '), sliceLine('const SYSTEM_FEED_TIMEOUT_MS = '),
      sliceFn('paintSystemFeeds'), sliceFn('refreshSystemFeed'), sliceFn('doSignOut'),
      'return { refreshSystemFeed, doSignOut, systemFeeds, systemFeedBusy, TIMEOUT: SYSTEM_FEED_TIMEOUT_MS };'].join('\n');
    const out = new Function('state', 'api', 'renderSystemBody', 'clearSession', 'showLogin', src)(
      state, api, (s: unknown, a: unknown, b: unknown) => rendered.push([s, a, b]), () => {}, () => {},
    ) as {
      refreshSystemFeed: (k: string, f: string) => Promise<void>; doSignOut: () => void;
      systemFeeds: Record<string, unknown>; systemFeedBusy: Record<string, boolean>; TIMEOUT: number;
    };
    return { ...out, pending, rendered, state };
  }

  it('a request that never settles is abandoned after 20 s so the next tick can retry', () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const h = feedHarness();
      assert.equal(h.TIMEOUT, 20000);
      void h.refreshSystemFeed('status', 'status');
      assert.equal(h.systemFeedBusy['status'], true);
      mock.timers.tick(19999);
      assert.equal(h.systemFeedBusy['status'], true, 'still within its lifetime');
      mock.timers.tick(1);
      assert.equal(h.systemFeedBusy['status'], false, 'busy flag cleared at 20 s');
      void h.refreshSystemFeed('status', 'status');
      assert.equal(h.pending.length, 2, 'the next tick issued a fresh request');
    } finally { mock.timers.reset(); }
  });

  it('a late response from an abandoned request never overwrites a newer answer', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const h = feedHarness();
      void h.refreshSystemFeed('status', 'status');
      mock.timers.tick(20000);
      const second = h.refreshSystemFeed('status', 'status');
      h.pending[1].resolve({ status: 'new' });
      await second;
      assert.equal(h.systemFeeds['status'], 'new');
      h.pending[0].resolve({ status: 'old' });
      await tick(); await tick();
      assert.equal(h.systemFeeds['status'], 'new', 'the stale answer was dropped');
    } finally { mock.timers.reset(); }
  });

  it("a late response from an abandoned request does not free a newer request's busy flag", async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const h = feedHarness();
      void h.refreshSystemFeed('status', 'status');
      mock.timers.tick(20000);
      void h.refreshSystemFeed('status', 'status');
      h.pending[0].resolve({ status: 'old' });
      await tick(); await tick();
      assert.equal(h.systemFeedBusy['status'], true, 'the newer request is still in flight');
    } finally { mock.timers.reset(); }
  });

  it('an in-flight response that lands after sign-out is dropped (no previous-account data)', async () => {
    const h = feedHarness();
    const p = h.refreshSystemFeed('attention', 'attention');
    h.doSignOut();
    h.pending[0].resolve({ attention: [{ id: 'previous-account' }] });
    await p;
    assert.equal(h.systemFeeds['attention'], null);
    assert.equal(h.rendered.length, 0, 'nothing painted from the stale response');
    assert.equal(h.systemFeedBusy['attention'], false, 'the next account can poll at once');
    const next = h.refreshSystemFeed('attention', 'attention');
    h.pending[1].resolve({ attention: [{ id: 'fresh' }] });
    await next;
    assert.deepEqual(h.systemFeeds['attention'], [{ id: 'fresh' }]);
  });
});

describe('client — renderSystemBody with feeds not landed yet', () => {
  it('Settings is always present; a missing feed shows Loading…, never a false "all clear"', () => {
    const kids: unknown[] = [];
    const el = (tag: string, attrs: Record<string, unknown> | null, ...c: unknown[]) => ({ tag, attrs, c: c.flat(Infinity) });
    const body = { replaceChildren: (...k: unknown[]) => { kids.push(...k); } };
    const doc = { getElementById: () => body };
    const src = `${sliceFn('renderSystemBody')}\n; renderSystemBody(null, null, null);`;
    new Function('h', 'document', 'state', 'systemAttentionSection', 'systemActivitySection', 'systemSettingsSection', 'applySystemFocus',
      'fmtGeneratedAt', 'statRow', 'fmtBytes', 'fmtUptime', 'relativeTime', 'compactAge', 'updatedIcon', 'settingsChevron', 'refreshSystemStatus',
      src)(el, doc, {}, () => { throw new Error('no attention yet'); }, () => { throw new Error('no activity yet'); },
      () => ({ tag: 'settings-section', attrs: null, c: [] }), () => {},
      () => null, () => null, () => '', () => '', () => '', () => '', () => null, () => null, () => {});
    const flat = JSON.stringify(kids);
    assert.ok(flat.includes('settings-section'), 'the Settings block renders at once');
    assert.equal((flat.match(/Loading…/g) ?? []).length, 3, 'attention, status and activity each say Loading…');
    assert.ok(!flat.includes('Nothing needs you'));
  });
});

// --- server -------------------------------------------------------------------

function fakeStatus(n: number): SystemStatus {
  return { generated_at: n } as unknown as SystemStatus;
}

describe('server — /system/status', () => {
  beforeEach(() => __resetSystemStatusForTests());

  it('boot prewarm: the first real request is served from the snapshot with no second collection', async () => {
    let runs = 0;
    const run = async () => { runs++; await sleep(20); return fakeStatus(1); };
    prewarmSystemStatus('repo', run);
    await sleep(60);
    const t0 = Date.now();
    const got = await getSystemStatus('repo', run);
    assert.ok(Date.now() - t0 < 15, 'answered immediately');
    assert.equal((got as unknown as { generated_at: number }).generated_at, 1);
    assert.equal(runs, 1);
  });

  it('a slow background refresh never delays a stale answer (second call is instant, one spawn)', async () => {
    let now = 0; let runs = 0;
    let release!: (s: SystemStatus) => void;
    const run = () => new Promise<SystemStatus>((r) => { runs++; release = r; });
    const first = getSystemStatus('repo', run, () => now);
    release(fakeStatus(1)); await first;
    now = CACHE_TTL_MS + 1;
    const t0 = Date.now();
    const stale = await getSystemStatus('repo', run, () => now); // starts the slow refresh
    const again = await getSystemStatus('repo', run, () => now);
    assert.ok(Date.now() - t0 < 15);
    assert.equal((stale as unknown as { generated_at: number }).generated_at, 1);
    assert.equal((again as unknown as { generated_at: number }).generated_at, 1);
    assert.equal(runs, 2, 'exactly one refresh in flight');
  });

  it('after a FAILED refresh the stale snapshot is served without respawning until the retry window passes', async () => {
    let now = 0; let runs = 0; let fail = false;
    const run = async () => { runs++; if (fail) throw new Error('collector broke'); return fakeStatus(1); };
    await getSystemStatus('repo', run, () => now);
    fail = true; now = CACHE_TTL_MS + 1;
    await getSystemStatus('repo', run, () => now); // kicks the failing refresh, serves stale
    await sleep(5);
    assert.equal(runs, 2);
    now += 1000;
    await getSystemStatus('repo', run, () => now);
    await getSystemStatus('repo', run, () => now);
    await sleep(5);
    assert.equal(runs, 2, 'no respawn inside the retry window');
    now += MIN_RETRY_AFTER_FAILURE_MS;
    await getSystemStatus('repo', run, () => now);
    await sleep(5);
    assert.equal(runs, 3, 'retried once the window has passed');
  });
});

describe('server — /system/attention lane read', () => {
  beforeEach(() => __resetLaneRowsCacheForTests());
  const row = (id: string): SystemLaneRow => ({ laneId: id, taskId: null, brief: null, state: 'failed', startedAt: null, lastTransitionAt: null, live: false, note: '' });

  it('a cold read that overruns its budget answers partial:true fast and still fills the cache for the next call', async () => {
    let calls = 0;
    const slowFetch = async () => { calls++; await sleep(80); return [row('x')]; };
    const t0 = Date.now();
    const cold = await cachedLaneRows(slowFetch, 1000, Date.now, 10);
    assert.ok(Date.now() - t0 < 60, 'bounded by the cold budget, not the 80 ms read');
    assert.equal(cold.partial, true, 'an empty answer from an expired budget is NOT-YET-KNOWN, not clean');
    assert.deepEqual(cold.rows, []);
    await sleep(120);
    const t1 = Date.now();
    const warm = await cachedLaneRows(slowFetch, 1000, Date.now, 10);
    assert.ok(Date.now() - t1 < 15);
    assert.equal(warm.partial, false);
    assert.deepEqual(warm.rows.map((r) => r.laneId), ['x']);
    assert.equal(calls, 1, 'one read served both');
  });

  it('GET /system/attention on a budget-expired cold read carries partial:true (never a bare empty list)', async () => {
    const deps: SystemSurfaceDeps = {
      paHomeDir: join(tmpdir(), 'vi-no-such-pa-home'),
      laneRead: { fetchFn: async () => { await sleep(80); return [row('lane-1')]; }, coldBudgetMs: 10 },
    };
    const res = await handleSystemAttention(deps);
    assert.equal(res.body.partial, true);
    await sleep(120);
    const after = await handleSystemAttention(deps);
    assert.equal(after.body.partial, undefined, 'the key is absent once the read has landed');
    assert.ok(JSON.stringify(after.body.attention).includes('lane-1'), 'the real lane failure shows up');
  });

  it('GET /system/failure waits for the real read and finds the lane failure (never a budget-capped 404)', async () => {
    const deps: SystemSurfaceDeps = {
      paHomeDir: join(tmpdir(), 'vi-no-such-pa-home'),
      laneRead: { fetchFn: async () => { await sleep(80); return [row('lane-2')]; }, coldBudgetMs: 10 },
    };
    // The attention id derives from the same input; learn it from a settled read first.
    const settled = await handleSystemAttention({ ...deps, readAsyncWorkFn: async () => [row('lane-2')] });
    const id = settled.body.attention.find((a) => JSON.stringify(a).includes('lane-2'))!.id;
    __resetLaneRowsCacheForTests();
    const t0 = Date.now();
    const res = await handleSystemFailure(id, deps);
    assert.ok(Date.now() - t0 >= 70, 'it awaited the 80 ms read rather than answering at the 10 ms budget');
    assert.equal(res.status, 200, JSON.stringify(res.body));
  });

  it('a stale snapshot is served at once while ONE background read refreshes it', async () => {
    let now = 0; let calls = 0; let n = 0;
    const fetchFn = async () => { calls++; await sleep(30); return [row('r' + (++n))]; };
    await cachedLaneRows(fetchFn, 1000, () => now, 500);
    now = LANE_CACHE_FRESH_MS + 1;
    const t0 = Date.now();
    const a = await cachedLaneRows(fetchFn, 1000, () => now, 500);
    const b = await cachedLaneRows(fetchFn, 1000, () => now, 500);
    assert.ok(Date.now() - t0 < 15);
    assert.deepEqual([a.rows[0].laneId, b.rows[0].laneId], ['r1', 'r1']);
    assert.equal(calls, 2, 'single flight');
    await sleep(60);
    now += 1;
    assert.equal((await cachedLaneRows(fetchFn, 1000, () => now, 500)).rows[0].laneId, 'r2');
  });

  it('a throwing read is fail-open: nothing cached, no throw — and it is NOT an all-clear', async () => {
    const out = await cachedLaneRows(async () => { throw new Error('boom'); }, 1000, Date.now, 50);
    assert.deepEqual(out.rows, []);
    assert.equal(out.partial, true, 'a failed cold read is not-known, never a clean empty list');
  });

  it('a failed read after a good one serves the last good rows and caches nothing new', async () => {
    let now = 0; let fail = false; let calls = 0;
    const fetchFn = async () => { calls++; if (fail) throw new Error('boom'); return [row('good')]; };
    await cachedLaneRows(fetchFn, 1000, () => now, 50);
    fail = true;
    now = 200_000; // ancient: waits for the read, which fails
    const out = await cachedLaneRows(fetchFn, 1000, () => now, 50);
    assert.deepEqual(out.rows.map((r) => r.laneId), ['good']);
    assert.equal(out.partial, false);
    fail = false;
    const again = await cachedLaneRows(fetchFn, 1000, () => now + 1, 50);
    assert.deepEqual(again.rows.map((r) => r.laneId), ['good']);
    assert.equal(calls, 3, 'the failure was not cached as a fresh success (the next call read again)');
  });

  it('GET /system/attention with a failing lane read answers partial:true, never throws or the all-clear', async () => {
    const deps: SystemSurfaceDeps = {
      paHomeDir: join(tmpdir(), 'vi-no-such-pa-home'),
      laneRead: { fetchFn: async () => { throw new Error('pa/dist did not load'); }, coldBudgetMs: 50 },
    };
    const res = await handleSystemAttention(deps);
    assert.equal(res.status, 200);
    assert.equal(res.body.partial, true);
  });
});

describe('server — /settings/models run-history scan', () => {
  it('the run-meta scan is cached per logs dir, while preferences stay fresh on every call', async () => {
    __resetObservedModelsCacheForTests();
    const home = mkdtempSync(join(tmpdir(), 'vi-models-'));
    try {
      const logs = join(home, 'logs', 'skill-a');
      mkdirSync(logs, { recursive: true });
      const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const meta = (m: string) => JSON.stringify({ worker: 'codex', extraArgs: ['--model', m] });
      writeFileSync(join(logs, `${day}-aaaa.meta`), meta('model-one'));
      writeFileSync(join(home, 'config.yaml'), 'workers:\n  - name: codex\n    priority: 1\n');
      const first = await buildSettingsModelsSnapshot({ home });
      const names = (s: Awaited<ReturnType<typeof buildSettingsModelsSnapshot>>) =>
        JSON.stringify(s).includes('model-one') + ':' + JSON.stringify(s).includes('model-two');
      assert.equal(names(first), 'true:false');
      writeFileSync(join(logs, `${day}-bbbb.meta`), meta('model-two'));
      const second = await buildSettingsModelsSnapshot({ home });
      assert.equal(names(second), 'true:false', 'history scan served from cache inside its TTL');
      __resetObservedModelsCacheForTests();
      const third = await buildSettingsModelsSnapshot({ home });
      assert.equal(names(third), 'true:true', 'a fresh scan sees the new run');
      // Preferences are NOT cached: a change between two calls is visible on the second.
      // Compare the prefs-derived summary, NOT the whole snapshot: generated_at differs
      // on every call, so a whole-snapshot notEqual passes even when prefs are cached
      // (proven with a memoized-prefs mutant, 2026-11-23 re-verify).
      const enabledCount = async () => (await buildSettingsModelsSnapshot({ home })).summary.clis_enabled;
      const before = await enabledCount();
      assert.equal(before, 1, 'the codex CLI starts enabled (no prefs file)');
      writeFileSync(join(home, 'model-prefs.json'), JSON.stringify({ cli: { codex: false }, model: {} }));
      assert.equal(await enabledCount(), 0, 'a prefs change shows on the very next call');
    } finally {
      __resetObservedModelsCacheForTests();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
