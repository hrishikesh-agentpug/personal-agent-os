// Gateway Worker tests (node:test, plain .mjs — no build step).
//
// Drives handleGateway(new Request(url, init), env, nowMs) directly over an
// in-memory KV stub (the stub's `reads` log and `list` exist so test 16 can
// see a key the directory assembly must never read). Real crypto: EC P-256
// pass key, random HMAC/AES keys, a local node:http mock token endpoint
// (an UNSIGNED id_token is fine — the gateway checks claims only, never the
// Google signature; that check lives on the machines, contract 6). All
// Google/KV seams ride GATEWAY_TEST_MODE='1'; test 11 proves the seams are
// dead without it. Every handleGateway call passes nowMs so lifetimes are
// deterministic.
import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';

import gateway, {
  handleGateway,
  signToken,
  verifyToken,
  sealHandoff,
  openHandoff,
  htmlEscape,
  enrolledOriginsOf,
  enrolledOwnerOf,
} from '../gateway.js';
import {
  b64urlEncode,
  sha256B64url,
  googleNonceFor,
  parsePass,
  verifyPassSignature,
  validateDescriptor,
  SESSION_COOKIE,
  FLOW_COOKIE,
  SESSION_LIFETIME_S,
  FLOW_LIFETIME_S,
  HANDOFF_LIFETIME_S,
} from '../gateway-protocol.js';

const ORIGIN = 'https://gw.example';
const CLIENT_ID = 'test-client-id.apps.googleusercontent.com';
const KID = 'k1';
const NOW_MS = 1_800_000_000_000;
const NOW_SEC = 1_800_000_000;
const GMAIL = 'user4@example.com';
const EXAMPLETERM8 = 'user5@example.com';
const WORKOP = 'user6@example.com';
const STRANGER = 'stranger@else.example';
const TRICKY = 'a&app_challenge=x@b.example'; // valid under isLowercaseEmail (contract 15 row)
const te = new TextEncoder();

// --- key material (Web Crypto) ---
const ecKeys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const PASS_JWK = JSON.stringify(await crypto.subtle.exportKey('jwk', ecKeys.privateKey));
const PUBLIC_K1 = { ...await crypto.subtle.exportKey('jwk', ecKeys.publicKey), kid: KID };
const hmacBytes = new Uint8Array(randomBytes(32));
const aesBytes = new Uint8Array(randomBytes(32));
const hmacHex = Buffer.from(hmacBytes).toString('hex');
const aesHex = Buffer.from(aesBytes).toString('hex');
const WRONG_HMAC = new Uint8Array(randomBytes(32));

const sha256hex = (text) => createHash('sha256').update(text).digest('hex');
const PERSONAL_TOKEN = 'enrol-personal-token';
const WORK_TOKEN = 'enrol-work-token';

// --- fixtures: the D3 world (SPEC contract 4; both instances owned by gmail
// in the enrol index; descriptors carry NO owner key) ---
function personalDesc(overrides = {}) {
  return {
    v: 1,
    instance_id: 'personal-pc',
    label: 'Personal',
    direct_origin: 'https://pc.tailnet.ts.net',
    relay_origin: 'https://relay.example.workers.dev',
    grants: [{ email: GMAIL, role: 'operator' }, { email: EXAMPLETERM8, role: 'member' }],
    published_at: '2026-11-20T10:00:00.000Z',
    ...overrides,
  };
}

function workDesc(overrides = {}) {
  return {
    v: 1,
    instance_id: 'work-mac',
    label: 'Work',
    direct_origin: 'https://work.tailnet.ts.net',
    relay_origin: null,
    grants: [{ email: WORKOP, role: 'operator' }],
    published_at: '2026-11-20T10:00:00.000Z',
    ...overrides,
  };
}

function indexJson(entries) {
  return JSON.stringify({ v: 1, instances: entries });
}

function baseIndexEntries(overrides = {}) {
  const personal = overrides.personal || {};
  const work = overrides.work || {};
  return [
    {
      instance_id: 'personal-pc',
      enrol_sha256: sha256hex(PERSONAL_TOKEN),
      enrolled_at: '2026-11-17T10:00:00.000Z',
      origins: [personalDesc().direct_origin, personalDesc().relay_origin],
      owner: GMAIL,
      ...personal,
    },
    {
      instance_id: 'work-mac',
      enrol_sha256: sha256hex(WORK_TOKEN),
      enrolled_at: '2026-11-17T10:00:00.000Z',
      origins: [workDesc().direct_origin],
      owner: GMAIL,
      ...work,
    },
  ];
}

const BASE_INDEX = indexJson(baseIndexEntries());

// --- local mock Google token endpoint (node:http, per-test payload) ---
const mock = { status: 200, idToken: '', lastPost: '' };
const tokenServer = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    mock.lastPost = body;
    res.writeHead(mock.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(mock.status === 200 ? { id_token: mock.idToken, access_token: 'at' } : { error: 'bad_request' }));
  });
});
await new Promise((resolve) => tokenServer.listen(0, '127.0.0.1', resolve));
const TOKEN_URL = `http://127.0.0.1:${tokenServer.address().port}/token`;

// The listening socket would otherwise keep the test process alive after the
// suites finish (a green suite that never exits reads as a hang).
after(async () => {
  await new Promise((resolve) => tokenServer.close(resolve));
});

// Unsigned Google-like id_token (the gateway checks claims only).
function makeIdToken(claims) {
  const header = b64urlEncode(te.encode(JSON.stringify({ alg: 'RS256', kid: 'g1', typ: 'JWT' })));
  const payload = b64urlEncode(te.encode(JSON.stringify({
    iss: 'https://accounts.google.com',
    aud: CLIENT_ID,
    exp: NOW_SEC + 600,
    iat: NOW_SEC,
    nonce: 'n',
    ...claims,
  })));
  return `${header}.${payload}.${b64urlEncode(te.encode('sig'))}`;
}

// A realistic id_token is ~1.9 kB (profile scope); pad a picture claim to an
// exact raw length (contract 5: both ends cap the hand-off code at 8192).
function makeIdTokenOfLength(claims, targetLen) {
  let pad = targetLen;
  let tok;
  for (;;) {
    tok = makeIdToken({ ...claims, picture: 'x'.repeat(Math.max(0, pad)) });
    if (tok.length === targetLen || pad <= 0) break;
    pad -= tok.length - targetLen;
  }
  return tok;
}

