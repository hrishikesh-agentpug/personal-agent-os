// ws-client.test.ts — WP-B PWA client swap (vm harness)
// Cases (a)-(f) per SPEC §2 WP-B point 6. Drives the REAL sliced functions
// out of public/app.js (app-steer-default idiom), never a hand copy.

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

interface FakeSocket {
  url: string;
  readyState: number;
  onopen: ((e?: any) => void) | null;
  onmessage: ((e: any) => void) | null;
  onclose: ((e?: any) => void) | null;
  onerror: ((e?: any) => void) | null;
  sent: string[];
  closed: boolean;
  send: (d: string) => void;
  close: () => void;
}

interface Env {
  API: string;
  SHELL_VERSION: string;
  POLL_MS: number;
  WS_KEEPALIVE_MS: number;
  WS_DEAD_MS: number;
  WS_STALE_SILENCE_MS: number;
  getToken: () => string | null;
  document: { hidden: boolean };
  location: { protocol: string; host: string; hostname: string };
  window: { WebSocket: any };
  WebSocket: any;
  Date: DateConstructor;
  setInterval: (cb: () => void, ms: number) => number;
  clearInterval: (id: number) => void;
  setTimeout: (cb: () => void, ms: number) => number;
  clearTimeout: (id: number) => void;
  intervals: { cb: () => void; ms: number; id: number }[];
  timeouts: { cb: () => void; ms: number; id: number }[];
  clearedIntervals: number[];
  clearedTimeouts: number[];
  pollTickCalls: number;
  updateAndReloadCalls: number;
  startPollingCalls: number;
  pollTick: () => Promise<void>;
  updateAndReload: () => void;
  _get: () => any;
  _set: (k: string, v: any) => void;
  wsUrls: string[];
  sockets: FakeSocket[];
  now: number;
  lastNudgeAtSetter: (v: number) => void;
  getLastNudgeAt: () => number;
}

function makeHarness(env: Env) {
  let timerId = 1;
  env.intervals = [];
  env.timeouts = [];
  env.clearedIntervals = [];
  env.clearedTimeouts = [];
  env.pollTickCalls = 0;
  env.updateAndReloadCalls = 0;
  env.startPollingCalls = 0;
  env.wsUrls = [];
  env.sockets = [];
  env.now = 1_000_000;

  env.document = { hidden: false };
  env.location = { protocol: 'https:', host: 'example.com', hostname: 'example.com' };
  env.getToken = () => 'tok-abc';

  const DateShim: any = function (this: any) { return new Date(env.now); };
  (DateShim as any).now = () => env.now;
  env.Date = DateShim as DateConstructor;

  env.setInterval = (cb: () => void, ms: number) => {
    const id = timerId++;
    env.intervals.push({ cb, ms, id });
    return id;
  };
  env.clearInterval = (id: number) => { env.clearedIntervals.push(id); };
  env.setTimeout = (cb: () => void, ms: number) => {
    const id = timerId++;
    env.timeouts.push({ cb, ms, id });
    return id;
  };
  env.clearTimeout = (id: number) => { env.clearedTimeouts.push(id); };

  env.pollTick = () => { env.pollTickCalls += 1; return Promise.resolve(); };
  env.updateAndReload = () => { env.updateAndReloadCalls += 1; };

  function WebSocketCtor(url: string) {
    const sock: FakeSocket = {
      url,
      readyState: 1,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      sent: [],
      closed: false,
      send(d: string) { sock.sent.push(d); },
      close() { sock.closed = true; },
    };
    env.wsUrls.push(url);
    env.sockets.push(sock);
    return sock;
  }
  env.WebSocket = WebSocketCtor;
  env.window = { WebSocket: WebSocketCtor };

  env.API = '/api/v1';
  env.SHELL_VERSION = 'v196';
  env.POLL_MS = 30000;
  env.WS_KEEPALIVE_MS = 25000;
  env.WS_DEAD_MS = 35000;
  env.WS_STALE_SILENCE_MS = 600000;

  const factory = new Function(
    'env',
    `
    const { getToken, document, location, window, WebSocket, Date, setInterval, clearInterval, setTimeout, clearTimeout } = env;
    const API = env.API;
    const SHELL_VERSION = env.SHELL_VERSION;
    const pollTick = env.pollTick;
    const updateAndReload = env.updateAndReload;
    let startPollingCalls = 0;
    const startPolling = () => { startPollingCalls++; env.startPollingCalls = startPollingCalls; };
    // will be overwritten by sliced startPolling below? We'll instead inject real.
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
    ${sliceFn(APP_SRC, 'startPolling')}
    ${sliceFn(APP_SRC, 'stopPolling')}
    ${sliceFn(APP_SRC, 'wsScheduleReconnect')}
    ${sliceFn(APP_SRC, 'connectStream')}
    // expose state mutators
    env._state = { get wsSocket(){return wsSocket;}, set wsSocket(v){wsSocket=v;}, get lastWsFrameAt(){return lastWsFrameAt;}, set lastWsFrameAt(v){lastWsFrameAt=v;}, get lastNudgeAt(){return lastNudgeAt;}, set lastNudgeAt(v){lastNudgeAt=v;}, get wsReconnectAttempt(){return wsReconnectAttempt;}, set wsReconnectAttempt(v){wsReconnectAttempt=v;}, get pollTimer(){return pollTimer;}, set pollTimer(v){pollTimer=v;} };
    env.connectStream = connectStream;
    env.disconnectStream = disconnectStream;
    env.startPolling = () => { startPollingCalls++; env.startPollingCalls = startPollingCalls; startPolling(); };
    // redefine: use sliced startPolling but count calls
    return { connectStream, disconnectStream, startPolling: () => { env.startPollingCalls++; startPolling(); }, stopPolling, wsScheduleReconnect };
    `
  );

  // Problem: sliced startPolling is the real one; our wrapper counts. But real startPolling
  // calls stopPolling + setInterval. Fine. But we overrode startPolling variable? The sliced
  // function declares `function startPolling()` in same scope, so `const startPolling`? conflict.
  // Avoid redeclaration: don't predeclare; let slice declare it. Remove the counting wrapper hack;
  // instead count inside by monkeypatching env after.
  return factory(env);
}

