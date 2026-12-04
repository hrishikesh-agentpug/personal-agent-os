/**
 * Phone performance telemetry (shell v153): timings ride the EXISTING
 * diagnostic upload (public/app.js "Client diagnostic log" ring ->
 * POST /api/v1/client-logs). End-to-end over the REAL source: the diagnostic
 * section + the perf section + the real api() and pollTick() are sliced out
 * of public/app.js and executed verbatim against a controllable fake
 * PerformanceObserver, localStorage, clock and fetch. Nothing here restates a
 * field list: each assertion is an exact value computed from the entries fed
 * in, so it fails when the collector, the snapshot, the ring or the upload
 * path drifts.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox
const SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');

function sliceFn(name: string): string {
  const m = new RegExp(`\\n(?:async\\s+)?function ${name}\\(`).exec(SRC);
  assert.ok(m, `${name} not found in public/app.js`);
  const rest = SRC.slice(m.index + 1);
  const end = /\n(?:async\s+)?function \w+\(/.exec(rest.slice(1));
  return rest.slice(0, end ? 1 + end.index : rest.length);
}

/** The diagnostic ring + the perf section, contiguous in app.js — from
 *  CLIENT_LOG_MAX through clientPerfInit (the section ends at emptyBlock, the
 *  first helper after it; the old failed-send bar anchor retired with the
 *  unified composer 2026-10-24). */
function diagAndPerfSource(): string {
  const a = SRC.indexOf('const CLIENT_LOG_MAX');
  const b = SRC.indexOf('\nfunction emptyBlock(');
  assert.ok(a !== -1 && b > a, 'diagnostic + perf section not found in public/app.js');
  return SRC.slice(a, b);
}

const AsyncFunction = Object.getPrototypeOf(async function () { /* noop */ }).constructor as FunctionConstructor;

interface Entry { [k: string]: any }
interface Harness {
  h: any;               // the sliced functions + accessors
  ls: Map<string, string>;
  clock: { now: number; perf: number };
  fetches: { url: string; init: any }[];
  observers: { opts: any; cb: (l: any) => void }[];
  push: (type: string, ...entries: Entry[]) => void;
  ring: () => { events: { ts: string; level: string; msg: string }[]; pending: boolean };
  perfMsgs: () => any[];
  flush: () => Promise<void>;
  setToken: (t: string | null) => void;
  state: any;
  refreshCalls: { n: number; release: (() => void)[] };
}

