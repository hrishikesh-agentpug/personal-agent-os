import type { ApiRequest, ApiResponse } from './routes.js';
import { resolveJwtSecret } from './identity.js';
import { decodeRawFrameParam, deriveFrameTicketKey, mintFrameTicket, FRAME_TICKET_TTL_S } from './frame-route.js';

export const FRAME_TICKETS_MAX_BATCH = 16; // twin of public/app.js

/** POST /api/v1/frames/tickets (below the session gate). Pure dispatch on rest. */
export function handleFrameTicketRoute(
  req: ApiRequest, method: string, rest: string[], tenantId: string, now?: () => Date,
): ApiResponse {
  const err = (status: number, error: string): ApiResponse => ({ status, body: { ok: false, error } });
  if (!(rest.length === 2 && rest[0] === 'frames' && rest[1] === 'tickets')) return err(404, 'not found');
  if (method !== 'POST') return err(405, 'method not allowed');
  let parsed: unknown;
  try { parsed = JSON.parse(req.body.toString('utf8')); } catch { return err(400, 'invalid json'); }
  const frames = parsed !== null && typeof parsed === 'object' ? (parsed as { frames?: unknown }).frames : undefined;
  if (!Array.isArray(frames) || frames.length === 0) return err(400, 'frames must be a non-empty list');
  if (frames.length > FRAME_TICKETS_MAX_BATCH) return err(400, 'too many frames');
  const key = deriveFrameTicketKey(resolveJwtSecret());
  const nowSeconds = Math.floor((now ?? (() => new Date()))().getTime() / 1000);
  const tickets = frames.map((d) =>
    typeof d === 'string' && decodeRawFrameParam(d).ok ? mintFrameTicket(key, d, tenantId, nowSeconds) : '');
  return { status: 200, body: { ok: true, ttl_s: FRAME_TICKET_TTL_S, tickets } };
}
