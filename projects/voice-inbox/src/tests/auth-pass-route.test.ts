/**
 * Auth pass-door route tests (cloud-gateway WP-05, SPEC contracts 6 + 15):
 * `POST /api/v1/auth/pass` and `GET /api/v1/auth/options` through the REAL
 * router (fixture idiom of sso-core.test.ts; `/api/v1/...` paths). The pass
 * and the Google-shaped id token are minted for real (Web Crypto ECDSA
 * P-256 / RSASSA-PKCS1-v1_5) with the codec's signPass/googleNonceFor.
 * `deps.passDoor` is the test seam (cast `as any` so the file compiles red
 * before the route exists — at the base the router has neither route, so the
 * success case falls through to the session gate's 401 and the refusals are
 * indistinguishable from it).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  googleNonceFor,
  newJti,
  signPass,
  type EcPublicJwk,
  type RsaPublicJwk,
} from '../../relay/gateway-protocol.js';
import { RELAY_ORIGIN_HEADER } from '../../relay/protocol.js';
import { createRouter, type ApiRequest, type RouteDeps, type Router } from '../routes.js';
import { type VoiceInboxConfig } from '../config.js';
import { openLedger } from '../ledger.js';
import { resolveJwtSecret } from '../identity.js';
import { verifyJwt } from '../jwt.js';
import { GOOGLE_TOKEN_MAX_AGE_S } from '../../relay/gateway-protocol.js';

// Session tokens are JWTs — pin the signing secret (same seam as sso-core).
process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-auth-pass';

const NOW_SEC = Math.floor(Date.now() / 1000);

// --- Key material (minted once per file) ---------------------------------------

const subtle = globalThis.crypto.subtle;

async function makeEcKey(kid: string): Promise<{ pub: EcPublicJwk; priv: CryptoKey }> {
  const pair = (await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const jwk = (await subtle.exportKey('jwk', pair.publicKey)) as { x: string; y: string };
  return { pub: { kid, kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }, priv: pair.privateKey };
}

async function makeRsaKey(kid: string): Promise<{ pub: RsaPublicJwk; priv: CryptoKey }> {
  const pair = (await subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify']
  )) as CryptoKeyPair;
  const jwk = (await subtle.exportKey('jwk', pair.publicKey)) as { n: string; e: string };
  return { pub: { kid, kty: 'RSA', n: jwk.n, e: jwk.e }, priv: pair.privateKey };
}

const CLIENT_ID = 'test-client';
const GW_URL = 'https://gw.example';
const INSTANCE_ID = 'test-pc';

const EC = await makeEcKey('k1');
const RSA = await makeRsaKey('g1');
const RSA2 = await makeRsaKey('g1'); // same kid, different key: the signature-refusal twin

// --- Google-shaped id token (signed RS256 for real) -----------------------------

interface GoogleOpts {
  aud?: string;
  /** The id_token's own audience, independent of the pass audience. */
  googleAud?: string;
  iss?: string;
  sub?: string;
  email?: string;
  emailVerified?: unknown;
  iat?: number;
  exp?: number;
  nonce?: string;
  signingKey?: CryptoKey;
}

async function googleToken(jti: string, opts?: GoogleOpts): Promise<string> {
  const claims: Record<string, unknown> = {
    iss: opts?.iss ?? 'https://accounts.google.com',
    aud: opts?.aud ?? CLIENT_ID,
    sub: opts?.sub ?? 'sub-op-1',
    email: opts?.email ?? 'op@example.com',
    email_verified: opts?.emailVerified !== undefined ? opts.emailVerified : true,
    name: 'Operator',
    iat: opts?.iat ?? NOW_SEC - 60,
    exp: opts?.exp ?? NOW_SEC + GOOGLE_TOKEN_MAX_AGE_S,
  };
  if (opts?.nonce !== undefined) claims['nonce'] = opts.nonce;
  else claims['nonce'] = await googleNonceFor(INSTANCE_ID, jti);
  const b64 = (obj: unknown): string =>
    Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  const signingInput = `${b64({ alg: 'RS256', kid: 'g1' })}.${b64(claims)}`;
  const sig = await subtle.sign(
    'RSASSA-PKCS1-v1_5',
    opts?.signingKey ?? RSA.priv,
    Buffer.from(signingInput, 'utf8')
  );
  return `${signingInput}.${Buffer.from(new Uint8Array(sig)).toString('base64url')}`;
}

interface PassOpts extends GoogleOpts {
  kid?: string;
  iss?: string;
  aud?: string;
  jti?: string;
  iatSec?: number;
  googleForJti?: string; // nonce computed for a DIFFERENT jti (the nonce-refusal twin)
}