// The above approach has a scoping conflict (startPolling declared twice). Rework:
// We'll instead NOT predeclare startPolling; rely on sliced function, and count calls
// by wrapping env.startPolling after factory returns.

function build(env: Env) {
  // reset counters
  env.startPollingCalls = 0;
  const factory = new Function(
    'env',
    `
    const { getToken, document, location, window, WebSocket, Date, setInterval, clearInterval, setTimeout, clearTimeout } = env;
    const API = env.API;
    const SHELL_VERSION = env.SHELL_VERSION;
    const pollTick = (arg?: any) => { env.pollTickCalls = (env.pollTickCalls||0)+1; return Promise.resolve(); };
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
    ${sliceFn(APP_SRC, 'startPolling')}
    ${sliceFn(APP_SRC, 'stopPolling')}
    ${sliceFn(APP_SRC, 'wsScheduleReconnect')}
    ${sliceFn(APP_SRC, 'connectStream')}
    // Override pollTick/updateAndReload references inside sliced fns? They reference outer scope names.
    // The sliced functions call pollTick()/updateAndReload()/startPolling() as free vars -> resolve to these consts. Good.
    // Counting: wrap startPolling
    const _origStartPolling = startPolling;
    const startPollingCounted = function(){ env.startPollingCalls++; _origStartPolling(); };
    // But sliced connectStream calls startPolling() free var -> _origStartPolling, not counted? 
    // It calls the function named startPolling in scope. We declared function startPolling via slice.
    // Reassign not possible (function decl). Instead monkey: redefine by wrapping in object not needed.
    env._get = () => ({ wsSocket, lastWsFrameAt, lastNudgeAt, wsReconnectAttempt, wsKeepaliveTimer, wsReconnectTimer, pollTimer });
    env._set = (k: string, v: any) => {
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
    // expose connectStream's internal startPolling calls: connectStream calls startPolling() free var
    // which is the sliced (unwrapped) one, not counted. To count, we need the sliced connectStream
    // to call our wrapper. Not possible post-hoc. Instead count via env.startPollingCalls++ inside?
    // We'll accept: tests check startPollingCalls for onclose path where connectStream calls startPolling.
    // To make counting work, redefine the free function startPolling before slicing? Can't, slice declares it.
    return { connectStream, disconnectStream, startPolling: env.startPolling, stopPolling, wsScheduleReconnect };
    `
  );
  return factory(env);
}

// Counting problem: sliced connectStream calls `startPolling()` which resolves to the sliced
// function in scope, bypassing env.startPollingCalls++. Work around by making the sliced
// startPolling itself increment env.startPollingCalls. We can't edit slice. Instead, patch
// the source text of the slice to increment a counter? Simpler: replace 'function startPolling() {'
// in the sliced text with a version that increments env. But that's editing real source in test only.
// We'll do a text replacement on the slice for counting.

