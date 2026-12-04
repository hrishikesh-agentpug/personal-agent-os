// Cloud gateway Worker (cloud-gateway wave): Google sign-in, the instance
// directory, and pass minting. The machines stay the authority — every
// machine still checks each pass against its own allowlist (SPEC contract 6);
// this Worker only brokers sign-ins and publishes a derived directory.
//
// Threat model:
//   - Machines stay the authority: a pass only works because the DESTINATION
//     verifies it against its own allowlist and its own pinned key.
//   - Gateway compromise is not entry: minting a usable pass needs a fresh,
//     nonce-bound Google token for an allowlisted identity.
//   - The one non-closable case is a hijacked live sign-in — the gateway
//     serves the page that runs the flow.
//   - No Google refresh token is ever stored; only short-lived identity
//     claims inside passes and gateway-signed cookies.
//
// No script in any page: plain HTML only, auto-navigation via meta refresh.
//
// Pure ESM in the style of relay/protocol.js. Imports ONLY the codec
// (./gateway-protocol.js, WP-04) and the constant-time hex compare from
// ./protocol.js. Runs in workerd and node:test unchanged.
import {
  INSTANCE_ID_RE,
  b64urlEncode,
  b64urlDecode,
  sha256B64url,
  googleNonceFor,
  newJti,
  signPass,
  decodeJwtPayload,
  directoryFor,
  validateDescriptor,
  isLowercaseEmail,
  descriptorPath,
  passFragment,
  SESSION_COOKIE,
  FLOW_COOKIE,
  SESSION_LIFETIME_S,
  FLOW_LIFETIME_S,
  HANDOFF_LIFETIME_S,
} from './gateway-protocol.js';
import { timingSafeEqualHex, bytesToHex } from './protocol.js';

// §1 cookies, lifetimes, defaults: SESSION_COOKIE, FLOW_COOKIE,
// SESSION_LIFETIME_S, FLOW_LIFETIME_S and HANDOFF_LIFETIME_S come from the
// codec (gateway-protocol.js §1) — the Worker ENTRY module must not export
// scalar consts (workerd rejects them at boot).

const DEFAULT_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const DEFAULT_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const HANDOFF_CODE_RE = /^[A-Za-z0-9_-]{20,8192}$/;
const CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

// §2 small helpers.
function isPlainObject(x) {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

export function htmlEscape(text) {
  return String(text).replace(/[&<>"']/g, (c) => (
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;'
  ));
}

function hexToBytes(text) {
  if (typeof text !== 'string' || !/^[0-9a-fA-F]+$/.test(text) || text.length % 2 !== 0) return null;
  const bytes = new Uint8Array(text.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

function hmacKeyBytesOf(env) {
  const bytes = hexToBytes(env.GATEWAY_HMAC_KEY);
  return bytes && bytes.length === 32 ? bytes : null;
}

function aesKeyBytesOf(env) {
  const bytes = hexToBytes(env.HANDOFF_AES_KEY);
  return bytes && bytes.length === 32 ? bytes : null;
}

async function passKeyOf(env) {
  if (typeof env.PASS_SIGNING_JWK !== 'string' || typeof env.PASS_KID !== 'string' || !env.PASS_KID) return null;
  try {
    const jwk = JSON.parse(env.PASS_SIGNING_JWK);
    if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || typeof jwk.d !== 'string') return null;
    return await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  } catch {
    return null;
  }
}

function notConfigured() {
  return jsonResponse(503, { ok: false, error: 'gateway not configured' });
}

function jsonResponse(status, obj) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: [['content-type', 'application/json'], ['cache-control', 'no-store']],
  });
}

