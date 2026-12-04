/**
 * HS256 JWT codec (2026-09-22) — the voice-inbox session-token sign/verify
 * pair. Zero-dependency over node:crypto, matching this package's documented
 * "local, dependency-free re-implementation" convention. Pure: no I/O, no
 * env, the secret is passed in — secret resolution lives in identity.ts.
 *
 * verifyJwt treats every input as hostile: it NEVER throws, and it trusts no
 * claim until the signature verifies. `alg` is matched exactly to 'HS256';
 * key-reference headers (`kid`, `jku`, `x5u`, `x5c`) are parsed but ignored —
 * the verifier never resolves attacker-controlled key material.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

/** The claims a verified voice-inbox session token carries. `jti` is minted
 *  for audit/future-revocation but never consulted at verify. */
export interface JwtSessionClaims {
  iss: 'voice-inbox';
  sub: string;
  iat: number;
  exp: number;
  jti?: string;
}

const B64URL_SEGMENT_RE = /^[A-Za-z0-9_-]+$/;
/** Early Bearer-size cap — bounds decode/compare work before any parsing
 *  (a minted token is ~350 chars; Node's 16 KB request-line limit is the
 *  outer bound, this is the verify-side guard). */
const MAX_TOKEN_CHARS = 8192;
const EXPIRY_LEEWAY_SECONDS = 60;

function b64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

/** Sign `claims` verbatim as a compact JWS (`h.p.s`). The caller composes
 *  the claim set — tests rely on being able to mint deliberately wrong
 *  claims, so this function enforces none. */
export function signJwt(claims: Record<string, unknown>, secret: string): string {
  const header = b64urlJson({ alg: 'HS256', typ: 'JWT' });
  const payload = b64urlJson(claims);
  const sig = createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${sig}`;
}

/** Verify a compact JWS and return its session claims, or `undefined` for
 *  ANY malformed/forged/expired input — never throws. `nowSeconds` is the
 *  injected clock (JWT numeric dates are seconds). */
export function verifyJwt(
  token: string,
  secret: string,
  nowSeconds: number
): JwtSessionClaims | undefined {
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_CHARS) {
    return undefined;
  }
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((p) => p.length === 0 || !B64URL_SEGMENT_RE.test(p))) {
    return undefined;
  }
  const [h, p, s] = parts;
  let header: unknown;
  try {
    header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
  if (
    header === null ||
    typeof header !== 'object' ||
    (header as Record<string, unknown>).alg !== 'HS256'
  ) {
    return undefined;
  }
  // Signature BEFORE claims: payload fields are attacker-controlled until
  // this compare passes. Buffer.from(x,'base64url') never throws, so the
  // compare gates on byte-length equality first (timingSafeEqual throws on
  // length mismatch — the ingestTokenOk precedent).
  const expected = createHmac('sha256', secret).update(`${h}.${p}`).digest();
  const presented = Buffer.from(s, 'base64url');
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
    return undefined;
  }
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
  if (claims === null || typeof claims !== 'object') return undefined;
  const c = claims as Record<string, unknown>;
  if (c.iss !== 'voice-inbox') return undefined;
  if (typeof c.sub !== 'string' || c.sub.length === 0) return undefined;
  if (typeof c.iat !== 'number' || !Number.isFinite(c.iat)) return undefined;
  if (typeof c.exp !== 'number' || !Number.isFinite(c.exp)) return undefined;
  if (c.exp + EXPIRY_LEEWAY_SECONDS < nowSeconds) return undefined;
  const out: JwtSessionClaims = { iss: 'voice-inbox', sub: c.sub, iat: c.iat, exp: c.exp };
  if (typeof c.jti === 'string') out.jti = c.jti;
  return out;
}
