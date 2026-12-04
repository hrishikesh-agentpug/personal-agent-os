// Gateway protocol codec — pass format, descriptor schema, directory
// computation, and the gateway path/param names. ONE source for all of them.
//
// Pure ESM in the style of relay/protocol.js: ECMAScript builtins plus the
// web-standard TextEncoder/TextDecoder and globalThis.crypto (subtle,
// getRandomValues) ONLY. No Node-only globals or imports (binary helpers,
// require, built-in modules are all absent) and no Workers-only APIs.
// Loads unchanged in workerd (relay/gateway.js), Node 22, and node:test.
// Importers: relay/gateway.js, vi's src/pass-door.ts, src/gateway-publish.ts
// and src/config.ts import from here; the Android GatewayContractPinTest
// reads this file's text. Typed by the hand-written sibling
// gateway-protocol.d.ts (BINDING — copied from SPEC contract 6; where this
// file and the .d.ts disagree, the .d.ts binds and the builder reports it).

import { bytesToBase64, base64ToBytes } from './protocol.js';

// §1 constants — one source.
export const GATEWAY_PROTOCOL_VERSION = 1;
export const PASS_ALG = 'ES256';
export const PASS_TYP = 'pa-pass+jwt';
export const PASS_LIFETIME_S = 120; // pass lives two minutes (contract 6)
export const PASS_MAX_LIFETIME_S = 180; // a longer mint is a defect (checkPassClaims 'lifetime')
export const CLOCK_SKEW_S = 30; // expiry/iat grace both ways
export const GOOGLE_TOKEN_MAX_AGE_S = 600; // Google iat older than 10 min is stale (pass-door step 8)
export const PASS_FRAGMENT_KEY = 'pass'; // #pass=<token>: the browser hands the pass to the page
export const ENROL_SECRET_KEY = 'PA_GATEWAY_ENROL_TOKEN'; // secrets.env key for the instance's enrol token
export const START_PATH = '/start';
export const CALLBACK_PATH = '/callback';
export const APP_RETURN_PATH = '/app/return';
export const APP_REDEEM_PATH = '/api/app/redeem';
export const DIRECTORY_PATH = '/api/directory';
export const DESCRIPTOR_VERSION = 1;
export const DIRECTORY_VERSION = 1;
export const INSTANCE_ID_RE = /^[a-z0-9][a-z0-9-]{2,31}$/;

// Cookie names + lifetimes (contract 5). They live HERE, not in the Worker
// ENTRY module (relay/gateway.js): workerd rejects a scalar const named
// export of an entry module ("Incorrect type for map entry ... not of type
// 'function or ExportedHandler'"), so the entry exports functions/default
// only and imports these.
export const SESSION_COOKIE = '__Host-pa_gw';
export const FLOW_COOKIE = '__Host-pa_gw_flow';
export const SESSION_LIFETIME_S = 2592000; // 30 days, matching D6
export const FLOW_LIFETIME_S = 600;
export const HANDOFF_LIFETIME_S = 120;

// §2 paths, params, and the shared email rule.
export function descriptorPath(instanceId) {
  return `/api/instances/${instanceId}/descriptor`;
}

export function passFragment(pass) {
  return `#pass=${pass}`;
}

// One email rule for grants and the owner link (contract 15): lowercase,
// exactly one @ with non-whitespace content on both sides.
export function isLowercaseEmail(x) {
  return typeof x === 'string' && x === x.toLowerCase() && /^[^@\s]+@[^@\s]+$/.test(x);
}

// For error messages around origin config.
export const ORIGIN_HELP = 'an https origin (http only for 127.0.0.1 or localhost), no path';

export const START_PARAMS = Object.freeze(['return', 'dest', 'app_challenge', 'hint']);
export const REDEEM_FIELDS = Object.freeze(['code', 'verifier']);

// §3 origins: an https origin (http only for the loopback hosts), no path,
// query, fragment or credentials; returns protocol + '//' + host lowercased.
export function normalizeOrigin(text) {
  if (typeof text !== 'string') return null;
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) return null;
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.pathname !== '/' && url.pathname !== '') return null;
  return url.protocol + '//' + url.host;
}

// §4 base64url — bytesToBase64/base64ToBytes come from protocol.js (the ONE
// base64 implementation; node has binary helpers this module must not use; workerd has none either and btoa is not binary-safe).
// Decode accepts ONLY [A-Za-z0-9_-] with no padding.
const B64URL_RE = /^[A-Za-z0-9_-]+$/;

export function b64urlEncode(bytes) {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(text) {
  if (typeof text !== 'string' || !B64URL_RE.test(text)) throw new Error('b64url: invalid');
  const standard = text.replace(/-/g, '+').replace(/_/g, '/');
  const padded = standard + '='.repeat((4 - (standard.length % 4)) % 4);
  return base64ToBytes(padded);
}

function asciiBytes(text) {
  return new TextEncoder().encode(text);
}

// §5 hashing and identifiers.
export async function sha256B64url(text) {
  const digest = await crypto.subtle.digest('SHA-256', asciiBytes(text));
  return b64urlEncode(new Uint8Array(digest));
}

// Nonce binding (C-4): base64url(SHA-256(aud + '.' + jti)) — the machine
// checks it, so a captured Google token cannot back another machine or jti.
export function googleNonceFor(aud, jti) {
  return sha256B64url(aud + '.' + jti);
}

export function newJti() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return b64urlEncode(bytes);
}

