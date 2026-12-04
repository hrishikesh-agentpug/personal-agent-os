/**
 * Edge-trust route tests (cloud-gateway WP-02, SPEC contracts 1/10/11): the
 * relay origin stamp's three route consumers driven through the REAL router
 * — F2 (SSO start signs the relay authority), the pair-via-relay refusal,
 * and D7 (passwords + TOTP refuse the relay path). Fixture copied from
 * sso-core.test.ts (temp PA_HOME, openLedger, createRouter(deps), req helper).
 * The header name is imported from relay/protocol.js — never a literal.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRouter, type ApiRequest, type RouteDeps, type Router } from '../routes.js';
import { type VoiceInboxConfig } from '../config.js';
import { openLedger, upsertTenant } from '../ledger.js';
import { createSession } from '../identity.js';
import { RELAY_ORIGIN_HEADER } from '../../relay/protocol.js';

// Session tokens are JWTs — pin the signing secret (get-or-create would
// otherwise write outside the temp home if PA_HOME restoration raced).
process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-edge-routes';

// --- Router fixture (copied from sso-core.test.ts) -----------------------------

interface Fx {
  dir: string;
  db: ReturnType<typeof openLedger>;
  config: VoiceInboxConfig;
  handle: Router;
  cleanup: () => void;
}

interface FxOpts {
  redirectOrigins?: string[];
  pairGateFn?: () => boolean | Promise<boolean>;
  mintPairFn?: () => { code: string; expires_at: string } | Promise<{ code: string; expires_at: string }>;
}

function makeRouterFixture(opts?: FxOpts): Fx {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-edge-routes-'));
  const savedPaHome = process.env.PA_HOME;
  process.env.PA_HOME = dir; // secrets.env resolves under the temp home
  const db = openLedger(join(dir, 'ledger.sqlite'));
  const config: VoiceInboxConfig = {
    port: 8787,
    inboxTopic: '-1001234567890_1040',
    sessionTtlHours: 168,
    pairingTtlMinutes: 10,
    minAudioBytes: 8192,
  };
  // The sso fields may not exist on the type yet — attach via Object.assign
  // so the file compiles regardless of the landed config surface.
  if (opts?.redirectOrigins) Object.assign(config, { ssoRedirectOrigins: opts.redirectOrigins });
  const secretsPath = join(dir, 'secrets.env');
  writeFileSync(secretsPath, 'GOOGLE_SSO_CLIENT_ID=test-sso-client-id\n', 'utf8');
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
    ...(opts?.pairGateFn ? { pairGateFn: opts.pairGateFn } : {}),
    ...(opts?.mintPairFn ? { mintPairFn: opts.mintPairFn } : {}),
  };
  return {
    dir,
    db,
    config,
    handle: createRouter(deps),
    cleanup: () => {
      try {
        db.close();
      } catch {
        /* already closed */
      }
      if (savedPaHome === undefined) delete process.env.PA_HOME;
      else process.env.PA_HOME = savedPaHome;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function req(
  method: string,
  pathname: string,
  opts?: {
    headers?: Record<string, string | string[] | undefined>;
    body?: Buffer;
    remote?: string;
  }
): ApiRequest {
  return {
    method,
    pathname,
    query: new URLSearchParams(),
    headers: opts?.headers ?? {},
    body: opts?.body ?? Buffer.alloc(0),
    remoteAddress: opts?.remote ?? '127.0.0.1',
  };
}

function seedRoleSession(fx: Fx, role: 'operator' | 'member', telegramUserId: number): string {
  const t = upsertTenant(fx.db, { telegramUserId, telegramChatId: 0, displayName: `Edge ${role}` });
  // Test fixture seed only — the production writer is resolveSsoTenant.
  fx.db.prepare('UPDATE tenants SET role = ? WHERE tenant_id = ?').run(role, t.tenant_id);
  const { token } = createSession(fx.db, t.tenant_id, 168);
  return `Bearer ${token}`;
}

const RELAY_STAMP = 'https://relay.example';
const LOOPBACK_HOST = { host: '127.0.0.1:8787' } as const;
const STAMPED = { ...LOOPBACK_HOST, [RELAY_ORIGIN_HEADER]: RELAY_STAMP };

// --- F2: SSO start authority comes from the relay stamp (contract 10) ---------

