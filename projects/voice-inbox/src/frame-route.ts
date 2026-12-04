/**
 * The `/frames/raw` route's decision layer (2026-09-14, the raw-html freedom
 * lane made interactive; ticketed 2026-11-23). The PWA renders model-authored
 * html in a sandboxed iframe whose address is `/frames/raw?d=<d>&ft=<ticket>`.
 *
 * Design rules:
 * - This layer is PURE: the ticket key and the clock are passed in.
 * - A CSP blocks subresource loads only — it does not stop a document sending
 *   data out. So nothing secret may ride the address:
 *   the address carries a short-lived ticket bound to that frame's exact `d`,
 *   never a session. A frame's address and content carry nothing secret.
 * - This file is the only minter and verifier of frame tickets.
 * - The route refuses any request naming `token`, permanently.
 * - The response sandboxes itself (header `sandbox allow-scripts`,
 *   `frame-ancestors 'self'`), so a direct top-level open cannot run it
 *   with the app origin.
 * - Only `Sec-Fetch-Dest` is read. The relay poller's Node fetch rewrites
 *   the fetch-mode header, so that one is never consulted.
 * - Every non-serve outcome is the fixed notice document, never JSON.
 *
 * server.ts mounts it in the pre-router zone (not routes.ts): the route is
 * not an API route and carries its own response headers. The over-cap
 * fallback (the srcdoc render in the PWA) carries the resource policy as a
 * meta — which is why structure-only rendering still works there.
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const FRAME_TICKET_PURPOSE = 'vi-frame-ticket-v1';
export const FRAME_TICKET_TTL_S = 120;
const FRAME_TICKET_RE = /^ft1~([1-9][0-9]{0,11})~([A-Za-z0-9_-]{16})~([A-Za-z0-9_-]{43})$/;

/** One-way key: HMAC-SHA256 keyed by the session secret over the purpose label.
 *  The session key itself never signs a ticket. */
export function deriveFrameTicketKey(sessionSecret: string): Buffer {
  return createHmac('sha256', sessionSecret).update(FRAME_TICKET_PURPOSE).digest();
}
function frameTicketTenantTag(key: Buffer, tenantId: string): string {
  return createHmac('sha256', key).update(`${FRAME_TICKET_PURPOSE}|tenant|${tenantId}`)
    .digest().subarray(0, 12).toString('base64url'); // 16 chars, never the tenant id itself
}
function frameTicketMac(key: Buffer, expStr: string, tag: string, d: string): string {
  const dHash = createHash('sha256').update(d, 'utf8').digest('hex');
  return createHmac('sha256', key).update(`${FRAME_TICKET_PURPOSE}|${expStr}|${tag}|${dHash}`)
    .digest('base64url'); // 43 chars
}
export function mintFrameTicket(key: Buffer, d: string, tenantId: string, nowSeconds: number): string {
  const expStr = String(nowSeconds + FRAME_TICKET_TTL_S);
  const tag = frameTicketTenantTag(key, tenantId);
  return `ft1~${expStr}~${tag}~${frameTicketMac(key, expStr, tag, d)}`;
}
/** True only for an unexpired ticket minted under `key` for exactly this `d`
 *  (the raw query string value). No leeway: nowSeconds >= exp is expired. */