function gmailToken(nonce, overrides = {}) {
  return makeIdToken({ email: GMAIL, email_verified: true, sub: 'sub-gmail', nonce, ...overrides });
}

// --- env + KV stub ---
function makeEnv({
  index = BASE_INDEX,
  storeDescs = true,
  drop = [],
  ...overrides
} = {}) {
  const store = new Map();
  if (storeDescs) {
    store.set('desc:personal-pc', JSON.stringify(personalDesc()));
    store.set('desc:work-mac', JSON.stringify(workDesc()));
  }
  const reads = [];
  const kv = {
    get: async (k) => (reads.push(k), store.get(k) ?? null),
    put: async (k, v) => store.set(k, v),
    list: async ({ prefix = '' } = {}) => ({
      keys: [...store.keys()].filter((n) => n.startsWith(prefix)).map((name) => ({ name })),
      list_complete: true,
    }),
  };
  const env = {
    DIRECTORY: kv,
    GOOGLE_CLIENT_ID: CLIENT_ID,
    PASS_KID: KID,
    APP_PACKAGE: 'com.example.assistant',
    APP_CERT_SHA256: 'aa:11,bb:22',
    GOOGLE_CLIENT_SECRET: 'secret-sauce',
    PASS_SIGNING_JWK: PASS_JWK,
    GATEWAY_HMAC_KEY: hmacHex,
    HANDOFF_AES_KEY: aesHex,
    GATEWAY_TEST_MODE: '1',
    GOOGLE_TOKEN_URL: TOKEN_URL,
    GATEWAY_TEST_ENROL_INDEX: index,
    __store: store,
    __reads: reads,
    ...overrides,
  };
  for (const k of drop) delete env[k];
  return env;
}

function req(path, { method = 'GET', headers = {}, body } = {}) {
  const init = { method, headers, redirect: 'manual' };
  if (body !== undefined) Object.assign(init, { body, duplex: 'half' });
  return new Request(ORIGIN + path, init);
}

async function gw(request, env, nowMs = NOW_MS) {
  return handleGateway(request, env, nowMs);
}

function cookieValue(setCookieLine, name) {
  if (!setCookieLine || !setCookieLine.startsWith(name + '=')) return null;
  return setCookieLine.slice(name.length + 1).split(';')[0];
}

function setCookiesOf(res) {
  return res.headers.getSetCookie();
}

function flowCookieLine(res) {
  return setCookiesOf(res).find((c) => c.startsWith(FLOW_COOKIE + '=')) || null;
}

function sessionCookieLine(res) {
  return setCookiesOf(res).find((c) => c.startsWith(SESSION_COOKIE + '=')) || null;
}

// Start a flow; returns { res, flowValue, state } (state from the Location).
async function startFlow(env, query) {
  const res = await gw(req('/start' + query), env);
  const line = flowCookieLine(res);
  const flowValue = cookieValue(line, FLOW_COOKIE);
  const loc = res.headers.get('location') || '';
  const state = loc.startsWith('http') ? new URL(loc).searchParams.get('state') : null;
  return { res, flowValue, state, loc };
}

// Run the callback with a flow cookie; mock.idToken must be set first.
// The default query carries the authorization code the flow must exchange.
async function runCallback(env, { flowValue, state, query = '&code=test-auth-code', nowMs = NOW_MS, dropCookie = false } = {}) {
  const headers = dropCookie ? {} : { cookie: `${FLOW_COOKIE}=${flowValue}` };
  return gw(req(`/callback?state=${encodeURIComponent(state)}${query}`, { headers }), env, nowMs);
}

async function decodeFlow(env, flowValue) {
  return verifyToken(flowValue, hmacBytes, NOW_SEC);
}

function dirTokenFor(env, emails, { iat = NOW_SEC, exp = NOW_SEC + SESSION_LIFETIME_S } = {}) {
  return signToken({ v: 1, typ: 'dir', ids: emails.map((e) => ({ email: e, sub: 'sub-' + e })), iat, exp }, hmacBytes);
}

async function bearerDirectory(env, token, nowMs = NOW_MS) {
  return gw(req('/api/directory', { headers: { authorization: 'Bearer ' + token } }), env, nowMs);
}

describe('test 1 — healthz and the 404 catch-all', () => {
  test('/healthz is exactly {"ok":true}; unknown path 404 exact body', async () => {
    const env = makeEnv();
    const health = await gw(req('/healthz'), env);
    assert.equal(health.status, 200);
    assert.equal(await health.text(), '{"ok":true}');

    const nf = await gw(req('/nope'), env);
    assert.equal(nf.status, 404);
    assert.equal(await nf.text(), '{"ok":false,"error":"not found"}');
  });

  test('default fetch handler exists and routes (module shape)', async () => {
    assert.equal(typeof gateway.fetch, 'function');
    assert.equal(typeof handleGateway, 'function');
  });
});

describe('test 2 — /start web without session', () => {
  test('302 to Google with select_account, scope, redirect_uri, S256, nonce; flow cookie exact shape', async () => {
    const env = makeEnv();
    const { res, flowValue, loc } = await startFlow(env, '?return=web');
    assert.equal(res.status, 302);
    assert.ok(loc.startsWith('https://accounts.google.com/o/oauth2/v2/auth?'), loc);
    const u = new URL(loc);
    assert.equal(u.searchParams.get('prompt'), 'select_account');
    assert.equal(u.searchParams.get('scope'), 'openid email profile');
    assert.equal(u.searchParams.get('redirect_uri'), ORIGIN + '/callback');
    assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(u.searchParams.get('nonce'), 'has a nonce');
    assert.ok(u.searchParams.get('state'), 'has a state');
    assert.equal(u.searchParams.get('response_type'), 'code');
    assert.equal(u.searchParams.get('client_id'), CLIENT_ID);
    assert.ok(u.searchParams.get('code_challenge'), 'has a code_challenge');
    assert.equal(u.searchParams.get('login_hint'), null);

    const line = flowCookieLine(res);
    assert.ok(line, 'flow cookie set');
    assert.ok(line.includes('; Path=/;'), line);
    assert.ok(line.includes('; Secure;'), line);
    assert.ok(line.includes('; HttpOnly;'), line);
    assert.ok(line.includes('; SameSite=Lax;'), line);
    assert.ok(line.includes('; Max-Age=600'), line);
    assert.doesNotMatch(line, /Domain/i, 'no Domain attribute');
    assert.ok(flowValue);
    const flow = await decodeFlow(env, flowValue);
    assert.equal(flow.typ, 'flow');
    assert.equal(flow.ret, 'web');
    assert.equal(flow.dest, null);
    assert.equal(flow.challenge, null);
    assert.equal(flow.exp - flow.iat, FLOW_LIFETIME_S);
  });
});

