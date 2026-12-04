/**
 * Member-tenant secret allowlist (member gates wave, 2026-11-23; operator
 * decision: every account uses the SAME AI CLI logins, but a member's worker
 * never carries the operator's personal secrets).
 *
 * DEFAULT-DENY: a member dispatch receives ONLY the keys below out of the
 * secrets map. Each key is here because an AI CLI reads it to authenticate or
 * launch (evidence in plans/2026-11-23-member-gates-REPORT.md):
 *  - ZHIPU_API_KEY            zclaude.bat refuses to start without it and maps
 *                             it to ANTHROPIC_AUTH_TOKEN.
 *  - TAVILY_API_KEY           zclaude/kgzclaude web search (not personal).
 *  - CLAUDE_CODE_GIT_BASH_PATH  Claude Code on Windows locates bash through it
 *                             at launch (a tool path, not personal).
 * NOT admitted: OPENAI_API_KEY (codex signs in through ~/.codex/auth.json,
 * auth_mode chatgpt; the key is null and absent from secrets.env), and every key
 * read only by skill scripts / git hooks / pa-side code, never by
 * a CLI at launch): GEMINI_CMD, AGY_CMD, CLAUDE_CMD, GEMINI_OAUTH_CLIENT_ID/
 * SECRET (refresh_gemini_token.py), GROQ_API_KEY (pa-side glance/dictation).
 *
 * Profile `cli_env` (e.g. CLAUDE_CONFIG_DIR) is NOT a secret and is merged by
 * worker-exec after process.env — this module never touches it.
 */

export const MEMBER_SECRET_ALLOWLIST: readonly string[] = [
  'ZHIPU_API_KEY',
  'TAVILY_API_KEY',
  'CLAUDE_CODE_GIT_BASH_PATH',
];

/** Personal keys that may ALSO sit in a server's process.env (the base-env
 *  spread in worker-exec would carry them past a secrets-map filter). Blanked
 *  for member dispatches in addition to every non-allowlisted secrets key. */
export const PERSONAL_ENV_KEYS: readonly string[] = [
  'CREDIT_CARD_PASSWORDS',
  'PA_BACKUP_PASSPHRASE',
  'COROS_EMAIL',
  'COROS_PASSWORD',
  'STRAVA_CLIENT_ID',
  'STRAVA_CLIENT_SECRET',
  'STRAVA_REFRESH_TOKEN',
  'BRIEF_STATEMENT_EXAMPLE_SENDER',
  'BRIEF_STATEMENT_EXAMPLE_SUBJECT',
  'BRIEF_STATEMENT_PROVIDER',
  'BRIEF_STATEMENT_SENDER_NAMES',
  'PORTFOLIO_CONTEXT_OWNER',
  'PA_USER_NAME',
  'PA_ALERTS_CHAT_ID',
  'PA_ALERTS_THREAD_ID',
  'PA_PLANS_DRIVE_FOLDER_ID',
  'OBSIDIAN_BRIEFS_DIR',
  'GOOGLE_AUTH_REDIRECT_URI',
  'GEMINI_OAUTH_CLIENT_ID',
  'GEMINI_OAUTH_CLIENT_SECRET',
  'GROQ_API_KEY',
  'TYPESAFE_API_KEY',
  // Server credentials (verifier 2026-11-23): the voice-inbox session-signing
  // secret can be supplied by env (identity.ts JWT_SECRET_ENV) and would let a
  // member worker mint an operator session; the relay/SSO/gateway/Cloudflare
  // tokens are server-side only. Blanked whether or not secrets.env holds them.
  'VOICE_INBOX_JWT_SECRET',
  'VOICE_INBOX_RELAY_SECRET',
  'GOOGLE_SSO_CLIENT_SECRET',
  'PA_GATEWAY_ENROL_TOKEN',
  'CF_API_TOKEN',
  'CF_RELAY_API_TOKEN',
  // Two-root isolation (SPEC §5.5 / WP-19 member half, 2026-11-25): the
  // dispatching process's ambient PA_PROFILE_ROOT / PA_FRAMEWORK_ROOT would
  // ride the worker-exec base-env spread into a member worker and point it at
  // the operator's roots. Member env stays default-deny — a member spawn gets
  // NEITHER root key (G19).
  'PA_PROFILE_ROOT',
  'PA_FRAMEWORK_ROOT',
];

/** The secrets map reduced to the member allowlist. Pure; never mutates. */
export function filterSecretsForMember(secrets: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of MEMBER_SECRET_ALLOWLIST) {
    if (typeof secrets[key] === 'string') out[key] = secrets[key];
  }
  return out;
}

/** `{KEY: ''}` for every non-allowlisted personal key present in `baseEnv`
 *  (the dispatching process's own environment) — applied through the per-hop
 *  `getEnv` hook, which lands AFTER the base-env spread, so an ambient copy of
 *  a personal secret never reaches a member worker. Keys absent from the base
 *  env are NOT added (no new empty vars on a clean host). */
export function memberEnvBlanks(
  secrets: Record<string, string>,
  baseEnv: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): Record<string, string> {
  const allowed = new Set(MEMBER_SECRET_ALLOWLIST);
  const out: Record<string, string> = {};
  for (const key of new Set([...Object.keys(secrets), ...PERSONAL_ENV_KEYS])) {
    if (allowed.has(key)) continue;
    if (baseEnv[key] !== undefined) out[key] = '';
  }
  return out;
}
