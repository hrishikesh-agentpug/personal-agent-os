/**
 * SSO login backend (telegram-elimination WP-01, SPEC §2.1): the login-kind
 * branch of `GET /api/v1/auth/callback`. A `kind:'login'` broker row (minted
 * by `GET /api/v1/auth/sso/google/start`, routes.ts) exchanges its one-time
 * code at Google's token endpoint, validates ONLY the id_token's claims (the
 * token arrived over a direct TLS exchange this server made — no local RS256
 * verify, the zero-dep `jwt.ts` convention preserved), matches the verified
 * email against the config allowlist, resolves/binds/mints a tenant, mints a
 * vi session JWT, and answers with a small same-origin page that stores the
 * session in localStorage and redirects into the app. NO token file, NO
 * answer fn, NO marker file — no worker is waiting and the ledger must never
 * see Google tokens.
 *
 * Fully dependency-injected (the module's established convention): every
 * external effect — reading secrets, the HTTP token POST, the clock, tenant
 * resolution and session creation — arrives on `SsoLoginDeps`, so this module
 * is unit-testable without the filesystem, the network, or a real provider.
 */

import type Database from 'better-sqlite3';
import { createSession } from './identity.js';
import {
  AUTH_PAGE_FAIL,
  type AuthCallbackResult,
} from './auth-callback.js';
import { getProviderConfig, isScriptHttpProvider, type AuthRequestRow } from './auth-providers.js';

/** Injected collaborators for `handleSsoLoginCallback`. Production wiring
 *  lives in routes.ts (readSecret via oauth-mint.ts's `readSecretKey` against
 *  `<PA_HOME>/secrets.env`, the real `fetch`, tenant resolution and session
 *  creation from identity.ts). */
export interface SsoLoginDeps {
  readSecret: (key: string) => string | undefined;
  fetchFn: typeof fetch;
  now: () => Date;
  resolveSsoTenant: (
    db: Database.Database,
    principal: { sub: string; email: string; name?: string },
    role: 'operator' | 'member'
  ) => string;
  createSession: typeof createSession;
  config: { sessionTtlHours: number };
  /** The `voice_inbox.sso.allowlist` rows (emails stored lowercased). An
   *  EMPTY array refuses every login — fail closed. */
  allowlist: ReadonlyArray<{ email: string; role: 'operator' | 'member' }>;
}

/** The success page: stores the minted vi session JWT + tenant id in
 *  localStorage, then lands in the app. Values are JSON-stringified into the
 *  script (never string-concatenated raw), wrapped in the same shell as the
 *  other auth pages, with a plain <noscript> line for the no-JS case. */
export function authPageLoginOk(token: string, tenantId: string): string {
  return (
    '<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light dark">' +
    '<title>Signed in</title>' +
    '<body style="font:16px system-ui;padding:2rem">' +
    '<noscript>Sign-in complete — open the app.</noscript>' +
    `<script>try{localStorage.setItem('vi.session_token', ${JSON.stringify(token)});` +
    `localStorage.setItem('vi.tenant_id', ${JSON.stringify(tenantId)});}catch(e){}location.replace('/');</script>`
  );
}

/** The failure arm — the exact `AUTH_PAGE_FAIL` shape every other callback
 *  refusal answers with (imported from auth-callback.ts; no second page). */
function fail(): AuthCallbackResult {
  return { status: 400, html: AUTH_PAGE_FAIL };
}

/** Mark + remember the row's next status through the caller-supplied writer. */
function markCancelled(row: AuthRequestRow, markRow: (row: AuthRequestRow) => void): void {
  markRow({ ...row, status: 'cancelled' });
}

/**
 * Base64url-decode the middle segment of a compact JWT and lift the claims
 * this flow acts on. NO signature check: the token arrived over a direct TLS
 * exchange this server made. Returns undefined on any malformed input —
 * callers treat that as a refusal, never a throw.
 */
export function parseIdTokenClaims(idToken: string): {
  sub: string;
  email: string;
  emailVerified: boolean;
  name?: string;
  aud: unknown;
  iss: string;
  exp: number;
  iat: number;
} | undefined {
  if (typeof idToken !== 'string') return undefined;
  const parts = idToken.split('.');
  if (parts.length !== 3) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const claims = parsed as Record<string, unknown>;
  if (typeof claims['iss'] !== 'string' || typeof claims['exp'] !== 'number' || typeof claims['iat'] !== 'number') {
    return undefined;
  }
  const emailVerified = claims['email_verified'] === true;
  const out: {
    sub: string;
    email: string;
    emailVerified: boolean;
    name?: string;
    aud: unknown;
    iss: string;
    exp: number;
    iat: number;
  } = {
    sub: typeof claims['sub'] === 'string' ? claims['sub'] : '',
    email: typeof claims['email'] === 'string' ? claims['email'] : '',
    emailVerified,
    aud: claims['aud'],
    iss: claims['iss'],
    exp: claims['exp'],
    iat: claims['iat'],
  };
  if (typeof claims['name'] === 'string' && claims['name'].length > 0) out.name = claims['name'];
  return out;
}