describe('test 3 — /start with dest and hint', () => {
  test('login_hint wins, no prompt, nonce bound to dest+jti', async () => {
    const env = makeEnv();
    const { res, flowValue, loc } = await startFlow(env, `?dest=personal-pc&return=web&hint=${encodeURIComponent('a@b.c')}`);
    assert.equal(res.status, 302);
    const u = new URL(loc);
    assert.equal(u.searchParams.get('login_hint'), 'a@b.c');
    assert.equal(u.searchParams.get('prompt'), null);

    const flow = await decodeFlow(env, flowValue);
    assert.equal(flow.dest, 'personal-pc');
    assert.equal(flow.nonce, await googleNonceFor('personal-pc', flow.jti));
  });

  test('an invalid hint is ignored (no 400, no login_hint)', async () => {
    const env = makeEnv();
    const { loc } = await startFlow(env, `?dest=personal-pc&return=web&hint=${encodeURIComponent('NOT AN EMAIL')}`);
    assert.equal(new URL(loc).searchParams.get('login_hint'), null);
    assert.equal(new URL(loc).searchParams.get('prompt'), 'select_account');
  });
});

describe('test 4 — /start bad params', () => {
  test('app return without app_challenge is 400; bad dest is 400; bad challenge format is 400', async () => {
    const env = makeEnv();
    const noChallenge = await gw(req('/start?return=app'), env);
    assert.equal(noChallenge.status, 400);

    const badDest = await gw(req('/start?dest=UPPER&return=web'), env);
    assert.equal(badDest.status, 400);

    const shortChallenge = await gw(req('/start?return=app&app_challenge=tooshort'), env);
    assert.equal(shortChallenge.status, 400);

    const badReturn = await gw(req('/start?return=carrier-pigeon'), env);
    assert.equal(badReturn.status, 400);
  });
});

describe('test 5 — callback, no dest (the D3 world)', () => {
  test('gmail: session cookie set, 200 picker listing Personal and Work (Work through the owner link)', async () => {
    const env = makeEnv();
    const { flowValue, state } = await startFlow(env, '?return=web');
    mock.status = 200;
    mock.idToken = gmailToken((await decodeFlow(env, flowValue)).nonce);
    const res = await runCallback(env, { flowValue, state });
    assert.equal(res.status, 200);
    const sessionLine = sessionCookieLine(res);
    assert.ok(sessionLine, 'session cookie set');
    assert.ok(sessionLine.includes('; Max-Age=2592000'), sessionLine);
    const cleared = setCookiesOf(res).find((c) => c.startsWith(FLOW_COOKIE + '='));
    assert.ok(cleared && cleared.includes('Max-Age=0'), 'flow cookie cleared');

    const body = await res.text();
    assert.ok(body.includes('Personal'), body);
    assert.ok(body.includes('Work'), 'Work listed through the index owner link');
    assert.ok(!body.includes('<script'), 'no script');

    const session = verifyToken(cookieValue(sessionLine, SESSION_COOKIE), hmacBytes, NOW_SEC);
    const payload = await session;
    assert.equal(payload.typ, 'session');
    assert.deepEqual(payload.ids.map((e) => e.email), [GMAIL]);
    assert.equal(payload.exp - payload.iat, SESSION_LIFETIME_S);
  });

  test('GET / with a session renders the picker; without one, the landing page', async () => {
    const env = makeEnv();
    const landing = await gw(req('/'), env);
    assert.equal(landing.status, 200);
    assert.ok((await landing.text()).includes('Sign in to your assistant'));

    const session = await signToken({ v: 1, typ: 'session', ids: [{ email: GMAIL, sub: 'sub-gmail' }], iat: NOW_SEC, exp: NOW_SEC + SESSION_LIFETIME_S }, hmacBytes);
    const picker = await gw(req('/', { headers: { cookie: `${SESSION_COOKIE}=${session}` } }), env);
    assert.equal(picker.status, 200);
    const body = await picker.text();
    assert.ok(body.includes('/start?dest=personal-pc&amp;return=web'), body);
    assert.ok(body.includes('/start?dest=work-mac&amp;return=web'), body);
    assert.ok(body.includes('/signout'), 'sign-out form present');
  });

  test('workop: 302 /start?dest=work-mac&return=web&hint=<workop>', async () => {
    const env = makeEnv();
    const { flowValue, state } = await startFlow(env, '?return=web');
    mock.idToken = makeIdToken({ email: WORKOP, email_verified: true, sub: 'sub-ap', nonce: (await decodeFlow(env, flowValue)).nonce });
    const res = await runCallback(env, { flowValue, state });
    assert.equal(res.status, 302);
    const loc = res.headers.get('location');
    const u = new URL(loc);
    assert.equal(u.origin + u.pathname, ORIGIN + '/start');
    assert.equal(u.searchParams.get('dest'), 'work-mac');
    assert.equal(u.searchParams.get('return'), 'web');
    assert.equal(u.searchParams.get('hint'), WORKOP);
  });

  test('exampleterm8: 302 to dest=personal-pc', async () => {
    const env = makeEnv();
    const { flowValue, state } = await startFlow(env, '?return=web');
    mock.idToken = makeIdToken({ email: EXAMPLETERM8, email_verified: true, sub: 'sub-p', nonce: (await decodeFlow(env, flowValue)).nonce });
    const res = await runCallback(env, { flowValue, state });
    assert.equal(res.status, 302);
    const u = new URL(res.headers.get('location'));
    assert.equal(u.searchParams.get('dest'), 'personal-pc');
    assert.equal(u.searchParams.get('hint'), EXAMPLETERM8);
  });

  test('stranger: the no-access page, no session cookie', async () => {
    const env = makeEnv();
    const { flowValue, state } = await startFlow(env, '?return=web');
    mock.idToken = makeIdToken({ email: STRANGER, email_verified: true, sub: 'sub-s', nonce: (await decodeFlow(env, flowValue)).nonce });
    const res = await runCallback(env, { flowValue, state });
    assert.equal(res.status, 403);
    const body = await res.text();
    assert.ok(body.includes('has no access'), body);
    assert.ok(body.includes(STRANGER));
    // The identity itself verified, so the session cookie IS set (contract 5
    // sets it before the destination check); the stranger just sees nothing.
    const sessionLine = sessionCookieLine(res);
    assert.ok(sessionLine && sessionLine.includes('; Max-Age=2592000'), 'session cookie set even on no-access');
  });
});

