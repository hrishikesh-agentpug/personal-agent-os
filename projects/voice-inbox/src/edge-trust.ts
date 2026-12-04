/**
 * Edge trust (cloud-gateway contract 1): the ONE reader for where a request
 * came from. The relay poller stamps every forwarded request with its public
 * origin (header owned by relay/protocol.js, overwriting any inbound copy),
 * so `via === 'relay'` marks relay traffic and everything else is direct.
 * A direct client may forge the stamp, which only restricts that client.
 */

import { RELAY_ORIGIN_HEADER } from '../relay/protocol.js';

export type EdgeVia = 'relay' | 'direct';

export interface EdgeFacts {
  via: EdgeVia;
  authority: string;
}

/** One reader for where a request came from. `via` is 'relay' iff the stamp is
 *  present and non-empty (the poller overwrites it, so relay traffic cannot
 *  strip it; a direct client may add it, which only restricts that client).
 *  `authority` = the stamp's host[:port] lowercased when via==='relay'
 *  ('' when the stamp is not an http(s) origin), else the Host header trimmed
 *  and lowercased ('' when absent). */
export function edgeFactsOf(headers: Record<string, string | string[] | undefined>): EdgeFacts {
  const raw = headers[RELAY_ORIGIN_HEADER];
  const stamp = Array.isArray(raw) ? raw[0] : raw;
  if (typeof stamp === 'string' && stamp.length > 0) {
    try {
      const url = new URL(stamp);
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        return { via: 'relay', authority: url.host.toLowerCase() };
      }
    } catch {
      /* not a URL — relay with no authority */
    }
    return { via: 'relay', authority: '' };
  }
  const hostRaw = headers['host'];
  const host = Array.isArray(hostRaw) ? hostRaw[0] : hostRaw;
  return {
    via: 'direct',
    authority: typeof host === 'string' ? host.trim().toLowerCase() : '',
  };
}

export { RELAY_ORIGIN_HEADER };
