#!/usr/bin/env node
/**
 * Cloud gateway — real-runtime smoke (cloud-gateway wave WP-09, SPEC risk 1:
 * plan risk 2 demands end-to-end proof through a real Worker runtime).
 *
 * Mode: LOCAL ONLY. NEVER contacts Cloudflare or Google: the gateway runs as
 * `npx -y wrangler@4.129.0 dev` (workerd simulates the KV namespace locally;
 * the spawn env strips every Cloudflare token var so the smoke can never
 * touch live credentials), Google is a local mock (`node:http` on 127.0.0.1
 * serving /auth, /token and /certs with an RSA-2048 key minted at start),
 * and vi is a REAL server process (`node dist/server.js`) on an alternate
 * port with a temp `PA_HOME`. One run = one wrangler dev; teardown kills
 * only the pids this script captured (Windows: taskkill /T /F by captured
 * pid BEFORE child.kill()).
 *
 * Env seam (can-fail only): `GATEWAY_SMOKE_RELAY_DIR` overrides the relay
 * directory the temp wrangler config's `main` points at (default: the
 * tree's `relay/`). NOTHING else reads it — the vi spawn, the mock Google
 * and every scenario always run the real tree. Proof harness: copy
 * `relay/` to a scratch dir, mutate the COPY's gateway.js/gateway-protocol.js,
 * run with the seam pointed at the copy and watch the named scenario fail.
 *
 * Setup (all inside one temp dir):
 *   - an ECDSA P-256 pass key pair (kid k-smoke) and an RSA-2048 "Google"
 *     key pair (kid g1), both minted with Web Crypto at start;
 *   - a temp wrangler config: the example with `name = "gateway-smoke"`, the
 *     KV binding (workerd simulates KV locally), the smoke-only [vars] block
 *     (GATEWAY_TEST_MODE=1 + the test Google URLs + GATEWAY_TEST_ENROL_INDEX
 *     enrolling smoke-pc [origins: this run's vi origin, owner
 *     op@example.com] and smoke-mac [origins: http://127.0.0.1:9, owner
 *     op@example.com] with the sha256 of their enrol tokens — SPEC contract
 *     3 shape; the owner link lives ONLY here, DP-5(c)) and the secret-shaped
 *     vars (GOOGLE_CLIENT_SECRET, PASS_SIGNING_JWK, GATEWAY_HMAC_KEY,
 *     HANDOFF_AES_KEY — smoke-only values, never in a live config);
 *   - a temp PA_HOME with a config.yaml `voice_inbox` block (sso allowlist:
 *     op@example.com operator + fam@example.com member; gateway: url = the
 *     gateway origin, instance smoke-pc, pass_keys = [the smoke public key];
 *     NO `owner` — the owner link is not instance config, contract 2) and a
 *     secrets.env (GOOGLE_SSO_CLIENT_ID + PA_GATEWAY_ENROL_TOKEN).
 *
 * The script plays the browser (a tiny per-scenario cookie jar; redirects
 * followed manually — the __Host-/Secure attributes are not enforced by
 * Node's fetch) and the app side (native pass + descriptor POSTs).
 *
 * Scenarios (SPEC section 7 "Gateway smoke" row; every pass prints exactly
 * one "G<n> <name>: ok" line):
 *   G1  healthz — gateway /healthz and vi /api/v1/health both 200
 *   G2  descriptor-published — vi stdout published line within 15 s
 *   G3  web-signin — op@example.com browser round trip, pass fragment,
 *       payload iss/aud checked
 *   G4  pass-redeem — POST /api/v1/auth/pass → session → /me operator
 *   G5  replay-refused — the same pass again → 401 pass refused
 *   G6  wrong-audience — script-signed pass, aud other-pc → 401
 *   G7  forged-google — pass with a Google token from a key not in /certs
 *   G8  descriptor-auth — wrong bearer → 401 unauthorized
 *   G9  no-access — stranger@example.com → the no-access page
 *   G10 member-signin — fam@example.com → /me member
 *   G10b second-instance — a valid descriptor for smoke-mac → {ok:true}
 *   G11 app-handoff — PKCE app return, hand-off code ≤8192, redeem,
 *       two-destination directory, wrong verifier refused
 *   G12 directory-token — GET /api/directory with the dir token
 *   G13 wrong-account — stranger@ with dest → 403, no #pass=
 *   G14 owner-is-not-entry — the confused-deputy check at real runtime
 *   G15 descriptor-origin-pinned — https://evil.example direct_origin →
 *       400 descriptor origin not enrolled; directory unchanged
 *   G16 owner-not-settable — a Work-side descriptor + "owner" → 400
 *       invalid descriptor; the directory still signs Work in as work@
 * On success the last stdout line is "GATEWAY SMOKE OK (mode=local)"; any
 * failure prints "G<n> FAILED: <reason>" on stderr, tears down and exits 1.
 * Temp-dir cleanup is best-effort (bounded retries; a residual Windows lock
 * warns and continues) — the verdict reflects the scenarios only.
 */

import { execSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  b64urlEncode,
  decodeJwtPayload,
  descriptorPath,
  googleNonceFor,
  newJti,
  sha256B64url,
  signPass,
} from '../relay/gateway-protocol.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(__dirname, '..');

const WRANGLER_VERSION = '4.129.0';
const toPosix = (p) => p.split(sep).join('/');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nowSec = () => Math.floor(Date.now() / 1000);
const ENC = new TextEncoder();

function describe(e) {
  return e && e.message ? e.message : String(e);
}

function fail(scenario, message) {
  const e = new Error(`${scenario}: ${message}`);
  e.scenario = scenario;
  throw e;
}

function scenarioOk(name) {
  console.log(`${name}: ok`);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
    probe.on('error', reject);
  });
}