function htmlResponse(status, title, headExtras, bodyLines) {
  const html = [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${htmlEscape(title)}</title>`,
    ...headExtras,
    '</head>',
    '<body>',
    ...bodyLines,
    '</body>',
    '</html>',
  ].join('\n');
  return new Response(html, {
    status,
    headers: [
      ['content-type', 'text/html; charset=utf-8'],
      ['cache-control', 'no-store'],
      ['content-security-policy', CSP],
      ['x-frame-options', 'DENY'],
      ['referrer-policy', 'no-referrer'],
    ],
  });
}

function cookieHeader(name, value, maxAge) {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
}

function getCookie(request, name) {
  const header = request.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const trimmed = part.trim();
    if (trimmed.startsWith(name + '=')) return trimmed.slice(name.length + 1);
  }
  return null;
}

function bearerTokenOf(request) {
  const header = request.headers.get('authorization');
  return header && header.startsWith('Bearer ') ? header.slice(7).trim() : null;
}

// §3 gateway-internal tokens (HMAC-SHA256, contract 5). signToken(payload)
// = b64url(JSON) "." b64url(HMAC-SHA256 over the b64url part).
export async function signToken(payload, hmacKeyBytes) {
  const key = await crypto.subtle.importKey('raw', hmacKeyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const body = b64urlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  return body + '.' + b64urlEncode(new Uint8Array(sig));
}

export async function verifyToken(token, hmacKeyBytes, nowSec) {
  if (typeof token !== 'string' || !hmacKeyBytes) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  let expected;
  try {
    const key = await crypto.subtle.importKey('raw', hmacKeyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    expected = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(parts[0])));
  } catch {
    return null;
  }
  let given;
  try {
    given = b64urlDecode(parts[1]);
  } catch {
    return null;
  }
  if (!timingSafeEqualHex(bytesToHex(expected), bytesToHex(given))) return null;
  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])));
  } catch {
    return null;
  }
  if (!isPlainObject(payload)) return null;
  if (typeof payload.exp !== 'number' || !(payload.exp > nowSec)) return null;
  return payload;
}

// §4 the hand-off code (AES-GCM, contract 7): b64url(iv12 || ciphertext).
export async function sealHandoff(obj, aesKeyBytes) {
  const key = await crypto.subtle.importKey('raw', aesKeyBytes, 'AES-GCM', false, ['encrypt']);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(obj))));
  const both = new Uint8Array(12 + ct.length);
  both.set(iv);
  both.set(ct, 12);
  return b64urlEncode(both);
}

export async function openHandoff(code, aesKeyBytes) {
  if (typeof code !== 'string' || !code || !aesKeyBytes) return null;
  let raw;
  try {
    raw = b64urlDecode(code);
  } catch {
    return null;
  }
  if (raw.length <= 12) return null;
  const iv = raw.slice(0, 12);
  try {
    const key = await crypto.subtle.importKey('raw', aesKeyBytes, 'AES-GCM', false, ['decrypt']);
    const pt = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, raw.slice(12)));
    const obj = JSON.parse(new TextDecoder().decode(pt));
    return isPlainObject(obj) ? obj : null;
  } catch {
    return null;
  }
}

// §5 the enrol index (SPEC contract 3): the ONLY place origins are pinned and
// the owner link lives (DP-5c). Written by gateway_setup.mjs from the personal
// home; this Worker only reads it. Corrupt or unknown = null (fail closed).
export function enrolledOriginsOf(indexJsonText, instanceId) {
  const entries = indexEntriesOf(indexJsonText);
  if (!entries) return null;
  const entry = entries.find((e) => isPlainObject(e) && e.instance_id === instanceId);
  if (!entry || !Array.isArray(entry.origins) || entry.origins.some((o) => typeof o !== 'string')) return null;
  return entry.origins;
}

export function enrolledOwnerOf(indexJsonText, instanceId) {
  const entries = indexEntriesOf(indexJsonText);
  if (!entries) return null;
  const entry = entries.find((e) => isPlainObject(e) && e.instance_id === instanceId);
  if (!entry) return null;
  return isLowercaseEmail(entry.owner) ? entry.owner : null;
}

function indexEntriesOf(indexJsonText) {
  if (typeof indexJsonText !== 'string' || !indexJsonText) return null;
  try {
    const parsed = JSON.parse(indexJsonText);
    if (!isPlainObject(parsed) || !Array.isArray(parsed.instances)) return null;
    return parsed.instances;
  } catch {
    return null;
  }
}

// Test-mode seam (contract 5): GATEWAY_TEST_ENROL_INDEX replaces the KV
// `instances` value, ONLY under GATEWAY_TEST_MODE='1'.
function enrolIndexText(env, kv) {
  if (env.GATEWAY_TEST_MODE === '1' && typeof env.GATEWAY_TEST_ENROL_INDEX === 'string' && env.GATEWAY_TEST_ENROL_INDEX) {
    return env.GATEWAY_TEST_ENROL_INDEX;
  }
  return kv ? kv.get('instances') : null;
}

// §6 directory assembly: read the index, then desc:<id> for each ENROLLED id
// ONLY (Promise.all; never a KV list of desc:*, so a stale desc:<id> left by
// an unenrol is never read). Keep a descriptor only when its `direct_origin`
// and non-null `relay_origin` are in that instance's enrolled `origins` — the
// pin is re-checked at read time. The owner link comes ONLY from the index
// (contracts 3–4, DP-5c); nothing in a descriptor can set it.
async function buildDirectory(env, identities) {
  if (!env.DIRECTORY) return directoryFor([], identities, new Map());
  const indexText = await enrolIndexText(env, env.DIRECTORY);
  const entries = indexEntriesOf(indexText) || [];
  const enrolledIds = entries
    .filter((e) => isPlainObject(e) && typeof e.instance_id === 'string' && INSTANCE_ID_RE.test(e.instance_id))
    .map((e) => e.instance_id)
    .filter((id) => Array.isArray(enrolledOriginsOf(indexText, id)));
  const raws = await Promise.all(enrolledIds.map((id) => env.DIRECTORY.get('desc:' + id)));
  const kept = [];
  raws.forEach((raw, i) => {
    if (typeof raw !== 'string') return;
    let d;
    try {
      d = JSON.parse(raw);
    } catch {
      return;
    }
    if (validateDescriptor(d) !== 'ok') return;
    const origins = enrolledOriginsOf(indexText, enrolledIds[i]);
    if (!origins.includes(d.direct_origin)) return;
    if (d.relay_origin !== null && !origins.includes(d.relay_origin)) return;
    kept.push(d);
  });
  const owners = new Map();
  for (const d of kept) {
    const owner = enrolledOwnerOf(indexText, d.instance_id);
    if (owner !== null) owners.set(d.instance_id, owner);
  }
  return directoryFor(kept, identities, owners);
}

// The identities behind a dir token (Bearer) or the session cookie.
async function identitiesOfToken(request, env, nowSec, kind) {
  const hmacBytes = hmacKeyBytesOf(env);
  const bearer = bearerTokenOf(request);
  let payload = null;
  if (bearer) {
    payload = await verifyToken(bearer, hmacBytes, nowSec);
  } else {
    const cookie = getCookie(request, SESSION_COOKIE);
    if (cookie) payload = await verifyToken(cookie, hmacBytes, nowSec);
  }
  if (!payload || payload.typ !== kind || !Array.isArray(payload.ids)) return null;
  return payload.ids.map((e) => (isPlainObject(e) ? e.email : null)).filter((e) => isLowercaseEmail(e));
}

// §7 pages (plain language, HTML-escaped, no script).
function landingPage() {
  return htmlResponse(200, 'Sign in', [], [
    '<h1>Sign in to your assistant</h1>',
    '<p><a href="/start?return=web">Sign in with Google</a></p>',
  ]);
}

function pickerPage(destinations) {
  const links = destinations.map((d) => (
    `<p><a href="/start?dest=${encodeURIComponent(d.instance_id)}&amp;return=web">${htmlEscape(d.label)}</a></p>`
  ));
  return htmlResponse(200, 'Choose a machine', [], [
    '<h1>Choose a machine</h1>',
    ...links,
    '<form method="post" action="/signout"><button type="submit">Sign out</button></form>',
  ]);
}

function noAccessPage(email) {
  return htmlResponse(403, 'No access', [], [
    '<h1>No access</h1>',
    `<p>This Google account (${htmlEscape(email)}) has no access. Ask the person who runs your assistant to add it.</p>`,
    '<p><a href="/">Start over</a></p>',
  ]);
}

function errorPage() {
  return htmlResponse(400, 'Sign-in did not complete', [], [
    '<h1>Sign-in did not complete</h1>',
    '<p>Sign-in did not complete. Try again.</p>',
    '<p><a href="/">Start over</a></p>',
  ]);
}

function resultPage(destination, pass) {
  const directUrl = `${destination.direct_origin}/${passFragment(pass)}`;
  const meta = `<meta http-equiv="refresh" content="0;url=${htmlEscape(directUrl)}">`;
  const body = [
    `<h1>Opening ${htmlEscape(destination.label)}…</h1>`,
    `<p><a href="${htmlEscape(directUrl)}">Open ${htmlEscape(destination.label)}</a></p>`,
  ];
  if (destination.relay_origin) {
    const backupUrl = `${destination.relay_origin}/${passFragment(pass)}`;
    body.push(`<p><a href="${htmlEscape(backupUrl)}">Can&#39;t connect? Use the backup connection</a></p>`);
  }
  body.push('<p>This link works once and expires in two minutes.</p>');
  return htmlResponse(200, `Opening ${destination.label}`, [meta], body);
}

