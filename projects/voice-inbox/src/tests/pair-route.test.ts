/**
 * W5 WP-1 gate G1.5 — POST /api/v1/pair (D6).
 *  * loopback + gate-on ⇒ 200 {ok:true} + code shape
 *  * gate-off ⇒ 404 errorBody('not found') — byte-identical to the
 *    fall-through an unmounted path returns
 *  * non-loopback remote ⇒ 404 (same body)
 *  * absent remoteAddress ⇒ 404 (fail-closed)
 *  * Host header must name a loopback literal — a DNS-rebound browser page
 *    arrives on a loopback socket with a hostile Host and could read the
 *    minted code same-origin (deep-recheck F4); missing/foreign Host ⇒ 404
 *  * 6th request in-window ⇒ 429
 *  * a request with no session auth ⇒ still gated (the auth gate is never
 *    reached — it must not answer 401)
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRouter, type ApiRequest, type ApiResponse, type RouteDeps } from '../routes.js';
import { openLedger, upsertTenant } from '../ledger.js';
import { createSession } from '../identity.js';
import type { VoiceInboxConfig } from '../config.js';

process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-pair-route';

const CODE_RE = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/;

function makeDeps(dir: string, over: Partial<RouteDeps> = {}): { deps: RouteDeps; close: () => void } {
  const db = openLedger(join(dir, 'ledger.sqlite'));
  const config: VoiceInboxConfig = {
    port: 8787,
    inboxTopic: '0_0',
    sessionTtlHours: 168,
    pairingTtlMinutes: 10,
    minAudioBytes: 8192,
  };
  const deps: RouteDeps = {
    db,
    config,
    repoRoot: '/repo',
    pairingCodesPath: join(dir, 'pairing-codes.json'),
    routeQueuePath: join(dir, 'route-queue.jsonl'),
    topicNamesPath: join(dir, 'telegram-topic-names.json'),
    answersDir: join(dir, 'answers'),
    filesDir: join(dir, 'files'),
    pushStorageDir: join(dir, 'push-storage'),
    ...over,
  };
  return {
    deps,
    close: () => {
      try {
        db.close();
      } catch {
        /* already closed */
      }
    },
  };
}

function req(over: Partial<ApiRequest> = {}): ApiRequest {
  return {
    method: 'POST',
    pathname: '/api/v1/pair',
    query: new URLSearchParams(),
    // Every real client (browser fetch, curl, node) sends Host; the
    // DNS-rebinding gate requires it to name a loopback literal.
    headers: { host: '127.0.0.1:8787' },
    body: Buffer.alloc(0),
    remoteAddress: '127.0.0.1',
    ...over,
  };
}

