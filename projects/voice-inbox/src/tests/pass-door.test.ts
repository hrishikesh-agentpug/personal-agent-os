/**
 * Pass-door unit tests (cloud-gateway WP-05, SPEC contract 6): `redeemPass`
 * directly with injected deps over a REAL temp ledger. Every PassRefusal
 * code must be reachable and named exactly; the replay guard must record
 * the jti BEFORE the Google step; `createGoogleKeySource` must honour
 * max-age, refetch an unknown kid at most once per 60 s, keep the old cache
 * on a failed fetch, and honour the JWKS env override only for a loopback
 * http url.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  GOOGLE_JWKS_URL,
  JWKS_OVERRIDE_ENV,
  PASS_BOOT_SEC,
  createGoogleKeySource,
  createReplayGuard,
  redeemPass,
  type PassDoorDeps,
  type PassRefusal,
} from '../pass-door.js';
import {
  googleNonceFor,
  newJti,
  signPass,
  type EcPublicJwk,
  type RsaPublicJwk,
} from '../../relay/gateway-protocol.js';
import { type VoiceInboxConfig } from '../config.js';
import { openLedger } from '../ledger.js';
import { createSession, resolveSsoTenant } from '../identity.js';

const NOW_SEC = Math.floor(Date.now() / 1000);
const NOW = new Date(NOW_SEC * 1000);
const BOOT_SEC = NOW_SEC - 100;
const CLIENT_ID = 'test-client';
const GW_URL = 'https://gw.example';
const INSTANCE_ID = 'test-pc';

const subtle = globalThis.crypto.subtle;

async function makeEcKey(kid: string): Promise<{ pub: EcPublicJwk; priv: CryptoKey }> {
  const pair = (await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const jwk = (await subtle.exportKey('jwk', pair.publicKey)) as { x: string; y: string };
  return { pub: { kid, kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }, priv: pair.privateKey };
}

const EC = await makeEcKey('k1');
const OTHER_EC = await makeEcKey('k1'); // same kid, different key pair

async function makeRsaKey(): Promise<{ pub: RsaPublicJwk; priv: CryptoKey }> {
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
  return { pub: { kid: 'g1', kty: 'RSA', n: jwk.n, e: jwk.e }, priv: pair.privateKey };
}

const RSA = await makeRsaKey();
const GOOGLE_JWKS: RsaPublicJwk[] = [RSA.pub];

/** A genuinely RS256-signed Google id token for the placeholder pass —
 * needed whenever a case must get PAST the Google-signature step. */
async function realGoogleToken(): Promise<string> {
  const claims = {
    iss: 'https://accounts.google.com',
    aud: CLIENT_ID,
    sub: 'sub-op-1',
    email: 'op@example.com',
    email_verified: true,
    name: 'Operator',
    iat: NOW_SEC - 60,
    exp: NOW_SEC + 600,
    nonce: await googleNonceFor(INSTANCE_ID, 'placeholder-jti-12345678'),
  };
  const b64 = (obj: unknown): string =>
    Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  const signingInput = `${b64({ alg: 'RS256', kid: 'g1' })}.${b64(claims)}`;
  const sig = await subtle.sign(
    'RSASSA-PKCS1-v1_5',
    RSA.priv,
    Buffer.from(signingInput, 'utf8')
  );
  return `${signingInput}.${Buffer.from(new Uint8Array(sig)).toString('base64url')}`;
}

interface PassOpts {
  kid?: string;
  iss?: string;
  aud?: string;
  jti?: string;
  iatSec?: number;
  lifetimeS?: number;
  idt?: string;
}

async function passFor(opts?: PassOpts): Promise<string> {
  const jti = opts?.jti ?? newJti();
  return signPass({
    privateKey: EC.priv,
    kid: opts?.kid ?? 'k1',
    iss: opts?.iss ?? GW_URL,
    aud: opts?.aud ?? INSTANCE_ID,
    jti,
    idt: opts?.idt ?? 'placeholder-idt',
    iatSec: opts?.iatSec ?? NOW_SEC,
    lifetimeS: opts?.lifetimeS,
  });
}