describe('test 6 — callback with dest', () => {
  test('gmail to personal-pc: 200 result page, meta refresh + backup link carry the same verifying pass', async () => {
    const env = makeEnv();
    const { flowValue, state } = await startFlow(env, '?dest=personal-pc&return=web');
    const flow = await decodeFlow(env, flowValue);
    mock.idToken = gmailToken(flow.nonce);
    const res = await runCallback(env, { flowValue, state });
    assert.equal(res.status, 200);
    const body = await res.text();
    const meta = body.match(/<meta http-equiv="refresh" content="0;url=([^"]+)">/);
    assert.ok(meta, 'meta refresh present');
    const directUrl = new URL(meta[1]);
    assert.equal(directUrl.origin, 'https://pc.tailnet.ts.net');
    const P = directUrl.hash.slice('#pass='.length);
    assert.ok(/^[A-Za-z0-9_.-]+$/.test(P), 'pass fragment shape');

    const backup = body.match(new RegExp('https://relay.example.workers.dev/#pass=([A-Za-z0-9_.-]+)'));
    assert.ok(backup, 'backup link present');
    assert.equal(backup[1], P, 'same pass in both links');
    assert.ok(body.includes('Opening Personal'), body);
    assert.ok(body.includes('This link works once and expires in two minutes.'), body);
    assert.ok(body.includes('Can&#39;t connect? Use the backup connection'), body);

    const parsed = parsePass(P);
    assert.ok(parsed, 'pass parses');
    assert.equal(await verifyPassSignature(parsed, [PUBLIC_K1]), true, 'pass verifies with the public key');
    assert.equal(parsed.payload.aud, 'personal-pc');
    assert.equal(parsed.payload.iss, ORIGIN);
    assert.equal(parsed.payload.idt, mock.idToken, 'idt is the raw mock id_token');
    assert.equal(parsed.payload.jti, flow.jti, 'pass jti is the flow jti');
  });

  test('gmail to work-mac: 403 wrong-account page naming the workop address', async () => {
    const env = makeEnv();
    const { flowValue, state } = await startFlow(env, '?dest=work-mac&return=web');
    mock.idToken = gmailToken((await decodeFlow(env, flowValue)).nonce);
    const res = await runCallback(env, { flowValue, state });
    assert.equal(res.status, 403);
    const body = await res.text();
    assert.ok(body.includes(`To open Work, sign in as ${WORKOP}.`), body);
    const link = body.match(/href="([^"]*)"/g).join(' ');
    assert.ok(link.includes('/start?dest=work-mac&amp;return=web&amp;hint=user6%40example.com'), link);
    assert.equal(sessionCookieLine(res) === null, false, 'session cookie still set on the wrong-account page');
  });
});

describe('test 7 — callback refusals', () => {
  const cases = [
    ['missing flow cookie', async (env) => ({ res: await gw(req(`/callback?state=x&code=y`), env), flow: null })],
    ['forged flow cookie', async (env) => {
      const forged = await signToken({ v: 1, typ: 'flow', state: 's', verifier: 'v', nonce: 'n', jti: 'jti-forged-123456', dest: null, ret: 'web', challenge: null, iat: NOW_SEC, exp: NOW_SEC + 600 }, WRONG_HMAC);
      return { res: await runCallback(env, { flowValue: forged, state: 's' }), flow: null };
    }],
    ['state mismatch', async (env) => {
      const { flowValue } = await startFlow(env, '?return=web');
      mock.idToken = gmailToken('n');
      return { res: await runCallback(env, { flowValue, state: 'wrong-state' }), flow: null };
    }],
    ['error=access_denied', async (env) => {
      const { flowValue, state } = await startFlow(env, '?return=web');
      return { res: await runCallback(env, { flowValue, state, query: '&error=access_denied' }), flow: null };
    }],
    ['token endpoint 400', async (env) => {
      const { flowValue, state } = await startFlow(env, '?return=web');
      mock.status = 400;
      const out = await runCallback(env, { flowValue, state });
      mock.status = 200;
      return { res: out, flow: null };
    }],
    ['nonce mismatch', async (env) => {
      const { flowValue, state } = await startFlow(env, '?return=web');
      mock.idToken = gmailToken('a-different-nonce');
      return { res: await runCallback(env, { flowValue, state }), flow: null };
    }],
    ['email_verified false', async (env) => {
      const { flowValue, state } = await startFlow(env, '?return=web');
      mock.idToken = gmailToken((await decodeFlow(env, flowValue)).nonce, { email_verified: false });
      return { res: await runCallback(env, { flowValue, state }), flow: null };
    }],
    ['wrong aud', async (env) => {
      const { flowValue, state } = await startFlow(env, '?return=web');
      mock.idToken = gmailToken((await decodeFlow(env, flowValue)).nonce, { aud: 'another-client-id' });
      return { res: await runCallback(env, { flowValue, state }), flow: null };
    }],
  ];

  for (const [name, run] of cases) {
    test(`${name} => the 400 error page, no session cookie`, async () => {
      const env = makeEnv();
      mock.idToken = mock.idToken || gmailToken('n');
      const { res } = await run(env);
      assert.equal(res.status, 400, name);
      const body = await res.text();
      assert.ok(body.includes('Sign-in did not complete. Try again.'), body);
      assert.equal(sessionCookieLine(res), null, name + ': no session cookie');
    });
  }

  test('the exchange sends the exact form fields', async () => {
    const env = makeEnv();
    const { flowValue, state } = await startFlow(env, '?return=web');
    const flow = await decodeFlow(env, flowValue);
    mock.idToken = gmailToken(flow.nonce);
    await runCallback(env, { flowValue, state });
    const params = new URLSearchParams(mock.lastPost);
    assert.equal(params.get('grant_type'), 'authorization_code');
    assert.equal(params.get('redirect_uri'), ORIGIN + '/callback');
    assert.equal(params.get('client_id'), CLIENT_ID);
    assert.equal(params.get('client_secret'), 'secret-sauce');
    assert.equal(params.get('code_verifier'), flow.verifier);
    assert.ok(params.get('code'));
  });
});

