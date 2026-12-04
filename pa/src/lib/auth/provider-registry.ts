/**
 * The seeded CLI re-login provider registry (auth-broker Phase B, 2026-09-23
 * spec WP-2). Each row describes HOW a fleet CLI re-authenticates so the
 * relogin driver (`relogin-driver.ts`) can run its login command and bridge
 * the exchange to `pa auth` — phone-completable where the flow allows it.
 *
 * Every row below was verified against a LIVE probe or the CLI's own
 * wrapper/help output on 2026-09-23 — none are assumed (spec table).
 *
 * Deliberately ABSENT:
 *  - `kgclaude` — its key is session-ephemeral, auto-resolved by
 *    `kgclaude-resolve.py` per run; there is nothing to re-login.
 *  - `opencode` — not verified and not in the intake's fleet list; if a
 *    later wave adds it and its flow turns out to be localhost-redirect, it
 *    lands as a `local-only`/`requires_local_browser` row like agy.
 *
 * Learned rows in `~/.pa/auth-profiles.yaml` (Phase A `pa auth learn` store)
 * take precedence over seeds — `resolveCliAuthProfile` returns the learned
 * row mapped onto `CliAuthProfile` whenever it describes a driver; a
 * Phase-A row without driver fields yields the seed (its fields merge over
 * the seed field-by-field so a partial learned row still wins on what it
 * sets — the "learned row wins" contract applied per-field, never silently
 * dropping a verified seed regex the learned row doesn't mention).
 *
 * 2026-09-28 evidence correction (agy phone-reauth spec): agy's row was
 * seeded `local-only` on the premise that its re-consent is a localhost
 * redirect. The 09-27 production specimen (app.log.jsonl:3709) disproved
 * that — agy prints a HOSTED accounts.google.com URL (redirect_uri=
 * antigravity.google/oauth-callback) plus a paste-code prompt on ANY
 * unauthed invocation: the stdin-answer shape. `agy login` was also shown
 * not to exist (binary strings + `agy.exe --help`, both 2026-09-28 — the
 * `agy login` instruction in rate-limits.ts/worker-exec.ts was wrong and is
 * corrected in the same wave). agy's sign-in is one Google account; the
 * Antigravity CLI keeps the credential in the OS keyring.
 */

import { loadProfiles, type AuthProfile } from './profiles.js';

export interface CredFileProbe {
  path: string; // '~' expands to os.homedir()
  expiry_field?: string; // top-level JSON key holding epoch-ms expiry
  expiry_skew_ms?: number; // default 60_000
}

export interface CliAuthProfile {
  provider: string; // registry key
  driver: 'device-flow' | 'stdin-answer' | 'token-env' | 'local-only';
  shape: 'S2' | 'S3' | 'S4'; // widget shown (device-flow=S2, stdin-answer=S3|S4, token-env=S4)
  argv?: string[]; // login command (no shell parsing — argv array)
  status_probe?: { argv: string[]; ok_re: string }; // exit-0 + regex → already logged in
  url_re?: string; // stdin-answer: regex to capture the auth URL from child stdout
  code_re?: string; // device-flow: user-code capture
  prompt_re?: string; // stdin-answer: line pattern meaning "child is waiting for the paste"
  env_var?: string; // token-env: secrets.env key to write
  prompt_template?: string; // widget prompt; '{url}' interpolated for stdin-answer
  notes?: string; // shown verbatim in local-only output and docs
  // 2026-09-28 wave (agy phone-reauth spec §2a) — all optional, additive,
  // learned-row mirrorable:
  cred_file?: CredFileProbe; // file-based credential probe (C1) — the no-spawn freshness check
  dead_re?: string; // transcript phrase meaning "this child is dead for auth purposes"
  quota_re?: string; // transcript phrase meaning "signed in, model quota used up" ⇒ the run ends quota_exhausted (2026-10-06)
  clean_exit_authed?: boolean; // true ⇒ a URL-less stdin-answer child that exits 0 with output and no prompt_re/dead_re/quota_re match was already signed in ⇒ already_logged_in; inert without dead_re (2026-10-06)
  redrive_max?: number; // max re-spawns after iteration 1 (absent ⇒ 0)
  widget_expires_seconds?: number; // per-mint expiresSeconds override
  stderr_capture?: boolean; // merge child stderr lines into the stdout iterator
  input_channel?: 'stdin' | 'console'; // 'console' ⇒ code goes via Windows WriteConsoleInput into the child's console buffer, not the stdin pipe (2026-09-29 agy E2E: agy's paste prompt reads the console, pipe writes are silently ignored)
  clears_cooldown_for?: string[]; // workers whose auth-error bench clears on a signed-in outcome (completed/already_logged_in/quota_exhausted)
  // 2026-09-30 wave (signin-notify-family spec §0) — credential-family
  // grouping, all optional/additive/learned-row-mirrorable:
  credential_family?: string; // name of the shared credential store members of this family write
  family_driver?: boolean; // true ⇒ this member's relogin drives the whole family (one run per family, keyed on this provider)
  auto_relogin?: boolean; // true ⇒ the proactive auto-trigger may drive this member's relogin
}