async function passFor(opts?: PassOpts): Promise<string> {
  const jti = opts?.jti ?? newJti();
  const aud = opts?.aud ?? INSTANCE_ID;
  const nonceJti = opts?.googleForJti ?? jti;
  const idt = await googleToken(nonceJti, { ...opts, aud: opts?.googleAud ?? CLIENT_ID });
  return signPass({
    privateKey: EC.priv,
    kid: opts?.kid ?? 'k1',
    iss: opts?.iss ?? GW_URL,
    aud,
    jti,
    idt,
    iatSec: opts?.iatSec ?? NOW_SEC,
  });
}

// --- Router fixture ---------------------------------------------------------------

interface Fx {
  dir: string;
  config: VoiceInboxConfig;
  handle: Router;
  cleanup: () => void;
}

function makeRouterFixture(opts?: { withGateway?: boolean; ssoRedirectOrigins?: string[] }): Fx {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-auth-pass-'));
  const savedPaHome = process.env.PA_HOME;
  process.env.PA_HOME = dir;
  const db = openLedger(join(dir, 'ledger.sqlite'));
  const config: VoiceInboxConfig = {
    port: 8787,
    inboxTopic: '0_0',
    sessionTtlHours: 168,
    pairingTtlMinutes: 10,
    minAudioBytes: 8192,
  };
  if (opts?.withGateway !== false) {
    Object.assign(config, {
      gateway: {
        url: GW_URL,
        instanceId: INSTANCE_ID,
        label: 'Test pc',
        directOrigin: 'http://127.0.0.1:8787',
        passKeys: [EC.pub],
        publish: false,
      },
    });
  }
  Object.assign(config, { ssoAllowlist: [{ email: 'op@example.com', role: 'operator' }] });
  if (opts?.ssoRedirectOrigins) Object.assign(config, { ssoRedirectOrigins: opts.ssoRedirectOrigins });
  writeFileSync(join(dir, 'secrets.env'), `GOOGLE_SSO_CLIENT_ID=${CLIENT_ID}\n`, 'utf8');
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
    // The test seam (production leaves it undefined): a local JWKS and a
    // boot floor 100 s in the past, so freshly minted passes clear the
    // claims-boot floor. Cast as any — the field does not exist pre-WP-05.
    passDoor: {
      googleKeys: async (kid: string) => (kid === 'g1' ? [RSA.pub] : []),
      bootSec: NOW_SEC - 100,
    },
  } as unknown as RouteDeps;
  return {
    dir,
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
    jsonBody?: unknown;
    rawBody?: string;
    headers?: Record<string, string | string[] | undefined>;
    remote?: string;
  }
): ApiRequest {
  const body =
    opts?.rawBody !== undefined
      ? Buffer.from(opts.rawBody, 'utf8')
      : Buffer.from(JSON.stringify(opts?.jsonBody ?? {}), 'utf8');
  return {
    method,
    pathname,
    query: new URLSearchParams(),
    headers: opts?.headers ?? {},
    body,
    remoteAddress: opts?.remote ?? '127.0.0.1',
  };
}

const PASS_PATH = '/api/v1/auth/pass';
const OPTIONS_PATH = '/api/v1/auth/options';

async function postPass(fx: Fx, pass: unknown, extraHeaders?: Record<string, string>): Promise<{ status: number; body: unknown }> {
  const res = await fx.handle(
    req('POST', PASS_PATH, {
      jsonBody: { pass },
      headers: extraHeaders ? { ...extraHeaders } : undefined,
    })
  );
  return { status: res.status, body: res.body };
}

const REFUSED = { ok: false, error: 'pass refused' };

// --- The success path --------------------------------------------------------------