export function verifyFrameTicket(key: Buffer, ticket: string | null, d: string, nowSeconds: number): boolean {
  if (typeof ticket !== 'string' || ticket.length > 96) return false;
  const m = FRAME_TICKET_RE.exec(ticket);
  if (!m) return false;
  if (!(Number(m[1]) > nowSeconds)) return false;
  const expected = Buffer.from(frameTicketMac(key, m[1], m[2], d), 'utf8');
  const presented = Buffer.from(m[3], 'utf8');
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

/** The encoded-payload budget: a `d` longer than this is refused 413 before
 *  decoding, and the renderer falls back to the inert srcdoc render above it.
 *  The value keeps the whole frame URL under Node's 16 KB default request
 *  header cap with margin for the other request headers. TWIN of public/
 *  answer-shapes.js's RAW_ROUTE_MAX_ENCODED — frame-route.test.ts pins the
 *  two copies identical. */
export const RAW_ROUTE_MAX_ENCODED = 12_000;

export type RawFrameDecision = { ok: true; html: string } | { ok: false; status: 400 | 413 };

/** Decode + bound-check `d`: the frame document (built by rawHtmlFrameDocument
 *  — base style, meta CSP, model html stripped+verbatim, NO guard script) is
 *  encoded by the client and, on success, served with the guard head injected
 *  by injectFrameGuard below. Alphabet-strict (the
 *  client never pads; anything else is a hand-crafted URL) → 400;
 *  over-budget → 413 (the same copy readBody uses). */
export function decodeRawFrameParam(d: string | null): RawFrameDecision {
  if (d === null) return { ok: false, status: 400 };
  if (d.length > RAW_ROUTE_MAX_ENCODED) return { ok: false, status: 413 };
  if (!/^[A-Za-z0-9_-]*$/.test(d)) return { ok: false, status: 400 };
  return { ok: true, html: Buffer.from(d, 'base64url').toString('utf8') };
}

/** Inline style/script only, no subresource loads (a CSP does not stop a
 *  document sending data out — see the header). TWIN of public/answer-shapes.js's
 *  RAW_FRAME_CSP (the fallback srcdoc's meta) — frame-route.test.ts pins the
 *  two copies identical. */
export const RAW_FRAME_RESOURCE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'";
export const RAW_FRAME_CSP_HEADER =
  RAW_FRAME_RESOURCE_CSP + "; sandbox allow-scripts; frame-ancestors 'self'";
export const RAW_FRAME_REFUSAL_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; sandbox; frame-ancestors 'self'";
export const RAW_FRAME_SERVE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'content-security-policy': RAW_FRAME_CSP_HEADER,
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
});
export const RAW_FRAME_REFUSAL_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'content-security-policy': RAW_FRAME_REFUSAL_CSP,
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
});
export const RAW_FRAME_REFUSAL_TEXT = 'This custom view will appear after the app refreshes.';
export const RAW_FRAME_REFUSAL_HTML =
  '<!doctype html><html><head><meta charset="utf-8"><style>' +
  ':root{color-scheme:light dark}html,body{margin:0;background:transparent;' +
  'color:canvastext;font:14px/1.5 system-ui,sans-serif}p{margin:12px}' +
  '</style></head><body><p>' + RAW_FRAME_REFUSAL_TEXT + '</p></body></html>';

export type RawFrameVerdict =
  | { kind: 'serve'; status: 200; html: string }
  | { kind: 'refuse'; status: 400 | 401 | 403 | 405 | 413 };
export interface RawFrameRequest {
  method: string;
  query: URLSearchParams;
  secFetchDest: string | undefined;
  ticketKey: Buffer;
  nowSeconds: number;
  /** The WebRTC exit-guard script body (server.ts readFileSync's
   *  public/frame-guard.js at startup and passes it here — the decision
   *  layer stays pure: text in, verdict out). Injected into the served
   *  document AFTER ticket verification. */
  frameGuard?: string;
}

/** Insert the guard script into a builder-shaped frame document, immediately
 *  after its CSP meta — the exact position the guard used to occupy when it
 *  rode inside `d`, still in the head before any model html. The head prefix
 *  always precedes the body, so the first match is the head's own meta even
 *  if the model html carried the same literal. U-EXFIL round 4 (2026-11-27
 *  ruling 05:27Z, binding): the guard stopped riding the client-encoded
 *  `d` (its ~7.4 KB collapsed the honest-card route budget to ~1242 raw
 *  chars); the server injects it here instead, AFTER ticket verification, so
 *  the ticket keeps binding the exact `d` the client sent. A document without
 *  the anchor (not builder output) serves verbatim — real traffic cannot
 *  produce one, since the app mints tickets only for builder `d`. */
export function injectFrameGuard(html: string, guard: string): string {
  if (!guard) return html;
  const m = /<meta http-equiv="Content-Security-Policy" content="[^"]*">/i.exec(html);
  if (!m) return html;
  const at = m.index + m[0].length;
  return html.slice(0, at) + '<script>' + guard + '</' + 'script>' + html.slice(at);
}

/** The verdict table, evaluated in order (spec 2026-11-23 section 2.2). */
export function decideRawFrame(r: RawFrameRequest): RawFrameVerdict {
  if (r.method !== 'GET') return { kind: 'refuse', status: 405 };
  if (r.query.has('token')) return { kind: 'refuse', status: 401 };
  if (typeof r.secFetchDest === 'string' && r.secFetchDest !== 'iframe') {
    return { kind: 'refuse', status: 403 };
  }
  const d = r.query.get('d');
  const decoded = decodeRawFrameParam(d);
  if (!decoded.ok) return { kind: 'refuse', status: decoded.status };
  if (!verifyFrameTicket(r.ticketKey, r.query.get('ft'), d as string, r.nowSeconds)) {
    return { kind: 'refuse', status: 401 };
  }
  return { kind: 'serve', status: 200, html: injectFrameGuard(decoded.html, r.frameGuard ?? '') };
}
