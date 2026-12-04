/**
 * Conditional GET for the JSON API (relay speed RS2, 2026-10-21). A 200 JSON
 * GET carries a weak ETag over the exact payload text; a matching
 * If-None-Match gets an empty 304. Weak, because Cloudflare rewrites or drops
 * strong ETags when it compresses the phone leg. The tag is a hash of the
 * body itself, so a 304 can never vouch for a stale body.
 */
import { createHash } from 'node:crypto';

export interface ConditionalJson {
  status: 200 | 304;
  etag: string;
  payload: string;
}

export function weakEtag(payload: string): string {
  return `W/"${createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 32)}"`;
}

export function ifNoneMatchHits(header: string | string[] | undefined, etag: string): boolean {
  if (header === undefined) return false;
  const raw = Array.isArray(header) ? header.join(',') : header;
  const ours = etag.replace(/^W\//, '');
  for (const part of raw.split(',')) {
    const tag = part.trim();
    if (tag === '*') return true;
    if (tag !== '' && tag.replace(/^W\//, '') === ours) return true;
  }
  return false;
}

export function conditionalJson(body: unknown, ifNoneMatch: string | string[] | undefined): ConditionalJson {
  const payload = JSON.stringify(body);
  const etag = weakEtag(payload);
  if (ifNoneMatchHits(ifNoneMatch, etag)) return { status: 304, etag, payload: '' };
  return { status: 200, etag, payload };
}
