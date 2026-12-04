/**
 * AF-02 (audit-fix wave): a change frame that arrives while a poll refresh is
 * in flight must not be dropped. One tick in flight at a time; skipped ticks
 * mark the view dirty and the newest tick runs ONE trailing tick when it
 * settles (unless the page is hidden); the socket's onopen runs one catch-up
 * pollTick. Harness per the brief: the REAL sliced pollTick from public/app.js
 * (sliceFn idiom that walks back over `async `, ws-client.test.ts:15-23), a
 * fake clock, hand-released refresh promises.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = join(TEST_DIR, '..', '..');
const APP_SRC = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');

function sliceFn(s: string, name: string): string {
  const idx = s.indexOf(`function ${name}(`);
  assert.ok(idx !== -1, `${name} not found in public/app.js`);
  const start = s.slice(0, idx).endsWith('async ') ? idx - 6 : idx;
  const rest = s.slice(start);
  const m = /\n(?:async )?function \w+\(/.exec(rest.slice(1));
  const end = m ? 1 + m.index : rest.length;
  return rest.slice(0, end);
}

/** Tolerant declaration splice: matches two or (after AF-02) three decls, so
 *  the red run fails on BEHAVIOUR, never on a missing line. */
const DECLS_RE = /\nlet pollBusyAt = 0;[^\n]*\nlet pollToken = 0;[^\n]*(?:\nlet pollDirty = false;[^\n]*)?/;

const AsyncFunctionCtor = (async function () {}).constructor as unknown as new (
  ...args: string[]
) => (...a: unknown[]) => Promise<Record<string, unknown>>;

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
};

interface PollHarness {
  now: { value: number };
  document: { hidden: boolean };
  pending: Array<() => void>;
  count: () => number;
  release: (i: number) => void;
  skipped: () => number;
  tick: () => Promise<void>;
}

function makePollHarness(): PollHarness {
  const now = { value: 1_000_000 };
  const pending: Array<() => void> = [];
  let count = 0;
  const refreshConversation = (): Promise<void> =>
    new Promise<void>((resolve) => {
      count += 1;
      pending.push(resolve);
    });
  const refreshConversations = async (): Promise<void> => {};
  const pollRoute = async (): Promise<void> => {};
  const perfAcc = { pollTicks: 0, pollSkipped: 0 };
  const state = { view: 'conversation', awaitRoute: false };
  const document = { hidden: false };
  const isSplitViewport = (): boolean => false;
  const DateShim = { now: (): number => now.value };

  const declMatch = DECLS_RE.exec(APP_SRC);
  assert.ok(declMatch, 'pollBusyAt/pollToken(/pollDirty) declarations not found in app.js');
  const factory = new AsyncFunctionCtor(
    'Date',
    'document',
    'state',
    'perfAcc',
    'pollRoute',
    'refreshConversation',
    'refreshConversations',
    'isSplitViewport',
    `${declMatch[0]}\n${sliceFn(APP_SRC, 'pollTick')}\nreturn { pollTick };`
  );

  let exposedPromise: Promise<Record<string, unknown>> | null = null;
  const tick = async (): Promise<void> => {
    if (exposedPromise === null) {
      exposedPromise = factory(
        DateShim,
        document,
        state,
        perfAcc,
        pollRoute,
        refreshConversation,
        refreshConversations,
        isSplitViewport
      );
    }
    const exposed = (await exposedPromise) as { pollTick: () => Promise<void> };
    return exposed.pollTick();
  };
  return {
    now,
    document,
    pending,
    count: () => count,
    release: (i: number) => pending[i](),
    skipped: () => perfAcc.pollSkipped,
    tick,
  };
}