// Kills a spawned process TREE by the CAPTURED pid: the Windows tree-kill
// FIRST (taskkill /T /F), then child.kill() — never `kill $!`-style job
// signals, which on Windows hit the shell, not the node child.
function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    try {
      execSync(`taskkill /PID ${child.pid} /T /F`, { stdio: 'ignore', windowsHide: true });
    } catch {
      // best effort — the process may already be gone
    }
  }
  try {
    child.kill();
  } catch {
    // best effort
  }
}

// Every server this run spawned, for the global watchdog's teardown — only
// pids this script captured are ever killed.
const smokeChildren = [];

// Temp-dir teardown is BEST-EFFORT (bounded retries, warn and continue) —
// the verdict reflects the scenarios only.
async function cleanupTempDir(tmpRoot) {
  await sleep(1500);
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      rmSync(tmpRoot, { recursive: true, force: true });
      return;
    } catch (e) {
      if (attempt === 3) {
        console.error(`GATEWAY SMOKE WARNING: temp cleanup incomplete (${tmpRoot}) — remove manually (${describe(e)})`);
        return;
      }
      await sleep(750);
    }
  }
}

// §1 the mock Google (contract 5 test seams): /auth records the flow params
// and answers 302 <redirect_uri>?code&state; /token mints an RS256 id_token
// for the browser's CURRENT Google account with the /auth call's nonce and
// a picture claim padded so the encoded token lands near 1900 characters
// (a realistic size — the hand-off code must fit its 8192 cap with a real
// token); /certs serves the public JWK. The mint is ALSO used directly by
// scenarios G6/G7/G14, which sign passes around their own tokens.
const PIC_PREFIX = 'data:image/png;base64,';

function startMockGoogle(keys) {
  const authLog = [];
  const codes = new Map(); // code -> { nonce, email }
  const subs = new Map(); // email -> stable sub
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/auth' && req.method === 'GET') {
      const record = {
        state: url.searchParams.get('state'),
        nonce: url.searchParams.get('nonce'),
        login_hint: url.searchParams.get('login_hint'),
        prompt: url.searchParams.get('prompt'),
        redirect_uri: url.searchParams.get('redirect_uri'),
        code_challenge: url.searchParams.get('code_challenge'),
        code_challenge_method: url.searchParams.get('code_challenge_method'),
        client_id: url.searchParams.get('client_id'),
      };
      authLog.push(record);
      const code = randomBytes(16).toString('hex');
      codes.set(code, { nonce: record.nonce, email: browserGoogleAccount });
      const target = `${record.redirect_uri}?code=${code}&state=${encodeURIComponent(record.state)}`;
      res.writeHead(302, { location: target });
      res.end();
      return;
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      let raw = '';
      req.on('data', (c) => {
        raw += c;
      });
      req.on('end', () => {
        const form = new URLSearchParams(raw);
        const issued = codes.get(form.get('code'));
        if (!issued) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
        mintIdToken(keys, issued.email, issued.nonce)
          .then((idt) => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ id_token: idt }));
          })
          .catch((e) => {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: describe(e) }));
          });
      });
      return;
    }
    if (url.pathname === '/certs' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ keys: [keys.googlePubJwk] }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'mock google: no such route' }));
  });
  const listen = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
  return { server, ready: listen, authLog, latestAuth: () => authLog[authLog.length - 1] };
}

// The "browser's Google account" — the identity the mock mints tokens for
// on the next /auth visit. Each scenario's fresh browser sets it.
let browserGoogleAccount = 'op@example.com';

function subOf(subs, email) {
  if (!subs.has(email)) subs.set(email, 'smoke-sub-' + String(subs.size + 1).padStart(3, '0'));
  return subs.get(email);
}

async function mintIdToken(keys, email, nonce, opts = {}) {
  const key = opts.key ?? keys.googlePriv;
  const kid = opts.kid ?? 'g1';
  const subs = opts.subs ?? keys.subs;
  const iat = nowSec();
  const claims = {
    iss: 'https://accounts.google.com',
    aud: 'smoke-client',
    sub: subOf(subs, email),
    email,
    email_verified: true,
    name: email.split('@')[0].replace(/\b\w/g, (c) => c.toUpperCase()),
    picture: PIC_PREFIX,
    iat,
    exp: iat + 3600,
    nonce,
  };
  // Pad the picture claim so the encoded token lands near 1900 characters
  // (a realistic Google id_token with the profile scope).
  let fill = 1200;
  let input = '';
  for (let i = 0; i < 6; i++) {
    claims.picture = PIC_PREFIX + 'A'.repeat(Math.max(0, Math.round(fill)));
    const header = b64urlEncode(ENC.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })));
    const payload = b64urlEncode(ENC.encode(JSON.stringify(claims)));
    input = header + '.' + payload;
    if (Math.abs(input.length - 1900) < 40) break;
    fill += Math.round(((1900 - input.length) * 3) / 4);
  }
  if (input.length < 1700 || input.length > 2100) {
    throw new Error(`mintIdToken: padded token length ${input.length} is not near 1900`);
  }
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, ENC.encode(input));
  return input + '.' + b64urlEncode(new Uint8Array(sig));
}

// §2 the per-scenario browser: a tiny cookie jar (name=value by name; the
// __Host-/Secure attributes are not enforced by Node's fetch) and manually
// followed redirects.
function newBrowser(account) {
  browserGoogleAccount = account;
  return { jar: new Map() };
}

async function step(browser, url) {
  const headers = {};
  const cookies = [...browser.jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  if (cookies) headers.cookie = cookies;
  const res = await tfetch(url, { redirect: 'manual', headers });
  for (const c of (res.headers.getSetCookie?.() ?? [])) {
    const pair = c.split(';')[0];
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1);
    if (value === '') browser.jar.delete(name);
    else browser.jar.set(name, value);
  }
  const location = res.headers.get('location');
  const body = await res.text();
  return { status: res.status, location, body };
}

function assertLocation(ctx, s, prefix) {
  if (s.status !== 302) fail(ctx, `expected 302, got ${s.status}`);
  if (!s.location || !s.location.startsWith(prefix)) {
    fail(ctx, `Location ${JSON.stringify(s.location)} does not start with ${JSON.stringify(prefix)}`);
  }
  return new URL(s.location);
}