/**
 * The load-bearing id_token checks (SPEC §2.1): audience matches this flow's
 * client id, issuer is Google's, the token is time-sane, and the email is
 * present AND verified — the allowlist match must never trust an unverified
 * address. 'ok' or `{ error }`; never throws.
 */
export function validateIdTokenClaims(
  claims: ReturnType<typeof parseIdTokenClaims>,
  clientId: string,
  nowMs: number
): 'ok' | { error: string } {
  if (!claims) return { error: 'id_token unparsable' };
  const nowSec = nowMs / 1000;
  const audOk =
    claims.aud === clientId ||
    (Array.isArray(claims.aud) && (claims.aud as unknown[]).includes(clientId));
  if (!audOk) return { error: 'aud mismatch' };
  if (claims.iss !== 'https://accounts.google.com' && claims.iss !== 'accounts.google.com') {
    return { error: 'iss mismatch' };
  }
  if (typeof claims.exp !== 'number' || !(claims.exp + 60 > nowSec)) return { error: 'token expired' };
  if (typeof claims.iat !== 'number' || claims.iat > nowSec + 300) return { error: 'iat in the future' };
  if (typeof claims.sub !== 'string' || claims.sub.length === 0) return { error: 'sub missing' };
  if (typeof claims.email !== 'string' || claims.email.length === 0) return { error: 'email missing' };
  if (claims.emailVerified !== true) return { error: 'email not verified' };
  return 'ok';
}

/**
 * The ordered login-kind callback (SPEC §2.1): exchange → id_token claim
 * validation → allowlist match → tenant resolve → session mint → answered
 * row + the storage page. Every refusal marks the row `cancelled` and
 * answers the exact fail page; NO token file, NO marker file, NO answerFn —
 * no worker is waiting and the ledger must never see Google tokens.
 */
export async function handleSsoLoginCallback(
  row: AuthRequestRow,
  code: string | null,
  deps: SsoLoginDeps,
  db: Database.Database,
  markRow: (row: AuthRequestRow) => void
): Promise<AuthCallbackResult> {
  // Secrets first (CB-LOGIN-8): an absent client id/secret refuses BEFORE any
  // fetch — the server never even talks to Google unconfigured.
  const clientId = deps.readSecret('GOOGLE_SSO_CLIENT_ID');
  const clientSecret = deps.readSecret('GOOGLE_SSO_CLIENT_SECRET');
  if (!clientId || !clientSecret) {
    markCancelled(row, markRow);
    return fail();
  }

  // (a) Exchange the one-time code at the provider config's token endpoint.
  const config = getProviderConfig(row.provider);
  if (!config || !isScriptHttpProvider(config)) {
    markCancelled(row, markRow);
    return fail();
  }
  const body = new URLSearchParams();
  body.set('grant_type', 'authorization_code');
  body.set('code', code ?? '');
  body.set('redirect_uri', row.redirect_uri ?? '');
  body.set('client_id', clientId);
  body.set('client_secret', clientSecret);
  body.set('code_verifier', row.code_verifier ?? '');
  let tokens: Record<string, unknown>;
  try {
    const resp = await deps.fetchFn((config.exchange as { token_url: string }).token_url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (!resp.ok) {
      markCancelled(row, markRow);
      return fail();
    }
    const parsed: unknown = await resp.json();
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      markCancelled(row, markRow);
      return fail();
    }
    tokens = parsed as Record<string, unknown>;
  } catch {
    markCancelled(row, markRow);
    return fail();
  }

  // (b) Require + validate the id_token claims.
  if (typeof tokens['id_token'] !== 'string') {
    markCancelled(row, markRow);
    return fail();
  }
  const claims = parseIdTokenClaims(tokens['id_token']);
  const verdict = validateIdTokenClaims(claims, clientId, deps.now().getTime());
  if (verdict !== 'ok') {
    markCancelled(row, markRow);
    return fail();
  }

  // (c) Allowlist — case-insensitive email match; an empty allowlist refuses
  // every login (fail closed).
  const email = claims!.email.toLowerCase();
  const allowed = deps.allowlist.find((entry) => entry.email === email);
  if (!allowed) {
    markCancelled(row, markRow);
    return fail();
  }

  // (d) Tenant resolve / bind / mint.
  const tenantId = deps.resolveSsoTenant(db, { sub: claims!.sub, email: claims!.email, name: claims!.name }, allowed.role);

  // (e) The vi session.
  const { token } = deps.createSession(db, tenantId, deps.config.sessionTtlHours, deps.now);

  // (f) Answered — no token file, no answerFn, no marker file.
  markRow({ ...row, status: 'answered' });

  // (g) Same-origin storage page.
  return { status: 200, html: authPageLoginOk(token, tenantId) };
}