describe('POST /api/v1/auth/pass (cloud-gateway contract 6)', () => {
  it('PASS-OK: a valid pass answers exactly {ok, session_token, tenant_id} and the token opens /me with role', async () => {
    const fx = makeRouterFixture();
    try {
      const { status, body } = await postPass(fx, await passFor());
      assert.equal(status, 200, `expected 200, got ${status}: ${JSON.stringify(body)}`);
      const b = body as Record<string, unknown>;
      assert.deepEqual(
        Object.keys(b).sort(),
        ['ok', 'session_token', 'tenant_id'],
        `success body keys must be exactly ok/session_token/tenant_id, got ${Object.keys(b).join(',')}`
      );
      assert.equal(b['ok'], true);
      assert.match(b['session_token'] as string, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
      assert.match(b['tenant_id'] as string, /^t-\d+$/);
      // The token authenticates /me and the body now carries role.
      const me = await fx.handle(
        req('GET', '/api/v1/me', { headers: { authorization: `Bearer ${b['session_token']}` } })
      );
      assert.equal(me.status, 200);
      assert.deepEqual(me.body, {
        ok: true,
        tenant_id: b['tenant_id'],
        display_name: 'Operator',
        role: 'operator',
        instance_label: 'Test pc',
      });
      // And the JWT really verifies against the pinned secret.
      const claims = verifyJwt(b['session_token'] as string, resolveJwtSecret(), NOW_SEC);
      assert.ok(claims, 'session token does not verify');
    } finally {
      fx.cleanup();
    }
  });

  // --- Refusals: each against a valid-pass control, each answering EXACTLY
  // 401 {"ok":false,"error":"pass refused"} -------------------------------------

  const refusals: Array<[string, () => Promise<unknown>]> = [
    ['wrong kid', () => passFor({ kid: 'not-in-config' })],
    ['aud other-pc', () => passFor({ aud: 'other-pc' })],
    ['iss evil.example', () => passFor({ iss: 'https://evil.example' })],
    ['iat before bootSec', () => passFor({ iatSec: NOW_SEC - 110 })], // bootSec = NOW_SEC - 100
    ['google token signed by a different RSA key', () => passFor({ signingKey: RSA2.priv })],
    ['google aud ≠ client id', () => passFor({ googleAud: 'other-client' })],
    ['nonce for a different jti', () => passFor({ googleForJti: 'other-jti-0123456789ab' })],
    ['google iat 700 s old', () => passFor({ iat: NOW_SEC - 700, exp: NOW_SEC + 60 })],
    ['email not allowlisted', () => passFor({ email: 'stranger@example.com', sub: 'sub-stranger-1' })],
    ['email_verified false', () => passFor({ emailVerified: false })],
  ];

  for (const [label, makeBad] of refusals) {
    it(`refuses: ${label} — exactly 401 pass refused, against a valid control`, async () => {
      const fx = makeRouterFixture();
      try {
        // Control: an unmutated pass gets IN in the same fixture.
        const control = await postPass(fx, await passFor());
        assert.equal(control.status, 200, `valid-pass control failed: ${JSON.stringify(control.body)}`);
        const bad = await makeBad();
        const { status, body } = await postPass(fx, bad);
        assert.equal(status, 401);
        assert.deepEqual(body, REFUSED);
      } finally {
        fx.cleanup();
      }
    });
  }

  it('refuses: replay of the success pass (one redemption per jti)', async () => {
    const fx = makeRouterFixture();
    try {
      const pass = await passFor();
      const first = await postPass(fx, pass);
      assert.equal(first.status, 200);
      const second = await postPass(fx, pass);
      assert.equal(second.status, 401);
      assert.deepEqual(second.body, REFUSED);
    } finally {
      fx.cleanup();
    }
  });

  it('refuses: body {} (no pass) and a non-JSON body', async () => {
    const fx = makeRouterFixture();
    try {
      const empty = await postPass(fx, undefined);
      assert.equal(empty.status, 401);
      assert.deepEqual(empty.body, REFUSED);
      const raw = await fx.handle(req('POST', PASS_PATH, { rawBody: 'not json at all' }));
      assert.equal(raw.status, 401);
      assert.deepEqual(raw.body, REFUSED);
    } finally {
      fx.cleanup();
    }
  });

  it('gateway unconfigured ⇒ exactly 404 not found (the route does not exist)', async () => {
    const fx = makeRouterFixture({ withGateway: false });
    try {
      const res = await fx.handle(req('POST', PASS_PATH, { jsonBody: { pass: 'x' } }));
      assert.equal(res.status, 404);
      assert.deepEqual(res.body, { ok: false, error: 'not found' });
    } finally {
      fx.cleanup();
    }
  });

  it('rate limit: the 11th POST within a minute from one address answers 429', async () => {
    const fx = makeRouterFixture();
    try {
      for (let i = 0; i < 10; i += 1) {
        const res = await postPass(fx, 'garbage');
        assert.equal(res.status, 401, `request ${i + 1} should be a plain refusal`);
      }
      const eleventh = await postPass(fx, 'garbage');
      assert.equal(eleventh.status, 429);
      assert.deepEqual(eleventh.body, { ok: false, error: 'rate limited' });
    } finally {
      fx.cleanup();
    }
  });

  it('rate limit is split by edge (risk 16): ten relay-stamped POSTs exhaust only the relay bucket', async () => {
    const fx = makeRouterFixture();
    try {
      const stamp = { [RELAY_ORIGIN_HEADER]: 'https://relay.example' };
      for (let i = 0; i < 10; i += 1) {
        const res = await postPass(fx, 'garbage', stamp);
        assert.equal(res.status, 401, `relay request ${i + 1} should be a plain refusal`);
      }
      const relay11th = await postPass(fx, 'garbage', stamp);
      assert.equal(relay11th.status, 429);
      assert.deepEqual(relay11th.body, { ok: false, error: 'rate limited' });
      // The same remoteAddress, direct edge: the relay exhaust does not lock it out.
      const direct = await postPass(fx, 'garbage');
      assert.notEqual(direct.status, 429, 'relay exhaustion must not consume the direct bucket');
    } finally {
      fx.cleanup();
    }
  });
});

// --- GET /api/v1/auth/options ---------------------------------------------------

describe('GET /api/v1/auth/options (cloud-gateway contract 15)', () => {
  it('OPTIONS-1: configured ⇒ {ok, gateway_url, instance_id, via:direct}', async () => {
    const fx = makeRouterFixture();
    try {
      const res = await fx.handle(req('GET', OPTIONS_PATH));
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, {
        ok: true,
        gateway_url: GW_URL,
        instance_id: INSTANCE_ID,
        via: 'direct',
        direct_sso: false,
      });
    } finally {
      fx.cleanup();
    }
  });

  it('OPTIONS-2: a relay-stamped request reports via:relay', async () => {
    const fx = makeRouterFixture();
    try {
      const res = await fx.handle(req('GET', OPTIONS_PATH, { headers: { [RELAY_ORIGIN_HEADER]: 'https://relay.example' } }));
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, {
        ok: true,
        gateway_url: GW_URL,
        instance_id: INSTANCE_ID,
        via: 'relay',
        direct_sso: false,
      });
    } finally {
      fx.cleanup();
    }
  });

  it('OPTIONS-3: unconfigured ⇒ {ok, gateway_url:null, instance_id:null, via:direct}', async () => {
    const fx = makeRouterFixture({ withGateway: false });
    try {
      const res = await fx.handle(req('GET', OPTIONS_PATH));
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { ok: true, gateway_url: null, instance_id: null, via: 'direct', direct_sso: false });
    } finally {
      fx.cleanup();
    }
  });

  it('OPTIONS-4: an instance with its own Google sign-in reports direct_sso:true', async () => {
    const fx = makeRouterFixture({ ssoRedirectOrigins: ['http://127.0.0.1:8787'] });
    try {
      const res = await fx.handle(req('GET', OPTIONS_PATH));
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, {
        ok: true,
        gateway_url: GW_URL,
        instance_id: INSTANCE_ID,
        via: 'direct',
        direct_sso: true,
      });
    } finally {
      fx.cleanup();
    }
  });

  it('OPTIONS-4: POST answers 405', async () => {
    const fx = makeRouterFixture();
    try {
      const res = await fx.handle(req('POST', OPTIONS_PATH, { jsonBody: {} }));
      assert.equal(res.status, 405);
    } finally {
      fx.cleanup();
    }
  });
});