export const CLI_AUTH_PROFILES: Record<string, CliAuthProfile> = {
  // `claude auth login` — hosted OAuth URL to stdout + `Paste code here if
  // prompted >` stdin read. NOT a localhost redirect — fully
  // phone-completable (verified 2026-09-23). `claude auth status` prints
  // `{"loggedIn":true,...}` (verified).
  claude: {
    provider: 'claude',
    driver: 'stdin-answer',
    shape: 'S3',
    argv: ['claude', 'auth', 'login'],
    status_probe: { argv: ['claude', 'auth', 'status'], ok_re: '"loggedIn"\\s*:\\s*true' },
    url_re: 'https://claude\\.com/cai/oauth/authorize\\S*',
    prompt_re: 'Paste code here if prompted',
    prompt_template:
      'Claude re-login — open {url} on any device, approve, then enter the code shown here.',
    notes: 'Hosted OAuth URL + paste-code; completable from the phone.',
  },

  // `codex login --device-auth` — prints `https://auth.openai.com/codex/device`
  // + a one-time user code (`TOHS-6LVK1` shape, 15-min expiry); the CLI
  // self-polls, nothing returns to stdin (verified 2026-09-23).
  // `codex login status` → `Logged in using ChatGPT` (verified).
  codex: {
    provider: 'codex',
    driver: 'device-flow',
    shape: 'S2',
    argv: ['codex', 'login', '--device-auth'],
    // Anchored to the verified output — a bare 'Logged in' substring would
    // also match a "Not Logged in"-shaped negative and skip a needed login.
    status_probe: { argv: ['codex', 'login', 'status'], ok_re: 'Logged in using ChatGPT' },
    url_re: 'https://auth\\.openai\\.com/codex/device',
    code_re: '\\b[A-Z0-9]{4}-[A-Z0-9]{5}\\b',
    prompt_template:
      'Codex re-login — open {url} on any device and enter the code shown below.',
    // 2026-10-16 auth auto-bench: a signed-in outcome clears codex's own
    // auth-error bench (rate-limits-codex.ts Rule A1 / workers.ts auth gate).
    clears_cooldown_for: ['codex'],
    notes: 'Device flow; the code is typed at the URL — stdin is never used.',
  },

  // `devin auth login --force-manual-token-flow` — "skip browser-based auth
  // and paste a token manually" (verified 2026-09-23). Where the operator
  // mints the token (app.devin.ai web UI) is UNVERIFIED from repo — the
  // CLI's own output instructs at runtime. The default `devin auth login`
  // is a localhost redirect and is deliberately NOT used.
  // `devin auth status` → `Logged in (via Devin).` (verified).
  devin: {
    provider: 'devin',
    driver: 'stdin-answer',
    shape: 'S4',
    argv: ['devin', 'auth', 'login', '--force-manual-token-flow'],
    // Anchored to the verified output — same "Not Logged in"-shape guard.
    status_probe: { argv: ['devin', 'auth', 'status'], ok_re: 'Logged in \\(via Devin\\)' },
    prompt_re: 'token',
    prompt_template:
      'Devin re-login — mint a token in the Devin web app (the login CLI prints where) and enter it here.',
    notes: 'Manual token paste; where the token is minted is unverified — the CLI instructs.',
  },

  // `zclaude` has NO login command — `zclaude.bat` requires `ZHIPU_API_KEY`
  // in the environment, sourced from `~/.pa/secrets.env` (verified
  // 2026-09-23). Re-login = mint a key at the z.ai console on the phone and
  // write it back into secrets.env. Status probe = key present.
  zclaude: {
    provider: 'zclaude',
    driver: 'token-env',
    shape: 'S4',
    env_var: 'ZHIPU_API_KEY',
    prompt_template: 'z.ai (zclaude) re-login — mint a new API key at the z.ai console and enter it here.',
    notes: 'No login command; writes ZHIPU_API_KEY into ~/.pa/secrets.env.',
  },

  // agy has NO auth subcommand (binary strings + `agy.exe --help`, both
  // 2026-09-28 — the `agy login` instruction in rate-limits.ts/worker-exec.ts
  // was wrong and is corrected in the same wave). Full re-consent fires
  // implicitly on ANY invocation while unauthed: the production specimen
  // (app.log.jsonl:3709, 2026-09-27) shows print mode printing the hosted
  // accounts.google.com URL — redirect_uri=https://antigravity.google/
  // oauth-callback (hosted, NOT localhost — the registry's old local-only
  // premise, overturned) — then `Or, paste the authorization code here and
  // press Enter` and a `Waiting for authentication (timeout 60s)` self-kill.
  // That is the stdin-answer shape (S3): the driver captures the URL,
  // mints the widget, the phone completes sign-in, the code is pasted into
  // THIS child. The 60 s window is why redrive_max exists: each child
  // death re-drives (respawn → fresh URL → the run's ONE card's link is
  // ROTATED in place) inside the run watchdog — the card is never re-minted
  // per iteration, which is what left 29 of 30 agy cards showing no usable
  // link (evergreen sign-in card, 2026-09-28). 2026-10-06: agy keeps its
  // credential in the OS keyring and authenticates from it silently at every
  // boot; ~/.gemini/oauth_creds.json is dead legacy (agy.exe has no oauth_creds
  // string), so the old cred_file probe always read stale and was removed. The
  // login child is the probe: agy prints its challenge on every unauthed
  // invocation, so clean_exit_authed reads a URL-less exit 0 with output and no
  // prompt/dead/quota text as already_logged_in, and quota_re (the CLI's own
  // quota error, the phrase rate-limits-gemini.ts Rule -1 matches; a test pins
  // both) ends the run quota_exhausted. The
  // transcript rides the error channel in stream-json mode (result.error),
  // so stderr is captured too — which stream plain -p mode prints on is
  // unverified and must not matter (D3).
  agy: {
    provider: 'agy',
    driver: 'stdin-answer',
    shape: 'S3',
    argv: ['agy', '-p', 'ok'],
    // credential_family is DECLARED here, never probed: agy keeps its credential in the OS
    // keyring (~/.gemini/oauth_creds.json is dead legacy), so there is no file state to infer
    // the family link from.
    credential_family: 'gemini',
    family_driver: true, // the one member whose relogin drives the whole gemini family
    auto_relogin: true, // the proactive auto-trigger may drive this member
    url_re: 'https://accounts\\.google\\.com/o/oauth2/\\S+',
    prompt_re: 'paste the authorization code',
    // 2026-10-06: also agy's own error channel (error:/Error:/AGY_ERROR: at line start) — any reported failure blocks the clean_exit_authed verdict.
    dead_re: 'authentication (?:timed out|failed or timed out)|Print mode: auth timed out|^[Ee]rror: |^AGY_ERROR:',
    quota_re: 'Individual quota reached',
    clean_exit_authed: true,
    redrive_max: 8,
    widget_expires_seconds: 900,
    stderr_capture: true,
    input_channel: 'console',
    clears_cooldown_for: ['agy'],
    prompt_template:
      'Sign-in needed for Antigravity — tap "Continue with Google" on this card, approve the request, then type the code it shows here.',
    notes:
      'stdin-answer/S3 since 2026-09-28 (spec plans/2026-09-28-agy-phone-reauth-SPEC.md): hosted oauth-callback, ~60 s child timeout, bounded re-drive.',
  },
};

