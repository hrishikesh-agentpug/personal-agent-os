/**
 * Descriptor publish (cloud-gateway WP-05, SPEC contract 3): at vi start,
 * after server.listen, fire-and-forget (only when `voice_inbox.gateway`
 * exists and `publish` is true) POST this instance's descriptor to
 * `<gateway.url>/api/instances/<instance_id>/descriptor` with the enrol
 * token from `<PA_HOME>/secrets.env`. Retries after 5 s / 30 s / 120 s on a
 * network error or a 5xx; NO retry on a 4xx. Exactly one result line on
 * stdout:
 *   `voice-inbox: gateway descriptor published (<instance_id>)`
 *   `voice-inbox: gateway descriptor not published (<reason>)`
 *
 * The descriptor carries NO `owner` (DP-5c): the owner link lives only in
 * the gateway's enrol index, written by gateway_setup.mjs from the personal
 * home — a descriptor carrying `owner` would be refused by the gateway as
 * `invalid descriptor` anyway (validateDescriptor: unknown-key:owner).
 */

import { join } from 'node:path';
import {
  DESCRIPTOR_VERSION,
  ENROL_SECRET_KEY,
  descriptorPath,
  validateDescriptor,
} from '../relay/gateway-protocol.js';
import { paHome, type VoiceInboxConfig } from './config.js';
import { readSecretKey } from './oauth-mint.js';

export type PublishReason =
  | 'no-enrol-token'
  | `invalid-descriptor:${string}`
  | `http-${number}`
  | 'network';

/** Every publish attempt is bounded at 5 s (RECHECK-1, WP-05 verify finding
 * 2) — the same seam as the pass door's 5 s JWKS fetch. A wedged gateway
 * socket must fail the attempt (and ride the retry ladder as `network`),
 * never hang the fire-and-forget publish on undici's 300 s default. */
export const PUBLISH_FETCH_TIMEOUT_MS = 5_000;

/** Build this instance's descriptor (contract 3 shape; grants = the
 * `ssoAllowlist` in config order). `validateDescriptor` gates the result:
 * an invalid descriptor (an empty allowlist ⇒ `invalid-descriptor:grants`)
 * never publishes. */
export function buildDescriptor(
  config: VoiceInboxConfig,
  nowIso: string
): { ok: true; descriptor: object } | { ok: false; reason: PublishReason } {
  const gw = config.gateway;
  if (!gw) return { ok: false, reason: 'invalid-descriptor:config' };
  const descriptor = {
    v: DESCRIPTOR_VERSION,
    instance_id: gw.instanceId,
    label: gw.label,
    direct_origin: gw.directOrigin,
    relay_origin: gw.relayOrigin ?? null,
    grants: (config.ssoAllowlist ?? []).map((e) => ({ email: e.email, role: e.role })),
    published_at: nowIso,
  };
  const verdict = validateDescriptor(descriptor);
  if (verdict !== 'ok') return { ok: false, reason: `invalid-descriptor:${verdict.error}` };
  return { ok: true, descriptor };
}

/** The publish itself: token check → descriptor build → the retried POST.
 * All deps are injectable (tests); production wiring is
 * `startDescriptorPublish`. A final 5xx after the full ladder reports
 * `http-<status>`; a final network error reports `network`. */
export async function publishDescriptor(
  config: VoiceInboxConfig,
  deps: {
    fetchFn: typeof fetch;
    readSecret: (key: string) => string | undefined;
    sleep: (ms: number) => Promise<void>;
    nowIso: () => string;
  }
): Promise<'published' | PublishReason> {
  const gw = config.gateway;
  if (!gw) return 'invalid-descriptor:config';
  const token = deps.readSecret(ENROL_SECRET_KEY);
  if (!token) return 'no-enrol-token';
  const built = buildDescriptor(config, deps.nowIso());
  if (!built.ok) return built.reason;
  const url = gw.url + descriptorPath(gw.instanceId);
  const backoffs = [5_000, 30_000, 120_000];
  for (let attempt = 0; ; attempt += 1) {
    if (attempt > 0) await deps.sleep(backoffs[attempt - 1]);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), PUBLISH_FETCH_TIMEOUT_MS);
    try {
      const res = await deps.fetchFn(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(built.descriptor),
        signal: ac.signal,
      });
      if (res.ok) return 'published';
      if (res.status >= 500 && attempt < backoffs.length) continue;
      return `http-${res.status}`;
    } catch {
      // A timeout abort surfaces here as a network error and rides the same
      // ladder — a 5xx-ladder-shaped stall becomes `network` at the end.
      if (attempt < backoffs.length) continue;
      return 'network';
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Production wiring: fire-and-forget at vi start. Never throws — a fault
 * anywhere degrades to the one `not published (<reason>)` line. */
export function startDescriptorPublish(config: VoiceInboxConfig): void {
  try {
    const gw = config.gateway;
    if (!gw || !gw.publish) return;
    void publishDescriptor(config, {
      fetchFn: fetch.bind(globalThis),
      readSecret: (key: string) => readSecretKey(join(paHome(), 'secrets.env'), key),
      sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
      nowIso: () => new Date().toISOString(),
    })
      .then((result) => {
        if (result === 'published') {
          console.log(`voice-inbox: gateway descriptor published (${gw.instanceId})`);
        } else {
          console.log(`voice-inbox: gateway descriptor not published (${result})`);
        }
      })
      .catch(() => {
        try {
          console.log(`voice-inbox: gateway descriptor not published (network)`);
        } catch {
          /* logging must never throw either */
        }
      });
  } catch {
    /* never throws */
  }
}