function wrongAccountPage(row, flow) {
  let tryAgain = `/start?dest=${encodeURIComponent(row.instance_id)}&return=${encodeURIComponent(flow.ret)}&hint=${encodeURIComponent(row.sign_in_email)}`;
  if (flow.ret === 'app' && flow.challenge) tryAgain += `&app_challenge=${encodeURIComponent(flow.challenge)}`;
  return htmlResponse(403, 'Wrong account', [], [
    '<h1>Wrong account</h1>',
    `<p>To open ${htmlEscape(row.label)}, sign in as ${htmlEscape(row.sign_in_email)}.</p>`,
    `<p><a href="${htmlEscape(tryAgain)}">Try again</a></p>`,
  ]);
}

// §8 the router: every row of SPEC contract 5's route table.
export default {
  fetch(request, env) {
    return handleGateway(request, env);
  },
};

export async function handleGateway(request, env, nowMs = Date.now()) {
  const url = new URL(request.url);
  const origin = url.origin;
  const path = url.pathname;
  const nowSec = Math.floor(nowMs / 1000);
  const testMode = env.GATEWAY_TEST_MODE === '1';
  // env.__fetch is honoured ONLY in test mode; production uses global fetch.
  const fetchFn = testMode && typeof env.__fetch === 'function' ? env.__fetch : globalThis.fetch;
  const hmacBytes = hmacKeyBytesOf(env);
  const aesBytes = aesKeyBytesOf(env);

  if (path === '/healthz' && request.method === 'GET') return jsonResponse(200, { ok: true });

  if (path === '/.well-known/assetlinks.json' && request.method === 'GET') {
    if (env.APP_PACKAGE && typeof env.APP_PACKAGE === 'string' && env.APP_CERT_SHA256 && typeof env.APP_CERT_SHA256 === 'string') {
      const fingerprints = env.APP_CERT_SHA256.split(',').map((s) => s.trim()).filter(Boolean);
      return jsonResponse(200, [{
        relation: ['delegate_permission/common.handle_all_urls'],
        target: { namespace: 'android_app', package_name: env.APP_PACKAGE, sha256_cert_fingerprints: fingerprints },
      }]);
    }
    return jsonResponse(404, { ok: false, error: 'not found' });
  }

  const descriptorSeg = request.method === 'POST' && path.match(/^\/api\/instances\/([^/]+)\/descriptor$/);
  if (descriptorSeg && descriptorPath(descriptorSeg[1]) === path) {
    return handleDescriptor(request, env, descriptorSeg[1]);
  }

  if (path === '/signout' && request.method === 'POST') {
    return new Response(null, {
      status: 303,
      headers: [['location', '/'], ['set-cookie', cookieHeader(SESSION_COOKIE, '', 0)]],
    });
  }

  if (path === '/start' && request.method === 'GET') {
    if (!hmacBytes) return notConfigured();
    return handleStart(request, env, { origin, url, nowSec, hmacBytes });
  }

  if (path === '/callback' && request.method === 'GET') {
    if (!hmacBytes || !aesBytes) return notConfigured();
    const passKey = await passKeyOf(env);
    if (!passKey) return notConfigured();
    return handleCallback(request, env, { origin, url, nowSec, hmacBytes, aesBytes, passKey, fetchFn });
  }

  if (path === '/app/return' && request.method === 'GET') return handleAppReturn(url, env);

  if (path === '/api/app/redeem' && request.method === 'POST') {
    if (!hmacBytes || !aesBytes) return notConfigured();
    return handleRedeem(request, env, { nowSec, hmacBytes, aesBytes });
  }

  if (path === '/api/directory' && request.method === 'GET') {
    if (!hmacBytes) return notConfigured();
    const identities = (await identitiesOfToken(request, env, nowSec, 'dir'))
      || (await identitiesOfToken(request, env, nowSec, 'session'));
    if (!identities) return jsonResponse(401, { ok: false, error: 'unauthorized' });
    return jsonResponse(200, await buildDirectory(env, identities));
  }

  if (path === '/' && request.method === 'GET') {
    if (!hmacBytes) return notConfigured();
    const identities = await identitiesOfToken(request, env, nowSec, 'session');
    if (!identities) return landingPage();
    const directory = await buildDirectory(env, identities);
    if (directory.destinations.length === 0) return noAccessPage(identities[0]);
    if (directory.destinations.length === 1) {
      return Response.redirect(`${origin}/start?dest=${encodeURIComponent(directory.destinations[0].instance_id)}&return=web`, 302);
    }
    return pickerPage(directory.destinations);
  }

  return jsonResponse(404, { ok: false, error: 'not found' });
}

