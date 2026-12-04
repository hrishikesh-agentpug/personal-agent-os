/**
 * The pass door (cloud-gateway WP-05, SPEC contract 6): machine-side
 * verification of a gateway-minted pass (`POST /api/v1/auth/pass` body
 * `{pass}`). redeemPass runs the ten steps in EXACT order — every refusal is
 * answered by the route as the identical 401 `pass refused` and logged once
 * as `voice-inbox: pass refused (<reason>)` (reason codes only, never token
 * content). Machines stay the authority: step 3 pins the pass to this
 * gateway's url + instance id, steps 5–9 demand a Google id token that is
 * signature-valid, claim-valid, nonce-bound to THAT pass (aud + jti), fresh,
 * and allowlisted here — so a stolen signing key or enrol token alone can
 * never mint an entry.
 *
 * `bootSec` (the claims-boot floor) is captured when this module is first
 * imported (≈ server boot): a pass minted before the boot is refused,
 * closing replay across restarts.
 */

import type Database from 'better-sqlite3';
import {
  GOOGLE_TOKEN_MAX_AGE_S,
  b64urlDecode,
  checkPassClaims,
  decodeJwtPayload,
  googleNonceFor,
  parsePass,
  verifyGoogleIdTokenSignature,
  verifyPassSignature,
  type PassClaimError,
  type RsaPublicJwk,
} from '../relay/gateway-protocol.js';
import type { VoiceInboxConfig } from './config.js';
import { createSession, resolveSsoTenant } from './identity.js';
import { parseIdTokenClaims, validateIdTokenClaims } from './sso-login.js';

/** The boot floor: Math.floor(Date.now()/1000) at module load. */
export const PASS_BOOT_SEC: number = Math.floor(Date.now() / 1000);

/** Google's JWKS endpoint — the only network step of the pass door. */
export const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';

/** Test/loopback override for the JWKS url. Honoured ONLY when it matches
 * /^http:\/\/127\.0\.0\.1:\d+\// — anything else (https included) is
 * ignored, so a hostile env can never repoint the verification to a
 * hostile key set. */
export const JWKS_OVERRIDE_ENV = 'VOICE_INBOX_GOOGLE_JWKS_URL';

export type PassRefusal =
  | 'malformed'
  | 'signature'
  | `claims-${PassClaimError}`
  | 'replay'
  | 'google-signature'
  | 'no-client-id'
  | 'google-claims'
  | 'nonce'
  | 'stale-google-token'
  | 'not-allowed';

/** Contract 6 step 4: one redemption per pass jti. The jti is RECORDED
 * before any network step, so a pass is tried at most once even when its
 * Google half is bad. Prunes expired entries (exp + skew grace) on every
 * call so the map cannot grow unbounded. */
export interface ReplayGuard {
  seen(jti: string, nowSec: number): boolean;
  record(jti: string, expSec: number): void;
}

export function createReplayGuard(): ReplayGuard {
  const seen = new Map<string, number>();
  return {
    seen(jti: string, nowSec: number): boolean {
      for (const [k, exp] of seen) {
        if (exp + 30 < nowSec) seen.delete(k);
      }
      return seen.has(jti);
    },
    record(jti: string, expSec: number): void {
      seen.set(jti, expSec);
    },
  };
}

/** Contract 6 step 5: the Google key source. Cache by kid; TTL from the
 * fetch's `cache-control` max-age clamped to 300..86400 s (default 3600);
 * an unknown kid refetches at most once per 60 s; 5 s fetch timeout; a
 * failed fetch keeps the old cache — the caller then sees no matching key,
 * which the door answers as `google-signature`. */
export function createGoogleKeySource(opts?: {
  fetchFn?: typeof fetch;
  nowMs?: () => number;
  url?: string;
}): (kid: string) => Promise<RsaPublicJwk[]> {
  const fetchFn = opts?.fetchFn ?? fetch.bind(globalThis);
  const nowMs = opts?.nowMs ?? Date.now;
  const url = opts?.url ?? ((): string => {
    const override = process.env[JWKS_OVERRIDE_ENV];
    if (override && /^http:\/\/127\.0\.0\.1:\d+\//.test(override)) return override;
    return GOOGLE_JWKS_URL;
  })();
  interface CacheEntry {
    keys: RsaPublicJwk[];
    freshUntilMs: number;
  }
  const cache = new Map<string, CacheEntry>();
  let lastFetchMs = -Infinity;
  return async (kid: string): Promise<RsaPublicJwk[]> => {
    const cached = cache.get(kid);
    if (cached && nowMs() < cached.freshUntilMs) return cached.keys;
    // An unknown/stale kid refetches only if the LAST fetch is ≥ 60 s old —
    // a burst of garbage kids cannot hammer Google's endpoint.
    if (nowMs() - lastFetchMs < 60_000) return cached?.keys ?? [];
    lastFetchMs = nowMs();
    let fetchedKeys: RsaPublicJwk[] | undefined;
    let maxAgeSec = 3600;
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 5000);
      let res: Response;
      try {
        res = await fetchFn(url, { signal: ac.signal });
      } finally {
        clearTimeout(timer);
      }
      if (!res.ok) throw new Error(`jwks fetch failed: ${res.status}`);
      const cacheControl = res.headers.get('cache-control') ?? '';
      const m = /max-age\s*=\s*(\d+)/i.exec(cacheControl);
      if (m) maxAgeSec = Math.min(86_400, Math.max(300, Number(m[1])));
      const body = (await res.json()) as { keys?: Array<Record<string, unknown>> };
      const keys = Array.isArray(body.keys) ? body.keys : [];
      const freshUntilMs = nowMs() + maxAgeSec * 1000;
      for (const k of keys) {
        if (
          k && typeof k === 'object' &&
          typeof k['kid'] === 'string' && k['kty'] === 'RSA' &&
          typeof k['n'] === 'string' && typeof k['e'] === 'string'
        ) {
          const jwk: RsaPublicJwk = { kid: k['kid'], kty: 'RSA', n: k['n'], e: k['e'] };
          if (typeof k['alg'] === 'string') jwk.alg = k['alg'];
          cache.set(jwk.kid, { keys: [jwk], freshUntilMs });
        }
      }
      fetchedKeys = cache.get(kid)?.keys;
    } catch {
      // A failed fetch keeps the old cache; a kid never seen stays unseen.
    }
    return fetchedKeys ?? cached?.keys ?? [];
  };
}

