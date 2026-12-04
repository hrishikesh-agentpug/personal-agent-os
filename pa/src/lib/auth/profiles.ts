/**
 * `~/.pa/auth-profiles.yaml` — provider profiles learned via `pa auth learn`
 * (auth broker Phase A, 2026-09-10 build spec §3.3). Top-level map keyed by
 * provider name.
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { paHome } from '../../paths.js';
import { log } from '../log.js';
import { atomicWriteSync } from './store.js';
import type { AuthShape } from './shapes.js';
import type { CredFileProbe } from './provider-registry.js';

export function authProfilesPath(): string {
  return join(paHome(), 'auth-profiles.yaml');
}

export interface AuthProfile {
  shape: AuthShape;
  command: string;
  env?: string;
  credential_path?: string;
  expires_days?: number;
  notes?: string;
  learned_at: string;
  // Phase-B driver fields (2026-09-23 relogin wave) — all optional and
  // additive; a row carrying `driver` can fully describe a re-login flow
  // and wins over the seeded `CLI_AUTH_PROFILES` registry row
  // (`provider-registry.ts`). Mirrors `CliAuthProfile` verbatim.
  driver?: 'device-flow' | 'stdin-answer' | 'token-env' | 'local-only';
  argv?: string[];
  status_probe?: { argv: string[]; ok_re: string };
  url_re?: string;
  code_re?: string;
  prompt_re?: string;
  env_var?: string;
  prompt_template?: string;
  // 2026-09-28 wave (agy phone-reauth spec §2c) — additive, mirrors §2a:
  cred_file?: CredFileProbe;
  dead_re?: string;
  quota_re?: string; // 2026-10-06 — mirrors CliAuthProfile
  clean_exit_authed?: boolean; // 2026-10-06 — mirrors CliAuthProfile
  redrive_max?: number;
  widget_expires_seconds?: number;
  stderr_capture?: boolean;
  input_channel?: 'stdin' | 'console'; // 'console' ⇒ answer goes via Windows console input buffer (WriteConsoleInput), not the stdin pipe — binaries whose paste prompt reads the console (agy) can never see a pipe write
  clears_cooldown_for?: string[];
  // 2026-09-30 wave (signin-notify-family spec §0) — credential-family
  // grouping: `credential_family` names the shared credential store,
  // `family_driver` marks the member whose relogin drives the whole family,
  // `auto_relogin` gates the proactive auto-trigger. Mirrors `CliAuthProfile`.
  credential_family?: string;
  family_driver?: boolean;
  auto_relogin?: boolean;
}

export type AuthProfilesStore = Record<string, AuthProfile>;

/** Fail-to-empty on a missing or unparseable file — one `warn`, never throws. */
export function loadProfiles(): AuthProfilesStore {
  const path = authProfilesPath();
  if (!existsSync(path)) return {};
  try {
    const parsed: unknown = parse(readFileSync(path, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as AuthProfilesStore;
    }
    return {};
  } catch (err) {
    log('warn', 'auth-profiles', 'failed to parse auth-profiles.yaml, treating as empty', {
      error: err instanceof Error ? err.message : String(err),
    });
    return {};
  }
}

/** Supersede-by-key: an existing provider row is replaced WHOLE, never merged. */
export function upsertProfile(name: string, profile: AuthProfile): void {
  const store = loadProfiles();
  store[name] = profile;
  mkdirSync(paHome(), { recursive: true });
  atomicWriteSync(authProfilesPath(), stringify(store));
}