// §6 the pass (contract 6): b64url(header) '.' b64url(payload) '.' b64url(sig).
// Header JSON is exactly {"alg":"ES256","typ":"pa-pass+jwt","kid":<kid>} in
// that key order; payload keys in the order iss, aud, iat, exp, jti, idt.
function isPlainObject(x) {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

export async function signPass(o) {
  const lifetime = o.lifetimeS === undefined ? PASS_LIFETIME_S : o.lifetimeS;
  const header = JSON.stringify({ alg: PASS_ALG, typ: PASS_TYP, kid: o.kid });
  const payload = JSON.stringify({
    iss: o.iss,
    aud: o.aud,
    iat: o.iatSec,
    exp: o.iatSec + lifetime,
    jti: o.jti,
    idt: o.idt,
  });
  const signingInput = b64urlEncode(asciiBytes(header)) + '.' + b64urlEncode(asciiBytes(payload));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, o.privateKey, asciiBytes(signingInput));
  return signingInput + '.' + b64urlEncode(new Uint8Array(sig));
}

export function parsePass(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  let header;
  let payload;
  let signature;
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])));
    payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
    signature = b64urlDecode(parts[2]);
  } catch {
    return null;
  }
  if (!isPlainObject(header) || !isPlainObject(payload)) return null;
  if (typeof header.alg !== 'string' || typeof header.typ !== 'string' || typeof header.kid !== 'string') return null;
  if (
    typeof payload.iss !== 'string' ||
    typeof payload.aud !== 'string' ||
    typeof payload.iat !== 'number' ||
    typeof payload.exp !== 'number' ||
    typeof payload.jti !== 'string' ||
    typeof payload.idt !== 'string'
  ) {
    return null;
  }
  return {
    header,
    payload,
    signingInput: asciiBytes(parts[0] + '.' + parts[1]),
    signature,
  };
}

export async function verifyPassSignature(parsed, keys) {
  if (!parsed || !isPlainObject(parsed.header) || !Array.isArray(keys)) return false;
  if (parsed.header.alg !== PASS_ALG || parsed.header.typ !== PASS_TYP) return false;
  const key = keys.find((k) => k && k.kid === parsed.header.kid);
  if (!key) return false;
  try {
    const cryptoKey = await crypto.subtle.importKey(
      'jwk',
      { kty: 'EC', crv: 'P-256', x: key.x, y: key.y },
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['verify'],
    );
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, cryptoKey, parsed.signature, parsed.signingInput);
  } catch {
    return false;
  }
}

// §7 claims (exact order and codes, contract 6).
export function checkPassClaims(p, o) {
  if (p.iss !== o.issuer) return { error: 'iss' };
  if (p.aud !== o.audience) return { error: 'aud' };
  if (!Number.isInteger(p.iat) || !Number.isInteger(p.exp) || p.exp <= p.iat) return { error: 'times' };
  if (p.exp - p.iat > PASS_MAX_LIFETIME_S) return { error: 'lifetime' };
  if (o.nowSec > p.exp + CLOCK_SKEW_S) return { error: 'expired' };
  if (p.iat > o.nowSec + CLOCK_SKEW_S) return { error: 'future' };
  if (p.iat < o.bootSec) return { error: 'boot' };
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(p.jti)) return { error: 'jti' };
  if (typeof p.idt !== 'string' || p.idt.length < 1 || p.idt.length > 4096) return { error: 'idt' };
  return 'ok';
}

// Payload of a JWT (segment 1), or null. Never throws.
export function decodeJwtPayload(jwt) {
  if (typeof jwt !== 'string') return null;
  const parts = jwt.split('.');
  if (parts.length < 2) return null;
  try {
    const claims = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
    return isPlainObject(claims) ? claims : null;
  } catch {
    return null;
  }
}

function decodeJwtHeader(jwt) {
  const parts = jwt.split('.');
  try {
    const header = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])));
    return isPlainObject(header) ? header : null;
  } catch {
    return null;
  }
}

// Google id tokens are RS256; verify against the fetched JWKS entries.
export async function verifyGoogleIdTokenSignature(idToken, keys) {
  if (typeof idToken !== 'string' || !Array.isArray(keys)) return false;
  const parts = idToken.split('.');
  if (parts.length !== 3) return false;
  const header = decodeJwtHeader(idToken);
  if (!header || header.alg !== 'RS256') return false;
  const key = keys.find((k) => k && k.kty === 'RSA' && k.kid === header.kid);
  if (!key) return false;
  try {
    const cryptoKey = await crypto.subtle.importKey(
      'jwk',
      { kty: 'RSA', n: key.n, e: key.e },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      true,
      ['verify'],
    );
    const signature = b64urlDecode(parts[2]);
    return await crypto.subtle.verify('RSASSA-PKCS1-v1_5', cryptoKey, signature, asciiBytes(parts[0] + '.' + parts[1]));
  } catch {
    return false;
  }
}

