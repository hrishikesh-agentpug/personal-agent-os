// ws-broker unit tests (node:test, plain .mjs — no build step).
//
// Real Mailbox over a fake DurableObjectState. Pins per SPEC §2 WP-C:
//   upgrade → 101 + socket registered; socket cap → 429;
//   publish fans out over ctx.getWebSockets() with exact frame JSON;
//   publish performs ZERO storage.put / storage.delete (quota invariant);
//   ping → pong; webSocketClose is a no-op;
//   restart survival: a fresh Mailbox over fresh state whose getWebSockets
//   still returns the sockets → publish reaches them (no instance-memory
//   registry; hibernation-restart invariant).
//
// worker.js polyfills workerd globals (WebSocketPair,
// WebSocketRequestResponsePair) when undefined, so the real Mailbox class
// constructs under node:test. Only the upgrade subtest temporarily installs
// a permissive Response stand-in, because Node rejects status 101 and the
// webSocket init option.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  WS_EVENT_CHANGED,
  WS_EVENT_RELOAD,
  WS_KEEPALIVE_PING,
  WS_KEEPALIVE_PONG,
  WS_MAX_SOCKETS,
  isValidWsEvent,
  decodePublishBody,
} from '../protocol.js';
import { Mailbox } from '../worker.js';

// --- Fake DurableObjectState -------------------------------------------------

function makeFakeWebSocket() {
  const sends = [];
  return {
    send: (msg) => sends.push(String(msg)),
    __sends: sends,
  };
}

function makeFakeCtx() {
  const sockets = [];
  const calls = { put: 0, delete: 0 };
  return {
    getWebSockets: () => [...sockets],
    _sockets: sockets,
    acceptWebSocket: (server) => sockets.push(server),
    setWebSocketAutoResponse: () => {},
    blockConcurrencyWhile: async (fn) => await fn(),
    storage: {
      get: async () => null,
      put: async () => { calls.put += 1; },
      delete: async () => { calls.delete += 1; },
      list: async () => ({ values: () => [] }),
      getAlarm: async () => null,
      setAlarm: async () => {},
    },
    calls,
  };
}

function upgradeRequest() {
  return {
    headers: {
      get: (k) => (String(k).toLowerCase() === 'upgrade') ? 'websocket' : undefined,
    },
  };
}

function publishRequest(event) {
  return {
    headers: { get: () => undefined },
    json: async () => ({ op: 'publish', event }),
  };
}

// Permissive Response stand-in (Node rejects status 101 and the webSocket
// init option). Installed ONLY for the upgrade subtest; RealResponse is
// restored in finally so other tests see the real Response.
class PermissiveResponse {
  constructor(body, init = {}) {
    this.status = init.status ?? 200;
    this.webSocket = init.webSocket;
    this.headers = new Headers(init.headers ?? {});
  }
}
const RealResponse = globalThis.Response;

describe('Mailbox upgrade (WS path)', () => {
  test('upgrade → 101 + socket registered under cap', async () => {
    const ctx = makeFakeCtx();
    const m = new Mailbox(ctx, {});
    globalThis.Response = PermissiveResponse;
    try {
      const res = await m.fetch(upgradeRequest());
      assert.equal(res.status, 101);
      assert.ok(res.webSocket, '101 response carries the client socket');
      assert.equal(ctx.getWebSockets().length, 1, 'server socket registered via acceptWebSocket');
    } finally {
      globalThis.Response = RealResponse;
    }
  });

  test('socket cap → 429 upgrade rejection, no registration, no storage writes', async () => {
    const ctx = makeFakeCtx();
    for (let i = 0; i < WS_MAX_SOCKETS; i++) ctx._sockets.push(makeFakeWebSocket());
    const m = new Mailbox(ctx, {});
    const res = await m.fetch(upgradeRequest());
    assert.equal(res.status, 429);
    assert.equal(ctx.getWebSockets().length, WS_MAX_SOCKETS, 'no socket registered over cap');
    assert.equal(ctx.calls.put, 0, 'upgrade-over-cap must not write storage');
    assert.equal(ctx.calls.delete, 0);
  });
});

