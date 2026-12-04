/**
 * Raw-html frame ticket wave (2026-11-23), WP-T: end-to-end witness E1-E8.
 *
 * Boots the REAL compiled server on a free port with a temp PA_HOME and a
 * throwaway JWT secret (the paired session is a FAKE token), then drives the
 * `/frames/raw` route, the ticket mint endpoint, the relay poller hop and the
 * request log over real HTTP. The client half is the REAL source sliced out of
 * public/app.js (the `// >>> frame-tickets` block + renderRawHtmlBlock) wired to
 * the live server through an `api` stub with api()'s throw-on-not-ok contract.
 *
 * Tickets are forged here with node:crypto from the fixed contract (key =
 * HMAC(secret, 'vi-frame-ticket-v1')); this file imports nothing new from src.
 * At HEAD every `it` fails on a named assertion; after the wave all pass.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer as createNetServer, createServer as createHttpServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import WebSocket from 'ws';

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TOPIC_KEY = '-1001234567890_1040';
const SECRET = 'test-jwt-rfl-e2e';
const TENANT = 't-424242';

// --- fixed contract literals (spec §2.2; hardcoded on purpose) ---------------
const SERVE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; sandbox allow-scripts; frame-ancestors 'self'";
const REFUSAL_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox; frame-ancestors 'self'";
const REFUSAL_TEXT = 'This custom view will appear after the app refreshes.';
const REFUSAL_HTML =
  '<!doctype html><html><head><meta charset="utf-8"><style>' +
  ':root{color-scheme:light dark}html,body{margin:0;background:transparent;' +
  'color:canvastext;font:14px/1.5 system-ui,sans-serif}p{margin:12px}' +
  '</style></head><body><p>' + REFUSAL_TEXT + '</p></body></html>';

// --- ticket forge (spec §2.1) ------------------------------------------------
const PURPOSE = 'vi-frame-ticket-v1';
const TTL_S = 120;
const ticketKey = createHmac('sha256', SECRET).update(PURPOSE).digest();
function tenantTag(tenantId: string): string {
  return createHmac('sha256', ticketKey).update(`${PURPOSE}|tenant|${tenantId}`)
    .digest().subarray(0, 12).toString('base64url');
}
function macFor(expStr: string, tag: string, d: string): string {
  const dHash = createHash('sha256').update(d, 'utf8').digest('hex');
  return createHmac('sha256', ticketKey).update(`${PURPOSE}|${expStr}|${tag}|${dHash}`).digest('base64url');
}
function forgeTicket(d: string, expSeconds: number, tenantId = TENANT): string {
  const expStr = String(expSeconds);
  const tag = tenantTag(tenantId);
  return `ft1~${expStr}~${tag}~${macFor(expStr, tag, d)}`;
}
const nowS = (): number => Math.floor(Date.now() / 1000);
const validTicket = (d: string): string => forgeTicket(d, nowS() + TTL_S);
const b64url = (s: string): string => Buffer.from(s, 'utf8').toString('base64url');

// --- answer-shapes loader (answer-shapes.test.ts loadShapes idiom) -----------
function loadShapes(): Record<string, any> {
  const src = readFileSync(join(PKG_ROOT, 'public', 'answer-shapes.js'), 'utf8');
  const factory = new Function(
    'document', 'window', 'localStorage',
    src + '\n; return {'
      + ' rawHtmlFrameDocument: typeof rawHtmlFrameDocument === "undefined" ? undefined : rawHtmlFrameDocument,'
      + ' rawHtmlFrameSrc: typeof rawHtmlFrameSrc === "undefined" ? undefined : rawHtmlFrameSrc,'
      + ' rawHtmlFrameSrcdoc: typeof rawHtmlFrameSrcdoc === "undefined" ? undefined : rawHtmlFrameSrcdoc };'
  );
  return factory(undefined, undefined, undefined);
}
const shapes = loadShapes();

// --- harness (copied from conditional-get-e2e.test.ts) ------------------------
function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const probe = createNetServer();
    probe.listen(0, '127.0.0.1', () => {
      const addr = probe.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      probe.close(() => res(port));
    });
    probe.on('error', rej);
  });
}

async function waitForHealth(base: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/v1/health`);
      if (res.status === 200) {
        const body = await res.json() as { ok?: unknown; service?: unknown };
        if (body.ok === true && body.service === 'voice-inbox') return;
      }
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('server never became healthy on /api/v1/health');
}

interface ServerHandle {
  base: string;
  port: number;
  token: string;
  auth: Record<string, string>;
  paHome: string;
  stop: () => Promise<void>;
}

async function bootServer(): Promise<ServerHandle> {
  const dir = mkdtempSync(join(tmpdir(), 'vi-frame-ticket-e2e-'));
  const paHome = join(dir, 'pa-home');
  const viDir = join(paHome, 'voice-inbox');
  mkdirSync(viDir, { recursive: true });
  writeFileSync(join(paHome, 'config.yaml'), `voice_inbox:\n  inbox_topic: "${TOPIC_KEY}"\n`, 'utf8');
  writeFileSync(
    join(paHome, 'telegram-topic-names.json'),
    JSON.stringify({
      '-1001234567890': {
        0: { name: 'General', description: '' },
        1040: { name: 'Inbox', description: '' },
      },
    }),
    'utf8'
  );

  const port = await freePort();
  const serverJs = fileURLToPath(new URL('../server.js', import.meta.url));
  const mintJs = join(PKG_ROOT, 'scripts', 'mint_pairing.mjs');

  const server = spawn(process.execPath, [serverJs], {
    cwd: PKG_ROOT,
    env: {
      ...process.env,
      PA_HOME: paHome,
      VOICE_INBOX_PORT: String(port),
      PA_VOICE_INBOX_ENGINE: '0',
      VOICE_INBOX_JWT_SECRET: SECRET,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  server.stdout.on('data', () => {});
  server.stderr.on('data', () => {});
  const serverExit = new Promise<void>((resolveP) => { server.on('exit', () => resolveP()); });
  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    server.kill();
    await Promise.race([serverExit, new Promise((r) => setTimeout(r, 5_000))]);
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  };

  try {
    await waitForHealth(`http://127.0.0.1:${port}`);
    const mintResult = await new Promise<{ code: string }>((resolveP, reject) => {
      const child = spawn(process.execPath, [mintJs, '--user-id', '424242', '--chat-id', TOPIC_KEY.split('_')[0]], {
        cwd: PKG_ROOT,
        env: { ...process.env, PA_HOME: paHome, VOICE_INBOX_JWT_SECRET: SECRET },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c) => { stdout += c.toString(); });
      child.stderr.on('data', (c) => { stderr += c.toString(); });
      child.on('exit', (code) => {
        if (code !== 0) reject(new Error(`mint_pairing exited ${code}: ${stderr.slice(-300)}`));
        else {
          const match = /PAIRING CODE: ([A-Z0-9]{8})/.exec(stdout);
          if (!match) reject(new Error(`could not parse code: ${stdout.slice(-200)}`));
          else resolveP({ code: match[1] });
        }
      });
      child.on('error', reject);
    });
    const exchangeRes = await fetch(`http://127.0.0.1:${port}/api/v1/pair/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: mintResult.code }),
    });
    if (exchangeRes.status !== 200) throw new Error(`exchange returned ${exchangeRes.status}`);
    const exchange = await exchangeRes.json() as { ok?: boolean; session_token?: string; tenant_id?: string };
    if (exchange.ok !== true || !exchange.session_token || exchange.tenant_id !== TENANT) {
      throw new Error(`unexpected exchange body: ${JSON.stringify(exchange)}`);
    }
    return {
      base: `http://127.0.0.1:${port}`,
      port,
      token: exchange.session_token,
      auth: { authorization: `Bearer ${exchange.session_token}` },
      paHome,
      stop,
    };
  } catch (e) {
    await stop();
    throw e;
  }
}

interface TestWorker {
  url: string;
  receivedBodies: string[];
  close: () => Promise<void>;
}

function startTestWorker(): Promise<TestWorker> {
  return new Promise((resolveP, reject) => {
    const receivedBodies: string[] = [];
    const srv = createHttpServer((req, res) => {
      if (req.method === 'POST' && req.url?.startsWith('/resp')) {
        let body = '';
        req.on('data', (chunk) => { body += chunk.toString(); });
        req.on('end', () => {
          receivedBodies.push(body);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      resolveP({
        url: `http://127.0.0.1:${port}`,
        receivedBodies,
        close: () => new Promise<void>((r) => { receivedBodies.length = 0; srv.close(() => r()); }),
      });
    });
    srv.on('error', reject);
  });
}

// --- test helpers --------------------------------------------------------------
interface Got { status: number; body: string; headers: Headers }
async function getFrame(base: string, query: string, dest?: string): Promise<Got> {
  const headers: Record<string, string> = {};
  if (dest !== undefined) headers['sec-fetch-dest'] = dest;
  const r = await fetch(`${base}/frames/raw?${query}`, { headers });
  return { status: r.status, body: await r.text(), headers: r.headers };
}

function assertRefusal(got: Got, status: number, label: string): void {
  assert.equal(got.status, status, `${label}: status`);
  assert.equal(got.body, REFUSAL_HTML, `${label}: body is the fixed notice document`);
  assert.equal(got.headers.get('content-security-policy'), REFUSAL_CSP, `${label}: refusal CSP`);
}

async function sleep(ms: number): Promise<void> { await new Promise((r) => setTimeout(r, ms)); }

// Two distinct documents and their `d` values.
const DOC1 = shapes.rawHtmlFrameDocument('<p id="one">frame one</p>') as string;
const DOC2 = shapes.rawHtmlFrameDocument('<p id="two">frame two</p>') as string;
// What the SERVER serves for DOC1 (round 4): the document plus the guard head
// injected after the builder CSP meta — byte-identical to the client srcdoc
// fallback document. `d` and the tickets keep binding DOC1 (guard-free); the
// served body is SERVED1.
const SERVED1 = shapes.rawHtmlFrameSrcdoc('<p id="one">frame one</p>') as string;
const D1 = b64url(DOC1);
const D2 = b64url(DOC2);

describe('frame-ticket E2E (raw-html frames, 2026-11-23)', () => {
  let server: ServerHandle;

  before(async () => { server = await bootServer(); });
  after(async () => { await server.stop(); });

  it('E1 (a): render fills src with a ticket, never a token, and the frame serves', async () => {
    const appSrc = readFileSync(join(PKG_ROOT, 'public', 'app.js'), 'utf8');
    const mStart = appSrc.indexOf('// >>> frame-tickets');
    const mEnd = appSrc.indexOf('// <<< frame-tickets');
    assert.ok(mStart !== -1 && mEnd > mStart, 'frame-tickets marker block not found in public/app.js');
    const block = appSrc.slice(mStart, mEnd + '// <<< frame-tickets'.length);
    const rStart = appSrc.indexOf('function renderRawHtmlBlock');
    assert.ok(rStart !== -1, 'renderRawHtmlBlock not found in public/app.js');
    const rEnd = appSrc.indexOf('\n}', rStart);
    assert.ok(rEnd !== -1, 'renderRawHtmlBlock closing brace not found');
    const render = appSrc.slice(rStart, rEnd + 2);

    const session = server.token;
    const base = server.base;
    const api = async (path: string, opts: any): Promise<any> => {
      const r = await fetch(base + '/api/v1' + path, {
        ...opts,
        headers: { ...(opts.headers || {}), authorization: 'Bearer ' + session },
      });
      const b: any = await r.json().catch(() => null);
      if (!r.ok || !b || b.ok === false) throw new Error('api ' + r.status);
      return b;
    };
    const made: any[] = [];
    const makeRecorder = () => ({
      attrs: {} as Record<string, string>,
      className: '',
      children: [] as any[],
      replacedWith: undefined as any,
      setAttribute(k: string, v: string) { this.attrs[k] = String(v); },
      getAttribute(k: string) { return k in this.attrs ? this.attrs[k] : null; },
      replaceWith(...n: any[]) { this.replacedWith = n; },
    });
    const h = (_tag: string, attrs: Record<string, any>, ...children: any[]) => {
      const el: any = makeRecorder();
      for (const [k, v] of Object.entries(attrs || {})) {
        if (v === null || v === undefined || v === false) continue;
        if (k === 'class') el.className = v as string;
        else el.setAttribute(k, v as string);
      }
      el.children = children;
      made.push(el);
      return el;
    };
    const fn = new Function('api', 'h', 'rawHtmlFrameSrc', 'rawHtmlFrameDocument', 'rawHtmlFrameSrcdoc',
      block + '\n' + render + '\n; return { renderRawHtmlBlock, requestFrameTicket };');
    const { renderRawHtmlBlock } = fn(api, h, shapes.rawHtmlFrameSrc, shapes.rawHtmlFrameDocument, shapes.rawHtmlFrameSrcdoc);

    const html = '<p id="x">e2e</p>';
    const nodes: any[] = [];
    renderRawHtmlBlock({ html }, nodes, 0);
    assert.equal(nodes.length, 1, 'the in-budget path pushes exactly the frame');
    const frame = nodes[0];
    const srcOf = (): string | undefined => frame.attrs['src'];
    assert.equal(frame.attrs['src'], undefined, 'the frame mounts with no src');
    assert.equal(frame.attrs['srcdoc'], undefined, 'the frame mounts with no srcdoc');
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && !srcOf()) await sleep(25);
    const src = srcOf() as string;
    assert.match(src || '', /^\/frames\/raw\?d=[A-Za-z0-9_-]+&ft=[^&]+$/, 'src is d + ft only');
    assert.ok(!src.includes('token'), 'src carries no token param');
    assert.ok(!src.includes(session), 'src carries no session string');
    const d = /[?&]d=([^&]+)/.exec(src)![1];
    assert.equal(Buffer.from(d, 'base64url').toString('utf8'), shapes.rawHtmlFrameDocument(html),
      'd decodes to the frame document (the guard-free route payload — round 4)');
    assert.ok(!Buffer.from(d, 'base64url').toString('utf8').includes('RTCPeerConnection'),
      'd carries no guard text (round 4: the guard rides server-side)');
    const got = await getFrame(base, src.slice('/frames/raw?'.length), 'iframe');
    assert.equal(got.status, 200, 'the filled address serves');
    assert.equal(got.body, shapes.rawHtmlFrameSrcdoc(html),
      'served body is the route document plus the server-injected guard — byte-identical to the client srcdoc fallback document');
  });

  it('E2: serve headers are the fixed set; no dest header still serves', async () => {
    const q = `d=${D1}&ft=${encodeURIComponent(validTicket(D1))}`;
    const got = await getFrame(server.base, q, 'iframe');
    assert.equal(got.status, 200, 'valid ticket + iframe dest serves');
    assert.equal(got.body, SERVED1);
    assert.equal(got.headers.get('content-security-policy'), SERVE_CSP);
    assert.equal(got.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(got.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(got.headers.get('cache-control'), 'no-store');
    const noDest = await getFrame(server.base, q);
    assert.equal(noDest.status, 200, 'absent dest: the ticket decides');
    assert.equal(noDest.body, SERVED1);
  });

  it('E3 (b): any request naming token is refused with the fixed notice', async () => {
    const session = server.token;
    assertRefusal(await getFrame(server.base, `d=${D1}&token=${encodeURIComponent(session)}`, 'iframe'),
      401, 'session token as token');
    assertRefusal(await getFrame(server.base,
      `d=${D1}&ft=${encodeURIComponent(validTicket(D1))}&token=${encodeURIComponent(session)}`, 'iframe'),
    401, 'valid ft plus token');
    assertRefusal(await getFrame(server.base, `d=${D1}&token=`, 'iframe'), 401, 'empty token');
  });

  it('E4 (c): a ticket serves only its own document and works nowhere else', async () => {
    const t1 = validTicket(D1);
    const t1q = encodeURIComponent(t1);
    const own = await getFrame(server.base, `d=${D1}&ft=${t1q}`, 'iframe');
    assert.equal(own.status, 200, 'T1 serves d1');
    assert.equal(own.body, SERVED1);
    assertRefusal(await getFrame(server.base, `d=${D2}&ft=${t1q}`, 'iframe'), 401, 'T1 on d2');
    assertRefusal(await getFrame(server.base,
      `d=${D1}&ft=${encodeURIComponent(forgeTicket(D1, nowS() - 1))}`, 'iframe'), 401, 'expired T1');
    const asBearer = { authorization: `Bearer ${t1}` };
    const me = await fetch(`${server.base}/api/v1/me`, { headers: asBearer });
    assert.equal(me.status, 401, 'ticket as Bearer on /me');
    const mint = await fetch(`${server.base}/api/v1/frames/tickets`, {
      method: 'POST',
      headers: { ...asBearer, 'content-type': 'application/json' },
      body: JSON.stringify({ frames: [D1] }),
    });
    assert.equal(mint.status, 401, 'ticket as Bearer on the mint');
    const conv = await fetch(`${server.base}/api/v1/conversations?token=${t1q}`);
    assert.equal(conv.status, 401, 'ticket as ?token on /conversations');
    const outcome = await new Promise<string>((resolveP) => {
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/api/v1/ws?token=${t1q}&shell=v1`);
      let settled = false;
      const done = (v: string) => { if (!settled) { settled = true; try { ws.close(); } catch { /* */ } resolveP(v); } };
      ws.on('unexpected-response', (_req, res) => done(`status:${res.statusCode}`));
      ws.on('error', () => done('error'));
      ws.on('close', () => done('close'));
      ws.on('open', () => done('open'));
      setTimeout(() => done('timeout'), 5000);
    });
    // Spec §5 E4: a 401 response, never `open` (ws-endpoint.test.ts case (c) precedent).
    assert.equal(outcome, 'status:401', 'a ticket on the WS upgrade is refused with 401, never opened');
    assertRefusal(await getFrame(server.base, `d=${D1}&ft=${encodeURIComponent(server.token)}`, 'iframe'),
      401, 'session JWT as ft');
  });

  it('E5: a non-iframe fetch destination is refused 403', async () => {
    const q = `d=${D1}&ft=${encodeURIComponent(validTicket(D1))}`;
    assertRefusal(await getFrame(server.base, q, 'document'), 403, 'dest document');
    assertRefusal(await getFrame(server.base, q, 'script'), 403, 'dest script');
  });

  it('E6: the mint returns aligned tickets that serve only their own document', async () => {
    const r = await fetch(`${server.base}/api/v1/frames/tickets`, {
      method: 'POST',
      headers: { ...server.auth, 'content-type': 'application/json' },
      body: JSON.stringify({ frames: [D1, 'bad+alphabet'] }),
    });
    assert.equal(r.status, 200, 'mint status');
    const body = await r.json() as { ok?: boolean; ttl_s?: number; tickets?: string[] };
    assert.equal(body.ttl_s, 120, 'ttl_s');
    assert.ok(Array.isArray(body.tickets) && body.tickets.length === 2, 'two aligned slots');
    assert.equal(body.tickets![1], '', 'bad-alphabet item gets an empty slot');
    const t0 = body.tickets![0];
    const own = await getFrame(server.base, `d=${D1}&ft=${encodeURIComponent(t0)}`, 'iframe');
    assert.equal(own.status, 200, 'server-minted ticket serves d1');
    assert.equal(own.body, SERVED1);
    assertRefusal(await getFrame(server.base, `d=${D2}&ft=${encodeURIComponent(t0)}`, 'iframe'),
      401, 'server-minted ticket on d2');
    const m = /^ft1~(\d+)~([A-Za-z0-9_-]{16})~([A-Za-z0-9_-]{43})$/.exec(t0);
    assert.ok(m, 'ticket has the ft1 shape: ' + t0);
    assert.equal(m![2], tenantTag(TENANT), 'tenant tag recomputes');
    assert.equal(m![3], macFor(m![1], m![2], D1), 'MAC recomputes under the fixed contract');
    assert.ok(!t0.includes(TENANT), 'ticket never carries the tenant id');
    assert.ok(!t0.includes(b64url(TENANT)), 'ticket never carries the tenant id base64url');
  });

  it('E7: the relay poller hop preserves the fetch destination', async () => {
    const worker = await startTestWorker();
    try {
      const protocolPath = pathToFileURL(join(PKG_ROOT, 'relay', 'protocol.js')).href;
      const { decodeResponseEnvelope } = await import(protocolPath) as {
        decodeResponseEnvelope: (text: string) => { status: number; headers: Array<[string, string]> };
      };
      const relayPath = pathToFileURL(join(PKG_ROOT, 'scripts', 'relay_poller.mjs')).href;
      const { executeAndDeliver } = await import(relayPath) as {
        executeAndDeliver: (
          cfg: Record<string, unknown>,
          envelope: { id: number; method: string; path: string; headers: Array<[string, string]>; deadline: number; claimed?: boolean }
        ) => Promise<{ status: number; bytes: number; deliverStatus: number }>;
      };
      const cfg = {
        worker_base_url: worker.url,
        home_base_url: server.base,
        secret: 's',
        request_deadline_ms: 5_000,
        localhost_timeout_ms: 5_000,
      };
      const path = `/frames/raw?d=${D1}&ft=${encodeURIComponent(validTicket(D1))}`;
      const r1 = await executeAndDeliver(cfg, {
        id: 71, method: 'GET', path, headers: [['sec-fetch-dest', 'iframe']],
        deadline: Date.now() + 55_000, claimed: true,
      });
      assert.equal(r1.status, 200, 'iframe dest through the poller serves');
      const env1 = decodeResponseEnvelope(worker.receivedBodies[worker.receivedBodies.length - 1]);
      assert.equal(env1.status, 200);
      const csp = env1.headers.find(([n]) => n === 'content-security-policy');
      assert.ok(csp, 'envelope carries the CSP header');
      assert.equal(csp![1], SERVE_CSP, 'envelope CSP is the full serve CSP');
      const r2 = await executeAndDeliver(cfg, {
        id: 72, method: 'GET', path, headers: [['sec-fetch-dest', 'document']],
        deadline: Date.now() + 55_000, claimed: true,
      });
      assert.equal(r2.status, 403, 'document dest survives the Node hop and is refused');
    } finally {
      await worker.close();
    }
  });

  it('E8: the request log separates ticketed (?d&ft) from legacy (?d&token) addresses, with no secrets', async () => {
    const logPath = join(server.paHome, 'voice-inbox', 'logs', 'requests.log');
    let lines: any[] = [];
    let raw = '';
    const deadline = Date.now() + 3000;
    let okFt = false;
    let okTok = false;
    while (Date.now() < deadline) {
      try {
        raw = readFileSync(logPath, 'utf8');
        lines = raw.split('\n').filter(Boolean).map((l) => JSON.parse(l));
      } catch { lines = []; }
      okFt = lines.some((l) => l.path === '/frames/raw?d&ft' && l.status === 200);
      okTok = lines.some((l) => l.path === '/frames/raw?d&token' && l.status === 401);
      if (okFt && okTok) break;
      await sleep(100);
    }
    assert.ok(okFt, 'a /frames/raw?d&ft line with status 200 is logged');
    assert.ok(okTok, 'a /frames/raw?d&token line with status 401 is logged');
    assert.ok(!raw.includes(server.token), 'no log line contains the session string');
    assert.ok(!raw.includes('ft1~'), 'no log line contains a ticket');
  });
});