describe('test 8 — the app flow', () => {
  test('dest set: 302 app return, handoff holds exactly the six keys', async () => {
    const env = makeEnv();
    const verifier = b64urlEncode(new Uint8Array(randomBytes(32)));
    const challenge = await sha256B64url(verifier);
    const { flowValue, state } = await startFlow(env, `?return=app&dest=personal-pc&app_challenge=${encodeURIComponent(challenge)}`);
    assert.equal((await decodeFlow(env, flowValue)).challenge, challenge);
    mock.idToken = gmailToken((await decodeFlow(env, flowValue)).nonce);
    const res = await runCallback(env, { flowValue, state });
    assert.equal(res.status, 302);
    const loc = res.headers.get('location');
    assert.ok(loc.startsWith(ORIGIN + '/app/return?code='), loc);
    const code = new URL(loc).searchParams.get('code');
    const obj = await openHandoff(code, aesBytes);
    assert.ok(obj, 'handoff opens');
    assert.deepEqual(Object.keys(obj).sort(), ['challenge', 'dest', 'exp', 'ids', 'pass', 'v']);
    assert.equal(obj.v, 1);
    assert.equal(obj.exp, NOW_SEC + HANDOFF_LIFETIME_S);
    assert.equal(obj.challenge, challenge);
    assert.equal(obj.dest, 'personal-pc');
    assert.equal(obj.ids[0].email, GMAIL);
    assert.ok(obj.pass && obj.pass.split('.').length === 3);
    assert.equal('directory' in obj, false, 'no directory inside the handoff');
    assert.equal('dir_token' in obj, false, 'no dir token inside the handoff');
  });

  test('a realistic (1,900-char) id_token keeps the handoff code under 8192', async () => {
    const env = makeEnv();
    const verifier = b64urlEncode(new Uint8Array(randomBytes(32)));
    const challenge = await sha256B64url(verifier);
    const { flowValue, state } = await startFlow(env, `?return=app&dest=work-mac&app_challenge=${encodeURIComponent(challenge)}`);
    const rawToken = makeIdTokenOfLength({ email: WORKOP, email_verified: true, sub: 'sub-ap', nonce: (await decodeFlow(env, flowValue)).nonce }, 1900);
    assert.equal(rawToken.length, 1900);
    mock.idToken = rawToken;
    const res = await runCallback(env, { flowValue, state });
    assert.equal(res.status, 302);
    const code = new URL(res.headers.get('location')).searchParams.get('code');
    console.log(`    handoff code length (1,900-char id_token): ${code.length}`);
    assert.ok(code.length < 8192, `code length ${code.length} must stay under 8192`);
    const obj = await openHandoff(code, aesBytes);
    assert.equal(obj.dest, 'work-mac');
  });

  test('/api/app/redeem: right verifier mints dir_token + live directory; wrong verifier 401; expired 401', async () => {
    const env = makeEnv();
    const verifier = b64urlEncode(new Uint8Array(randomBytes(32)));
    const challenge = await sha256B64url(verifier);
    const { flowValue, state } = await startFlow(env, `?return=app&dest=personal-pc&app_challenge=${encodeURIComponent(challenge)}`);
    mock.idToken = gmailToken((await decodeFlow(env, flowValue)).nonce);
    const res = await runCallback(env, { flowValue, state });
    const code = new URL(res.headers.get('location')).searchParams.get('code');

    const ok = await gw(req('/api/app/redeem', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, verifier }) }), env);
    assert.equal(ok.status, 200);
    const out = await ok.json();
    assert.equal(out.ok, true);
    const dirPayload = await verifyToken(out.dir_token, hmacBytes, NOW_SEC);
    assert.ok(dirPayload, 'dir_token verifies');
    assert.equal(dirPayload.typ, 'dir');
    assert.deepEqual(dirPayload.ids.map((e) => e.email), [GMAIL]);
    assert.equal(out.dest, 'personal-pc');
    assert.equal(out.pass.split('.').length, 3);
    // The directory is computed at redeem time for the sealed identities —
    // [gmail] sees Personal (grant) and Work (index owner link).
    assert.deepEqual(out.directory.destinations.map((d) => d.instance_id), ['personal-pc', 'work-mac']);
    assert.deepEqual(out.directory.identities, [GMAIL]);

    const wrong = await gw(req('/api/app/redeem', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, verifier: b64urlEncode(new Uint8Array(randomBytes(32))) }) }), env);
    assert.equal(wrong.status, 401);
    assert.equal(await wrong.text(), '{"ok":false,"error":"handoff refused"}');

    const expired = await gw(req('/api/app/redeem', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, verifier }) }), env, NOW_MS + 121_000);
    assert.equal(expired.status, 401);
    assert.equal(await expired.text(), '{"ok":false,"error":"handoff refused"}');
  });

  test('/app/return: the fallback page links the intent:// URI; bad code 400', async () => {
    const env = makeEnv();
    const code = b64urlEncode(new Uint8Array(randomBytes(60))); // b64url only: real handoff codes carry no dots
    const page = await gw(req(`/app/return?code=${encodeURIComponent(code)}`), env);
    assert.equal(page.status, 200);
    const body = await page.text();
    assert.ok(body.includes('Return to the app'), body);
    assert.ok(body.includes('intent://gw.example/app/return?code='), body);
    assert.ok(body.includes(`#Intent;scheme=https;package=com.example.assistant;end`), body);

    const bad = await gw(req('/app/return?code=short'), env);
    assert.equal(bad.status, 400);
  });

  test('app no-dest with several destinations: handoff with pass:null, dest:null', async () => {
    const env = makeEnv();
    const verifier = b64urlEncode(new Uint8Array(randomBytes(32)));
    const challenge = await sha256B64url(verifier);
    const { flowValue, state } = await startFlow(env, `?return=app&app_challenge=${encodeURIComponent(challenge)}`);
    mock.idToken = gmailToken((await decodeFlow(env, flowValue)).nonce);
    const res = await runCallback(env, { flowValue, state });
    assert.equal(res.status, 302);
    const code = new URL(res.headers.get('location')).searchParams.get('code');
    const obj = await openHandoff(code, aesBytes);
    assert.equal(obj.pass, null);
    assert.equal(obj.dest, null);
    assert.deepEqual(obj.ids.map((e) => e.email), [GMAIL]);
  });
});