async function harness(opts: { fetchResponses?: (clock: { now: number; perf: number }) => Entry[] } = {}): Promise<Harness> {
  const ls = new Map<string, string>();
  const localStorage = {
    getItem: (k: string) => (ls.has(k) ? ls.get(k)! : null),
    setItem: (k: string, v: string) => { ls.set(k, String(v)); },
  };
  const clock = { now: Date.parse('2026-10-21T12:00:00Z'), perf: 0 };
  class FakeDate extends Date { static now() { return clock.now; } }
  const fetches: { url: string; init: any }[] = [];
  const responses = opts.fetchResponses ? opts.fetchResponses(clock) : [];
  const fetch = async (url: string, init: any) => {
    fetches.push({ url, init });
    return responses.length ? responses.shift() : { ok: true, status: 200 };
  };
  const observers: { opts: any; cb: (l: any) => void }[] = [];
  class FakePO {
    cb: (l: any) => void;
    constructor(cb: (l: any) => void) { this.cb = cb; }
    observe(o: any) { observers.push({ opts: o, cb: this.cb }); }
  }
  let token: string | null = 'tok';
  const state: any = { view: 'conversation', awaitRoute: null, offline: false };
  const refreshCalls = { n: 0, release: [] as (() => void)[] };
  const perfStub = {
    now: () => clock.perf,
    getEntriesByType: () => [{ type: 'navigate', responseStart: 310.4, domContentLoadedEventEnd: 1500, loadEventEnd: 2100, transferSize: 4096 }],
    getEntriesByName: () => [{ startTime: 1800.2 }],
    memory: { usedJSHeapSize: 50 * 1048576 },
  };
  const navigator = {
    userAgent: 'Mozilla/5.0 (Linux; Android 15) VoiceInboxApp/1.2.5',
    connection: { effectiveType: '3g', rtt: 450, downlink: 1.2, saveData: false },
    deviceMemory: 4, hardwareConcurrency: 8, onLine: true,
    serviceWorker: { controller: {} },
  };
  const win = { innerWidth: 412, innerHeight: 915, devicePixelRatio: 2.625 };
  const doc = { hidden: false, visibilityState: 'visible', getElementsByTagName: () => new Array(321) };
  const apiErrorSrc = /class ApiError extends Error \{[\s\S]*?\n\}/.exec(SRC)?.[0];
  assert.ok(apiErrorSrc, 'ApiError class not found in app.js');
  const pollBusyDecl = /\nlet pollBusyAt = 0;[^\n]*\nlet pollToken = 0;\nlet pollDirty = false;[^\n]*/.exec(SRC);
  assert.ok(pollBusyDecl, 'pollBusyAt/pollToken/pollDirty declarations not found in app.js');
  // api()'s conditional-GET neighbours (RS3, v155): the cache declaration and
  // the real rememberConditional are spliced in — the store is per-factory so
  // each harness run starts cold.
  const condDecl = /\nconst CONDITIONAL_CACHE_MAX = 4;\s*\nconst conditionalCache = new Map\(\);/.exec(SRC);
  assert.ok(condDecl, 'conditional cache declarations not found in app.js');

  const factory = new AsyncFunction(
    'localStorage', 'fetch', 'Date', 'performance', 'PerformanceObserver', 'navigator', 'window', 'document',
    'setInterval', 'getToken', 'API', 'SHELL_VERSION', 'state', 'pollRoute', 'refreshConversation',
    'refreshConversations', 'isSplitViewport', 'clearSession', 'showLogin', 'showNotice', 'clearNotice',
    'describeFetchFailure', 'updateAndReload',
    `${apiErrorSrc}\n${diagAndPerfSource()}\n${condDecl[0]}\n${sliceFn('rememberConditional')}\n${pollBusyDecl[0]}\n${sliceFn('pollTick')}\n${sliceFn('api')}\n` +
    `return { clientPerfInit, clientPerfSnapshot, clientPerfMaybeUpload, clientLogPerfAppend, clientLogSendNow,
       clientLogRead, pollTick, api, perfAfterRender,
       setPerfOpen: (v) => { perfOpen = v; }, acc: () => perfAcc, ApiError };`,
  );
  const h = await (factory as any)(
    localStorage, fetch, FakeDate, perfStub, FakePO, navigator, win, doc,
    () => 1, () => token, '/api/v1', 'v153', state,
    async () => {},
    () => { refreshCalls.n++; return new Promise<void>((r) => { refreshCalls.release.push(r); }); },
    async () => {}, () => false, () => {}, () => {}, () => {}, () => {}, () => 'fetch failed',
    () => {}, // updateAndReload — the shell-version trigger is not the unit under test
  );
  const out: Harness = {
    h, ls, clock, fetches, observers, state, refreshCalls,
    push: (type, ...entries) => {
      const o = observers.filter((x) => x.opts.type === type);
      assert.ok(o.length > 0, `no observer registered for ${type}`);
      for (const x of o) x.cb({ getEntries: () => entries });
    },
    ring: () => {
      const raw = ls.get('vi.clientLog');
      return raw ? JSON.parse(raw) : { events: [], pending: false };
    },
    perfMsgs: () => out.ring().events.filter((e) => e.level === 'perf').map((e) => JSON.parse(e.msg.slice(5))),
    flush: async () => { await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0)); },
    setToken: (t) => { token = t; },
  };
  return out;
}

async function boot(): Promise<Harness> {
  const t = await harness();
  t.h.clientPerfInit();
  return t;
}

