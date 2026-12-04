/**
 * POST /api/v1/pair gate. The loopback socket + loopback Host checks in
 * routes.ts are NOT sufficient on their own: the Cloudflare relay poller and
 * `tailscale serve` both proxy internet clients from a loopback socket with a
 * loopback-looking Host. So the route is closed whenever Google SSO is
 * configured for the deployment (a non-empty `ssoAllowlist`); such
 * deployments onboard through Google sign-in or the on-box `pa pair` CLI,
 * which writes pairing codes directly and never uses this route. A fresh
 * install without SSO onboards through this route or the on-box `pa pair`
 * CLI.
 */
import type { VoiceInboxConfig } from './config.js';

export function pairGateOpen(config: Pick<VoiceInboxConfig, 'ssoAllowlist'>): boolean {
  const list = config.ssoAllowlist;
  return !(Array.isArray(list) && list.length > 0);
}