// §9 descriptor route (contract 3): enrol token = constant-time compare of
// SHA-256 hex against the index; origin pin against the index `origins`;
// the route never writes `instances`.
async function handleDescriptor(request, env, pathId) {
  const token = bearerTokenOf(request);
  const indexText = await enrolIndexText(env, env.DIRECTORY);
  const entries = indexEntriesOf(indexText) || [];
  const entry = entries.find((e) => isPlainObject(e) && e.instance_id === pathId);
  let authorized = false;
  if (token && entry && typeof entry.enrol_sha256 === 'string') {
    try {
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
      authorized = timingSafeEqualHex(bytesToHex(digest), entry.enrol_sha256);
    } catch {
      authorized = false;
    }
  }
  if (!authorized) return jsonResponse(401, { ok: false, error: 'unauthorized' });

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(400, { ok: false, error: 'invalid descriptor' });
  }
  if (!isPlainObject(body) || body.instance_id !== pathId || validateDescriptor(body) !== 'ok') {
    // A descriptor carrying `owner` fails here as unknown-key:owner — the
    // owner link is index-only (DP-5c).
    return jsonResponse(400, { ok: false, error: 'invalid descriptor' });
  }
  const origins = enrolledOriginsOf(indexText, pathId);
  const directOk = Array.isArray(origins) && origins.includes(body.direct_origin);
  const relayOk = body.relay_origin === null || (Array.isArray(origins) && origins.includes(body.relay_origin));
  if (!directOk || !relayOk) {
    // KV untouched on a pin refusal (contract 3).
    return jsonResponse(400, { ok: false, error: 'descriptor origin not enrolled' });
  }
  await env.DIRECTORY.put('desc:' + pathId, JSON.stringify(body));
  return jsonResponse(200, { ok: true });
}