/**
 * Map a learned `AuthProfile` row onto `CliAuthProfile`. `shape` maps only
 * when it is a driver shape (S2|S3|S4); anything else falls back to the
 * seed's shape (or S4 when there is no seed). Fields the learned row does
 * not set inherit from the seed — a learned row wins on what it says
 * without erasing verified seed detail it never mentions.
 */
function learnedToCliProfile(provider: string, row: AuthProfile, seed?: CliAuthProfile): CliAuthProfile {
  return {
    provider,
    driver: row.driver ?? seed?.driver ?? 'local-only',
    // learned wins when it carries a driver shape; S1/S5 aren't driver
    // shapes (no stdin/token surface) so those fall through to the seed.
    shape: (row.shape === 'S2' || row.shape === 'S3' || row.shape === 'S4' ? row.shape : undefined) ?? seed?.shape ?? 'S4',
    argv: row.argv ?? seed?.argv,
    status_probe: row.status_probe ?? seed?.status_probe,
    url_re: row.url_re ?? seed?.url_re,
    code_re: row.code_re ?? seed?.code_re,
    prompt_re: row.prompt_re ?? seed?.prompt_re,
    env_var: row.env_var ?? seed?.env_var,
    prompt_template: row.prompt_template ?? seed?.prompt_template,
    notes: row.notes ?? seed?.notes,
    cred_file: row.cred_file ?? seed?.cred_file,
    dead_re: row.dead_re ?? seed?.dead_re,
    quota_re: row.quota_re ?? seed?.quota_re,
    clean_exit_authed: row.clean_exit_authed ?? seed?.clean_exit_authed,
    redrive_max: row.redrive_max ?? seed?.redrive_max,
    widget_expires_seconds: row.widget_expires_seconds ?? seed?.widget_expires_seconds,
    stderr_capture: row.stderr_capture ?? seed?.stderr_capture,
    input_channel: row.input_channel ?? seed?.input_channel,
    clears_cooldown_for: row.clears_cooldown_for ?? seed?.clears_cooldown_for,
    credential_family: row.credential_family ?? seed?.credential_family,
    family_driver: row.family_driver ?? seed?.family_driver,
    auto_relogin: row.auto_relogin ?? seed?.auto_relogin,
  };
}