describe('test 9 — /api/directory auth', () => {
  test('Bearer dir token, session cookie, expired, absent', async () => {
    const env = makeEnv();
    const token = await dirTokenFor(env, [GMAIL]);
    const viaBearer = await bearerDirectory(env, token);
    assert.equal(viaBearer.status, 200);
    const dir = await viaBearer.json();
    assert.equal(dir.v, 1);
    assert.deepEqual(dir.identities, [GMAIL]);
    assert.deepEqual(dir.destinations.map((d) => d.instance_id), ['personal-pc', 'work-mac']);
    assert.deepEqual(dir.destinations.map((d) => d.sign_in_email), [GMAIL, WORKOP]);

    const session = await signToken({ v: 1, typ: 'session', ids: [{ email: GMAIL, sub: 'sub-gmail' }], iat: NOW_SEC, exp: NOW_SEC + SESSION_LIFETIME_S }, hmacBytes);
    const viaCookie = await gw(req('/api/directory', { headers: { cookie: `${SESSION_COOKIE}=${session}` } }), env);
    assert.equal(viaCookie.status, 200);
    assert.deepEqual((await viaCookie.json()).destinations.map((d) => d.instance_id), ['personal-pc', 'work-mac']);

    const expired = await dirTokenFor(env, [GMAIL], { iat: NOW_SEC - SESSION_LIFETIME_S - 10, exp: NOW_SEC - 1 });
    const refused = await bearerDirectory(env, expired);
    assert.equal(refused.status, 401);
    assert.equal(await refused.text(), '{"ok":false,"error":"unauthorized"}');

    const absent = await gw(req('/api/directory'), env);
    assert.equal(absent.status, 401);
    assert.equal(await absent.text(), '{"ok":false,"error":"unauthorized"}');
  });

  test('typ confusion: a dir token in the session-cookie slot gets the landing page, never the caller directory', async () => {
    const env = makeEnv();
    // EXAMPLETERM8's directory holds exactly one destination (personal-pc), so a
    // session-kind check that wrongly accepts typ:'dir' would answer
    // 302 /start?dest=personal-pc&return=web here (the WP-06 verify mutant).
    const dirToken = await dirTokenFor(env, [EXAMPLETERM8]);
    const res = await gw(req('/', { headers: { cookie: `${SESSION_COOKIE}=${dirToken}` } }), env);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.ok(body.includes('Sign in to your assistant'), body);
    assert.ok(!body.includes('/start?dest='), 'no destination link may leak through a confused token');
  });
});

describe('test 10 — the descriptor route and the origin pin', () => {
  const route = (id) => `/api/instances/${id}/descriptor`;
  const post = (env, id, token, body) => gw(req(route(id), {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }), env);

  test('right token stores the descriptor; wrong token, unknown instance, id mismatch, invalid descriptor refused', async () => {
    const env = makeEnv({ storeDescs: false });
    const fresh = personalDesc({ published_at: '2026-11-21T09:00:00.000Z' });
    const ok = await post(env, 'personal-pc', PERSONAL_TOKEN, fresh);
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), '{"ok":true}');
    assert.equal(env.__store.get('desc:personal-pc'), JSON.stringify(fresh), 'KV holds the descriptor');

    const wrongToken = await post(env, 'personal-pc', 'wrong-token', fresh);
    assert.equal(wrongToken.status, 401);
    assert.equal(await wrongToken.text(), '{"ok":false,"error":"unauthorized"}');

    const unknown = await post(env, 'nope-instance', PERSONAL_TOKEN, fresh);
    assert.equal(unknown.status, 401);
    assert.equal(await unknown.text(), '{"ok":false,"error":"unauthorized"}');

    const mismatch = await post(env, 'personal-pc', PERSONAL_TOKEN, workDesc());
    assert.equal(mismatch.status, 400);
    assert.equal(await mismatch.text(), '{"ok":false,"error":"invalid descriptor"}');

    const invalid = await post(env, 'personal-pc', PERSONAL_TOKEN, { ...fresh, v: 2 });
    assert.equal(invalid.status, 400);
    assert.equal(await invalid.text(), '{"ok":false,"error":"invalid descriptor"}');
  });

  test('origin pin: non-enrolled direct_origin and relay_origin refused exactly, KV untouched', async () => {
    const env = makeEnv();
    const before = env.__store.get('desc:personal-pc');
    const evil = await post(env, 'personal-pc', PERSONAL_TOKEN, personalDesc({ direct_origin: 'https://evil.example' }));
    assert.equal(evil.status, 400);
    assert.equal(await evil.text(), '{"ok":false,"error":"descriptor origin not enrolled"}');
    assert.equal(env.__store.get('desc:personal-pc'), before, 'KV untouched');

    const badRelay = await post(env, 'work-mac', WORK_TOKEN, workDesc({ relay_origin: 'https://relay.example.workers.dev' }));
    assert.equal(badRelay.status, 400);
    assert.equal(await badRelay.text(), '{"ok":false,"error":"descriptor origin not enrolled"}');
  });

  test('a stored descriptor whose origin later leaves the index is skipped by the directory', async () => {
    const env = makeEnv();
    const narrowed = indexJson(baseIndexEntries({
      personal: { origins: [personalDesc().relay_origin] }, // direct_origin removed
    }));
    env.GATEWAY_TEST_ENROL_INDEX = narrowed;
    const token = await dirTokenFor(env, [GMAIL]);
    const dir = await (await bearerDirectory(env, token)).json();
    assert.deepEqual(dir.destinations.map((d) => d.instance_id), ['work-mac'], 'picker no longer lists personal-pc');
  });

  test('enrolledOriginsOf: null for an unknown id and for corrupt JSON', () => {
    assert.equal(enrolledOriginsOf(BASE_INDEX, 'unknown-x'), null);
    assert.equal(enrolledOriginsOf('{not json', 'personal-pc'), null);
    assert.equal(enrolledOriginsOf('{}', 'personal-pc'), null);
    assert.deepEqual(enrolledOriginsOf(BASE_INDEX, 'personal-pc'), [personalDesc().direct_origin, personalDesc().relay_origin]);
  });
});