/** A realistic resource-timing entry: wait/ttfb/dl in ms, sizes in KB. */
function res(name: string, startTime: number, o: { wait: number; ttfb: number; dl: number; kb: number; dkb: number; conn?: boolean }): Entry {
  const requestStart = startTime + o.wait;
  const responseStart = requestStart + o.ttfb;
  return {
    name, startTime, duration: o.wait + o.ttfb + o.dl, requestStart, responseStart,
    responseEnd: responseStart + o.dl,
    connectStart: o.conn ? startTime + 1 : 0, connectEnd: o.conn ? startTime + 101 : 0,
    transferSize: o.kb * 1024, encodedBodySize: o.kb * 1024, decodedBodySize: o.dkb * 1024,
  };
}

const ORIGIN = 'https://relay.example.test';
const LIST = ORIGIN + '/api/v1/conversations?view=recent';
const DETAIL = ORIGIN + '/api/v1/conversations/vi-128e8a362144';

describe('client perf telemetry — real app.js source, fake observers/clock/network', () => {
  it('end to end: observer entries -> one perf event in the ring -> carried by the diagnostic upload', async () => {
    const t = await boot();
    // Every collector registered with the entry type it needs.
    const types = t.observers.map((o) => o.opts.type).sort();
    assert.deepEqual(types, ['event', 'longtask', 'resource']);
    assert.equal(t.observers.find((o) => o.opts.type === 'resource')!.opts.buffered, true);
    assert.equal(t.observers.find((o) => o.opts.type === 'event')!.opts.durationThreshold, 100);

    t.push('resource',
      res(LIST, 1000, { wait: 10, ttfb: 800, dl: 50, kb: 73, dkb: 400, conn: true }),
      res(LIST, 5000, { wait: 10, ttfb: 800, dl: 50, kb: 73, dkb: 400 }),
      res(LIST, 9000, { wait: 10, ttfb: 800, dl: 50, kb: 73, dkb: 400 }),
      res(DETAIL, 6000, { wait: 20, ttfb: 300, dl: 1500, kb: 513, dkb: 1024 }),
      res(ORIGIN + '/styles.css', 100, { wait: 1, ttfb: 5, dl: 5, kb: 9, dkb: 9 }), // not an API call: ignored
    );
    t.push('longtask', { duration: 220 });
    t.push('event', {
      name: 'pointerup', duration: 340, startTime: 9000, processingStart: 9060,
      target: { tagName: 'BUTTON', className: 'recap-item-header act', textContent: 'SECRET BUTTON TEXT' },
    });
    t.clock.perf = 120000;

    assert.equal(t.h.clientPerfSnapshot('manual'), true);
    const ring = t.ring();
    assert.equal(ring.events.length, 1);
    assert.equal(ring.events[0].level, 'perf');
    assert.ok(ring.events[0].msg.startsWith('perf '));
    assert.ok(ring.events[0].msg.length <= 1900, `msg ${ring.events[0].msg.length} chars`);
    assert.equal(ring.pending, false, 'a snapshot alone never marks the ring pending');

    const snap = JSON.parse(ring.events[0].msg.slice(5));
    assert.equal(snap.v, 1);
    assert.equal(snap.why, 'manual');
    assert.equal(snap.w, 120);
    assert.deepEqual(Object.keys(snap.req).sort(), ['/conversations', '/conversations/:id']);
    assert.deepEqual(snap.req['/conversations'], {
      n: 3, p50: 860, p95: 860, max: 860, ttfb50: 800, dl50: 50, wait50: 10, kb50: 73, dkb50: 400, nc: 1, nd: 0,
    });
    assert.deepEqual(snap.req['/conversations/:id'], {
      n: 1, p50: 1820, p95: 1820, max: 1820, ttfb50: 300, dl50: 1500, wait50: 20, kb50: 513, dkb50: 1024, nc: 0, nd: 0,
    });
    assert.deepEqual(snap.slow.map((s: any) => [s.p, s.ms, s.ttfb, s.dl, s.kb, s.at]), [
      ['/conversations/:id', 1820, 300, 1500, 513, 6],
      ['/conversations', 860, 800, 50, 73, 1],
      ['/conversations', 860, 800, 50, 73, 5],
    ]);
    assert.deepEqual(snap.lt, { n: 1, sum: 220, max: 220 });
    assert.deepEqual(snap.ev, { n: 1, top: [{ t: 'pointerup', ms: 340, delay: 60, tg: 'button.recap-item-header' }] });
    assert.deepEqual(snap.poll, { t: 0, s: 0 });
    assert.equal(snap.scr, '412x915@2.625');
    assert.equal(snap.mem, 4);
    assert.equal(snap.cpu, 8);
    assert.equal(snap.heap, 50);
    assert.deepEqual(snap.net, { et: '3g', rtt: 450, dl: 1.2, sd: false });
    assert.equal(snap.up, 120);
    assert.deepEqual(snap.nav, { type: 'navigate', ttfb: 310, dcl: 1500, load: 2100, tsize: 4096 });
    assert.equal(snap.fcp, 1800);
    assert.equal(snap.sw, 1);

    // The window reset: a second quiet window produces nothing.
    assert.equal(t.h.clientPerfSnapshot('window'), false);

    // Upload: the real clientLogSendNow over the real ring.
    t.clock.perf = 130000;
    assert.equal(await t.h.clientLogSendNow(), true);
    assert.equal(t.fetches.length, 1);
    assert.ok(t.fetches[0].url.endsWith('/client-logs'));
    const bodyText = t.fetches[0].init.body as string;
    assert.ok(bodyText.length < 64 * 1024, `body ${bodyText.length} bytes`);
    const body = JSON.parse(bodyText);
    assert.ok(body.events.some((e: any) => e.level === 'perf' && e.msg === ring.events[0].msg),
      'the perf event rides the upload');
    assert.equal(body.context.shell, 'v153');
    assert.deepEqual(t.ring().events, [], 'a 2xx clears the ring');
  });

  it('oversize: 200 distinct paths trim the msg to <= 1900 chars and it stays valid JSON', async () => {
    {
      // The 8 heaviest paths also get a JSON-read timing (jmax/javg), which fattens each key.
      const t = await harness({ fetchResponses: (c) => Array.from({ length: 8 }, () => ({
        ok: true, status: 200, json: async () => { c.perf += 120; return { ok: true }; },
      })) });
      t.h.clientPerfInit();
      const pathOf = (i: number) => {
        const p = String(i).padStart(3, '0');
        return `/s${p}xxxxxxxxxxxxx/t${p}yyyyyyyyyyyyy/z${p}wwwwwwwwwwwww`;
      };
      for (let i = 192; i < 200; i++) await t.h.api(pathOf(i));
      const entries: Entry[] = [];
      for (let i = 0; i < 200; i++) {
        entries.push(res(`${ORIGIN}/api/v1${pathOf(i)}`, i * 10,
          { wait: 12345, ttfb: 23456 + i, dl: 34567, kb: 123456, dkb: 234567, conn: true }));
      }
      t.push('resource', ...entries);
      t.clock.perf = 60000;
      assert.equal(t.h.clientPerfSnapshot('window'), true);
      const e = t.ring().events[0];
      assert.ok(e.msg.length <= 1900, `msg ${e.msg.length} chars`);
      const snap = JSON.parse(e.msg.slice(5)); // still valid JSON
      const keys = Object.keys(snap.req);
      assert.ok(keys.length >= 3 && keys.length <= 5, `trim must have shed keys, kept ${keys.length}`);
      assert.equal(snap.slow, undefined, 'the slowest-requests list goes first');
      // The kept keys are the heaviest ones (largest total duration).
      assert.ok(keys.includes(pathOf(199).slice(0, 60)));
    }
  });

  it('ring byte cap: perf events are shed oldest-first, the newest survives, other events outlive them', async () => {
    const t = await boot();
    t.ls.set('vi.clientLog', JSON.stringify({
      events: [{ ts: 't0', level: 'error', msg: 'server error 504 GET /x' }], pending: false,
    }));
    for (let i = 0; i < 100; i++) t.h.clientLogPerfAppend(`perf {"i":${i},"pad":"${'x'.repeat(1700)}"}`);
    const raw = t.ls.get('vi.clientLog')!;
    assert.ok(raw.length <= 56 * 1024, `ring ${raw.length} bytes`);
    const env = t.ring();
    assert.ok(env.events[env.events.length - 1].msg.startsWith('perf {"i":99,'), 'newest perf event survives');
    assert.ok(env.events.some((e) => e.level === 'error'), 'the error breadcrumb outlives older perf events');
    assert.ok(env.events.length < 101, 'older perf events were shed');
    assert.equal(env.pending, false, 'append never sets pending');
  });

  it('throttle: two hides inside 20 minutes cause exactly one /client-logs upload', async () => {
    const t = await boot();
    const hide = async () => {
      t.push('resource', res(LIST, 1000, { wait: 5, ttfb: 400, dl: 20, kb: 73, dkb: 80 }));
      t.clock.perf += 60000;
      t.h.clientPerfSnapshot('hide');
      const started = t.h.clientPerfMaybeUpload(true);
      await t.flush();
      return started;
    };
    assert.equal(await hide(), true);
    assert.equal(t.fetches.length, 1);
    assert.equal(t.fetches[0].init.keepalive, true);
    t.clock.now += 10 * 60 * 1000;
    assert.equal(await hide(), false, 'second hide 10 min later is throttled');
    assert.equal(t.fetches.length, 1, 'exactly one upload');
    t.clock.now += 11 * 60 * 1000; // 21 min after the first
    assert.equal(await hide(), true);
    assert.equal(t.fetches.length, 2);
  });

  it('keepalive upload never exceeds 40000 chars of events', async () => {
    const t = await boot();
    const events: Entry[] = [];
    for (let i = 0; i < 40; i++) events.push({ ts: 't', level: 'perf', msg: 'perf ' + 'x'.repeat(1800) });
    t.ls.set('vi.clientLog', JSON.stringify({ events, pending: true }));
    t.h.clientPerfMaybeUpload(true); // no last-upload stamp + perf events present -> keepalive upload
    await t.flush();
    assert.equal(t.fetches.length, 1);
    const sentEvents = JSON.parse(t.fetches[0].init.body).events;
    assert.ok(JSON.stringify(sentEvents).length <= 40000, `sent ${JSON.stringify(sentEvents).length}`);
    assert.ok(sentEvents.length < 40);
    assert.ok(t.ring().events.length === 40 - sentEvents.length, 'older events stay for the next upload');
  });

  it('pollTick guard: an in-flight tick makes the next one skip, and the guard releases afterwards', async () => {
    const t = await boot();
    t.state.view = 'conversation';
    const first = t.h.pollTick(); // its refresh never resolves
    await t.flush();
    await t.h.pollTick();         // must return immediately, not pile up
    assert.equal(t.refreshCalls.n, 1, 'exactly one refresh in flight');
    assert.equal(t.h.acc().pollSkipped, 1);
    assert.equal(t.h.acc().pollTicks, 1);
    t.refreshCalls.release[0]();
    await first;
    t.h.pollTick();               // guard released: a new tick executes
    await t.flush();
    assert.equal(t.refreshCalls.n, 2);
    assert.equal(t.h.acc().pollTicks, 2);
  });

  it('pollTick guard: a hung first tick cannot block forever; a stale tick settling never frees a newer tick', async () => {
    const t = await boot();
    t.state.view = 'conversation';
    const first = t.h.pollTick();            // refresh #0 never settles (until released below)
    await t.flush();
    t.clock.now += 5000;
    await t.h.pollTick();                    // +5 s: still guarded, skipped
    assert.equal(t.refreshCalls.n, 1);
    assert.equal(t.h.acc().pollSkipped, 1);
    t.clock.now += 16000;                    // +21 s: takes over
    const third = t.h.pollTick();
    await t.flush();
    assert.equal(t.refreshCalls.n, 2, 'the third tick ran');
    assert.equal(t.h.acc().pollTicks, 2);
    t.refreshCalls.release[0]();             // the stale first tick settles late
    await first;
    t.clock.now += 1000;
    await t.h.pollTick();                    // the newer tick (#3) still running: its guard must still hold
    assert.equal(t.refreshCalls.n, 2, 'stale settle did not free the newer tick guard');
    assert.equal(t.h.acc().pollSkipped, 2);
    t.refreshCalls.release[1]();
    await third;
    t.h.pollTick();                          // the newest tick released its own guard
    await t.flush();
    assert.equal(t.refreshCalls.n, 3);
  });

  it('non-keepalive upload sheds the oldest events to <= 56000 chars and keeps the newest', async () => {
    const t = await boot();
    // Small events so the ring (capped at 57344 bytes on append) lands between 56000 and 57344:
    // only the upload's own shed loop can bring the body under 56000.
    const events: Entry[] = [];
    for (let i = 0; i < 190; i++) events.push({ ts: 't', level: 'perf', msg: `perf {"i":${i},"pad":"${'x'.repeat(270)}"}` });
    assert.ok(JSON.stringify(events).length > 60000, 'fixture is ~60 KB');
    t.ls.set('vi.clientLog', JSON.stringify({ events, pending: true }));
    assert.equal(await t.h.clientLogSendNow(), true);
    assert.equal(t.fetches.length, 1);
    const sent = JSON.parse(t.fetches[0].init.body).events;
    assert.ok(JSON.stringify(sent).length <= 56000, `sent ${JSON.stringify(sent).length}`);
    assert.ok(JSON.stringify(sent).length > 50000, 'only the excess was shed');
    assert.ok(sent.some((e: any) => e.msg.startsWith('perf {"i":189,')), 'newest ring event kept');
    assert.ok(t.ring().events.length > 0, 'the shed events stay in the ring for the next upload');
  });

  it('perfKey masks rq-/s- style ids; a stale pending open (>15 s) records nothing', async () => {
    const t = await boot();
    t.push('resource', res(`${ORIGIN}/api/v1/auth-requests/rq-0123456789ab/refresh-link`, 100, { wait: 5, ttfb: 50, dl: 5, kb: 1, dkb: 1 }));
    t.clock.perf = 1000;
    t.h.setPerfOpen({ v: 'conv', t0: 1000 });
    t.clock.perf = 17000;
    t.h.perfAfterRender('conv', 16990, 3);
    assert.deepEqual(t.h.acc().opens, []);
    t.clock.perf = 20000;
    t.h.clientPerfSnapshot('manual');
    const snap = t.perfMsgs()[0];
    assert.deepEqual(Object.keys(snap.req), ['/auth-requests/:id/refresh-link']);
    assert.equal(snap.open, undefined);
  });

  it('api(): cf-ray colo counts, a response without headers is counted not thrown, JSON read time recorded', async () => {
    const mk = (clock: { perf: number }, ray: string | null, withHeaders = true): Entry => ({
      ok: true, status: 200,
      json: async () => { clock.perf += 120; return { ok: true, conversations: [] }; },
      ...(withHeaders ? { headers: { get: (k: string) => (k === 'cf-ray' ? ray : null) } } : {}),
    });
    const t = await harness({ fetchResponses: (c) => [
      mk(c, 'abc123-SJC'), mk(c, 'abc123-SJC'), mk(c, 'abc123-SJC'), mk(c, 'abc123-BOM'), mk(c, null, false),
    ] });
    t.h.clientPerfInit();
    for (let i = 0; i < 5; i++) await t.h.api('/conversations?view=recent'); // the 5th has no headers object
    assert.equal(t.clock.perf, 600, 'five json() reads of 120 ms');
    t.clock.perf = 1000;
    assert.equal(t.h.clientPerfSnapshot('manual'), true);
    const snap = t.perfMsgs()[0];
    assert.deepEqual(snap.colo, { SJC: 3, BOM: 1 });
    assert.equal(snap.cn, 1);
    assert.deepEqual(snap.req['/conversations'], {
      n: 0, p50: 0, p95: 0, max: 0, ttfb50: 0, dl50: 0, wait50: 0, kb50: 0, dkb50: 0, nc: 0, nd: 0, jmax: 120, javg: 120,
    });
  });

  it('render + view-open: a pending open resolves on the first matching render; a mismatched view does not', async () => {
    const t = await boot();
    t.clock.perf = 1000;
    t.h.setPerfOpen({ v: 'conv', t0: 1000 });
    t.clock.perf = 1010;
    const r0 = t.clock.perf;
    t.clock.perf = 1060;
    t.h.perfAfterRender('list', r0, 12); // wrong view: render counted, open stays pending
    assert.deepEqual(t.h.acc().opens, []);
    t.h.perfAfterRender('conv', r0, 7);
    t.clock.perf = 2000;
    t.h.clientPerfSnapshot('manual');
    const s = t.perfMsgs()[0];
    assert.deepEqual(s.rend.conv, { n: 1, sum: 50, max: 50, tasks: 7, nodes: 321 });
    assert.equal(s.rend.list.n, 1);
    assert.deepEqual(s.open, [{ v: 'conv', ms: 60, tasks: 7 }]);
    assert.equal(s.bootList, 1060, 'first list render completion since navigation start');
  });

  it('privacy: nothing fed in as text, titles or ids reaches a perf msg', async () => {
    const t = await boot();
    t.push('resource',
      res(`${ORIGIN}/api/v1/conversations/vi-128e8a362144/Secret-Title-Words-abcdefghij?q=Private%20Recipe`, 100,
        { wait: 5, ttfb: 50, dl: 5, kb: 1, dkb: 1 }));
    t.push('event', {
      name: 'click', duration: 300, startTime: 10, processingStart: 20,
      target: { tagName: 'DIV', className: 'row', textContent: 'Grandma Private Recipe', id: 'vi-128e8a362144', title: 'Secret Title' },
    });
    t.push('event', { name: 'click', duration: 150, startTime: 10, processingStart: 20, target: null });
    t.clock.perf = 1000;
    t.h.clientPerfSnapshot('manual');
    const all = t.ring().events.map((e) => e.msg).join('\n');
    for (const s of ['Private', 'Recipe', 'Secret', 'Grandma', 'vi-128e8a362144', 'abcdefghij']) {
      assert.ok(!all.includes(s), `perf msg leaked ${s}: ${all}`);
    }
    const snap = t.perfMsgs()[0];
    assert.ok(snap.req['/conversations/:id/:tok'], 'ids and long tokens are normalised');
    assert.deepEqual(snap.ev.top.map((x: any) => x.tg), ['div.row', '']);
  });

  it('wiring pins: hide order, manual snapshot, render + open hooks, json timing scope, poll guard', () => {
    const vis = sliceFn('applyVisibility');
    const iSnap = vis.indexOf("clientPerfSnapshot('hide')");
    const iUp = vis.indexOf('clientPerfMaybeUpload(true)');
    const iFlush = vis.indexOf('clientLogFlush()');
    assert.ok(iSnap !== -1 && iSnap < iUp && iUp < iFlush, 'hide: snapshot, then perf upload, then the plain flush');
    assert.ok(sliceFn('clientLogSendNow').includes("clientPerfSnapshot('manual')"));
    assert.ok(sliceFn('boot').trimStart().replace(/^[^\n]*\n/, '').trimStart().startsWith('clientPerfInit();'),
      'clientPerfInit is the first statement of boot()');
    assert.ok(sliceFn('renderView').includes('perfOpen = {'));
    assert.ok(/perfAfterRender\('conv'/.test(sliceFn('refreshConversation')));
    assert.ok(/perfAfterRender\('list'/.test(sliceFn('refreshConversations')));
    assert.ok(sliceFn('api').includes('try { body = await res.json(); } catch'), 'res.json() semantics unchanged');
    assert.match(sliceFn('pollTick'), /pollBusyAt && Date\.now\(\) - pollBusyAt < 20000\) \{ perfAcc\.pollSkipped\+\+; pollDirty = true; return; \}[\s\S]*finally \{\s*if \(pollToken === myToken\) \{\s*pollBusyAt = 0;/);
  });
});