describe('POST /api/v1/pair (W5 D6)', () => {
  it('loopback + gate-on ⇒ 200 {ok:true, code, expires_at}', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vi-pair-route-'));
    const { deps, close } = makeDeps(dir, {
      pairGateFn: () => true,
      mintPairFn: () => ({ code: 'ABCDE234', expires_at: '2026-09-28T00:00:00.000Z' }),
    });
    try {
      const handle = createRouter(deps);
      const res = await handle(req());
      assert.equal(res.status, 200);
      const body = res.body as { ok: boolean; code: string; expires_at: string };
      assert.equal(body.ok, true);
      assert.match(body.code, CODE_RE);
      assert.equal(body.expires_at, '2026-09-28T00:00:00.000Z');
    } finally {
      close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('gate-off ⇒ 404 byte-identical to the unmounted-route fall-through', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vi-pair-route-'));
    const { deps, close } = makeDeps(dir, { pairGateFn: () => false });
    try {
      const handle = createRouter(deps);
      const gated = await handle(req());
      // The byte-identity D6 pins holds for an authenticated observer: an
      // unauthenticated unmounted path dies at the session gate with 401
      // before any route handler runs (the pair route sits ABOVE that gate,
      // which is exactly why its gate-off answer must be the 404).
      const tenant = upsertTenant(deps.db, { telegramUserId: 424242, telegramChatId: -1001234567890, displayName: 'Op' });
      const { token } = createSession(deps.db, tenant.tenant_id, 168);
      const authed = { headers: { authorization: `Bearer ${token}` } };
      const unmounted = await handle({ ...req(), pathname: '/api/v1/no-such-route', ...authed });
      assert.equal(gated.status, 404);
      assert.equal(unmounted.status, 404);
      assert.deepEqual(gated.body, unmounted.body);
      assert.deepEqual(gated.body, { ok: false, error: 'not found' });
    } finally {
      close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('non-loopback remote ⇒ 404 (never observable from off-box)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vi-pair-route-'));
    const { deps, close } = makeDeps(dir, {
      pairGateFn: () => true,
      mintPairFn: () => ({ code: 'ABCDE234', expires_at: 'x' }),
    });
    try {
      const handle = createRouter(deps);
      for (const remote of ['203.0.113.9', '10.0.0.5', '::ffff:10.0.0.5']) {
        const res = await handle(req({ remoteAddress: remote }));
        assert.equal(res.status, 404, `remote ${remote} must be refused`);
        assert.deepEqual(res.body, { ok: false, error: 'not found' });
      }
      // Other loopback spellings pass.
      for (const remote of ['::1', '::ffff:127.0.0.1']) {
        const res = await handle(req({ remoteAddress: remote }));
        assert.equal(res.status, 200, `loopback ${remote} must pass`);
      }
    } finally {
      close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('absent remoteAddress ⇒ 404 (fail-closed)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vi-pair-route-'));
    const { deps, close } = makeDeps(dir, {
      pairGateFn: () => true,
      mintPairFn: () => ({ code: 'ABCDE234', expires_at: 'x' }),
    });
    try {
      const handle = createRouter(deps);
      const res = await handle(req({ remoteAddress: undefined }));
      assert.equal(res.status, 404);
    } finally {
      close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('a throwing or absent pairGateFn answers gate-off (404)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vi-pair-route-'));
    mkdirSync(join(dir, 'b'));
    const { deps, close } = makeDeps(dir, { pairGateFn: () => { throw new Error('pa dist missing'); } });
    const noGate = makeDeps(join(dir, 'b'), { mintPairFn: () => ({ code: 'ABCDE234', expires_at: 'x' }) });
    try {
      const res = await createRouter(deps)(req());
      assert.equal(res.status, 404);
      assert.deepEqual(res.body, { ok: false, error: 'not found' });
      // RouteDeps with NO pairGateFn at all ⇒ gate-off too.
      const res2 = await createRouter(noGate.deps)(req());
      assert.equal(res2.status, 404);
    } finally {
      close();
      noGate.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('6th request in-window ⇒ 429; requests recover after the window', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vi-pair-route-'));
    let nowMs = 1_760_000_000_000;
    const { deps, close } = makeDeps(dir, {
      pairGateFn: () => true,
      mintPairFn: () => ({ code: 'ABCDE234', expires_at: 'x' }),
      now: () => new Date(nowMs),
    });
    try {
      const handle = createRouter(deps);
      for (let i = 0; i < 5; i++) {
        const res = await handle(req());
        assert.equal(res.status, 200, `request ${i + 1} must pass`);
      }
      const sixth = await handle(req());
      assert.equal(sixth.status, 429);
      assert.deepEqual(sixth.body, { ok: false, error: 'rate limited' });
      nowMs += 61_000;
      const after = await handle(req());
      assert.equal(after.status, 200, 'the sliding window must recover');
    } finally {
      close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('no session auth ⇒ still gated, never 401 (auth gate unreached)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vi-pair-route-'));
    const { deps, close } = makeDeps(dir, {
      pairGateFn: () => true,
      mintPairFn: () => ({ code: 'ABCDE234', expires_at: 'x' }),
    });
    try {
      const handle = createRouter(deps);
      // No Authorization header at all — the route sits ABOVE the session
      // gate, so the answer is the mint, not UNAUTHORIZED.
      const res = await handle(req());
      assert.equal(res.status, 200);
      // Gate-off with no auth ⇒ 404, still not 401.
      mkdirSync(join(dir, 'c'));
      const offDeps = makeDeps(join(dir, 'c'), { pairGateFn: () => false });
      try {
        const off = await createRouter(offDeps.deps)(req());
        assert.equal(off.status, 404);
      } finally {
        offDeps.close();
      }
    } finally {
      close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('mintPairFn null ⇒ 503 pairing unavailable; mint throw ⇒ 503', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vi-pair-route-'));
    const { deps, close } = makeDeps(dir, {
      pairGateFn: () => true,
      mintPairFn: () => null,
    });
    mkdirSync(join(dir, 'd'));
    const throwing = makeDeps(join(dir, 'd'), {
      pairGateFn: () => true,
      mintPairFn: () => { throw new Error('lock dead'); },
    });
    try {
      const res = await createRouter(deps)(req());
      assert.equal(res.status, 503);
      assert.deepEqual(res.body, { ok: false, error: 'pairing unavailable' });
      const res2 = await createRouter(throwing.deps)(req());
      assert.equal(res2.status, 503);
    } finally {
      close();
      throwing.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('a GET to /api/v1/pair is not minted — it falls to the auth gate', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vi-pair-route-'));
    const { deps, close } = makeDeps(dir, {
      pairGateFn: () => true,
      mintPairFn: () => ({ code: 'ABCDE234', expires_at: 'x' }),
    });
    try {
      const handle = createRouter(deps);
      const res: ApiResponse = await handle(req({ method: 'GET' }));
      // Only POST is mounted; an unauthenticated GET reaches the session
      // gate and reads as the pinned 401 body — never a mint.
      assert.equal(res.status, 401);
      assert.deepEqual(res.body, { ok: false, error: 'unauthorized' });
    } finally {
      close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('Host gate (deep-recheck F4): foreign/missing Host ⇒ 404 even on a loopback socket (DNS-rebinding)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vi-pair-route-'));
    const { deps, close } = makeDeps(dir, {
      pairGateFn: () => true,
      mintPairFn: () => ({ code: 'ABCDE234', expires_at: 'x' }),
    });
    try {
      const handle = createRouter(deps);
      // The rebound browser page: loopback socket, hostile Host — was a 200
      // before the gate; the fetched code would mint a session for the
      // attacker's origin.
      for (const host of ['evil.example.com', 'evil.example.com:8787', '10.0.0.5', '192.168.1.1:8787', 'localhost.evil.com']) {
        const res = await handle(req({ headers: { host } }));
        assert.equal(res.status, 404, `Host ${host} must be refused`);
        assert.deepEqual(res.body, { ok: false, error: 'not found' });
      }
      // Missing Host ⇒ fail-closed 404 (HTTP/1.0 / handcrafted requests —
      // not a browser threat, but nothing may mint without the gate).
      const noHost = await handle(req({ headers: {} }));
      assert.equal(noHost.status, 404);
      assert.deepEqual(noHost.body, { ok: false, error: 'not found' });
      // Trailing dot on localhost is a distinct host — refuses (fail-closed).
      const dot = await handle(req({ headers: { host: 'localhost.:8787' } }));
      assert.equal(dot.status, 404);
      // Loopback spellings pass — every real same-box client sends one.
      // Exactly five: the 5/min limiter caps the passing count per window.
      for (const host of ['127.0.0.1:8787', '127.0.0.1', 'localhost:8787', '[::1]:8787', 'LOCALHOST:8787']) {
        const res = await handle(req({ headers: { host } }));
        assert.equal(res.status, 200, `Host ${host} must pass`);
      }
    } finally {
      close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