describe('test 11 — test-mode gating', () => {
  test('without GATEWAY_TEST_MODE, GOOGLE_TOKEN_URL and __fetch are ignored (default Google URL)', async () => {
    const env = makeEnv({ drop: ['GATEWAY_TEST_MODE'] });
    let spied = 0;
    let spiedUrl = null;
    let seamCalled = false;
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      spied += 1;
      spiedUrl = String(url);
      return new Response(JSON.stringify({ error: 'spied' }), { status: 400 });
    };
    try {
      env.__fetch = async () => { seamCalled = true; return new Response('{}', { status: 200 }); };
      env.GOOGLE_TOKEN_URL = 'http://127.0.0.1:1/evil';
      const { flowValue, state } = await startFlow(env, '?return=web');
      mock.idToken = gmailToken('n');
      const res = await runCallback(env, { flowValue, state });
      assert.equal(res.status, 400, 'the spied token endpoint refuses, flow fails');
      assert.equal(spied, 1, 'exactly one fetch (the token exchange)');
      assert.equal(spiedUrl, 'https://oauth2.googleapis.com/token', 'the DEFAULT token URL was used');
      assert.equal(seamCalled, false, '__fetch is ignored outside test mode');
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test('with GATEWAY_TEST_MODE, the test auth URL is honoured', async () => {
    const env = makeEnv({ GOOGLE_AUTH_URL: 'http://127.0.0.1:1/auth' });
    const { loc } = await startFlow(env, '?return=web');
    assert.ok(loc.startsWith('http://127.0.0.1:1/auth?'), loc);
  });
});

describe('test 12 — pages: headers, no script, escaping, URL encoding', () => {
  const HEADER_SET = [
    ['content-type', 'text/html; charset=utf-8'],
    ['cache-control', 'no-store'],
    ['content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"],
    ['x-frame-options', 'DENY'],
    ['referrer-policy', 'no-referrer'],
  ];

  function assertHeaderSet(res) {
    for (const [name, value] of HEADER_SET) {
      assert.equal(res.headers.get(name), value, `header ${name}`);
    }
  }

  test('every HTML page carries the header set and no script', async () => {
    const env = makeEnv();
    const pages = [
      await gw(req('/'), env),
      await gw(req('/start?dest=UPPER&return=web'), env), // 400 error page
      await gw(req('/start?return=carrier-pigeon'), env),
      await gw(req('/app/return?code=' + 'a'.repeat(30)), env),
    ];
    for (const p of pages) {
      assertHeaderSet(p);
      assert.doesNotMatch(await p.text(), /<script/i);
    }

    // picker (via session), no-access, wrong-account, result
    const session = await signToken({ v: 1, typ: 'session', ids: [{ email: GMAIL, sub: 'sub-gmail' }], iat: NOW_SEC, exp: NOW_SEC + SESSION_LIFETIME_S }, hmacBytes);
    const picker = await gw(req('/', { headers: { cookie: `${SESSION_COOKIE}=${session}` } }), env);
    assertHeaderSet(picker);
    assert.doesNotMatch(await picker.text(), /<script/i);

    const s = await startFlow(env, '?return=web');
    mock.idToken = gmailToken((await decodeFlow(env, s.flowValue)).nonce);
    const okCb = await runCallback(env, { flowValue: s.flowValue, state: s.state });
    assertHeaderSet(okCb);
    assert.doesNotMatch(await okCb.text(), /<script/i);

    const s2 = await startFlow(env, '?return=web');
    mock.idToken = makeIdToken({ email: STRANGER, email_verified: true, sub: 'sub-s', nonce: (await decodeFlow(env, s2.flowValue)).nonce });
    const noAccess = await runCallback(env, { flowValue: s2.flowValue, state: s2.state });
    assertHeaderSet(noAccess);
    assert.doesNotMatch(await noAccess.text(), /<script/i);
  });

  test('a hostile label is HTML-escaped', async () => {
    const env = makeEnv();
    await env.__store.set('desc:personal-pc', JSON.stringify(personalDesc({ label: `<b>&"'` })));
    const session = await signToken({ v: 1, typ: 'session', ids: [{ email: GMAIL, sub: 'sub-gmail' }], iat: NOW_SEC, exp: NOW_SEC + SESSION_LIFETIME_S }, hmacBytes);
    const picker = await gw(req('/', { headers: { cookie: `${SESSION_COOKIE}=${session}` } }), env);
    const body = await picker.text();
    assert.ok(body.includes(htmlEscape(`<b>&"'`)), 'escaped label present');
    assert.equal(htmlEscape(`<b>&"'`), '&lt;b&gt;&amp;&quot;&#39;');
  });

  test('a descriptor grant email with & and = cannot inject a second app_challenge parameter', async () => {
    const env = makeEnv();
    await env.__store.set('desc:work-mac', JSON.stringify(workDesc({ grants: [{ email: TRICKY, role: 'operator' }] })));

    // wrong-account page: gmail opens Work, must sign in as the tricky email
    const s = await startFlow(env, '?dest=work-mac&return=web');
    mock.idToken = gmailToken((await decodeFlow(env, s.flowValue)).nonce);
    const res = await runCallback(env, { flowValue: s.flowValue, state: s.state });
    assert.equal(res.status, 403);
    const body = await res.text();
    const href = body.match(/href="([^"]*hint=[^"]*)"/);
    assert.ok(href, 'Try again link present');
    assert.ok(href[1].includes('hint=a%26app_challenge%3Dx%40b.example'), href[1]);
    assert.doesNotMatch(href[1], /&app_challenge=/, 'no raw second app_challenge parameter');

    // the 302 /start redirect carries the same encoding
    const s2 = await startFlow(env, '?return=web');
    mock.idToken = makeIdToken({ email: TRICKY, email_verified: true, sub: 'sub-t', nonce: (await decodeFlow(env, s2.flowValue)).nonce });
    const redir = await runCallback(env, { flowValue: s2.flowValue, state: s2.state });
    assert.equal(redir.status, 302);
    const loc = redir.headers.get('location');
    assert.ok(loc.includes('hint=a%26app_challenge%3Dx%40b.example'), loc);
    assert.doesNotMatch(loc, /&app_challenge=/);
    assert.equal(new URL(loc).searchParams.get('hint'), TRICKY);
  });
});

describe('test 13 — missing secret', () => {
  test('/start 503 exact body; /healthz still 200', async () => {
    const env = makeEnv({ drop: ['GATEWAY_HMAC_KEY'] });
    const res = await gw(req('/start?return=web'), env);
    assert.equal(res.status, 503);
    assert.equal(await res.text(), '{"ok":false,"error":"gateway not configured"}');
    const health = await gw(req('/healthz'), env);
    assert.equal(health.status, 200);
    assert.equal(await health.text(), '{"ok":true}');
  });
});

describe('test 14 — assetlinks', () => {
  test('vars set: exact JSON; unset: 404', async () => {
    const env = makeEnv();
    const res = await gw(req('/.well-known/assetlinks.json'), env);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), [{
      relation: ['delegate_permission/common.handle_all_urls'],
      target: {
        namespace: 'android_app',
        package_name: 'com.example.assistant',
        sha256_cert_fingerprints: ['aa:11', 'bb:22'],
      },
    }]);

    const none = await gw(req('/.well-known/assetlinks.json'), makeEnv({ drop: ['APP_PACKAGE'] }));
    assert.equal(none.status, 404);
  });
});

describe('test 15 — the owner is index-only (DP-5c)', () => {
  const post = (env, id, token, body) => gw(req(`/api/instances/${id}/descriptor`, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }), env);

  test('(a) a descriptor carrying owner is refused invalid; KV and index byte-unchanged; (b) visibility unchanged', async () => {
    const env = makeEnv();
    const descBefore = env.__store.get('desc:work-mac');
    const indexBefore = env.GATEWAY_TEST_ENROL_INDEX;
    const res = await post(env, 'work-mac', WORK_TOKEN, { ...workDesc(), owner: EXAMPLETERM8 });
    assert.equal(res.status, 400);
    assert.equal(await res.text(), '{"ok":false,"error":"invalid descriptor"}');
    assert.equal(env.__store.get('desc:work-mac'), descBefore, 'desc:work-mac byte-equal');
    assert.equal(env.GATEWAY_TEST_ENROL_INDEX, indexBefore, 'instances byte-equal');

    // (b) on the SAME env: if the owner had been accepted and stored, the
    // attacker identity (exampleterm8) would now list Work. Real world: it does not.
    const exampleterm8 = await (await bearerDirectory(env, await dirTokenFor(env, [EXAMPLETERM8]))).json();
    assert.deepEqual(exampleterm8.destinations.map((d) => d.instance_id), ['personal-pc']);

    const gmail = await (await bearerDirectory(env, await dirTokenFor(env, [GMAIL]))).json();
    assert.deepEqual(gmail.destinations.map((d) => [d.instance_id, d.sign_in_email]), [
      ['personal-pc', GMAIL],
      ['work-mac', WORKOP],
    ]);
  });

  test('(c) positive control: the index owner is READ — exampleterm8 owning work-mac flips visibility', async () => {
    const env = makeEnv({ index: indexJson(baseIndexEntries({ work: { owner: EXAMPLETERM8 } })) });
    const exampleterm8 = await (await bearerDirectory(env, await dirTokenFor(env, [EXAMPLETERM8]))).json();
    const workRow = exampleterm8.destinations.find((d) => d.instance_id === 'work-mac');
    assert.ok(workRow, '[exampleterm8] now lists Work');
    assert.equal(workRow.role, 'operator');
    assert.equal(workRow.sign_in_email, WORKOP);

    const gmail = await (await bearerDirectory(env, await dirTokenFor(env, [GMAIL]))).json();
    assert.deepEqual(gmail.destinations.map((d) => d.instance_id), ['personal-pc'], '[gmail] lists Personal only');
  });

  test('(d) missing or invalid owner values give no owner link, never a throw', async () => {
    for (const owner of [undefined, 'USER8@EXAMPLE.COM', 'nope']) {
      const entries = baseIndexEntries();
      const work = entries.find((e) => e.instance_id === 'work-mac');
      if (owner === undefined) delete work.owner;
      else work.owner = owner;
      const env = makeEnv({ index: indexJson(entries) });
      const gmail = await (await bearerDirectory(env, await dirTokenFor(env, [GMAIL]))).json();
      assert.deepEqual(gmail.destinations.map((d) => d.instance_id), ['personal-pc'], `owner=${String(owner)}`);
    }
    assert.equal(enrolledOwnerOf(indexJson(baseIndexEntries()), 'unknown-x'), null, 'unknown id');
    assert.equal(enrolledOwnerOf('{not json', 'work-mac'), null, 'corrupt JSON');
    assert.equal(enrolledOwnerOf(indexJson(baseIndexEntries()), 'work-mac'), GMAIL, 'valid owner reads back');
    assert.equal(enrolledOwnerOf(indexJson(baseIndexEntries({ work: { owner: 'nope' } })), 'work-mac'), null);
    assert.equal(enrolledOwnerOf(indexJson(baseIndexEntries({ work: { owner: 'USER8@EXAMPLE.COM' } })), 'work-mac'), null, 'uppercase fails the email rule');
  });
});