// §10 /start (contract 5): state, PKCE verifier, nonce bound to dest+jti
// (C-4 — a first sign-in with no destination is identity-only).
async function handleStart(request, env, ctx) {
  const { origin, url, nowSec, hmacBytes } = ctx;
  const ret = url.searchParams.get('return') || 'web';
  const dest = url.searchParams.get('dest');
  const challengeParam = url.searchParams.get('app_challenge');
  const hint = url.searchParams.get('hint');

  if (ret !== 'web' && ret !== 'app') return errorPage();
  if (dest !== null && !INSTANCE_ID_RE.test(dest)) return errorPage();
  if (ret === 'app' && (challengeParam === null || !PKCE_CHALLENGE_RE.test(challengeParam))) return errorPage();

  const stateBytes = new Uint8Array(16);
  crypto.getRandomValues(stateBytes);
  const state = b64urlEncode(stateBytes);
  const verifierBytes = new Uint8Array(32);
  crypto.getRandomValues(verifierBytes);
  const verifier = b64urlEncode(verifierBytes);
  const jti = newJti();
  const nonceBytes = new Uint8Array(16);
  crypto.getRandomValues(nonceBytes);
  const nonce = dest ? await googleNonceFor(dest, jti) : b64urlEncode(nonceBytes);
  const codeChallenge = await sha256B64url(verifier);

  const flow = {
    v: 1,
    typ: 'flow',
    state,
    verifier,
    nonce,
    jti,
    dest: dest || null,
    ret,
    challenge: ret === 'app' ? challengeParam : null,
    iat: nowSec,
    exp: nowSec + FLOW_LIFETIME_S,
  };

  // login_hint = valid hint param, else the session directory's
  // sign_in_email for dest, else none. prompt=select_account only when
  // there is no login_hint.
  let loginHint = isLowercaseEmail(hint) ? hint : null;
  if (!loginHint && dest) {
    const identities = await identitiesOfToken(request, env, nowSec, 'session');
    if (identities) {
      const directory = await buildDirectory(env, identities);
      const row = directory.destinations.find((d) => d.instance_id === dest);
      if (row) loginHint = row.sign_in_email;
    }
  }

  const authBase = (env.GATEWAY_TEST_MODE === '1' && typeof env.GOOGLE_AUTH_URL === 'string' && env.GOOGLE_AUTH_URL) || DEFAULT_AUTH_URL;
  const q = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    response_type: 'code',
    scope: 'openid email profile',
    redirect_uri: origin + '/callback',
    state,
    nonce,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  });
  if (loginHint) q.set('login_hint', loginHint);
  else q.set('prompt', 'select_account');

  return new Response(null, {
    status: 302,
    headers: [
      ['location', `${authBase}?${q.toString()}`],
      ['set-cookie', cookieHeader(FLOW_COOKIE, await signToken(flow, hmacBytes), FLOW_LIFETIME_S)],
    ],
  });
}