describe('pollTick — mid-refresh change is never dropped (AF-02)', () => {
  it('PD1: a change that arrives mid-refresh is not dropped', async () => {
    const h = makePollHarness();
    const p1 = h.tick();
    h.now.value = 2_000_000;
    const p2 = h.tick(); // skipped — one tick already in flight
    await p2;
    assert.equal(h.count(), 1, 'the skipped tick must not start a refresh');
    h.release(0);
    await p1;
    await flush();
    assert.equal(h.count(), 2, 'the trailing tick must run exactly one more refresh');
    h.release(1);
    await flush();
    assert.equal(h.count(), 2, 'no further ticks after the trailing one');
  });

  it('PD2: no skipped tick, no trailing tick', async () => {
    const h = makePollHarness();
    const p1 = h.tick();
    await flush(); // let the sandbox's pollTick body start its refresh
    assert.equal(h.count(), 1);
    h.release(0);
    await p1;
    await flush();
    assert.equal(h.count(), 1, 'a clean tick runs no trailing refresh');
  });

  it('PD3: a takeover tick covers an earlier skip', async () => {
    const h = makePollHarness();
    const p1 = h.tick(); // hangs
    await flush(); // tick 1's body has run: pollBusyAt = now (1_000_000)
    h.now.value += 5_000;
    const p2 = h.tick(); // skipped (inside the 20 s window)
    await p2;
    h.now.value += 16_000; // 21 s after tick 1 started — takeover
    const p3 = h.tick(); // takes over: fresh token, resets the dirty mark
    await flush(); // let tick 3's body start its refresh
    assert.equal(h.count(), 2);
    h.release(0); // stale token: frees nothing, trails nothing
    await p1;
    h.release(1); // the takeover's refresh
    await p3;
    await flush();
    assert.equal(h.count(), 2, 'the takeover covered the earlier skip');
  });

  it('PD4: a hidden page runs no trailing tick', async () => {
    const h = makePollHarness();
    const p1 = h.tick();
    const p2 = h.tick(); // skipped — marks dirty
    await p2;
    assert.equal(h.skipped(), 1);
    h.document.hidden = true;
    h.release(0);
    await p1;
    await flush();
    assert.equal(h.count(), 1, 'a hidden page runs no trailing refresh');
  });
});

// PD5 — the socket's open catches up once (harness copied from ws-client.test.ts,
// makeEnv/build2 — NOT imported, per the brief).

interface FakeSocket {
  url: string;
  readyState: number;
  onopen: ((e?: unknown) => void) | null;
  onmessage: ((e: unknown) => void) | null;
  onclose: ((e?: unknown) => void) | null;
  onerror: ((e?: unknown) => void) | null;
  sent: string[];
  closed: boolean;
  send: (d: string) => void;
  close: () => void;
}

function makeEnv(): Record<string, unknown> & { pollTickCalls: number; wsUrls: string[]; sockets: FakeSocket[] } {
  const env: any = {
    intervals: [],
    timeouts: [],
    clearedIntervals: [],
    clearedTimeouts: [],
    pollTickCalls: 0,
    updateAndReloadCalls: 0,
    startPollingCalls: 0,
    wsUrls: [],
    sockets: [],
    now: 1_000_000,
    _nextId: 1,
  };
  env.getToken = () => 'tok-abc';
  env.document = { hidden: false };
  env.location = { protocol: 'https:', host: 'example.com', hostname: 'example.com' };
  env.Date = Object.assign(function (this: unknown) {
    return new Date(env.now);
  }, { now: () => env.now });
  env.setInterval = (cb: unknown, ms: number) => {
    const id = env._nextId++;
    env.intervals.push({ cb, ms, id });
    return id;
  };
  env.clearInterval = (id: number) => {
    env.clearedIntervals.push(id);
  };
  env.setTimeout = (cb: unknown, ms: number) => {
    const id = env._nextId++;
    env.timeouts.push({ cb, ms, id });
    return id;
  };
  env.clearTimeout = (id: number) => {
    env.clearedTimeouts.push(id);
  };
  function WebSocketCtor(url: string): FakeSocket {
    const sock: FakeSocket = {
      url,
      readyState: 1,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      sent: [],
      closed: false,
      send(d: string) {
        sock.sent.push(d);
      },
      close() {
        sock.closed = true;
      },
    };
    env.wsUrls.push(url);
    env.sockets.push(sock);
    return sock;
  }
  env.WebSocket = WebSocketCtor;
  env.window = { WebSocket: WebSocketCtor };
  env.API = '/api/v1';
  env.SHELL_VERSION = 'v216';
  env.POLL_MS = 30000;
  env.WS_KEEPALIVE_MS = 25000;
  env.WS_DEAD_MS = 35000;
  env.WS_STALE_SILENCE_MS = 600000;
  return env;
}