/**
 * The relogin driver's profile lookup: a learned row in
 * `~/.pa/auth-profiles.yaml` that describes a `driver` wins over the seed;
 * a Phase-A learned row without driver fields still resolves to the seed
 * (its fields merged over). Unknown provider → `undefined`.
 */
export function resolveCliAuthProfile(provider: string): CliAuthProfile | undefined {
  const seed = CLI_AUTH_PROFILES[provider];
  const learned = loadProfiles()[provider];
  if (!learned) return seed;
  if (!learned.driver) return seed ? learnedToCliProfile(provider, learned, seed) : undefined;
  return learnedToCliProfile(provider, learned, seed);
}

/**
 * Credential-family resolution (signin-notify-family spec, 2026-09-30):
 * resolve `provider`'s profile → its `credential_family` → scan the union
 * of seed keys then learned keys (insertion order) → return the FIRST
 * member whose RESOLVED profile (learned merge applied) carries
 * `family_driver === true` and a non-`local-only` driver. `undefined` when
 * the provider has no family or the family's driver row is absent or
 * non-drivable — callers fall back to member behavior.
 */
export function familyDriverFor(provider: string): string | undefined {
  const profile = resolveCliAuthProfile(provider);
  const family = profile?.credential_family;
  if (!family) return undefined;
  const members = new Set([...Object.keys(CLI_AUTH_PROFILES), ...Object.keys(loadProfiles())]);
  for (const member of members) {
    const resolved = resolveCliAuthProfile(member);
    if (
      resolved?.credential_family === family &&
      resolved.family_driver === true &&
      resolved.driver !== 'local-only'
    ) {
      return member;
    }
  }
  return undefined;
}

/**
 * The single source of run-key truth: a family member's relogin run is
 * keyed on the family driver's provider name (one run per credential
 * family); a driverless provider keys on itself. Every `active[...]` /
 * runs-dedup read and write resolves through this.
 */
export function runKeyFor(provider: string): string {
  return familyDriverFor(provider) ?? provider;
}
