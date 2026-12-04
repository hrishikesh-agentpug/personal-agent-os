/**
 * POST /api/v1/frames/tickets through the socket-free router against a real
 * ledger in a temp dir (WP-S2, raw-frame token-leak wave, spec §2.3 / §5).
 * Pins the mint's request/response table, that tickets verify only for their
 * own `d`, that a ticket is never a Bearer, and that member-role and
 * relay-stamped requests mint like any other session.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLedger, upsertTenant } from '../ledger.js';
import { createRouter, type ApiRequest, type RouteDeps } from '../routes.js';
import type { VoiceInboxConfig } from '../config.js';
import { createSession, resolveJwtSecret } from '../identity.js';
import { deriveFrameTicketKey, verifyFrameTicket } from '../frame-route.js';

process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-frame-ticket-route';

const D1 = Buffer.from('<p>one</p>', 'utf8').toString('base64url');
const D2 = Buffer.from('<p>two</p>', 'utf8').toString('base64url');
const MINT = '/api/v1/frames/tickets';

interface Fixture {
  db: ReturnType<typeof openLedger>;
  handle: ReturnType<typeof createRouter>;
  auth: string;
  tenantId: string;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-frame-ticket-route-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  const config: VoiceInboxConfig = {
    port: 8787,
    inboxTopic: '-1001234567890_1040',
    sessionTtlHours: 168,
    pairingTtlMinutes: 10,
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
  };
  const tenant = upsertTenant(db, { telegramUserId: 424242, telegramChatId: -1001234567890, displayName: 'Op' });
  const { token } = createSession(db, tenant.tenant_id, 168);
  return {
    db,
    handle: createRouter(deps),
    auth: `Bearer ${token}`,
    tenantId: tenant.tenant_id,
    cleanup: () => {
      try { db.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function req(
  method: string,
  path: string,
  body: unknown,
  auth: string | null,
  extraHeaders: Record<string, string> = {},
  rawBody?: string,
): ApiRequest {
  const url = new URL(path, 'http://127.0.0.1');
  const headers: Record<string, string | string[] | undefined> = { ...extraHeaders };
  if (auth !== null) headers['authorization'] = auth;
  let buf = Buffer.alloc(0);
  if (rawBody !== undefined) {
    headers['content-type'] = 'application/json';
    buf = Buffer.from(rawBody, 'utf8');
  } else if (body !== undefined) {
    headers['content-type'] = 'application/json';
    buf = Buffer.from(JSON.stringify(body), 'utf8');
  }
  return { method, pathname: url.pathname, query: url.searchParams, headers, body: buf };
}

type MintBody = { ok?: boolean; ttl_s?: number; tickets?: string[]; error?: string };

function verifies(ticket: string, d: string): boolean {
  const key = deriveFrameTicketKey(resolveJwtSecret());
  return verifyFrameTicket(key, ticket, d, Math.floor(Date.now() / 1000));
}

describe('POST /api/v1/frames/tickets', () => {
  it('FTR1: a session mints one distinct ticket per frame, each verifying for its own d only', async () => {
    const fx = makeFixture();
    try {
      const r = await fx.handle(req('POST', MINT, { frames: [D1, D2] }, fx.auth));
      assert.equal(r.status, 200);
      const b = r.body as MintBody;
      assert.equal(b.ok, true);
      assert.equal(b.ttl_s, 120);
      assert.ok(Array.isArray(b.tickets) && b.tickets.length === 2);
      const [t1, t2] = b.tickets!;
      assert.notEqual(t1, t2);
      assert.ok(verifies(t1, D1), 't1 verifies for d1');
      assert.ok(!verifies(t1, D2), 't1 does not verify for d2');
      assert.ok(verifies(t2, D2), 't2 verifies for d2');
      assert.ok(!verifies(t2, D1), 't2 does not verify for d1');
    } finally { fx.cleanup(); }
  });

  it('FTR2: non-string, bad-alphabet and over-budget items get empty slots, aligned', async () => {
    const fx = makeFixture();
    try {
      const frames = [D1, 42, 'bad+alphabet', 'A'.repeat(12_001), null, D2];
      const r = await fx.handle(req('POST', MINT, { frames }, fx.auth));
      assert.equal(r.status, 200);
      const t = (r.body as MintBody).tickets!;
      assert.equal(t.length, 6);
      assert.ok(verifies(t[0], D1));
      assert.deepEqual([t[1], t[2], t[3], t[4]], ['', '', '', '']);
      assert.ok(verifies(t[5], D2));
    } finally { fx.cleanup(); }
  });

  it('FTR3: 17 items, empty list, missing frames and non-JSON are 400 with the fixed errors', async () => {
    const fx = makeFixture();
    try {
      const many = await fx.handle(req('POST', MINT, { frames: Array(17).fill(D1) }, fx.auth));
      assert.equal(many.status, 400);
      assert.deepEqual(many.body, { ok: false, error: 'too many frames' });
      const sixteen = await fx.handle(req('POST', MINT, { frames: Array(16).fill(D1) }, fx.auth));
      assert.equal(sixteen.status, 200);
      const empty = await fx.handle(req('POST', MINT, { frames: [] }, fx.auth));
      assert.equal(empty.status, 400);
      assert.deepEqual(empty.body, { ok: false, error: 'frames must be a non-empty list' });
      const missing = await fx.handle(req('POST', MINT, {}, fx.auth));
      assert.equal(missing.status, 400);
      assert.deepEqual(missing.body, { ok: false, error: 'frames must be a non-empty list' });
      const bad = await fx.handle(req('POST', MINT, undefined, fx.auth, {}, 'not json {'));
      assert.equal(bad.status, 400);
      assert.deepEqual(bad.body, { ok: false, error: 'invalid json' });
    } finally { fx.cleanup(); }
  });

  it('FTR4: GET is 405 and any other /frames/* path is 404', async () => {
    const fx = makeFixture();
    try {
      const get = await fx.handle(req('GET', MINT, undefined, fx.auth));
      assert.equal(get.status, 405);
      assert.deepEqual(get.body, { ok: false, error: 'method not allowed' });
      const other = await fx.handle(req('POST', '/api/v1/frames/other', { frames: [D1] }, fx.auth));
      assert.equal(other.status, 404);
      assert.deepEqual(other.body, { ok: false, error: 'not found' });
    } finally { fx.cleanup(); }
  });

  it('FTR5: no/invalid Bearer is 401, and a minted ticket is never a Bearer', async () => {
    const fx = makeFixture();
    try {
      const minted = await fx.handle(req('POST', MINT, { frames: [D1] }, fx.auth));
      assert.equal(minted.status, 200, 'mint with a session');
      const ticket = (minted.body as MintBody).tickets![0];
      assert.ok(ticket.startsWith('ft1~'));
      const noAuth = await fx.handle(req('POST', MINT, { frames: [D1] }, null));
      assert.equal(noAuth.status, 401);
      const asBearer = await fx.handle(req('POST', MINT, { frames: [D1] }, `Bearer ${ticket}`));
      assert.equal(asBearer.status, 401);
      assert.deepEqual(asBearer.body, { ok: false, error: 'unauthorized' });
      const me = await fx.handle(req('GET', '/api/v1/me', undefined, `Bearer ${ticket}`));
      assert.equal(me.status, 401);
    } finally { fx.cleanup(); }
  });

  it('FTR6: a member-role tenant mints', async () => {
    const fx = makeFixture();
    try {
      fx.db.prepare(`UPDATE tenants SET role = 'member' WHERE tenant_id = ?`).run(fx.tenantId);
      const r = await fx.handle(req('POST', MINT, { frames: [D1] }, fx.auth));
      assert.equal(r.status, 200);
      assert.ok(verifies((r.body as MintBody).tickets![0], D1));
    } finally { fx.cleanup(); }
  });

  it('FTR7: a relay-stamped request mints the same', async () => {
    const fx = makeFixture();
    try {
      const r = await fx.handle(req('POST', MINT, { frames: [D1] }, fx.auth, { 'x-pa-relay-origin': '1' }));
      assert.equal(r.status, 200);
      assert.ok(verifies((r.body as MintBody).tickets![0], D1));
    } finally { fx.cleanup(); }
  });
});
