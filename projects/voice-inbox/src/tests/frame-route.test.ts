/**
 * /frames/raw route tests (2026-09-14, the raw-html freedom lane made
 * interactive; ticketed 2026-11-23): the decision layer in frame-route.ts
 * (decode/validate/budget, ticket mint+verify, verdict matrix) plus the pins
 * that keep the route honest — the twin constants the server shares with the
 * public renderer (answer-shapes.js) by design, and source pins on the
 * server.ts mount itself (server.ts has no HTTP test harness here; the
 * end-to-end proof is frame-ticket-e2e.test.ts).
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as frameRouteNs from '../frame-route.js';
import { decodeRawFrameParam, RAW_ROUTE_MAX_ENCODED } from '../frame-route.js';
import { signJwt, verifyJwt } from '../jwt.js';

// New names of frame-route.ts (spec 2026-11-23 section 2) reached through a
// namespace cast so this file compiles at HEAD and fails at runtime (red).
type Verdict =
  | { kind: 'serve'; status: 200; html: string }
  | { kind: 'refuse'; status: 400 | 401 | 403 | 405 | 413 };
interface FrameRouteNext {
  FRAME_TICKET_PURPOSE: string;
  FRAME_TICKET_TTL_S: number;
  deriveFrameTicketKey(secret: string): Buffer;
  mintFrameTicket(key: Buffer, d: string, tenantId: string, now: number): string;
  verifyFrameTicket(key: Buffer, ticket: string | null, d: string, now: number): boolean;
  decideRawFrame(r: {
    method: string;
    query: URLSearchParams;
    secFetchDest: string | undefined;
    ticketKey: Buffer;
    nowSeconds: number;
    frameGuard?: string;
  }): Verdict;
  injectFrameGuard(html: string, guard: string): string;
  RAW_FRAME_RESOURCE_CSP: string;
  RAW_FRAME_CSP_HEADER: string;
  RAW_FRAME_REFUSAL_CSP: string;
  RAW_FRAME_SERVE_HEADERS: Record<string, string>;
  RAW_FRAME_REFUSAL_HEADERS: Record<string, string>;
  RAW_FRAME_REFUSAL_TEXT: string;
  RAW_FRAME_REFUSAL_HTML: string;
}
const fr = frameRouteNs as unknown as FrameRouteNext;
const RESOURCE_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'";
const FULL_CSP = RESOURCE_CSP + "; sandbox allow-scripts; frame-ancestors 'self'";
const REFUSAL_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox; frame-ancestors 'self'";
const REFUSAL_TEXT = 'This custom view will appear after the app refreshes.';
const REFUSAL_HTML =
  '<!doctype html><html><head><meta charset="utf-8"><style>' +
  ':root{color-scheme:light dark}html,body{margin:0;background:transparent;' +
  'color:canvastext;font:14px/1.5 system-ui,sans-serif}p{margin:12px}' +
  '</style></head><body><p>' + REFUSAL_TEXT + '</p></body></html>';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

function b64url(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64url');
}

describe('decodeRawFrameParam', () => {
  it('decodes the frame document verbatim, utf8-exact', () => {
    const doc = '<!doctype html><html><body><p>π · ✓</p></body></html>';
    assert.deepEqual(decodeRawFrameParam(b64url(doc)), { ok: true, html: doc });
  });

  it('accepts the unpadded base64url alphabet only; anything else is a 400', () => {
    assert.deepEqual(decodeRawFrameParam(null), { ok: false, status: 400 });
    for (const bad of ['a+b/c', 'a=b', '%3D', 'd e']) {
      assert.deepEqual(decodeRawFrameParam(bad), { ok: false, status: 400 }, bad);
    }
  });

  it('refuses over-budget payloads with 413 before decoding', () => {
    assert.deepEqual(
      decodeRawFrameParam('a'.repeat(RAW_ROUTE_MAX_ENCODED + 1)),
      { ok: false, status: 413 }
    );
  });

  it('accepts exactly-at-budget (the client fallback sits on the same number)', () => {
    assert.deepEqual(decodeRawFrameParam('a'.repeat(RAW_ROUTE_MAX_ENCODED)),
      { ok: true, html: Buffer.from('a'.repeat(RAW_ROUTE_MAX_ENCODED), 'base64url').toString('utf8') });
  });
});

describe('route twin pins (server ↔ public renderer)', () => {
  const shapesSrc = readFileSync(join(PKG_ROOT, 'public', 'answer-shapes.js'), 'utf8');

  it('the resource policy is byte-equal on both sides; the header adds only header-only directives', () => {
    const m = /const RAW_FRAME_CSP = "([^"]+)"/.exec(shapesSrc);
    assert.ok(m, 'RAW_FRAME_CSP not found in answer-shapes.js');
    assert.equal(m[1], fr.RAW_FRAME_RESOURCE_CSP);
    assert.equal(fr.RAW_FRAME_RESOURCE_CSP, RESOURCE_CSP);
    assert.equal(fr.RAW_FRAME_CSP_HEADER, FULL_CSP);
    assert.equal(
      fr.RAW_FRAME_CSP_HEADER,
      fr.RAW_FRAME_RESOURCE_CSP + "; sandbox allow-scripts; frame-ancestors 'self'"
    );
  });

  it('the encoded budget is the same number on both sides', () => {
    const m = /const RAW_ROUTE_MAX_ENCODED = (\d+)/.exec(shapesSrc);
    assert.ok(m, 'RAW_ROUTE_MAX_ENCODED not found in answer-shapes.js');
    assert.equal(RAW_ROUTE_MAX_ENCODED, Number(m[1]));
    // Kept under Node's 16 KB default request header cap with header margin.
    assert.equal(RAW_ROUTE_MAX_ENCODED, 12000);
  });
});

// --- U-EXFIL round 4 (2026-11-27 ruling 05:27Z, binding): the guard moves
// out of the client-encoded `d` into a server-side injection, so the
// honest-card route budget stops paying for the guard head. The canonical
// guard text is public/frame-guard.js; the server reads it at startup and
// passes it into decideRawFrame, which injects it after the builder's CSP
// meta on the serve path — AFTER ticket verification, so the ticket keeps
// binding the exact `d` the client sent.

describe('the server-side guard injection (U-EXFIL round 4)', () => {
  const GUARD = '(function(){try{/* guard-body */ G(window);}catch(e){}})();';
  const BUILDER_DOC =
    '<!doctype html><html><head><meta charset="utf-8">'
    + '<meta http-equiv="x-dns-prefetch-control" content="off">'
    + `<meta http-equiv="Content-Security-Policy" content="${RESOURCE_CSP}">`
    + '<style>x{}</style></head><body><p>m</p></body></html>';

  it('the canonical guard file exists in public/ (the server reads it at startup)', () => {
    const guardFile = readFileSync(join(PKG_ROOT, 'public', 'frame-guard.js'), 'utf8');
    assert.ok(guardFile.includes('RTCPeerConnection'), 'frame-guard.js is the WebRTC guard');
    assert.ok(!guardFile.includes('<script'), 'the file is the bare script BODY — the injector adds the tags');
  });

  it('injectFrameGuard inserts the guard script immediately after the builder CSP meta, still in the head', () => {
    const out = fr.injectFrameGuard(BUILDER_DOC, GUARD);
    const cspAt = BUILDER_DOC.indexOf('<meta http-equiv="Content-Security-Policy"');
    const cspEnd = cspAt + BUILDER_DOC.slice(cspAt).indexOf('>') + 1;
    assert.ok(out.startsWith(BUILDER_DOC.slice(0, cspEnd)), 'everything through the CSP meta is untouched');
    assert.ok(out.startsWith('<script>' + GUARD + '</' + 'script>', cspEnd), 'the guard script follows the CSP meta');
    assert.ok(out.indexOf('</head>') > out.indexOf(GUARD), 'the injection stays inside the head');
    assert.ok(out.slice(out.indexOf(GUARD)).endsWith(BUILDER_DOC.slice(cspEnd)), 'the rest of the document is untouched');
  });

  it('injectFrameGuard is a no-op without a guard or without a builder-shaped document', () => {
    assert.equal(fr.injectFrameGuard(BUILDER_DOC, ''), BUILDER_DOC, 'empty guard injects nothing');
    const plain = '<p>one</p>';
    assert.equal(fr.injectFrameGuard(plain, GUARD), plain, 'no anchor — serves verbatim (a non-builder d cannot carry a ticket minted by the app)');
  });

  it('the served verdict injects the guard only when the mount passes it, and never before the ticket verdict', () => {
    const key = fr.deriveFrameTicketKey(SECRET);
    const d = Buffer.from(BUILDER_DOC, 'utf8').toString('base64url');
    const ft = encodeURIComponent(fr.mintFrameTicket(key, d, 't-1', NOW));
    const q = `d=${d}&ft=${ft}`;
    const mk = (frameGuard?: string) => fr.decideRawFrame({
      method: 'GET', query: new URLSearchParams(q), secFetchDest: 'iframe',
      ticketKey: key, nowSeconds: NOW, frameGuard,
    });
    const withGuard = mk(GUARD);
    assert.equal(withGuard.kind, 'serve');
    assert.equal((withGuard as { html: string }).html, fr.injectFrameGuard(BUILDER_DOC, GUARD),
      'the serve verdict is the ticket-verified document plus the injected guard head');
    const noGuard = mk(undefined);
    assert.equal((noGuard as { html: string }).html, BUILDER_DOC, 'without a guard the document serves verbatim');
    // a refuse verdict NEVER carries the injection: the refusal document is fixed
    const bad = fr.decideRawFrame({
      method: 'GET', query: new URLSearchParams(`d=${d}&ft=ft1~1~a~b`), secFetchDest: 'iframe',
      ticketKey: key, nowSeconds: NOW, frameGuard: GUARD,
    });
    assert.equal(bad.kind, 'refuse');
  });

  it('TWIN: the served document is byte-identical to the client srcdoc fallback document (one guard, both render paths)', () => {
    // answer-shapes.js evaluated the same way its own suite does (DOM-free
    // factory): rawHtmlFrameDocument (route payload), rawHtmlFrameSrcdoc
    // (client fallback) and RAW_FRAME_GUARD (client guard copy) come out of
    // the real public file, so this pin compares REAL bytes on both sides.
    const src = readFileSync(join(PKG_ROOT, 'public', 'answer-shapes.js'), 'utf8');
    const factory = new Function('document', 'window', 'localStorage',
      src + '\n; return { rawHtmlFrameDocument: typeof rawHtmlFrameDocument === "undefined" ? undefined : rawHtmlFrameDocument,'
        + ' rawHtmlFrameSrcdoc: typeof rawHtmlFrameSrcdoc === "undefined" ? undefined : rawHtmlFrameSrcdoc,'
        + ' RAW_FRAME_GUARD: typeof RAW_FRAME_GUARD === "undefined" ? undefined : RAW_FRAME_GUARD };');
    const shapes = factory(undefined, undefined, undefined);
    const guardFile = readFileSync(join(PKG_ROOT, 'public', 'frame-guard.js'), 'utf8');
    assert.equal(shapes.RAW_FRAME_GUARD, guardFile, 'client guard copy == canonical file (the answer-shapes suite pins this too)');
    for (const html of ['<p>x</p>', '<p>π · ✓</p>']) {
      assert.equal(
        fr.injectFrameGuard(shapes.rawHtmlFrameDocument(html), guardFile),
        shapes.rawHtmlFrameSrcdoc(html),
        'server-served document == client srcdoc document, byte-exact');
    }
  });

  it('the server.ts mount reads the canonical file at startup and passes it into decideRawFrame (source pin)', () => {
    const serverSrc = readFileSync(join(PKG_ROOT, 'src', 'server.ts'), 'utf8');
    const start = serverSrc.indexOf("url.pathname === '/frames/raw'");
    const end = serverSrc.indexOf("!url.pathname.startsWith('/api/')");
    const slice = serverSrc.slice(start, end);
    assert.ok(/frameGuard/.test(slice), 'the mount must pass frameGuard into decideRawFrame');
    assert.ok(/frame-guard\.js/.test(serverSrc), 'the guard text must come from public/frame-guard.js');
    assert.ok(/readFileSync/.test(serverSrc.slice(0, start)), 'the file is read at startup (module scope), not per request');
  });
});