export interface PassDoorDeps {
  db: Database.Database;
  config: VoiceInboxConfig;
  now: () => Date;
  bootSec: number;
  readClientId: () => string | undefined;
  googleKeys: (kid: string) => Promise<RsaPublicJwk[]>;
  replay: ReplayGuard;
  resolveSsoTenant: typeof resolveSsoTenant;
  createSession: typeof createSession;
}

export interface PassVerdict {
  ok: true;
  token: string;
  tenantId: string;
}

export interface PassRefusalVerdict {
  ok: false;
  reason: PassRefusal;
}

/** The id_token's header kid, read by decoding segment 0 (b64urlDecode +
 * JSON.parse inside a try) — undefined on ANY failure, which the caller
 * answers as `google-signature`. */
function idTokenKid(idt: string): string | undefined {
  try {
    const header = JSON.parse(new TextDecoder().decode(b64urlDecode(idt.split('.')[0])));
    if (header && typeof header === 'object' && !Array.isArray(header) && typeof header['kid'] === 'string') {
      return header['kid'];
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * The ten-step machine check (SPEC contract 6) — the ORDER IS EXACT and
 * load-bearing (the class-D verifier re-derives it); do not reorder, merge
 * or shortcut steps. Never throws.
 */
export async function redeemPass(pass: unknown, deps: PassDoorDeps): Promise<PassVerdict | PassRefusalVerdict> {
  try {
    // 1. parse (a pass that is not a string is malformed)
    const parsed = parsePass(pass);
    if (!parsed) return { ok: false, reason: 'malformed' };
    // 2. pass signature against this machine's configured keys
    if (!(await verifyPassSignature(parsed, deps.config.gateway?.passKeys ?? []))) {
      return { ok: false, reason: 'signature' };
    }
    // 3. pass claims pinned to THIS gateway origin + instance id
    const gw = deps.config.gateway;
    if (!gw) return { ok: false, reason: 'signature' };
    const nowSec = Math.floor(deps.now().getTime() / 1000);
    const claims = checkPassClaims(parsed.payload, {
      issuer: gw.url,
      audience: gw.instanceId,
      nowSec,
      bootSec: deps.bootSec,
    });
    if (claims !== 'ok') return { ok: false, reason: `claims-${claims.error}` };
    // 4. replay guard — RECORD before any network step (a pass is tried at
    // most once, even when its Google half is bad)
    if (deps.replay.seen(parsed.payload.jti, nowSec)) return { ok: false, reason: 'replay' };
    deps.replay.record(parsed.payload.jti, parsed.payload.exp);
    // 5. Google signature against the fetched JWKS
    const idt = parsed.payload.idt;
    const kid = idTokenKid(idt);
    if (kid === undefined) return { ok: false, reason: 'google-signature' };
    const keys = await deps.googleKeys(kid);
    if (!(await verifyGoogleIdTokenSignature(idt, keys))) {
      return { ok: false, reason: 'google-signature' };
    }
    // 6. Google claims (audience = the secrets.env client id, issuer,
    //    time-sane, email verified)
    const clientId = deps.readClientId();
    if (!clientId) return { ok: false, reason: 'no-client-id' };
    const idClaims = parseIdTokenClaims(idt);
    if (!idClaims || validateIdTokenClaims(idClaims, clientId, deps.now().getTime()) !== 'ok') {
      return { ok: false, reason: 'google-claims' };
    }
    // 7. the Google token's nonce binds THAT pass (aud + jti) — a captured
    //    Google token cannot back another machine or another jti
    const payload = decodeJwtPayload(idt);
    if (!payload || payload['nonce'] !== (await googleNonceFor(parsed.payload.aud, parsed.payload.jti))) {
      return { ok: false, reason: 'nonce' };
    }
    // 8. freshness floor for the Google token itself
    if (idClaims.iat < nowSec - GOOGLE_TOKEN_MAX_AGE_S) {
      return { ok: false, reason: 'stale-google-token' };
    }
    // 9. this machine's allowlist decides who may sign in here
    const email = idClaims.email.toLowerCase();
    const allowEntry = (deps.config.ssoAllowlist ?? []).find((e) => e.email === email);
    if (!allowEntry) return { ok: false, reason: 'not-allowed' };
    // 10. tenant resolve + session mint (the pair-exchange seam)
    const tenantId = deps.resolveSsoTenant(
      deps.db,
      { sub: idClaims.sub, email: idClaims.email, name: idClaims.name },
      allowEntry.role
    );
    const { token } = deps.createSession(deps.db, tenantId, deps.config.sessionTtlHours, deps.now);
    return { ok: true, token, tenantId };
  } catch {
    // A defect above must degrade to a refusal, never a 500 — the door is
    // pre-auth on the public edge.
    return { ok: false, reason: 'malformed' };
  }
}