describe('Mailbox publish fan-out', () => {
  test('publish sends exact frame JSON to every socket and returns {ok:true, clients:n}', async () => {
    const ctx = makeFakeCtx();
    const s1 = makeFakeWebSocket();
    const s2 = makeFakeWebSocket();
    ctx._sockets.push(s1, s2);
    const m = new Mailbox(ctx, {});
    const putBefore = ctx.calls.put;
    const delBefore = ctx.calls.delete;

    const res = await m.fetch(publishRequest(WS_EVENT_CHANGED));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepStrictEqual(body, { ok: true, clients: 2 });

    const frame = JSON.stringify({ event: WS_EVENT_CHANGED });
    assert.equal(s1.__sends.length, 1);
    assert.equal(s1.__sends[0], frame, 'first socket received exact changed frame');
    assert.equal(s2.__sends.length, 1);
    assert.equal(s2.__sends[0], frame, 'second socket received exact changed frame');

    assert.equal(ctx.calls.put - putBefore, 0, 'publish must perform zero storage.put');
    assert.equal(ctx.calls.delete - delBefore, 0, 'publish must perform zero storage.delete');
  });

  test('publish rejects unknown events with 400 and fans out nothing', async () => {
    const ctx = makeFakeCtx();
    const s1 = makeFakeWebSocket();
    ctx._sockets.push(s1);
    const m = new Mailbox(ctx, {});
    const res = await m.fetch(publishRequest('ping'));
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(s1.__sends.length, 0, 'no frame sent for unknown event');
  });
});

describe('Mailbox keepalive + close', () => {
  test('webSocketMessage: ping → pong, everything else ignored', () => {
    const ctx = makeFakeCtx();
    const m = new Mailbox(ctx, {});
    const ws = makeFakeWebSocket();
    m.webSocketMessage(ws, WS_KEEPALIVE_PING);
    assert.equal(ws.__sends.length, 1);
    assert.equal(ws.__sends[0], WS_KEEPALIVE_PONG);
    m.webSocketMessage(ws, 'junk');
    m.webSocketMessage(ws, WS_KEEPALIVE_PONG);
    assert.equal(ws.__sends.length, 1, 'only ping elicits a pong');
  });

  test('webSocketClose is a no-op; getWebSockets reflects closures', () => {
    const ctx = makeFakeCtx();
    const ws = makeFakeWebSocket();
    ctx._sockets.push(ws);
    const m = new Mailbox(ctx, {});
    m.webSocketClose(ws);
    assert.equal(ctx.getWebSockets().length, 1, 'close does not shrink the registry');
  });
});

describe('Mailbox restart survival (no instance-memory registry)', () => {
  test('fresh Mailbox over fresh state publishes to the same live sockets', async () => {
    const s1 = makeFakeWebSocket();
    const s2 = makeFakeWebSocket();
    // First Mailbox instance (pre-restart) holds the sockets via ctx #1.
    const ctx1 = makeFakeCtx();
    ctx1._sockets.push(s1, s2);
    new Mailbox(ctx1, {});
    // Restart: a brand-new Mailbox over fresh state, but getWebSockets still
    // returns the same sockets. Publish must reach them.
    const ctx2 = makeFakeCtx();
    ctx2._sockets.push(s1, s2);
    const m2 = new Mailbox(ctx2, {});
    const res = await m2.fetch(publishRequest(WS_EVENT_CHANGED));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepStrictEqual(body, { ok: true, clients: 2 });
    assert.equal(s1.__sends.length, 1, 'socket 1 received publish after restart');
    assert.equal(s1.__sends[0], JSON.stringify({ event: WS_EVENT_CHANGED }));
    assert.equal(s2.__sends.length, 1, 'socket 2 received publish after restart');
    assert.equal(ctx2.calls.put, 0, 'restart-survival publish writes no storage');
    assert.equal(ctx2.calls.delete, 0);
  });
});

// --- decodePublishBody pins --------------------------------------------------

describe('decodePublishBody', () => {
  test('decodes valid changed event', () => {
    assert.deepStrictEqual(decodePublishBody('{"event":"changed"}'), { event: WS_EVENT_CHANGED });
  });
  test('decodes valid reload event', () => {
    assert.deepStrictEqual(decodePublishBody('{"event":"reload"}'), { event: WS_EVENT_RELOAD });
  });
  test('throws on unknown event', () => {
    assert.throws(() => decodePublishBody('{"event":"ping"}'), /unknown event/);
  });
  test('throws on junk', () => {
    assert.throws(() => decodePublishBody('not json'), /not an object/);
  });
});

// --- isValidWsEvent pins -----------------------------------------------------

describe('isValidWsEvent', () => {
  test('validates changed and reload', () => {
    assert.equal(isValidWsEvent(WS_EVENT_CHANGED), true);
    assert.equal(isValidWsEvent(WS_EVENT_RELOAD), true);
  });
  test('rejects junk', () => {
    assert.equal(isValidWsEvent('ping'), false);
    assert.equal(isValidWsEvent('unknown'), false);
    assert.equal(isValidWsEvent(''), false);
  });
});