// --- GET /api/v1/me — instance_label (profile chip, 2026-11-23) ----------------------
// The label rides the AUTHENTICATED answer only; /auth/options stays free of it.

describe('GET /api/v1/me instance_label', () => {
  async function meBody(fx: Fx): Promise<{ status: number; body: unknown }> {
    const pass = await postPass(fx, await passFor());
    const token = (pass.body as Record<string, unknown>)['session_token'];
    return fx.handle(req('GET', '/api/v1/me', { headers: { authorization: `Bearer ${token}` } }));
  }

  it('ME-LABEL-1: present with the gateway label', async () => {
    const fx = makeRouterFixture();
    try {
      const me = await meBody(fx);
      assert.equal(me.status, 200);
      assert.equal((me.body as Record<string, unknown>)['instance_label'], 'Test pc');
    } finally {
      fx.cleanup();
    }
  });

  it('ME-LABEL-2: the key is absent (not null) when there is no gateway label', async () => {
    const fx = makeRouterFixture();
    try {
      const pass = await postPass(fx, await passFor());
      const token = (pass.body as Record<string, unknown>)['session_token'];
      delete fx.config.gateway; // the handler reads the live config per request
      const me = await fx.handle(req('GET', '/api/v1/me', { headers: { authorization: `Bearer ${token}` } }));
      assert.equal(me.status, 200);
      assert.equal('instance_label' in (me.body as Record<string, unknown>), false);
    } finally {
      fx.cleanup();
    }
  });

  it('ME-LABEL-3: unauthenticated /me is still the pinned 401 and leaks no label', async () => {
    const fx = makeRouterFixture();
    try {
      const res = await fx.handle(req('GET', '/api/v1/me'));
      assert.equal(res.status, 401);
      assert.deepEqual(res.body, { ok: false, error: 'unauthorized' });
    } finally {
      fx.cleanup();
    }
  });

  it('ME-LABEL-4: the pre-auth /auth/options never carries instance_label', async () => {
    const fx = makeRouterFixture();
    try {
      const res = await fx.handle(req('GET', OPTIONS_PATH));
      assert.equal('instance_label' in (res.body as Record<string, unknown>), false);
    } finally {
      fx.cleanup();
    }
  });
});