describe('the server.ts mount (source pins — no HTTP harness)', () => {
  const serverSrc = readFileSync(join(PKG_ROOT, 'src', 'server.ts'), 'utf8');

  it('FR4 mounts /frames/raw before the static dispatch through decideRawFrame, never a session', () => {
    const start = serverSrc.indexOf("url.pathname === '/frames/raw'");
    const end = serverSrc.indexOf("!url.pathname.startsWith('/api/')");
    assert.ok(start !== -1, 'route mount missing');
    assert.ok(end !== -1 && start < end, 'the route must be matched before the static dispatch');
    const slice = serverSrc.slice(start, end);
    assert.ok(slice.includes('decideRawFrame('), 'mount must call decideRawFrame');
    assert.ok(
      slice.includes('deriveFrameTicketKey(resolveJwtSecret())'),
      'mount must derive the ticket key'
    );
    assert.ok(!slice.includes('authenticateSession'), 'mount must not authenticate a session');
    assert.ok(!slice.includes("searchParams.get('token')"), 'mount must not read a token');
  });

  it('FR4 never reads the fetch-mode header (the relay poller rewrites it)', () => {
    const frameSrc = readFileSync(join(PKG_ROOT, 'src', 'frame-route.ts'), 'utf8');
    for (const src of [serverSrc, frameSrc]) {
      assert.ok(!/['"]sec-fetch-mode['"]/i.test(src), 'sec-fetch-mode must not be read');
    }
    // Guard against a vacuous pass: the decision layer must exist and name the dest header.
    assert.ok(/sec-fetch-dest/i.test(serverSrc), 'mount must read sec-fetch-dest');
  });

  it('the SW passes frame fetches straight to the network (never cached, never shell-fallback)', () => {
    const swSrc = readFileSync(join(PKG_ROOT, 'public', 'sw.js'), 'utf8');
    const passthrough = swSrc.indexOf("url.pathname === '/frames/raw'");
    assert.ok(passthrough !== -1, 'sw.js /frames/raw passthrough missing');
    assert.ok(/return;/.test(swSrc.slice(passthrough, passthrough + 200)),
      'the passthrough must return without respondWith');
  });
});

const SECRET = 'test-scrubbed-value';
const D1 = b64url('<p>one</p>');
const D2 = b64url('<p>two</p>');
const NOW = 1_800_000_000;

describe('FR1 frame ticket', () => {
  it('round-trips, binds d, expires exactly at exp, rejects tampering and foreign keys', () => {
    const key = fr.deriveFrameTicketKey(SECRET);
    const t = fr.mintFrameTicket(key, D1, 't-424242', NOW);
    assert.equal(fr.verifyFrameTicket(key, t, D1, NOW), true);
    assert.equal(fr.verifyFrameTicket(key, t, D2, NOW), false);
    assert.equal(fr.FRAME_TICKET_TTL_S, 120);
    const exp = NOW + fr.FRAME_TICKET_TTL_S;
    assert.equal(fr.verifyFrameTicket(key, t, D1, exp - 1), true);
    assert.equal(fr.verifyFrameTicket(key, t, D1, exp), false);
    const last = t[t.length - 1];
    const flipped = t.slice(0, -1) + (last === 'A' ? 'B' : 'A');
    assert.equal(fr.verifyFrameTicket(key, flipped, D1, NOW), false);
    assert.equal(fr.verifyFrameTicket(fr.deriveFrameTicketKey('other'), t, D1, NOW), false);
    for (const bad of [null, '', 'ft1~', 'a.b.c', 'x'.repeat(97)]) {
      assert.equal(fr.verifyFrameTicket(key, bad, D1, NOW), false, String(bad));
    }
  });

  it('is not a JWT, hides the tenant id, and the key is one-way derived', () => {
    const key = fr.deriveFrameTicketKey(SECRET);
    const t = fr.mintFrameTicket(key, D1, 't-424242', NOW);
    assert.ok(t.startsWith('ft1~'));
    assert.ok(!t.includes('.'));
    assert.equal(verifyJwt(t, SECRET, NOW), undefined);
    assert.ok(!t.includes('t-424242'));
    assert.ok(!t.includes(Buffer.from('t-424242').toString('base64url')));
    assert.notDeepEqual(key, Buffer.from(SECRET));
    assert.notDeepEqual(key, fr.deriveFrameTicketKey('other'));
    // a session JWT never passes as a ticket
    const jwt = signJwt({ iss: 'voice-inbox', sub: 't-1', iat: NOW, exp: NOW + 100 }, SECRET);
    assert.equal(fr.verifyFrameTicket(key, jwt, D1, NOW), false);
  });
});

describe('FR2 verdict matrix (section 2.2, in order)', () => {
  const key = (): Buffer => fr.deriveFrameTicketKey(SECRET);
  const tk = (d: string): string => fr.mintFrameTicket(key(), d, 't-1', NOW);
  const decide = (
    qs: string,
    over: { method?: string; dest?: string | undefined } = {}
  ): Verdict =>
    fr.decideRawFrame({
      method: over.method ?? 'GET',
      query: new URLSearchParams(qs),
      secFetchDest: 'dest' in over ? over.dest : 'iframe',
      ticketKey: key(),
      nowSeconds: NOW,
    });
  const refuse = (v: Verdict, status: number, why: string): void =>
    assert.deepEqual(v, { kind: 'refuse', status }, why);

  it('serves only a valid ticket for exactly this d; absent dest still serves', () => {
    const ft = encodeURIComponent(tk(D1));
    assert.deepEqual(decide(`d=${D1}&ft=${ft}`), { kind: 'serve', status: 200, html: '<p>one</p>' });
    assert.equal(decide(`d=${D1}&ft=${ft}`, { dest: undefined }).kind, 'serve');
  });

  it('refuses per row', () => {
    const ft = encodeURIComponent(tk(D1));
    refuse(decide(`d=${D1}&ft=${ft}`, { method: 'POST' }), 405, 'POST');
    refuse(decide(`d=${D1}&ft=${ft}&token=abc`), 401, 'token with valid ft');
    refuse(decide(`d=${D1}&token=`), 401, 'empty token');
    for (const dest of ['', 'document', 'script']) {
      refuse(decide(`d=${D1}&ft=${ft}`, { dest }), 403, 'dest ' + dest);
    }
    refuse(decide(`ft=${ft}`), 400, 'missing d');
    refuse(decide(`d=${'a'.repeat(RAW_ROUTE_MAX_ENCODED + 1)}&ft=${ft}`), 413, 'over budget');
    refuse(decide(`d=${D1}`), 401, 'missing ft');
    refuse(decide(`d=${D2}&ft=${ft}`), 401, 'ticket for another d');
  });
});

describe('FR3 constants', () => {
  it('headers and refusal document match the contract text', () => {
    assert.deepEqual({ ...fr.RAW_FRAME_SERVE_HEADERS }, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': FULL_CSP,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    });
    assert.deepEqual({ ...fr.RAW_FRAME_REFUSAL_HEADERS }, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': REFUSAL_CSP,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    });
    assert.equal(fr.RAW_FRAME_REFUSAL_CSP, REFUSAL_CSP);
    assert.equal(fr.RAW_FRAME_REFUSAL_TEXT, REFUSAL_TEXT);
    assert.equal(fr.RAW_FRAME_REFUSAL_HTML, REFUSAL_HTML);
    for (const needle of ['<script', '<a ', 'http', '<link', 'http-equiv']) {
      assert.ok(!fr.RAW_FRAME_REFUSAL_HTML.toLowerCase().includes(needle), needle);
    }
  });
});