// §8 the descriptor (contract 3): exact keys, one of which is NEVER owner —
// the owner link lives only in the gateway's enrol index (DP-5c), so a
// descriptor carrying `owner` fails as unknown-key:owner. Error values are
// short codes; validateDescriptor never throws.
const DESCRIPTOR_KEYS = ['v', 'instance_id', 'label', 'direct_origin', 'relay_origin', 'grants', 'published_at'];
// Matches C0 control characters and DEL without embedding them in the source.
const CONTROL_CHARS_RE = new RegExp(
  '[' + String.fromCharCode(0) + '-' + String.fromCharCode(31) + String.fromCharCode(127) + ']',
);

export function validateDescriptor(o) {
  if (!isPlainObject(o)) return { error: 'v' };
  for (const k of Object.keys(o)) {
    if (!DESCRIPTOR_KEYS.includes(k)) return { error: 'unknown-key:' + k };
  }
  if (o.v !== DESCRIPTOR_VERSION) return { error: 'v' };
  if (typeof o.instance_id !== 'string' || !INSTANCE_ID_RE.test(o.instance_id)) return { error: 'instance_id' };
  if (typeof o.label !== 'string' || o.label.length < 1 || o.label.length > 40 || CONTROL_CHARS_RE.test(o.label)) {
    return { error: 'label' };
  }
  if (normalizeOrigin(o.direct_origin) !== o.direct_origin) return { error: 'direct_origin' };
  if (o.relay_origin !== null) {
    if (
      typeof o.relay_origin !== 'string' ||
      normalizeOrigin(o.relay_origin) !== o.relay_origin ||
      o.relay_origin === o.direct_origin
    ) {
      return { error: 'relay_origin' };
    }
  }
  const grants = o.grants;
  if (!Array.isArray(grants) || grants.length < 1 || grants.length > 50) return { error: 'grants' };
  const seen = new Set();
  for (const g of grants) {
    if (!isPlainObject(g)) return { error: 'grants' };
    const gk = Object.keys(g);
    if (gk.length !== 2 || !gk.includes('email') || !gk.includes('role')) return { error: 'grants' };
    if (!isLowercaseEmail(g.email) || (g.role !== 'operator' && g.role !== 'member')) return { error: 'grants' };
    if (seen.has(g.email)) return { error: 'grants' };
    seen.add(g.email);
  }
  if (typeof o.published_at !== 'string' || Number.isNaN(Date.parse(o.published_at))) return { error: 'published_at' };
  return 'ok';
}

// §9 the directory (contract 4). identities = the session's verified emails,
// newest sign-in first. owners = a Map instance_id -> owner email from the
// gateway's enrol index; a non-Map counts as empty and a value failing
// isLowercaseEmail counts as absent (fail closed: visibility shrinks, never a
// throw). The descriptor itself never names an owner. Output: grant entries
// before owner entries, then label ('en'), then instance_id; `kind` is not
// emitted.
export function directoryFor(descriptors, identities, owners) {
  const ownerMap = owners instanceof Map ? owners : new Map();
  const ids = Array.isArray(identities) ? identities : [];
  const list = Array.isArray(descriptors) ? descriptors : [];
  const entries = [];
  for (const d of list) {
    if (validateDescriptor(d) !== 'ok') continue;
    let kind = null;
    let role = null;
    let signIn = null;
    for (const id of ids) {
      if (typeof id !== 'string') continue;
      const grant = d.grants.find((g) => g.email === id);
      if (grant) {
        kind = 'grant';
        role = grant.role;
        signIn = id;
        break;
      }
    }
    if (!kind) {
      const owner = ownerMap.get(d.instance_id);
      if (isLowercaseEmail(owner) && ids.includes(owner)) {
        const operatorGrant = d.grants.find((g) => g.role === 'operator');
        if (operatorGrant) {
          kind = 'owner';
          role = 'operator';
          signIn = operatorGrant.email;
        }
      }
    }
    if (!kind) continue;
    entries.push({ kind, dest: {
      instance_id: d.instance_id,
      label: d.label,
      direct_origin: d.direct_origin,
      relay_origin: d.relay_origin,
      role,
      sign_in_email: signIn,
    } });
  }
  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'grant' ? -1 : 1;
    const byLabel = a.dest.label.localeCompare(b.dest.label, 'en');
    if (byLabel !== 0) return byLabel;
    if (a.dest.instance_id < b.dest.instance_id) return -1;
    if (a.dest.instance_id > b.dest.instance_id) return 1;
    return 0;
  });
  return {
    v: DIRECTORY_VERSION,
    identities: [...ids],
    destinations: entries.map((e) => e.dest),
  };
}