// §11 /callback (contract 5): verify the flow cookie, exchange the code
// (form POST), validate the id_token CLAIMS (no signature check — direct TLS
// exchange), merge the identity, then mint the pass or pick the destination.
async function handleCallback(request, env, ctx) {
  const { origin, url, nowSec, hmacBytes, aesBytes, passKey, fetchFn } = ctx;
  const fail = () => errorPage();
  if (url.searchParams.get('error')) return fail();

  const flowValue = getCookie(request, FLOW_COOKIE);
  const flow = flowValue ? await verifyToken(flowValue, hmacBytes, nowSec) : null;
  if (!flow || flow.typ !== 'flow') return fail();
  const state = url.searchParams.get('state');
  if (typeof state !== 'string' || state !== flow.state) return fail();
  const code = url.searchParams.get('code');
  if (!code) return fail();

  const tokenUrl = (env.GATEWAY_TEST_MODE === '1' && typeof env.GOOGLE_TOKEN_URL === 'string' && env.GOOGLE_TOKEN_URL) || DEFAULT_TOKEN_URL;
  let tokenRes;
  try {
    tokenRes = await fetchFn(tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: origin + '/callback',
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        code_verifier: flow.verifier,
      }).toString(),
    });
  } catch {
    return fail();
  }
  if (!tokenRes.ok) return fail();
  let tokenJson;
  try {
    tokenJson = await tokenRes.json();
  } catch {
    return fail();
  }
  const idt = tokenJson && typeof tokenJson.id_token === 'string' ? tokenJson.id_token : null;
  if (!idt) return fail();

  const claims = decodeJwtPayload(idt);
  if (!claims) return fail();
  const clientId = env.GOOGLE_CLIENT_ID;
  const audOk = claims.aud === clientId || (Array.isArray(claims.aud) && claims.aud.includes(clientId) && claims.azp === clientId);
  const issOk = claims.iss === 'https://accounts.google.com' || claims.iss === 'accounts.google.com';
  const claimsOk = audOk
    && issOk
    && typeof claims.exp === 'number'
    && claims.exp + 60 > nowSec
    && claims.email_verified === true
    && typeof claims.email === 'string'
    && claims.email.length > 0
    && typeof claims.sub === 'string'
    && claims.sub.length > 0
    && claims.nonce === flow.nonce;
  if (!claimsOk) return fail();

  const newIdentity = { email: claims.email.toLowerCase(), sub: claims.sub };

  // Merge {email, sub} into the session identities: unique by email, newest
  // first, max 4.
  const sessionValue = getCookie(request, SESSION_COOKIE);
  const existing = sessionValue ? await verifyToken(sessionValue, hmacBytes, nowSec) : null;
  const oldIds = existing && existing.typ === 'session' && Array.isArray(existing.ids) ? existing.ids.filter(isPlainObject) : [];
  const ids = [newIdentity, ...oldIds.filter((e) => e.email !== newIdentity.email)].slice(0, 4);
  const identities = ids.map((e) => e.email);
  const sessionToken = await signToken({ v: 1, typ: 'session', ids, iat: nowSec, exp: nowSec + SESSION_LIFETIME_S }, hmacBytes);
  const directory = await buildDirectory(env, identities);

  const respond = (response) => new Response(response.body, {
    status: response.status,
    headers: [
      ...response.headers,
      ['set-cookie', cookieHeader(SESSION_COOKIE, sessionToken, SESSION_LIFETIME_S)],
      ['set-cookie', cookieHeader(FLOW_COOKIE, '', 0)],
    ],
  });

  if (flow.dest) {
    const row = directory.destinations.find((d) => d.instance_id === flow.dest);
    if (!row) return respond(noAccessPage(newIdentity.email));
    // The destination must have been entered AS the new identity: a member
    // identity that only sees the machine through its own grant cannot
    // mint a pass for it with someone else's Google token.
    if (row.sign_in_email !== newIdentity.email) return respond(wrongAccountPage(row, flow));
    const pass = await signPass({
      privateKey: passKey,
      kid: env.PASS_KID,
      iss: origin,
      aud: flow.dest,
      jti: flow.jti,
      idt,
      iatSec: nowSec,
    });
    if (flow.ret === 'app') {
      const sealed = await sealHandoff({ v: 1, exp: nowSec + HANDOFF_LIFETIME_S, challenge: flow.challenge, ids, pass, dest: flow.dest }, aesBytes);
      return respond(Response.redirect(`${origin}/app/return?code=${encodeURIComponent(sealed)}`, 302));
    }
    return respond(resultPage(row, pass));
  }

  // No destination chosen yet.
  if (directory.destinations.length === 0) return respond(noAccessPage(newIdentity.email));
  if (directory.destinations.length === 1) {
    const row = directory.destinations[0];
    return respond(Response.redirect(startRedirectUrl(origin, row.instance_id, flow, row.sign_in_email), 302));
  }
  if (flow.ret === 'app') {
    const sealed = await sealHandoff({ v: 1, exp: nowSec + HANDOFF_LIFETIME_S, challenge: flow.challenge, ids, pass: null, dest: null }, aesBytes);
    return respond(Response.redirect(`${origin}/app/return?code=${encodeURIComponent(sealed)}`, 302));
  }
  return respond(pickerPage(directory.destinations));
}

