/**
 * Report-only path class (the 2026-09-28 systemic-failure spec, §3.8).
 *
 * Classifies a repo-relative path into one of the "never auto-apply" classes so the
 * subsystem code-fix route (systemic detectors → RCA → censusProposals → code-fixer)
 * can never touch bot-core, a security boundary, or a data-migration file — even when
 * an operator opts a family into `auto_apply_families`. First match wins.
 */
export type ReportOnlyClass = 'bot-core' | 'security-boundary' | 'data-migration' | 'configured';

/** Operator directive 2026-10-23: a config switch that disables the three built-in classes
 *  (bot-core, security-boundary, data-migration) so the nightly self-improver may fix them —
 *  every fix is a git commit that can be reverted. The `configured` (operator report_only_paths)
 *  class is always evaluated, open or closed. */
let builtinZonesOpen = false;
export function setBuiltinZonesOpen(v: boolean): void { builtinZonesOpen = v; }
export function areBuiltinZonesOpen(): boolean { return builtinZonesOpen; }

// WP-12 residue (landing pass): the two bot-tree rows below can never match
// now that projects/telegram-bot/ is gone; emptying them cascades into the
// report-only test fixtures, so they were left byte-identical on purpose.
const BOT_CORE_EXACT = [
  'projects/telegram-bot/src/main.ts', 'projects/telegram-bot/src/lane-watchdog.ts',
  'pa/src/worker-exec.ts', 'pa/src/blackboard.ts', 'pa/src/lib/notify.ts', 'pa/src/lib/operator-output.ts',
];
const BOT_CORE_RE = /^projects\/telegram-bot\/src\/dispatch[^/]*\.ts$/i;
const SECURITY_EXACT = [
  'pa/src/lib/redact.ts', 'pa/src/secrets.ts', 'pa/src/lib/pairing-codes.ts',
  'projects/voice-inbox/src/jwt.ts', 'pa/src/lib/typesafe-client.ts',
];
const SECURITY_PREFIXES = ['pa/src/lib/auth/'];
const DATA_MIGRATION_EXACT = ['projects/voice-inbox/src/ledger.ts', 'pa/src/lib/maintenance/state.ts'];
const DATA_MIGRATION_RE = /migrat/i;

/** `path.toLowerCase()` — the ONE place case is folded, so every exact-match set below is
 *  precomputed lowercase once and every entry point runs its match through this. Windows
 *  paths are case-insensitive; a worker's diff or a configured report_only_paths entry
 *  must not be able to evade the class by spelling a path in a different case
 *  (2026-09-28 orchestrator addendum — `PA/SRC/...` previously slipped past every check here). */
function lc(p: string): string { return p.toLowerCase(); }

const BOT_CORE_EXACT_LC = new Set(BOT_CORE_EXACT.map(lc));
const SECURITY_EXACT_LC = new Set(SECURITY_EXACT.map(lc));
const SECURITY_PREFIXES_LC = SECURITY_PREFIXES.map(lc);
const DATA_MIGRATION_EXACT_LC = new Set(DATA_MIGRATION_EXACT.map(lc));

/** Exported for the code-fixer's subsystem brief (§5.7 item 5) — every report-only path named
 *  as "forbidden" text, without duplicating these lists in code-fixer.ts. Not used for matching
 *  (isReportOnlyPath matches case-insensitively via the *_LC sets above). */
export const REPORT_ONLY_EXACT_PATHS: readonly string[] = [...BOT_CORE_EXACT, ...SECURITY_EXACT, ...DATA_MIGRATION_EXACT];
export const REPORT_ONLY_PREFIXES: readonly string[] = [...SECURITY_PREFIXES];
export const REPORT_ONLY_PATTERN_NOTES: readonly string[] = ["any path containing 'migrat'"];

/** Forward slashes, leading './' stripped (code-fixer's normalizePath rule). */
export function normalizeRepoPath(p: string): string { return p.replace(/\\/g, '/').replace(/^\.\//, ''); }

/** First match wins: bot-core, security-boundary, data-migration, then `extra`
 *  (exact path, or a directory prefix when the entry ends with '/') ⇒ 'configured'.
 *  Matching is case-insensitive throughout (Windows paths are case-insensitive). */
export function isReportOnlyPath(path: string, extra: readonly string[] = []): ReportOnlyClass | null {
  const p = normalizeRepoPath(path);
  const pLc = lc(p);

  if (!builtinZonesOpen) {
    if (BOT_CORE_EXACT_LC.has(pLc) || BOT_CORE_RE.test(p)) return 'bot-core';
    if (SECURITY_EXACT_LC.has(pLc) || SECURITY_PREFIXES_LC.some((prefix) => pLc.startsWith(prefix))) return 'security-boundary';
    if (DATA_MIGRATION_EXACT_LC.has(pLc) || DATA_MIGRATION_RE.test(p)) return 'data-migration';
  }

  for (const entry of extra) {
    const eLc = lc(normalizeRepoPath(entry));
    if (eLc.endsWith('/')) {
      if (pLc.startsWith(eLc)) return 'configured';
    } else if (pLc === eLc) {
      return 'configured';
    }
  }
  return null;
}

/** The analyzer's code_target guard, extracted verbatim (analyzer.ts:159-164). */
export function isSafeRepoRelPath(p: unknown): p is string {
  return typeof p === 'string'
    && /^[a-zA-Z0-9_][a-zA-Z0-9_.\-/]*$/.test(p)
    && !p.includes('..') && !p.startsWith('/') && !/^[a-zA-Z]:/.test(p);
}
