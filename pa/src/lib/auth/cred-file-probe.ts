/**
 * `evaluateCredFile` — the C7 no-spawn credential probe (agy phone-reauth
 * wave, 2026-09-28 spec §2e). Reports 'fresh' | 'stale' from a CLI's on-disk
 * credential file WITHOUT ever spawning the CLI: a spawn-based probe can
 * trigger login UI (agy prints its OAuth challenge on ANY unauthed
 * invocation), so freshness is evaluated from the file itself.
 *
 * Every failure mode resolves to 'stale' (proceed to re-auth): a missing or
 * unreadable file is exactly the re-auth case, and 'fresh' is returned only
 * after a real expiry comparison — never on a parse fallback.
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { CredFileProbe } from './provider-registry.js';

export type CredVerdict = 'fresh' | 'stale';

const DEFAULT_SKEW_MS = 60_000;

function expandHome(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/') || path.startsWith('~\\')) {
    return join(homedir(), path.slice(2));
  }
  return path;
}

function defaultRead(path: string): string | undefined {
  try {
    return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The verdict rules, verbatim from spec §2e:
 *  - missing file / read failure / JSON.parse throw ⇒ 'stale'
 *  - `expiry_field` absent from the probe ⇒ 'stale' (nothing to evaluate —
 *    'fresh' is NEVER returned without an expiry comparison)
 *  - `expiry_field` present but its value not a finite number ⇒ 'stale'
 *  - `now < value − skew` ⇒ 'fresh', else 'stale' (skew default 60 s)
 * Pure + injected — the only fs access lives in `defaultRead`; never throws.
 */
export function evaluateCredFile(
  probe: CredFileProbe,
  now: number = Date.now(),
  readFile: (path: string) => string | undefined = defaultRead
): CredVerdict {
  try {
    const raw = readFile(expandHome(probe.path));
    if (raw === undefined) return 'stale';
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return 'stale';
    }
    if (!probe.expiry_field) return 'stale';
    const value =
      parsed !== null && typeof parsed === 'object'
        ? (parsed as Record<string, unknown>)[probe.expiry_field]
        : undefined;
    if (typeof value !== 'number' || !Number.isFinite(value)) return 'stale';
    const skew =
      typeof probe.expiry_skew_ms === 'number' && Number.isFinite(probe.expiry_skew_ms)
        ? probe.expiry_skew_ms
        : DEFAULT_SKEW_MS;
    return now < value - skew ? 'fresh' : 'stale';
  } catch {
    return 'stale';
  }
}