function startRedirectUrl(origin, destId, flow, signInEmail) {
  let target = `${origin}/start?dest=${encodeURIComponent(destId)}&return=${encodeURIComponent(flow.ret)}&hint=${encodeURIComponent(signInEmail)}`;
  if (flow.ret === 'app' && flow.challenge) target += `&app_challenge=${encodeURIComponent(flow.challenge)}`;
  return target;
}

// §12 /app/return (contract 5 row): reached only when the browser did not
// hand the app link to the app. Code copied from the query (validated), a
// user-gesture link to the intent:// URI.
async function handleAppReturn(url, env) {
  const code = url.searchParams.get('code');
  if (!code || !HANDOFF_CODE_RE.test(code)) return errorPage();
  const appPackage = typeof env.APP_PACKAGE === 'string' ? env.APP_PACKAGE : '';
  if (!appPackage) return errorPage();
  const intent = `intent://${url.host}/app/return?code=${encodeURIComponent(code)}#Intent;scheme=https;package=${encodeURIComponent(appPackage)};end`;
  return htmlResponse(200, 'Return to the app', [], [
    '<h1>Return to the app</h1>',
    '<p>Choose the link below to continue in the app on this device.</p>',
    `<p><a href="${htmlEscape(intent)}">Return to the app</a></p>`,
  ]);
}

// §13 /api/app/redeem (contract 7): the app exchanges the sealed hand-off
// for a dir token + the directory computed NOW (KV), PKCE-bound.
async function handleRedeem(request, env, ctx) {
  const { nowSec, hmacBytes, aesBytes } = ctx;
  const refused = () => jsonResponse(401, { ok: false, error: 'handoff refused' });
  let body;
  try {
    body = await request.json();
  } catch {
    return refused();
  }
  if (!isPlainObject(body) || typeof body.code !== 'string' || typeof body.verifier !== 'string') return refused();
  const obj = await openHandoff(body.code, aesBytes);
  if (!obj) return refused();
  if (typeof obj.exp !== 'number' || !(obj.exp > nowSec)) return refused();
  if (typeof obj.challenge !== 'string' || (await sha256B64url(body.verifier)) !== obj.challenge) return refused();
  if (!Array.isArray(obj.ids)) return refused();
  const identities = obj.ids.map((e) => (isPlainObject(e) ? e.email : null)).filter((e) => isLowercaseEmail(e));
  const dirToken = await signToken({ v: 1, typ: 'dir', ids: obj.ids.filter(isPlainObject), iat: nowSec, exp: nowSec + SESSION_LIFETIME_S }, hmacBytes);
  const directory = await buildDirectory(env, identities);
  return jsonResponse(200, {
    ok: true,
    dir_token: dirToken,
    directory,
    pass: typeof obj.pass === 'string' ? obj.pass : null,
    dest: typeof obj.dest === 'string' ? obj.dest : null,
  });
}