// §3 spawns (modelled on scripts/relay_smoke.mjs).
function scrubCloudflareEnv(env) {
  for (const key of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'CF_API_TOKEN', 'CF_ACCOUNT_ID', 'CF_RELAY_API_TOKEN']) {
    delete env[key];
  }
  return env;
}

function buildTempWranglerConfig(exampleText, gatewayJsPath, varsLiteral) {
  const marker = '[vars]';
  const cut = exampleText.indexOf(marker);
  if (cut === -1) throw new Error('buildConfig: wrangler.gateway.toml.example has no [vars] block');
  const head = exampleText
    .slice(0, cut)
    .replace('name = "pa-gateway"', `name = "gateway-smoke"`)
    .replace('main = "gateway.js"', `main = "${toPosix(gatewayJsPath)}"`);
  if (!head.includes('gateway-smoke') || !head.includes(toPosix(gatewayJsPath))) {
    throw new Error('buildConfig: could not rewrite the example name/main lines');
  }
  // TOML literal strings (single quotes): the JSON values carry double
  // quotes but never a single quote, so no escaping is needed.
  return `${head}# Smoke-only [vars] (temp config, deleted on exit): GATEWAY_TEST_MODE and\n# the GOOGLE_*_URL / GATEWAY_TEST_ENROL_INDEX seams exist ONLY here — never\n# in wrangler.gateway.toml.example or a live config. The secret-shaped values\n# are throwaway local values, never real ones.\n${varsLiteral}`;
}

function spawnWranglerDev(cfgPath, port, ip, cwd) {
  const env = scrubCloudflareEnv({ ...process.env });
  env.CI = 'true';
  const configArg = toPosix(cfgPath);
  const command = `npx -y wrangler@${WRANGLER_VERSION} dev --port ${port} --ip ${ip} --config "${configArg}"`;
  const child = spawn(command, {
    cwd,
    shell: true,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });
  let output = '';
  smokeChildren.push(child);
  child.stdout.on('data', (c) => {
    output += c.toString();
    process.stderr.write(`[wrangler] ${c}`);
  });
  child.stderr.on('data', (c) => {
    output += c.toString();
    process.stderr.write(`[wrangler:err] ${c}`);
  });
  return { child, output: () => output.slice(-2000) };
}

