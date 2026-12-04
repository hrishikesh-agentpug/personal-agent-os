/**
 * SSO core tests (telegram-elimination WP-01, SPEC §2.1): the
 * `GET /api/v1/auth/sso/google/start` endpoint through the REAL router, the
 * `handleSsoLoginCallback` login branch with injected collaborators, and the
 * operator-surface role gate. The not-yet-landed exports are reached through
 * namespace reads at run time so the file compiles (and fails red) before the
 * production edits land — the brief's rule-8 convention.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { createRouter, type ApiRequest, type RouteDeps, type Router } from '../routes.js';
import { type VoiceInboxConfig } from '../config.js';
import { openLedger, upsertTenant } from '../ledger.js';
import { createSession, resolveJwtSecret } from '../identity.js';
import * as identityMod from '../identity.js';
import { AUTH_PAGE_FAIL } from '../auth-callback.js';
import { readAuthRequestRowByState, type AuthRequestRow } from '../auth-providers.js';
import { verifyJwt } from '../jwt.js';
import type { SsoLoginDeps } from '../sso-login.js';
import * as ssoLoginMod from '../sso-login.js';

// Session tokens are JWTs — pin the signing secret (get-or-create would
// otherwise write the real ~/.pa/voice-inbox/jwt-secret).
process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-sso-core';

// --- Namespace reads at run time (rule 8) ------------------------------------

const ssoLoginAny = ssoLoginMod as unknown as Record<string, unknown>;
const identityAny = identityMod as unknown as Record<string, unknown>;

type HandleSsoLoginCallback = (
  row: AuthRequestRow,
  code: string | null,
  deps: SsoLoginDeps,
  db: Database.Database,
  markRow: (row: AuthRequestRow) => void
) => Promise<{ status: number; html: string }>;
const handleSsoLoginCallback = ssoLoginAny['handleSsoLoginCallback'] as
  | HandleSsoLoginCallback
  | undefined;
const parseIdTokenClaims = ssoLoginAny['parseIdTokenClaims'] as
  | ((idToken: string) =>
      | { sub: string; email: string; emailVerified: boolean; name?: string; aud: unknown; iss: string; exp: number; iat: number }
      | undefined)
  | undefined;
const resolveSsoTenant = identityAny['resolveSsoTenant'] as
  | ((db: Database.Database, principal: { sub: string; email: string; name?: string }, role: 'operator' | 'member') => string)
  | undefined;

function requireExport<T>(value: T | undefined, name: string): T {
  assert.ok(value, `${name} is not exported yet`);
  return value;
}

// --- Clock fixture -------------------------------------------------------------

const NOW = new Date('2026-11-14T10:00:00Z');
const NOW_SEC = Math.floor(NOW.getTime() / 1000);

// --- Router fixture ------------------------------------------------------------

interface Fx {
  dir: string;
  db: ReturnType<typeof openLedger>;
  config: VoiceInboxConfig;
  handle: Router;
  secretsPath: string;
  cleanup: () => void;
}

interface FxOpts {
  redirectOrigins?: string[];
  allowlist?: Array<{ email: string; role: 'operator' | 'member' }>;
}

function makeRouterFixture(opts?: FxOpts): Fx {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-sso-core-'));
  const savedPaHome = process.env.PA_HOME;
  process.env.PA_HOME = dir; // broker rows + secrets.env resolve under the temp home
  const db = openLedger(join(dir, 'ledger.sqlite'));
  const config: VoiceInboxConfig = {
    port: 8787,
    inboxTopic: '-1001234567890_1040',
    sessionTtlHours: 168,
    pairingTtlMinutes: 10,
    minAudioBytes: 8192,
  };
  // The sso fields do not exist on the pre-WP type (rule 8): attach via
  // Object.assign so the file compiles red.
  if (opts?.redirectOrigins) Object.assign(config, { ssoRedirectOrigins: opts.redirectOrigins });
  if (opts?.allowlist) Object.assign(config, { ssoAllowlist: opts.allowlist });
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
  };
  return {
    dir,
    db,
    config,
    handle: createRouter(deps),
    secretsPath,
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
    query?: Record<string, string>;
    headers?: Record<string, string | string[] | undefined>;
    body?: Buffer;
    remote?: string;
  }
): ApiRequest {
  return {
    method,
    pathname,
    query: new URLSearchParams(opts?.query ?? {}),
    headers: opts?.headers ?? {},
    body: opts?.body ?? Buffer.alloc(0),
    remoteAddress: opts?.remote ?? '127.0.0.1',
  };
}

// --- SSO-login-call fixtures -----------------------------------------------------

function makeLoginRow(overrides?: Partial<AuthRequestRow>): AuthRequestRow {
  return {
    request_id: 'sso-test0001',
    task_id: '',
    tenant_id: '',
    shape: 'login',
    provider: 'google-login',
    kind: 'login',
    status: 'pending',
    created_at: NOW.toISOString(),
    expires_at: new Date(NOW.getTime() + 30 * 60 * 1000).toISOString(),
    state: 'state-abc',
    code_verifier: 'verifier-abc',
    redirect_uri: 'http://127.0.0.1:8787/api/v1/auth/callback',
    auth_id: null,
    answer_pointer: null,
    delivered_at: null,
    ...overrides,
  };
}

interface ClaimOpts {
  aud?: unknown;
  iss?: string;
  exp?: number;
  iat?: number;
  email?: string;
  emailVerified?: unknown;
  sub?: string;
}

function mintIdToken(claims: Record<string, unknown>): string {
  const b64 = (obj: unknown): string => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  return `${b64({ alg: 'RS256', kid: 'test' })}.${b64(claims)}.sig`;
}

function baseClaims(opts?: ClaimOpts): Record<string, unknown> {
  return {
    iss: opts?.iss ?? 'https://accounts.google.com',
    aud: opts?.aud ?? 'test-sso-client-id',
    sub: opts?.sub ?? 'sub-op-1',
    email: opts?.email ?? 'op@example.com',
    email_verified: opts?.emailVerified ?? true,
    name: 'Operator',
    exp: opts?.exp ?? NOW_SEC + 600,
    iat: opts?.iat ?? NOW_SEC - 60,
  };
}

interface SsoHarness {
  deps: SsoLoginDeps;
  rows: AuthRequestRow[];
  markRow: (row: AuthRequestRow) => void;
  fetchCalls: { n: number };
  mintedToken: { token: string };
}

function makeSsoHarness(
  fx: Fx,
  opts?: {
    allowlist?: Array<{ email: string; role: 'operator' | 'member' }>;
    readSecret?: (key: string) => string | undefined;
    idToken?: string;
  }
): SsoHarness {
  const rows: AuthRequestRow[] = [];
  const markRow = (row: AuthRequestRow): void => {
    rows.push(JSON.parse(JSON.stringify(row)) as AuthRequestRow);
  };
  const fetchCalls = { n: 0 };
  const mintedToken = { token: '' };
  const idToken = opts?.idToken ?? mintIdToken(baseClaims());
  const fetchStub: typeof fetch = async () => {
    fetchCalls.n += 1;
    return new Response(
      JSON.stringify({ access_token: 'at', id_token: idToken, token_type: 'Bearer' }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  };
  const createSessionCapture: typeof identityMod.createSession = (db, tenantId, ttl, now, existingToken) => {
    const r = identityMod.createSession(db, tenantId, ttl, now, existingToken);
    mintedToken.token = r.token;
    return r;
  };
  const deps: SsoLoginDeps = {
    readSecret:
      opts?.readSecret ??
      ((key: string) => (key === 'GOOGLE_SSO_CLIENT_ID' ? 'test-sso-client-id' : key === 'GOOGLE_SSO_CLIENT_SECRET' ? 'test-sso-secret' : undefined)),
    fetchFn: fetchStub,
    now: () => NOW,
    resolveSsoTenant: requireExport(resolveSsoTenant, 'identity.resolveSsoTenant'),
    createSession: createSessionCapture,
    config: { sessionTtlHours: fx.config.sessionTtlHours },
    allowlist: opts?.allowlist ?? [{ email: 'op@example.com', role: 'operator' }],
  };
  return { deps, rows, markRow, fetchCalls, mintedToken };
}

function seedRoleSession(fx: Fx, role: 'operator' | 'member', telegramUserId: number): string {
  const t = upsertTenant(fx.db, { telegramUserId, telegramChatId: 0, displayName: `SSO ${role}` });
  // Test fixture seed only — the production writer is resolveSsoTenant.
  fx.db.prepare('UPDATE tenants SET role = ? WHERE tenant_id = ?').run(role, t.tenant_id);
  const { token } = createSession(fx.db, t.tenant_id, 168);
  return `Bearer ${token}`;
}

// --- START ---------------------------------------------------------------------

describe('GET /api/v1/auth/sso/google/start', () => {
  it('START-1: configured origin + matching Host mints the authorize URL and a login broker row', async () => {
    const fx = makeRouterFixture({ redirectOrigins: ['http://127.0.0.1:8787'] });
    try {
      const res = await fx.handle(req('GET', '/api/v1/auth/sso/google/start', { headers: { host: '127.0.0.1:8787' } }));
      assert.equal(res.status, 200);
      const body = res.body as { ok: boolean; auth_url: string };
      assert.equal(body.ok, true);
      const url = new URL(body.auth_url);
      assert.equal(url.origin, 'https://accounts.google.com');
      assert.equal(url.pathname, '/o/oauth2/v2/auth');
      assert.equal(url.searchParams.get('client_id'), 'test-sso-client-id');
      assert.equal(url.searchParams.get('response_type'), 'code');
      assert.equal(url.searchParams.get('scope'), 'openid email profile');
      assert.match(url.searchParams.get('state') ?? '', /^[0-9a-f]{32}$/);
      assert.ok((url.searchParams.get('code_challenge') ?? '').length > 0);
      assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
      assert.equal(url.searchParams.get('redirect_uri'), 'http://127.0.0.1:8787/api/v1/auth/callback');
      assert.equal(url.searchParams.get('prompt'), 'select_account');
      const row = readAuthRequestRowByState(url.searchParams.get('state') ?? '');
      assert.ok(row, 'broker row missing for the minted state');
      assert.match(row.request_id, /^sso-[0-9a-f]{12}$/);
      assert.equal(row.kind, 'login');
      assert.equal(row.shape, 'login');
      assert.equal(row.provider, 'google-login');
      assert.equal(row.task_id, '');
      assert.equal(row.tenant_id, '');
      assert.equal(row.status, 'pending');
      assert.equal(row.redirect_uri, 'http://127.0.0.1:8787/api/v1/auth/callback');
      assert.ok(row.code_verifier, 'pkce verifier missing on the row');
      const expiryMs = Date.parse(row.expires_at) - Date.parse(row.created_at);
      assert.equal(expiryMs, 30 * 60 * 1000);
    } finally {
      fx.cleanup();
    }
  });

  it('START-2: unconfigured (no sso block) answers the exact cloaked 404', async () => {
    const fx = makeRouterFixture();
    try {
      const res = await fx.handle(req('GET', '/api/v1/auth/sso/google/start', { headers: { host: '127.0.0.1:8787' } }));
      assert.equal(res.status, 404);
      assert.deepEqual(res.body, { ok: false, error: 'not found' });
    } finally {
      fx.cleanup();
    }
  });

  it('START-1b: a trailing-slash + uppercase configured origin matches and the minted redirect_uri is NORMALIZED (verify F1)', async () => {
    const fx = makeRouterFixture({ redirectOrigins: ['HTTP://127.0.0.1:8787/'] });
    try {
      const res = await fx.handle(req('GET', '/api/v1/auth/sso/google/start', { headers: { host: '127.0.0.1:8787' } }));
      assert.equal(res.status, 200);
      const body = res.body as { ok: boolean; auth_url: string };
      assert.equal(body.ok, true);
      const url = new URL(body.auth_url);
      // The raw config spelling must never leak into the redirect_uri —
      // 'HTTP://…//' would never match a Console registration.
      assert.equal(url.searchParams.get('redirect_uri'), 'http://127.0.0.1:8787/api/v1/auth/callback');
      const row = readAuthRequestRowByState(url.searchParams.get('state') ?? '');
      assert.ok(row, 'broker row missing for the minted state');
      assert.equal(row.redirect_uri, 'http://127.0.0.1:8787/api/v1/auth/callback');
    } finally {
      fx.cleanup();
    }
  });

  it('START-3: Host outside the configured origins answers 403 origin not allowed', async () => {
    const fx = makeRouterFixture({ redirectOrigins: ['http://127.0.0.1:8787'] });
    try {
      const res = await fx.handle(req('GET', '/api/v1/auth/sso/google/start', { headers: { host: 'evil.example.com' } }));
      assert.equal(res.status, 403);
      assert.deepEqual(res.body, { ok: false, error: 'origin not allowed' });
    } finally {
      fx.cleanup();
    }
  });

  it('START-4: the 6th request inside one minute from one IP answers 429', async () => {
    const fx = makeRouterFixture({ redirectOrigins: ['http://127.0.0.1:8787'] });
    try {
      for (let i = 0; i < 5; i += 1) {
        const res = await fx.handle(req('GET', '/api/v1/auth/sso/google/start', { headers: { host: '127.0.0.1:8787' } }));
        assert.equal(res.status, 200, `request ${i + 1} should pass the limiter`);
      }
      const sixth = await fx.handle(req('GET', '/api/v1/auth/sso/google/start', { headers: { host: '127.0.0.1:8787' } }));
      assert.equal(sixth.status, 429);
      assert.deepEqual(sixth.body, { ok: false, error: 'rate limited' });
    } finally {
      fx.cleanup();
    }
  });
});

// --- The login callback branch ---------------------------------------------------

describe('handleSsoLoginCallback', () => {
  it('CB-LOGIN-1: happy path answers the storage page, marks the row answered, mints a verifiable session, writes no token file', async () => {
    const handle = requireExport(handleSsoLoginCallback, 'sso-login.handleSsoLoginCallback');
    const fx = makeRouterFixture();
    try {
      const h = makeSsoHarness(fx);
      const res = await handle(makeLoginRow(), 'one-time-code', h.deps, fx.db, h.markRow);
      assert.equal(res.status, 200);
      assert.ok(res.html.includes('vi.session_token'), 'page missing the session-token storage');
      assert.ok(res.html.includes('vi.tenant_id'), 'page missing the tenant storage');
      const last = h.rows[h.rows.length - 1];
      assert.ok(last, 'no markRow call recorded');
      assert.equal(last.status, 'answered');
      assert.equal(last.answer_pointer, null);
      assert.ok(h.mintedToken.token, 'no session JWT minted');
      const claims = verifyJwt(h.mintedToken.token, resolveJwtSecret(), NOW_SEC);
      assert.ok(claims, 'minted JWT does not verify');
      const tenantId = claims!.sub;
      assert.match(tenantId, /^t-\d+$/);
      assert.equal(existsSync(join(fx.dir, 'google-token.json')), false, 'a token file was written');
      const tenantRow = fx.db.prepare('SELECT google_sub, google_email, role FROM tenants WHERE tenant_id = ?').get(tenantId) as
        | { google_sub: string; google_email: string; role: string }
        | undefined;
      assert.ok(tenantRow, 'tenant row missing after the callback');
      assert.equal(tenantRow.google_sub, 'sub-op-1');
      assert.equal(tenantRow.google_email, 'op@example.com');
      assert.equal(tenantRow.role, 'operator');
    } finally {
      fx.cleanup();
    }
  });

  const negatives: Array<[string, ClaimOpts]> = [
    ['aud', { aud: 'other-client' }],
    ['iss', { iss: 'https://evil.example.com' }],
    ['exp', { exp: NOW_SEC - 3600 }],
    ['iat', { iat: NOW_SEC + 3600 }],
    ['email_verified', { emailVerified: false }],
  ];
  for (const [label, claimOpts] of negatives) {
    it(`CB-LOGIN (${label}): the claim negative marks the row cancelled and answers the fail page`, async () => {
      const handle = requireExport(handleSsoLoginCallback, 'sso-login.handleSsoLoginCallback');
      const fx = makeRouterFixture();
      try {
        const h = makeSsoHarness(fx, { idToken: mintIdToken(baseClaims(claimOpts)) });
        const res = await handle(makeLoginRow(), 'one-time-code', h.deps, fx.db, h.markRow);
        assert.equal(res.status, 400);
        assert.equal(res.html, AUTH_PAGE_FAIL);
        const last = h.rows[h.rows.length - 1];
        assert.ok(last, 'no markRow call recorded');
        assert.equal(last.status, 'cancelled');
        assert.equal(h.mintedToken.token, '', 'a session was minted despite the refusal');
      } finally {
        fx.cleanup();
      }
    });
  }

  it('CB-LOGIN-7: an email off the allowlist is refused and mints no tenant', async () => {
    const handle = requireExport(handleSsoLoginCallback, 'sso-login.handleSsoLoginCallback');
    const fx = makeRouterFixture();
    try {
      const h = makeSsoHarness(fx, { idToken: mintIdToken(baseClaims({ email: 'other@example.com' })) });
      const res = await handle(makeLoginRow(), 'one-time-code', h.deps, fx.db, h.markRow);
      assert.equal(res.status, 400);
      assert.equal(res.html, AUTH_PAGE_FAIL);
      const last = h.rows[h.rows.length - 1];
      assert.equal(last.status, 'cancelled');
      const count = (fx.db.prepare('SELECT COUNT(*) AS c FROM tenants').get() as { c: number }).c;
      assert.equal(count, 0, 'a tenant row was minted for a non-allowlisted email');
    } finally {
      fx.cleanup();
    }
  });

  it('CB-LOGIN-8: absent secrets refuse before any fetch', async () => {
    const handle = requireExport(handleSsoLoginCallback, 'sso-login.handleSsoLoginCallback');
    const fx = makeRouterFixture();
    try {
      const h = makeSsoHarness(fx, { readSecret: () => undefined });
      const res = await handle(makeLoginRow(), 'one-time-code', h.deps, fx.db, h.markRow);
      assert.equal(res.status, 400);
      assert.equal(res.html, AUTH_PAGE_FAIL);
      assert.equal(h.fetchCalls.n, 0, 'a token fetch was attempted without secrets');
      const last = h.rows[h.rows.length - 1];
      assert.equal(last.status, 'cancelled');
    } finally {
      fx.cleanup();
    }
  });

  it('parseIdTokenClaims decodes the middle segment and returns undefined on garbage', () => {
    const parse = requireExport(parseIdTokenClaims, 'sso-login.parseIdTokenClaims');
    const claims = parse(mintIdToken(baseClaims()));
    assert.ok(claims);
    assert.equal(claims!.sub, 'sub-op-1');
    assert.equal(claims!.email, 'op@example.com');
    assert.equal(claims!.emailVerified, true);
    assert.equal(parse('not-a-jwt'), undefined);
    assert.equal(parse('a.b'), undefined);
    assert.equal(parse(`${Buffer.from('x').toString('base64url')}.${Buffer.from('not json', 'utf8').toString('base64url')}.s`), undefined);
  });
});

// --- Operator-surface role gate ---------------------------------------------------

describe('operator-surface role gate', () => {
  it('GATE-1: member session gets 403 on PATCH /api/v1/settings/models; operator answers as today', async () => {
    const fx = makeRouterFixture();
    try {
      const member = seedRoleSession(fx, 'member', 771);
      const op = seedRoleSession(fx, 'operator', 772);
      const memberRes = await fx.handle(
        req('PATCH', '/api/v1/settings/models', { headers: { authorization: member }, body: Buffer.from('{"cli":{}}') })
      );
      assert.equal(memberRes.status, 403);
      assert.deepEqual(memberRes.body, { ok: false, error: 'operator role required' });
      const opRes = await fx.handle(
        req('PATCH', '/api/v1/settings/models', { headers: { authorization: op }, body: Buffer.from('{"cli":{}}') })
      );
      assert.notEqual(opRes.status, 403);
    } finally {
      fx.cleanup();
    }
  });

  it('GATE-2: member session gets 403 on POST /api/v1/commands; operator answers as today', async () => {
    const fx = makeRouterFixture();
    try {
      const member = seedRoleSession(fx, 'member', 773);
      const op = seedRoleSession(fx, 'operator', 774);
      const memberRes = await fx.handle(
        req('POST', '/api/v1/commands', { headers: { authorization: member }, body: Buffer.from('{}') })
      );
      assert.equal(memberRes.status, 403);
      assert.deepEqual(memberRes.body, { ok: false, error: 'operator role required' });
      const opRes = await fx.handle(
        req('POST', '/api/v1/commands', { headers: { authorization: op }, body: Buffer.from('{}') })
      );
      assert.notEqual(opRes.status, 403);
    } finally {
      fx.cleanup();
    }
  });
});