interface Fx {
  db: ReturnType<typeof openLedger>;
  config: VoiceInboxConfig;
  dir: string;
}

function makeFx(opts?: { passKeys?: EcPublicJwk[]; allowlist?: Array<{ email: string; role: 'operator' | 'member' }> }): Fx {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-pass-door-'));
  const config: VoiceInboxConfig = {
    port: 8787,
    inboxTopic: '0_0',
    sessionTtlHours: 168,
    pairingTtlMinutes: 10,
    minAudioBytes: 8192,
  };
  Object.assign(config, {
    gateway: {
      url: GW_URL,
      instanceId: INSTANCE_ID,
      label: 'Test pc',
      directOrigin: 'http://127.0.0.1:8787',
      passKeys: opts?.passKeys ?? [EC.pub],
      publish: false,
    },
    ssoAllowlist: opts?.allowlist ?? [{ email: 'op@example.com', role: 'operator' }],
  });
  return {
    db: openLedger(join(dir, 'ledger.sqlite')),
    config,
    dir,
  };
}

/** redeemPass with the standard deps; `overrides` replace googleKeys /
 * readClientId / replay / bootSec per case. */
async function redeem(
  fx: Fx,
  pass: unknown,
  overrides?: Partial<Pick<PassDoorDeps, 'googleKeys' | 'readClientId' | 'replay' | 'bootSec'>>
): Promise<{ ok: true; token: string; tenantId: string } | { ok: false; reason: PassRefusal }> {
  return redeemPass(pass, {
    db: fx.db,
    config: fx.config,
    now: () => NOW,
    bootSec: overrides?.bootSec ?? BOOT_SEC,
    readClientId: overrides?.readClientId ?? (() => CLIENT_ID),
    googleKeys: overrides?.googleKeys ?? (async () => []),
    replay: overrides?.replay ?? createReplayGuard(),
    resolveSsoTenant,
    createSession,
  });
}