// Rework build to inject counter into startPolling slice.
function build2(env: Env) {
  env.startPollingCalls = 0;
  const spSlice = sliceFn(APP_SRC, 'startPolling').replace(
    'function startPolling() {',
    'function startPolling() { env.startPollingCalls = (env.startPollingCalls||0)+1;'
  );
  const factory = new Function(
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
  return factory(env);
}

function makeEnv(): Env {
  const env: any = {
    intervals: [], timeouts: [], clearedIntervals: [], clearedTimeouts: [],
    pollTickCalls: 0, updateAndReloadCalls: 0, startPollingCalls: 0,
    wsUrls: [], sockets: [], now: 1_000_000,
  };
  env.getToken = () => 'tok-abc';
  env.document = { hidden: false };
  env.location = { protocol: 'https:', host: 'example.com', hostname: 'example.com' };
  env.Date = Object.assign(function(){return new Date(env.now);}, { now: () => env.now });
  env.setInterval = (cb:any, ms:number) => { const id = env._nextId++; env.intervals.push({cb,ms,id}); return id; };
  env.clearInterval = (id:number) => { env.clearedIntervals.push(id); };
  env.setTimeout = (cb:any, ms:number) => { const id = env._nextId++; env.timeouts.push({cb,ms,id}); return id; };
  env.clearTimeout = (id:number) => { env.clearedTimeouts.push(id); };
  env._nextId = 1;
  function WebSocketCtor(url: string) {
    const sock: any = { url, readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null, sent: [], closed: false,
      send(d: string){ sock.sent.push(d); }, close(){ sock.closed = true; } };
    env.wsUrls.push(url);
    env.sockets.push(sock);
    return sock;
  }
  env.WebSocket = WebSocketCtor;
  env.window = { WebSocket: WebSocketCtor };
  env.API = '/api/v1';
  env.SHELL_VERSION = 'v196';
  env.POLL_MS = 30000;
  env.WS_KEEPALIVE_MS = 25000;
  env.WS_DEAD_MS = 35000;
  env.WS_STALE_SILENCE_MS = 600000;
  return env as Env;
}

describe('WP-B ws client swap', () => {
  it('(a) changed frame -> pollTick called', () => {
    const env = makeEnv();
    const api = build2(env);
    api.connectStream();
    const sock = env.sockets[0];
    assert.ok(sock, 'socket created');
    assert.ok(sock.onmessage, 'onmessage wired');
    env.pollTickCalls = 0;
    sock.onmessage!({ data: JSON.stringify({ event: 'changed' }) });
    assert.equal(env.pollTickCalls, 1, 'pollTick called once on changed frame');
  });

  it('(b) reload frame -> updateAndReload called', () => {
    const env = makeEnv();
    const api = build2(env);
    api.connectStream();
    const sock = env.sockets[0];
    env.updateAndReloadCalls = 0;
    sock.onmessage!({ data: JSON.stringify({ event: 'reload' }) });
    assert.equal(env.updateAndReloadCalls, 1, 'updateAndReload called on reload frame');
  });

  it('(c) onclose -> startPolling invoked and captured interval ms === 30000', () => {
    const env = makeEnv();
    const api = build2(env);
    api.connectStream();
    const sock = env.sockets[0];
    env.startPollingCalls = 0;
    env.intervals = [];
    sock.onclose!();
    assert.ok(env.startPollingCalls >= 1, 'startPolling invoked on close');
    const iv = env.intervals.find((x) => true);
    // startPolling uses setInterval(pollTick, POLL_MS). Find the one with ms 30000.
    const hit = env.intervals.find((x) => x.ms === 30000);
    assert.ok(hit, 'captured interval ms === 30000');
  });

  it('(d) reconnect backoff ladder reaches the 30 s cap', () => {
    const env = makeEnv();
    const api = build2(env);
    api.connectStream();
    env.timeouts = [];
    // call wsScheduleReconnect repeatedly, recording delays
    const delays: number[] = [];
    for (let i = 0; i < 6; i++) {
      const before = env.timeouts.length;
      api.wsScheduleReconnect();
      const t = env.timeouts[env.timeouts.length - 1];
      delays.push(t.ms);
    }
    assert.equal(delays[0], 1000);
    assert.equal(delays[1], 2000);
    assert.equal(delays[2], 5000);
    assert.equal(delays[3], 10000);
    assert.equal(delays[4], 30000);
    assert.equal(delays[5], 30000);
  });

  it('(e) workers.dev origin uses the SAME /api/v1/ws path (no origin conditional)', () => {
    const env = makeEnv();
    env.location = { protocol: 'https:', host: 'foo.workers.dev', hostname: 'foo.workers.dev' };
    const api = build2(env);
    api.connectStream();
    assert.equal(env.wsUrls.length, 1);
    assert.match(env.wsUrls[0], /\/api\/v1\/ws/);
    assert.ok(!env.wsUrls[0].includes('/stream'), 'no SSE path');
  });

  it('(f) visible + 10-min silence -> exactly one pollTick probe', () => {
    const env = makeEnv();
    const api = build2(env);
    api.connectStream();
    const sock = env.sockets[0];
    // simulate connected
    sock.readyState = 1;
    // set lastNudgeAt to 11 min ago
    const st = env._get();
    env._set('lastNudgeAt', env.now - 610000);
    env._set('lastWsFrameAt', env.now); // avoid dead branch
    env.pollTickCalls = 0;
    // invoke the keepalive interval callback
    const ki = env.intervals.find((x) => x.ms === 25000);
    assert.ok(ki, 'keepalive interval registered');
    ki!.cb();
    assert.equal(env.pollTickCalls, 1, 'exactly one probe');
    // re-invoke: lastNudgeAt now recent -> no second probe
    env.pollTickCalls = 0;
    ki!.cb();
    assert.equal(env.pollTickCalls, 0, 'no second probe within window');
  });
});