function build2(env: Record<string, unknown>): { connectStream: () => void } {
  env.startPollingCalls = 0;
  const spSlice = sliceFn(APP_SRC, 'startPolling').replace(
    'function startPolling() {',
    'function startPolling() { env.startPollingCalls = (env.startPollingCalls||0)+1;'
  );
  // sync constructor: ws-client's build2 uses new Function, and the body is
  // synchronous — an async constructor would return a Promise, not the API.
  const SyncFunctionCtor = function () {}.constructor as unknown as new (
    ...args: string[]
  ) => (...a: unknown[]) => Record<string, unknown>;
  const factory = new SyncFunctionCtor(
    'env',
    `
    const { getToken, document, location, window, WebSocket, Date, setInterval, clearInterval, setTimeout, clearTimeout } = env;
    const API = env.API;
    const SHELL_VERSION = env.SHELL_VERSION;
    const pollTick = () => { env.pollTickCalls = (env.pollTickCalls||0)+1; return Promise.resolve(); };
    const updateAndReload = () => { env.updateAndReloadCalls = (env.updateAndReloadCalls||0)+1; };
    let pollTimer = null;
    let wsSocket = null;
    let lastWsFrameAt = 0;
    let lastNudgeAt = 0;
    let wsReconnectAttempt = 0;
    let wsKeepaliveTimer = null;
    let wsReconnectTimer = null;
    const POLL_MS = env.POLL_MS;
    const WS_KEEPALIVE_MS = env.WS_KEEPALIVE_MS;
    const WS_DEAD_MS = env.WS_DEAD_MS;
    const WS_STALE_SILENCE_MS = env.WS_STALE_SILENCE_MS;
    ${sliceFn(APP_SRC, 'disconnectStream')}
    ${spSlice}
    ${sliceFn(APP_SRC, 'stopPolling')}
    ${sliceFn(APP_SRC, 'wsScheduleReconnect')}
    ${sliceFn(APP_SRC, 'connectStream')}
    env._get = () => ({ wsSocket, lastWsFrameAt, lastNudgeAt, wsReconnectAttempt, wsKeepaliveTimer, wsReconnectTimer, pollTimer });
    env._set = (k, v) => {
      if (k==='wsSocket') wsSocket = v;
      if (k==='lastWsFrameAt') lastWsFrameAt = v;
      if (k==='lastNudgeAt') lastNudgeAt = v;
      if (k==='wsReconnectAttempt') wsReconnectAttempt = v;
      if (k==='wsKeepaliveTimer') wsKeepaliveTimer = v;
      if (k==='wsReconnectTimer') wsReconnectTimer = v;
      if (k==='pollTimer') pollTimer = v;
    };
    env.connectStream = connectStream;
    env.disconnectStream = disconnectStream;
    env.startPolling = () => { env.startPollingCalls++; startPolling(); };
    env.stopPolling = stopPolling;
    env.wsScheduleReconnect = wsScheduleReconnect;
    return { connectStream, disconnectStream, startPolling: env.startPolling, stopPolling, wsScheduleReconnect };
    `
  );
  return factory(env) as unknown as { connectStream: () => void };
}

describe('connectStream onopen — the open catches up (AF-02)', () => {
  it('PD5: the socket open runs exactly one pollTick', async () => {
    const env = makeEnv();
    const api = build2(env);
    api.connectStream();
    const sock = env.sockets[0];
    assert.ok(sock, 'socket created');
    env.pollTickCalls = 0;
    sock.onopen!();
    assert.equal(env.pollTickCalls, 1, 'the open runs one catch-up pollTick');
  });
});