describe('test 16 — unenrolled instance (contract 3 unenrol)', () => {
  test('the old token is refused, directories drop work-mac, and desc:work-mac is NEVER read', async () => {
    const env = makeEnv();
    // unenrol wrote the index without work-mac FIRST; the stale desc stays in KV
    env.GATEWAY_TEST_ENROL_INDEX = indexJson([baseIndexEntries()[0]]);
    assert.ok(env.__store.get('desc:work-mac'), 'stale desc:work-mac still stored');

    const res = await gw(req('/api/instances/work-mac/descriptor', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + WORK_TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify(workDesc()),
    }), env);
    assert.equal(res.status, 401);
    assert.equal(await res.text(), '{"ok":false,"error":"unauthorized"}');

    const gmail = await (await bearerDirectory(env, await dirTokenFor(env, [GMAIL]))).json();
    assert.deepEqual(gmail.destinations.map((d) => d.instance_id), ['personal-pc']);
    const workop = await (await bearerDirectory(env, await dirTokenFor(env, [WORKOP]))).json();
    assert.deepEqual(workop.destinations.map((d) => d.instance_id), [], 'workop no longer sees work-mac');

    assert.equal(env.__reads.includes('desc:work-mac'), false, 'the assembly never reads a desc key of an unenrolled id');
  });
});