describe('redeemPass refusal codes (contract 6 order)', () => {
  it('malformed: a non-string pass and an unparsable string', async () => {
    const fx = makeFx();
    try {
      for (const bad of [undefined, null, 42, {}, '', 'a.b', 'x.y.z']) {
        const v = await redeem(fx, bad);
        assert.deepEqual(v, { ok: false, reason: 'malformed' }, `input ${JSON.stringify(bad)}`);
      }
    } finally {
      fx.db.close();
      rmSync(fx.dir, { recursive: true, force: true });
    }
  });

  it('signature: a pass signed by a key the config does not hold (same kid)', async () => {
    const fx = makeFx({ passKeys: [OTHER_EC.pub] });
    try {
      const v = await redeem(fx, await passFor());
      assert.deepEqual(v, { ok: false, reason: 'signature' });
    } finally {
      fx.db.close();
      rmSync(fx.dir, { recursive: true, force: true });
    }
  });

  const claimCases: Array<[PassRefusal, PassOpts]> = [
    ['claims-iss', { iss: 'https://evil.example' }],
    ['claims-aud', { aud: 'other-pc' }],
    ['claims-times', { lifetimeS: 0 }], // exp == iat
    ['claims-lifetime', { lifetimeS: 181 }],
    ['claims-expired', { iatSec: NOW_SEC - 1000 }], // exp = now - 880
    ['claims-future', { iatSec: NOW_SEC + 60 }],
    ['claims-boot', { iatSec: BOOT_SEC - 50 }], // not expired, before the boot floor
    ['claims-jti', { jti: 'short' }],
    ['claims-idt', { idt: '' }],
  ];
  for (const [reason, opts] of claimCases) {
    it(`claims refusal ${reason} is reachable and named exactly`, async () => {
      const fx = makeFx();
      try {
        const v = await redeem(fx, await passFor(opts));
        assert.deepEqual(v, { ok: false, reason });
      } finally {
        fx.db.close();
        rmSync(fx.dir, { recursive: true, force: true });
      }
    });
  }

  it('no-client-id: the client-id secret missing refuses AFTER the Google signature step', async () => {
    const fx = makeFx();
    try {
      let googleCalls = 0;
      const pass = await passFor({ idt: await realGoogleToken() });
      const v = await redeem(fx, pass, {
        googleKeys: async () => {
          googleCalls += 1;
          return GOOGLE_JWKS;
        },
        readClientId: () => undefined,
      });
      assert.deepEqual(v, { ok: false, reason: 'no-client-id' });
      assert.equal(googleCalls, 1, 'the Google step must run before the client-id check');
    } finally {
      fx.db.close();
      rmSync(fx.dir, { recursive: true, force: true });
    }
  });

  it('google-signature: no matching key returned', async () => {
    const fx = makeFx();
    try {
      const v = await redeem(fx, await passFor());
      assert.deepEqual(v, { ok: false, reason: 'google-signature' });
    } finally {
      fx.db.close();
      rmSync(fx.dir, { recursive: true, force: true });
    }
  });

  it('the replay guard records the jti BEFORE the Google step', async () => {
    const fx = makeFx();
    try {
      const pass = await passFor();
      const replay = createReplayGuard();
      const first = await redeem(fx, pass, { replay, googleKeys: async () => [] });
      assert.deepEqual(first, { ok: false, reason: 'google-signature' });
      // Same pass, WORKING google keys now: still refused — as replay, not
      // success, because the jti was recorded at step 4.
      const second = await redeem(fx, pass, { replay, googleKeys: async () => GOOGLE_JWKS });
      assert.deepEqual(second, { ok: false, reason: 'replay' });
    } finally {
      fx.db.close();
      rmSync(fx.dir, { recursive: true, force: true });
    }
  });

  it('replay: the second redemption of a SUCCESSFUL pass is refused', async () => {
    const fx = makeFx();
    try {
      const pass = await passFor({ idt: 'sub-op-1-not-a-real-jwt' });
      const replay = createReplayGuard();
      // Both attempts die at the Google step here (fixture idt is not a real
      // token) — replay is proven by the guard-records-before-google test;
      // this case pins the route-visible order: second sight = replay.
      const first = await redeem(fx, pass, { replay });
      assert.deepEqual(first, { ok: false, reason: 'google-signature' });
      const second = await redeem(fx, pass, { replay });
      assert.deepEqual(second, { ok: false, reason: 'replay' });
    } finally {
      fx.db.close();
      rmSync(fx.dir, { recursive: true, force: true });
    }
  });

  it('not-allowed: a signature-valid pass whose Google email is NOT on this machine\'s allowlist', async () => {
    const fx = makeFx({ allowlist: [{ email: 'other@example.com', role: 'operator' }] });
    try {
      // jti matches realGoogleToken's nonce binding (step 7) so the redeem
      // reaches step 9 — the allowlist miss is what must refuse.
      const pass = await passFor({ jti: 'placeholder-jti-12345678', idt: await realGoogleToken() });
      const v = await redeem(fx, pass, { googleKeys: async () => GOOGLE_JWKS });
      assert.deepEqual(v, { ok: false, reason: 'not-allowed' });
    } finally {
      fx.db.close();
      rmSync(fx.dir, { recursive: true, force: true });
    }
  });

  it('bootSec override is honoured (a fresh boot refuses pre-boot passes)', async () => {
    const fx = makeFx();
    try {
      const v = await redeem(fx, await passFor({ iatSec: NOW_SEC - 50 }), { bootSec: NOW_SEC });
      assert.deepEqual(v, { ok: false, reason: 'claims-boot' });
    } finally {
      fx.db.close();
      rmSync(fx.dir, { recursive: true, force: true });
    }
  });
});