describe('edge: GET /api/v1/auth/sso/google/start (F2)', () => {
  it('F2-1: a relay stamp supplies the authority — redirect_uri signs the relay origin', async () => {
    const fx = makeRouterFixture({ redirectOrigins: ['http://127.0.0.1:8787', RELAY_STAMP] });
    try {
      const res = await fx.handle(req('GET', '/api/v1/auth/sso/google/start', { headers: STAMPED }));
      assert.equal(res.status, 200);
      const body = res.body as { ok: boolean; auth_url: string };
      assert.equal(body.ok, true);
      const url = new URL(body.auth_url);
      assert.equal(url.searchParams.get('redirect_uri'), 'https://relay.example/api/v1/auth/callback');
    } finally {
      fx.cleanup();
    }
  });

  it('F2-2 (control): no stamp — the Host header stays the authority (loopback redirect)', async () => {
    const fx = makeRouterFixture({ redirectOrigins: ['http://127.0.0.1:8787', RELAY_STAMP] });
    try {
      const res = await fx.handle(req('GET', '/api/v1/auth/sso/google/start', { headers: LOOPBACK_HOST }));
      assert.equal(res.status, 200);
      const body = res.body as { ok: boolean; auth_url: string };
      const url = new URL(body.auth_url);
      assert.equal(url.searchParams.get('redirect_uri'), 'http://127.0.0.1:8787/api/v1/auth/callback');
    } finally {
      fx.cleanup();
    }
  });

  it('F2-3: a stamp naming an unconfigured origin answers the exact 403', async () => {
    const fx = makeRouterFixture({ redirectOrigins: ['http://127.0.0.1:8787'] });
    try {
      const res = await fx.handle(
        req('GET', '/api/v1/auth/sso/google/start', {
          headers: { ...LOOPBACK_HOST, [RELAY_ORIGIN_HEADER]: 'https://evil.example' },
        })
      );
      assert.equal(res.status, 403);
      assert.deepEqual(res.body, { ok: false, error: 'origin not allowed' });
    } finally {
      fx.cleanup();
    }
  });
});

// --- Pair via relay: 404 before the loopback checks (contract 1.4) -------------

describe('edge: POST /api/v1/pair via the relay stamp', () => {
  const pairDeps = {
    pairGateFn: async () => true,
    mintPairFn: async () => ({ code: 'ABCD1234', expires_at: '2099-01-01T00:00:00Z' }),
  };

  it('PAIR-RELAY-1: a stamped pair request refuses 404 even on a loopback socket + Host', async () => {
    const fx = makeRouterFixture(pairDeps);
    try {
      const res = await fx.handle(req('POST', '/api/v1/pair', { headers: STAMPED, remote: '127.0.0.1' }));
      assert.equal(res.status, 404);
      assert.deepEqual(res.body, { ok: false, error: 'not found' });
    } finally {
      fx.cleanup();
    }
  });

  it('PAIR-RELAY-2 (control): unstamped pair on loopback still mints (200)', async () => {
    const fx = makeRouterFixture(pairDeps);
    try {
      const res = await fx.handle(req('POST', '/api/v1/pair', { headers: LOOPBACK_HOST, remote: '127.0.0.1' }));
      assert.equal(res.status, 200);
      const body = res.body as { ok: boolean; code: string };
      assert.equal(body.ok, true);
      assert.equal(body.code, 'ABCD1234');
    } finally {
      fx.cleanup();
    }
  });
});

// --- D7: passwords + TOTP refuse the relay path (contract 11) -------------------

describe('edge: D7 relay-path privilege reduction', () => {
  it('D7-1: operator Bearer + stamp gets the exact 403 on totp, passwords and reveal', async () => {
    const fx = makeRouterFixture();
    try {
      const bearer = seedRoleSession(fx, 'operator', 901);
      const cases: Array<{ method: string; path: string }> = [
        { method: 'GET', path: '/api/v1/settings/totp' },
        { method: 'GET', path: '/api/v1/settings/passwords' },
        { method: 'POST', path: '/api/v1/settings/passwords/x/reveal' },
      ];
      for (const c of cases) {
        const res = await fx.handle(req(c.method, c.path, { headers: { authorization: bearer, ...STAMPED } }));
        assert.equal(res.status, 403, `${c.method} ${c.path}`);
        assert.deepEqual(res.body, { ok: false, error: 'private network required' }, `${c.method} ${c.path}`);
      }
    } finally {
      fx.cleanup();
    }
  });

  it('D7-2 (control): the same requests WITHOUT the stamp are not 403', async () => {
    const fx = makeRouterFixture();
    try {
      const bearer = seedRoleSession(fx, 'operator', 902);
      // A test home has no vault — the handlers answer 500; the assertion is
      // exactly "not 403" (the D7 gate must not have fired).
      const totp = await fx.handle(req('GET', '/api/v1/settings/totp', { headers: { authorization: bearer, ...LOOPBACK_HOST } }));
      assert.notEqual(totp.status, 403);
      const list = await fx.handle(req('GET', '/api/v1/settings/passwords', { headers: { authorization: bearer, ...LOOPBACK_HOST } }));
      assert.notEqual(list.status, 403);
      const reveal = await fx.handle(
        req('POST', '/api/v1/settings/passwords/x/reveal', { headers: { authorization: bearer, ...LOOPBACK_HOST } })
      );
      assert.notEqual(reveal.status, 403);
    } finally {
      fx.cleanup();
    }
  });

  it('D7-3: member + stamp still hits the role gate FIRST (403 operator role required)', async () => {
    const fx = makeRouterFixture();
    try {
      const bearer = seedRoleSession(fx, 'member', 903);
      const res = await fx.handle(req('GET', '/api/v1/settings/totp', { headers: { authorization: bearer, ...STAMPED } }));
      assert.equal(res.status, 403);
      assert.deepEqual(res.body, { ok: false, error: 'operator role required' });
    } finally {
      fx.cleanup();
    }
  });
});