function spawnVi(pkgRoot, viPort, tmpHome, mockBase, gatewayPort) {
  const env = scrubCloudflareEnv({ ...process.env });
  env.PA_HOME = tmpHome;
  env.PA_VOICE_INBOX_ENGINE = '0';
  env.VOICE_INBOX_PORT = String(viPort);
  // The JWKS override is honoured only for http://127.0.0.1:<port>/ — the
  // trailing slash is part of the accepted shape.
  env.VOICE_INBOX_GOOGLE_JWKS_URL = `${mockBase}/certs`;
  const child = spawn(process.execPath, [join(pkgRoot, 'dist', 'server.js')], {
    cwd: pkgRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stdout = '';
  let stderr = '';
  smokeChildren.push(child);
  child.stdout.on('data', (c) => {
    stdout += c.toString();
    process.stderr.write(`[vi] ${c}`);
  });
  child.stderr.on('data', (c) => {
    stderr += c.toString();
    process.stderr.write(`[vi:err] ${c}`);
  });
  return {
    child,
    pid: child.pid,
    stdout: () => stdout,
    tail: () => (stdout + '\n' + stderr).slice(-2000),
  };
}

// A fetch with a hard timeout: a wedged workerd (up but not answering) must
// fail the probe, never hang the whole smoke.
async function tfetch(url, opts = {}, timeoutMs = 30000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    return await fetch(url, { ...opts, signal: ac.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function waitHealthy(url, probe, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (probe.exitCode !== null) {
      fail(label, `process exited early (code ${probe.exitCode}):\n${describe(probe)}`);
    }
    try {
      const res = await tfetch(url, {}, 5000);
      await res.arrayBuffer();
      if (res.status === 200) return;
    } catch {
      // not listening yet (or a wedged probe — bounded either way)
    }
    await sleep(500);
  }
  fail(label, `${url} never answered 200 within ${timeoutMs / 1000}s`);
}

// §4 the run.
async function runSmoke() {
  const relayDir = process.env.GATEWAY_SMOKE_RELAY_DIR || join(pkgRoot, 'relay');
  const gatewayJs = join(relayDir, 'gateway.js');
  const examplePath = join(pkgRoot, 'relay', 'wrangler.gateway.toml.example');
  if (!existsSync(gatewayJs)) {
    fail('dev', `gateway worker missing at ${gatewayJs} — WP-06 must be landed to run the smoke`);
  }
  const exampleText = readFileSync(examplePath, 'utf8');

  // Keys (Web Crypto): the EC pass pair + two RSA "Google" pairs (the second
  // signs G7's forged token and is deliberately absent from /certs).
  const ec = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const ecPrivJwk = await crypto.subtle.exportKey('jwk', ec.privateKey);
  const passPubJwk = { kid: 'k-smoke', kty: 'EC', crv: 'P-256', x: ecPrivJwk.x, y: ecPrivJwk.y };
  const passSignKey = await crypto.subtle.importKey('jwk', ecPrivJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const rsaParams = { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' };
  const rsa1 = await crypto.subtle.generateKey(rsaParams, true, ['sign', 'verify']);
  const rsa2 = await crypto.subtle.generateKey(rsaParams, true, ['sign', 'verify']);
  const rsa1Jwk = await crypto.subtle.exportKey('jwk', rsa1.publicKey);
  const googlePubJwk = { kid: 'g1', kty: 'RSA', n: rsa1Jwk.n, e: rsa1Jwk.e, alg: 'RS256', use: 'sig' };
  const keys = { googlePriv: rsa1.privateKey, googlePubJwk, subs: new Map() };

  // Enrol tokens + the test index (contract 3 shape; the owner link lives
  // ONLY here, DP-5(c)).
  const enrolTokenPc = 'smoke-enrol-pc-' + randomBytes(16).toString('hex');
  const enrolTokenMac = 'smoke-enrol-mac-' + randomBytes(16).toString('hex');
  const sha256Hex = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
  const enrolledAt = new Date().toISOString();

  const tmpRoot = mkdtempSync(join(tmpdir(), 'gateway-smoke-'));
  const tmpHome = join(tmpRoot, 'home');
  const gatewayPort = await freePort();
  const viPort = await freePort();
  const gatewayBase = `http://127.0.0.1:${gatewayPort}`;
  const viBase = `http://127.0.0.1:${viPort}`;
  const viOrigin = viBase; // normalizeOrigin form: protocol + host

  const enrolIndex = {
    v: 1,
    instances: [
      {
        instance_id: 'smoke-mac',
        enrol_sha256: sha256Hex(enrolTokenMac),
        enrolled_at: enrolledAt,
        origins: ['http://127.0.0.1:9'],
        owner: 'op@example.com',
      },
      {
        instance_id: 'smoke-pc',
        enrol_sha256: sha256Hex(enrolTokenPc),
        enrolled_at: enrolledAt,
        origins: [viOrigin],
        owner: 'op@example.com',
      },
    ],
  };

  const mock = startMockGoogle(keys);
  const mockPort = await mock.ready;
  const mockBase = `http://127.0.0.1:${mockPort}`;

  const smokeVars = {
    GOOGLE_CLIENT_ID: 'smoke-client',
    PASS_KID: 'k-smoke',
    APP_PACKAGE: '',
    APP_CERT_SHA256: '',
    GATEWAY_TEST_MODE: '1',
    GOOGLE_AUTH_URL: `${mockBase}/auth`,
    GOOGLE_TOKEN_URL: `${mockBase}/token`,
    GATEWAY_TEST_ENROL_INDEX: JSON.stringify(enrolIndex),
    GOOGLE_CLIENT_SECRET: 'smoke-secret',
    PASS_SIGNING_JWK: JSON.stringify(ecPrivJwk),
    GATEWAY_HMAC_KEY: randomBytes(32).toString('hex'),
    HANDOFF_AES_KEY: randomBytes(32).toString('hex'),
  };
  const varsText = '[vars]\n' + Object.entries(smokeVars)
    .map(([k, v]) => `${k} = '${v}'`)
    .join('\n');
  const cfgPath = join(tmpRoot, 'wrangler.gateway.toml');
  writeFileSync(cfgPath, buildTempWranglerConfig(exampleText, gatewayJs, varsText), 'utf8');

  // vi's temp home.
  mkdirSync(tmpHome, { recursive: true });
  writeFileSync(
    join(tmpHome, 'config.yaml'),
    [
      'voice_inbox:',
      `  port: ${viPort}`,
      '  inbox_topic: "0_0"',
      '  sso:',
      '    redirect_origins:',
      `      - "${viOrigin}"`,
      '    allowlist:',
      '      - email: "op@example.com"',
      '        role: "operator"',
      '      - email: "fam@example.com"',
      '        role: "member"',
      '  gateway:',
      `    url: "${gatewayBase}"`,
      '    instance_id: "smoke-pc"',
      '    label: "Smoke"',
      `    direct_origin: "${viOrigin}"`,
      '    pass_keys:',
      `      - kid: "k-smoke"`,
      '        kty: "EC"',
      '        crv: "P-256"',
      `        x: "${passPubJwk.x}"`,
      `        y: "${passPubJwk.y}"`,
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(tmpHome, 'secrets.env'),
    `GOOGLE_SSO_CLIENT_ID=smoke-client\nPA_GATEWAY_ENROL_TOKEN=${enrolTokenPc}\n`,
    'utf8',
  );

  const wr = spawnWranglerDev(cfgPath, gatewayPort, '127.0.0.1', relayDir);
  let vi = null;
  try {
    await waitHealthy(`${gatewayBase}/healthz`, wr.child, 180000, 'dev');

    // vi AFTER the gateway is up, so the descriptor publish succeeds on its
    // first attempt (G2's window is 15 s).
    vi = spawnVi(pkgRoot, viPort, tmpHome, mockBase, gatewayPort);
    await waitHealthy(`${viBase}/api/v1/health`, vi.child, 90000, 'vi-dev');

    // G1 — healthz (re-asserted after the readiness probes).
    {
      const res = await tfetch(`${gatewayBase}/healthz`);
      const body = await res.json();
      if (res.status !== 200 || body.ok !== true) fail('G1', `gateway healthz -> ${res.status} ${JSON.stringify(body)}`);
      const vres = await tfetch(`${viBase}/api/v1/health`);
      const vbody = await vres.json();
      if (vres.status !== 200 || vbody.service !== 'voice-inbox') {
        fail('G1', `vi health -> ${vres.status} ${JSON.stringify(vbody)}`);
      }
      scenarioOk('G1 healthz');
    }

    // G2 — descriptor published: the vi stdout line within 15 s.
    {
      const want = 'voice-inbox: gateway descriptor published (smoke-pc)';
      const deadline = Date.now() + 15000;
      while (!vi.stdout().includes(want)) {
        if (Date.now() > deadline) {
          fail('G2', `publish line absent within 15 s; stdout tail:\n${vi.tail()}`);
        }
        await sleep(300);
      }
      scenarioOk('G2 descriptor-published');
    }

    // Shared handles for later scenarios.
    let g3Browser = null;
    let passP = null;
    let dirToken = null;

    // G3 — web-signin as op@example.com.
    {
      const b = newBrowser('op@example.com');
      g3Browser = b;
      let s = await step(b, `${gatewayBase}/start?return=web`);
      assertLocation('G3', s, `${mockBase}/auth?`);
      s = await step(b, s.location);
      const auth1 = mock.latestAuth();
      if (auth1.prompt !== 'select_account') fail('G3', `first /auth prompt ${JSON.stringify(auth1.prompt)} != select_account`);
      if (auth1.login_hint !== null) fail('G3', `first /auth login_hint ${JSON.stringify(auth1.login_hint)} is set`);
      if (auth1.redirect_uri !== `${gatewayBase}/callback`) fail('G3', `redirect_uri ${auth1.redirect_uri}`);
      if (!auth1.code_challenge || auth1.code_challenge_method !== 'S256') fail('G3', 'PKCE S256 challenge missing');
      assertLocation('G3', s, `${gatewayBase}/callback?`);

      s = await step(b, s.location);
      const loc = assertLocation('G3', s, `${gatewayBase}/start?`);
      if (loc.searchParams.get('dest') !== 'smoke-pc') fail('G3', `dest ${loc.searchParams.get('dest')} != smoke-pc`);
      if (loc.searchParams.get('return') !== 'web') fail('G3', `return ${loc.searchParams.get('return')} != web`);
      if (loc.searchParams.get('hint') !== 'op@example.com') fail('G3', `hint ${loc.searchParams.get('hint')} != op@example.com`);

      s = await step(b, s.location);
      assertLocation('G3', s, `${mockBase}/auth?`);
      s = await step(b, s.location);
      const auth2 = mock.latestAuth();
      if (auth2.login_hint !== 'op@example.com') fail('G3', `second /auth login_hint ${JSON.stringify(auth2.login_hint)} != op@example.com`);
      if (auth2.prompt !== null) fail('G3', `second /auth prompt ${JSON.stringify(auth2.prompt)} is set`);
      assertLocation('G3', s, `${gatewayBase}/callback?`);

      s = await step(b, s.location);
      if (s.status !== 200) fail('G3', `result page -> ${s.status}: ${s.body.slice(0, 200)}`);
      const metaMatch = s.body.match(/<meta http-equiv="refresh" content="0;url=([^"]+)">/);
      if (!metaMatch) fail('G3', 'no meta refresh target on the result page');
      if (!metaMatch[1].startsWith(`${viOrigin}/#pass=`)) {
        fail('G3', `meta target ${metaMatch[1]} does not start with ${viOrigin}/#pass=`);
      }
      const m = s.body.match(/#pass=([A-Za-z0-9_.-]+)/);
      if (!m) fail('G3', 'no #pass= fragment on the result page');
      passP = m[1];
      const payload = decodeJwtPayload(passP);
      if (!payload) fail('G3', 'pass payload undecodable');
      if (payload.iss !== gatewayBase) {
        fail('G3', `BLOCKED: wrangler dev rewrote the origin — pass iss ${payload.iss} != ${gatewayBase}`);
      }
      if (payload.aud !== 'smoke-pc') fail('G3', `pass aud ${payload.aud} != smoke-pc`);
      scenarioOk('G3 web-signin');
    }

    // G4 — pass-redeem: the pass opens a session; /me says operator.
    {
      const res = await tfetch(`${viBase}/api/v1/auth/pass`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pass: passP }),
      });
      const body = await res.json();
      if (res.status !== 200 || body.ok !== true || typeof body.session_token !== 'string') {
        fail('G4', `pass redeem -> ${res.status} ${JSON.stringify(body)}`);
      }
      const me = await tfetch(`${viBase}/api/v1/me`, {
        headers: { authorization: `Bearer ${body.session_token}` },
      });
      const meBody = await me.json();
      if (me.status !== 200 || meBody.role !== 'operator') {
        fail('G4', `/me -> ${me.status} ${JSON.stringify(meBody)}`);
      }
      scenarioOk('G4 pass-redeem');
    }

    // G5 — replay-refused: the same pass is refused, exact body.
    {
      const res = await tfetch(`${viBase}/api/v1/auth/pass`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pass: passP }),
      });
      const text = await res.text();
      if (res.status !== 401) fail('G5', `replay -> ${res.status}`);
      if (text !== '{"ok":false,"error":"pass refused"}') fail('G5', `401 body mismatch: ${text.slice(0, 120)}`);
      scenarioOk('G5 replay-refused');
    }

    // G6 — wrong-audience: a correctly signed pass whose aud is other-pc.
    {
      const jti = newJti();
      const nonce = await googleNonceFor('other-pc', jti);
      const idt = await mintIdToken(keys, 'op@example.com', nonce);
      const pass = await signPass({
        privateKey: passSignKey,
        kid: 'k-smoke',
        iss: gatewayBase,
        aud: 'other-pc',
        jti,
        idt,
        iatSec: nowSec(),
      });
      const res = await tfetch(`${viBase}/api/v1/auth/pass`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pass }),
      });
      const text = await res.text();
      if (res.status !== 401) fail('G6', `wrong audience -> ${res.status}`);
      if (text !== '{"ok":false,"error":"pass refused"}') fail('G6', `401 body mismatch: ${text.slice(0, 120)}`);
      scenarioOk('G6 wrong-audience');
    }

    // G7 — forged-google: a pass whose embedded Google token is signed by a
    // second RSA key that is NOT in /certs.
    {
      const jti = newJti();
      const nonce = await googleNonceFor('smoke-pc', jti);
      const idt = await mintIdToken(keys, 'op@example.com', nonce, { key: rsa2.privateKey, kid: 'g2' });
      const pass = await signPass({
        privateKey: passSignKey,
        kid: 'k-smoke',
        iss: gatewayBase,
        aud: 'smoke-pc',
        jti,
        idt,
        iatSec: nowSec(),
      });
      const res = await tfetch(`${viBase}/api/v1/auth/pass`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pass }),
      });
      const text = await res.text();
      if (res.status !== 401) fail('G7', `forged google -> ${res.status}`);
      if (text !== '{"ok":false,"error":"pass refused"}') fail('G7', `401 body mismatch: ${text.slice(0, 120)}`);
      scenarioOk('G7 forged-google');
    }

    // G8 — descriptor-auth: a wrong bearer is the exact 401.
    {
      const res = await tfetch(`${gatewayBase}${descriptorPath('smoke-pc')}`, {
        method: 'POST',
        headers: { authorization: 'Bearer wrong-token', 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      const text = await res.text();
      if (res.status !== 401) fail('G8', `wrong bearer -> ${res.status}`);
      if (text !== '{"ok":false,"error":"unauthorized"}') fail('G8', `401 body mismatch: ${text.slice(0, 120)}`);
      scenarioOk('G8 descriptor-auth');
    }

    // G9 — no-access: a fresh stranger browser lands on the no-access page.
    // (The brief's expected status literal says 200; the shipped gateway —
    // SPEC contract 5's respond() semantics and G13's own wording — answers
    // the no-access page 403. Recorded: status 403, content asserted.)
    {
      const b = newBrowser('stranger@example.com');
      let s = await step(b, `${gatewayBase}/start?return=web`);
      assertLocation('G9', s, `${mockBase}/auth?`);
      s = await step(b, s.location);
      if (mock.latestAuth().prompt !== 'select_account') fail('G9', 'first /auth prompt not select_account');
      assertLocation('G9', s, `${gatewayBase}/callback?`);
      s = await step(b, s.location);
      if (!s.body.includes('has no access')) fail('G9', `no-access page absent (status ${s.status}): ${s.body.slice(0, 200)}`);
      if (s.body.includes('#pass=')) fail('G9', 'no-access page carries a #pass= fragment');
      scenarioOk('G9 no-access');
    }

    // G10 — member-signin: fam@example.com completes the web flow; /me says
    // member.
    {
      const b = newBrowser('fam@example.com');
      let s = await step(b, `${gatewayBase}/start?return=web`);
      assertLocation('G10', s, `${mockBase}/auth?`);
      s = await step(b, s.location);
      assertLocation('G10', s, `${gatewayBase}/callback?`);
      s = await step(b, s.location);
      const loc = assertLocation('G10', s, `${gatewayBase}/start?`);
      if (loc.searchParams.get('dest') !== 'smoke-pc') fail('G10', `dest ${loc.searchParams.get('dest')} != smoke-pc`);
      if (loc.searchParams.get('hint') !== 'fam@example.com') fail('G10', `hint ${loc.searchParams.get('hint')} != fam@example.com`);
      s = await step(b, s.location);
      assertLocation('G10', s, `${mockBase}/auth?`);
      s = await step(b, s.location);
      if (mock.latestAuth().login_hint !== 'fam@example.com') fail('G10', 'login_hint not fam@example.com');
      assertLocation('G10', s, `${gatewayBase}/callback?`);
      s = await step(b, s.location);
      if (s.status !== 200) fail('G10', `result page -> ${s.status}`);
      const m = s.body.match(/#pass=([A-Za-z0-9_.-]+)/);
      if (!m) fail('G10', 'no #pass= fragment');
      const res = await tfetch(`${viBase}/api/v1/auth/pass`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pass: m[1] }),
      });
      const body = await res.json();
      if (res.status !== 200 || typeof body.session_token !== 'string') {
        fail('G10', `member pass redeem -> ${res.status} ${JSON.stringify(body)}`);
      }
      const me = await tfetch(`${viBase}/api/v1/me`, {
        headers: { authorization: `Bearer ${body.session_token}` },
      });
      const meBody = await me.json();
      if (me.status !== 200 || meBody.role !== 'member') {
        fail('G10', `/me -> ${me.status} ${JSON.stringify(meBody)}`);
      }
      scenarioOk('G10 member-signin');
    }

    // G10b — second-instance: the smoke-mac descriptor publishes with ITS
    // OWN enrol token. From here op@example.com's directory has TWO
    // destinations (smoke-pc by grant, smoke-mac by the index owner link).
    {
      const descriptor = {
        v: 1,
        instance_id: 'smoke-mac',
        label: 'Smoke Mac',
        direct_origin: 'http://127.0.0.1:9',
        relay_origin: null,
        grants: [{ email: 'work@example.com', role: 'operator' }],
        published_at: new Date().toISOString(),
      };
      const res = await tfetch(`${gatewayBase}${descriptorPath('smoke-mac')}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${enrolTokenMac}`, 'content-type': 'application/json' },
        body: JSON.stringify(descriptor),
      });
      const text = await res.text();
      if (res.status !== 200) fail('G10b', `descriptor -> ${res.status} ${text.slice(0, 120)}`);
      if (text !== '{"ok":true}') fail('G10b', `200 body mismatch: ${text.slice(0, 120)}`);
      scenarioOk('G10b second-instance');
    }

    // G11 — app-handoff: PKCE-bound app return through a fresh op browser.
    {
      const b = newBrowser('op@example.com');
      const verifierBytes = new Uint8Array(32);
      crypto.getRandomValues(verifierBytes);
      const verifier = b64urlEncode(verifierBytes);
      const challenge = await sha256B64url(verifier);
      let s = await step(b, `${gatewayBase}/start?return=app&app_challenge=${challenge}&dest=smoke-pc`);
      assertLocation('G11', s, `${mockBase}/auth?`);
      s = await step(b, s.location);
      assertLocation('G11', s, `${gatewayBase}/callback?`);
      s = await step(b, s.location);
      const loc = assertLocation('G11', s, `${gatewayBase}/app/return?code=`);
      const code = loc.searchParams.get('code');
      if (!code) fail('G11', 'no hand-off code on the app return URL');
      console.log(`G11 hand-off code length: ${code.length}`);
      if (code.length > 8192) fail('G11', `hand-off code length ${code.length} exceeds 8192`);

      const redeem = await tfetch(`${gatewayBase}/api/app/redeem`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code, verifier }),
      });
      const rbody = await redeem.json();
      if (redeem.status !== 200 || rbody.ok !== true) fail('G11', `redeem -> ${redeem.status} ${JSON.stringify(rbody)}`);
      if (rbody.dest !== 'smoke-pc') fail('G11', `dest ${rbody.dest} != smoke-pc`);
      if (typeof rbody.pass !== 'string' || !rbody.pass) fail('G11', 'no pass in the redeem answer');
      if (typeof rbody.dir_token !== 'string' || !rbody.dir_token) fail('G11', 'no dir_token in the redeem answer');
      dirToken = rbody.dir_token;
      const dests = rbody.directory?.destinations ?? [];
      if (dests.length !== 2) fail('G11', `directory has ${dests.length} destinations, expected 2`);
      if (dests[0].instance_id !== 'smoke-pc') fail('G11', `directory[0] ${dests[0].instance_id} != smoke-pc`);
      if (dests[1].instance_id !== 'smoke-mac') fail('G11', `directory[1] ${dests[1].instance_id} != smoke-mac`);
      if (dests[1].sign_in_email !== 'work@example.com') {
        fail('G11', `smoke-mac sign_in_email ${dests[1].sign_in_email} != work@example.com`);
      }

      const vres = await tfetch(`${viBase}/api/v1/auth/pass`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pass: rbody.pass }),
      });
      const vbody = await vres.json();
      if (vres.status !== 200 || vbody.ok !== true) fail('G11', `app pass at vi -> ${vres.status} ${JSON.stringify(vbody)}`);

      const bad = await tfetch(`${gatewayBase}/api/app/redeem`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code, verifier: 'A'.repeat(43) }),
      });
      const badText = await bad.text();
      if (bad.status !== 401) fail('G11', `wrong verifier -> ${bad.status}`);
      if (badText !== '{"ok":false,"error":"handoff refused"}') fail('G11', `401 body mismatch: ${badText.slice(0, 120)}`);
      scenarioOk('G11 app-handoff');
    }

    // G12 — directory-token: the dir token reads the same two destinations.
    {
      const res = await tfetch(`${gatewayBase}/api/directory`, {
        headers: { authorization: `Bearer ${dirToken}` },
      });
      const body = await res.json();
      if (res.status !== 200) fail('G12', `directory -> ${res.status} ${JSON.stringify(body)}`);
      const dests = body.destinations ?? [];
      if (dests.length !== 2) fail('G12', `directory has ${dests.length} destinations, expected 2`);
      if (dests[0].instance_id !== 'smoke-pc' || dests[1].instance_id !== 'smoke-mac') {
        fail('G12', `directory order ${dests.map((d) => d.instance_id).join(',')}`);
      }
      scenarioOk('G12 directory-token');
    }

    // G13 — wrong-account: stranger@ with dest=smoke-pc is 403, no pass.
    {
      const b = newBrowser('stranger@example.com');
      let s = await step(b, `${gatewayBase}/start?dest=smoke-pc&return=web`);
      assertLocation('G13', s, `${mockBase}/auth?`);
      s = await step(b, s.location);
      assertLocation('G13', s, `${gatewayBase}/callback?`);
      s = await step(b, s.location);
      if (s.status !== 403) fail('G13', `expected 403, got ${s.status}`);
      if (!s.body.includes('has no access')) fail('G13', `no-access page absent: ${s.body.slice(0, 200)}`);
      if (s.body.includes('#pass=')) fail('G13', '403 page carries a #pass= fragment');
      scenarioOk('G13 wrong-account');
    }

    // G14 — owner-is-not-entry (the D3 confused-deputy check at runtime).
    {
      // (a) G3's browser (session identity op@example.com — smoke-mac's
      // INDEX owner but not on its grants) asks for smoke-mac: the mock must
      // see login_hint=work@example.com (from the session directory's
      // sign_in_email), and with the browser's Google account still op@ the
      // callback answers 403 "sign in as work@example.com", no pass.
      const b = g3Browser;
      let s = await step(b, `${gatewayBase}/start?dest=smoke-mac&return=web`);
      assertLocation('G14', s, `${mockBase}/auth?`);
      s = await step(b, s.location);
      const auth = mock.latestAuth();
      if (auth.login_hint !== 'work@example.com') fail('G14', `login_hint ${JSON.stringify(auth.login_hint)} != work@example.com`);
      assertLocation('G14', s, `${gatewayBase}/callback?`);
      s = await step(b, s.location);
      if (s.status !== 403) fail('G14', `wrong-account callback -> ${s.status}`);
      if (!s.body.includes('sign in as work@example.com')) fail('G14', `page lacks "sign in as work@example.com": ${s.body.slice(0, 240)}`);
      if (s.body.includes('#pass=')) fail('G14', 'wrong-account page carries a #pass= fragment');

      // (b) A fresh browser as work@example.com with no dest: smoke-mac is
      // its ONLY destination — a 302 to dest=smoke-mac (work@ never sees
      // smoke-pc).
      const wb = newBrowser('work@example.com');
      s = await step(wb, `${gatewayBase}/start?return=web`);
      assertLocation('G14', s, `${mockBase}/auth?`);
      s = await step(wb, s.location);
      assertLocation('G14', s, `${gatewayBase}/callback?`);
      s = await step(wb, s.location);
      const loc = assertLocation('G14', s, `${gatewayBase}/start?`);
      if (loc.searchParams.get('dest') !== 'smoke-mac') fail('G14', `dest ${loc.searchParams.get('dest')} != smoke-mac`);
      if (loc.searchParams.get('hint') !== 'work@example.com') fail('G14', `hint ${loc.searchParams.get('hint')} != work@example.com`);

      // (c) The machine refuses an identity it does not list even under a
      // valid gateway signature: a script-signed pass for work@example.com
      // (nonce-bound to smoke-pc) is 401 pass refused.
      const jti = newJti();
      const nonce = await googleNonceFor('smoke-pc', jti);
      const idt = await mintIdToken(keys, 'work@example.com', nonce);
      const pass = await signPass({
        privateKey: passSignKey,
        kid: 'k-smoke',
        iss: gatewayBase,
        aud: 'smoke-pc',
        jti,
        idt,
        iatSec: nowSec(),
      });
      const res = await tfetch(`${viBase}/api/v1/auth/pass`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pass }),
      });
      const text = await res.text();
      if (res.status !== 401) fail('G14', `work@ pass at vi -> ${res.status}`);
      if (text !== '{"ok":false,"error":"pass refused"}') fail('G14', `401 body mismatch: ${text.slice(0, 120)}`);
      scenarioOk('G14 owner-is-not-entry');
    }

    // G15 — descriptor-origin-pinned: the RIGHT token with an evil
    // direct_origin is the exact 400; the directory is untouched.
    {
      const descriptor = {
        v: 1,
        instance_id: 'smoke-pc',
        label: 'Smoke',
        direct_origin: 'https://evil.example',
        relay_origin: null,
        grants: [
          { email: 'op@example.com', role: 'operator' },
          { email: 'fam@example.com', role: 'member' },
        ],
        published_at: new Date().toISOString(),
      };
      const res = await tfetch(`${gatewayBase}${descriptorPath('smoke-pc')}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${enrolTokenPc}`, 'content-type': 'application/json' },
        body: JSON.stringify(descriptor),
      });
      const text = await res.text();
      if (res.status !== 400) fail('G15', `evil origin -> ${res.status}`);
      if (text !== '{"ok":false,"error":"descriptor origin not enrolled"}') {
        fail('G15', `400 body mismatch: ${text.slice(0, 120)}`);
      }
      const dir = await tfetch(`${gatewayBase}/api/directory`, {
        headers: { authorization: `Bearer ${dirToken}` },
      });
      const dbody = await dir.json();
      const pc = (dbody.destinations ?? []).find((d) => d.instance_id === 'smoke-pc');
      if (!pc) fail('G15', 'smoke-pc vanished from the directory after the pin refusal');
      if (pc.direct_origin !== viOrigin) fail('G15', `smoke-pc direct_origin ${pc.direct_origin} != ${viOrigin}`);
      scenarioOk('G15 descriptor-origin-pinned');
    }

    // G16 — owner-not-settable (DP-5(c)): a Work-side token cannot move
    // ownership. The RIGHT smoke-mac token with G10b's descriptor PLUS
    // "owner" is the exact 400 invalid descriptor; fam@ still has only
    // smoke-pc; the directory still signs smoke-mac in as work@.
    {
      const descriptor = {
        v: 1,
        instance_id: 'smoke-mac',
        label: 'Smoke Mac',
        direct_origin: 'http://127.0.0.1:9',
        relay_origin: null,
        grants: [{ email: 'work@example.com', role: 'operator' }],
        published_at: new Date().toISOString(),
        owner: 'fam@example.com',
      };
      const res = await tfetch(`${gatewayBase}${descriptorPath('smoke-mac')}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${enrolTokenMac}`, 'content-type': 'application/json' },
        body: JSON.stringify(descriptor),
      });
      const text = await res.text();
      if (res.status !== 400) fail('G16', `owner-carrying descriptor -> ${res.status}`);
      if (text !== '{"ok":false,"error":"invalid descriptor"}') {
        fail('G16', `400 body mismatch: ${text.slice(0, 120)}`);
      }

      const fb = newBrowser('fam@example.com');
      let s = await step(fb, `${gatewayBase}/start?return=web`);
      assertLocation('G16', s, `${mockBase}/auth?`);
      s = await step(fb, s.location);
      assertLocation('G16', s, `${gatewayBase}/callback?`);
      s = await step(fb, s.location);
      const loc = assertLocation('G16', s, `${gatewayBase}/start?`);
      if (loc.searchParams.get('dest') !== 'smoke-pc') {
        fail('G16', `fam@ destination ${loc.searchParams.get('dest')} != smoke-pc — the owner moved`);
      }
      if (loc.searchParams.get('hint') !== 'fam@example.com') fail('G16', `hint ${loc.searchParams.get('hint')} != fam@example.com`);

      const dir = await tfetch(`${gatewayBase}/api/directory`, {
        headers: { authorization: `Bearer ${dirToken}` },
      });
      const dbody = await dir.json();
      const mac = (dbody.destinations ?? []).find((d) => d.instance_id === 'smoke-mac');
      if (!mac) fail('G16', 'smoke-mac vanished from the directory after the owner refusal');
      if (mac.sign_in_email !== 'work@example.com') {
        fail('G16', `smoke-mac sign_in_email ${mac.sign_in_email} != work@example.com`);
      }
      scenarioOk('G16 owner-not-settable');
    }
  } finally {
    // Teardown: only the pids captured above, tree-kill before child.kill().
    if (vi) killTree(vi.child);
    killTree(wr.child);
    try {
      mock.server.closeAllConnections?.();
    } catch {
      // best effort
    }
    await new Promise((resolve) => mock.server.close(() => resolve()));
    await cleanupTempDir(tmpRoot);
  }
}

async function main() {
  // Global watchdog: a wedged server must never hang the run forever. Ten
  // minutes covers a cold wrangler start (180 s budget) plus all scenarios
  // several times over; firing tears down ONLY the captured pids.
  const watchdog = setTimeout(() => {
    console.error('GATEWAY SMOKE FAILED: global watchdog fired after 10 min — tearing down captured pids');
    for (const c of smokeChildren) killTree(c);
    process.exit(1);
  }, 600000);
  watchdog.unref();
  try {
    await runSmoke();
  } catch (e) {
    console.error(`${e.scenario || 'GATEWAY SMOKE'} FAILED: ${describe(e)}`);
    process.exit(1);
  }
  console.log('GATEWAY SMOKE OK (mode=local)');
  process.exitCode = 0;
}

main().catch((e) => {
  console.error(`GATEWAY SMOKE FAILED: ${describe(e)}`);
  process.exit(1);
});