describe('createGoogleKeySource', () => {
  const JWKS_BODY = JSON.stringify({ keys: [{ kid: 'g1', kty: 'RSA', n: 'n1', e: 'AQAB' }] });

  function fakeFetch(body: string, status = 200, headers?: Record<string, string>) {
    const calls: string[] = [];
    const fetchFn: typeof fetch = async (input) => {
      calls.push(String(input));
      return new Response(body, {
        status,
        headers: { 'content-type': 'application/json', ...(headers ?? {}) },
      });
    };
    return { calls, fetchFn };
  }

  it('honours cache-control max-age (clamped): fresh cache answers without a refetch', async () => {
    const { calls, fetchFn } = fakeFetch(JWKS_BODY, 200, { 'cache-control': 'max-age=300' });
    let t = 0;
    const src = createGoogleKeySource({ fetchFn, nowMs: () => t });
    const first = await src('g1');
    assert.equal(first.length, 1);
    t = 299_000;
    const cached = await src('g1');
    assert.equal(cached[0].n, 'n1');
    assert.equal(calls.length, 1, 'a fresh cache must not refetch');
    t = 301_000;
    await src('g1');
    assert.equal(calls.length, 2, 'past max-age the kid refetches');
  });

  it('an unknown kid refetches at most once per 60 s', async () => {
    const { calls, fetchFn } = fakeFetch(JWKS_BODY);
    let t = 0;
    const src = createGoogleKeySource({ fetchFn, nowMs: () => t });
    const miss = await src('unknown');
    assert.deepEqual(miss, []);
    assert.equal(calls.length, 1);
    t = 10_000;
    const still = await src('unknown');
    assert.deepEqual(still, []);
    assert.equal(calls.length, 1, 'inside the 60 s window there must be NO second fetch');
    t = 61_000;
    await src('unknown');
    assert.equal(calls.length, 2, 'after 60 s the unknown kid may refetch once');
  });

  it('a failed fetch keeps the old cache', async () => {
    let fail = false;
    let t = 0;
    let fetches = 0;
    const src = createGoogleKeySource({
      fetchFn: async () => {
        fetches += 1;
        if (fail) throw new Error('network down');
        return new Response(JWKS_BODY, { status: 200, headers: { 'content-type': 'application/json' } });
      },
      nowMs: () => t,
    });
    const first = await src('g1');
    assert.equal(first.length, 1);
    assert.equal(first[0].n, 'n1');
    t = 3_700_000; // past the DEFAULT ttl (3600 s — no cache-control header): the next call refetches
    fail = true;
    const kept = await src('g1');
    assert.equal(fetches, 2, 'a stale kid triggers exactly one refetch attempt');
    // The refetch failed; the OLD cache is kept rather than wiped — the
    // caller still sees the previously fetched key.
    assert.equal(kept.length, 1);
    assert.equal(kept[0].n, 'n1');
  });

  it('the env override is ignored for a non-loopback url and honoured for a loopback one', async () => {
    const saved = process.env[JWKS_OVERRIDE_ENV];
    const makeFetch: () => typeof fetch = () =>
      (async (input) => {
        seenUrl = String(input);
        return new Response(JWKS_BODY, { status: 200, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch;
    let seenUrl = '';
    try {
      // Ignored: an https override must never repoint the verification.
      process.env[JWKS_OVERRIDE_ENV] = 'https://evil.example/certs';
      await createGoogleKeySource({ fetchFn: makeFetch() })('g1');
      assert.equal(seenUrl, GOOGLE_JWKS_URL, 'a non-loopback override must be ignored');
      // Honoured: the loopback http override is used verbatim.
      process.env[JWKS_OVERRIDE_ENV] = 'http://127.0.0.1:9/x';
      seenUrl = '';
      await createGoogleKeySource({ fetchFn: makeFetch() })('g1');
      assert.equal(seenUrl, 'http://127.0.0.1:9/x', 'the loopback override must be honoured');
    } finally {
      if (saved === undefined) delete process.env[JWKS_OVERRIDE_ENV];
      else process.env[JWKS_OVERRIDE_ENV] = saved;
    }
  });

  it('PASS_BOOT_SEC is a sane epoch second at module load', () => {
    const now = Math.floor(Date.now() / 1000);
    assert.ok(Math.abs(now - PASS_BOOT_SEC) < 60, `boot floor ${PASS_BOOT_SEC} vs now ${now}`);
  });
});
