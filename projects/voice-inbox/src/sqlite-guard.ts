/**
 * Boot guard: a regression backstop for the one-SQLite-library-per-process
 * rule (src/sqlite-driver.ts). It never refuses to boot; it logs and pages
 * `sqlite-split-hazard` once per process. Contract:
 * plans/2026-11-23-single-sqlite-per-process-SPEC.md section 4.3.
 *
 * Detection reads `require.cache` keys only (no process.report: it costs
 * seconds on first call and this runs synchronously before server.listen).
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync as nodeExistsSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { ownSqlitePackageDir } from './sqlite-driver.js';

export type SqliteGuardStage = 'boot' | 'engine-loaded';
export type SqliteGuardReason = 'ok' | 'skipped-win32' | 'second-copy-loaded' | 'pa-build-predates-fix';

export interface SqliteGuardFinding {
  stage: SqliteGuardStage;
  split: boolean;
  reason: SqliteGuardReason;
  viPackageDir: string;
  paPackageDir: string | null;
  loadedCopies: string[];
}

export interface SqliteGuardInspectDeps {
  repoRoot: string;
  platform?: NodeJS.Platform;
  viPackageDir?: () => string;
  cacheKeys?: () => string[];
  realpath?: (p: string) => string;
  existsSync?: (p: string) => boolean;
  resolvePaCopy?: () => string | null;
}

export interface SqliteGuardRunDeps extends SqliteGuardInspectDeps {
  spawnFn?: typeof nodeSpawn;
  log?: (line: string) => void;
  logError?: (line: string) => void;
  alertState?: { alerted: boolean };
}

export const SQLITE_SPLIT_DEDUP_KEY = 'sqlite-split-hazard';
export const SQLITE_SPLIT_ALERT_SUBJECT = 'The inbox app may lose answers until it is rebuilt';
export const SQLITE_SPLIT_ALERT_BODY =
  'The inbox app started with two copies of the part that saves your conversations. While it runs like this, some answers can stay stuck on "running" or go missing.\n\nRebuild the assistant, then restart the inbox app. If this message comes back after a rebuild, the install needs repair.';

const moduleAlertState: { alerted: boolean } = { alerted: false };

// Capture the package root textually: node:path's dirname() cannot split a Windows-style key on POSIX.
const DATABASE_JS_ROOT = /^(.*[\\/]better-sqlite3)[\\/]lib[\\/]database\.js$/;
const ADDON = /better_sqlite3\.node$/i;
const ADDON_LAYOUT = /^(.*[\\/]better-sqlite3)[\\/]build[\\/]Release[\\/]better_sqlite3\.node$/i;

function stripLongPrefix(p: string): string {
  return p.startsWith('\\\\?\\') ? p.slice(4) : p;
}

function defaultRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

function loadedCopiesOf(keys: string[], realpath: (p: string) => string): string[] {
  const out = new Set<string>();
  for (const raw of keys) {
    const key = stripLongPrefix(raw);
    let root: string | undefined;
    const dbm = DATABASE_JS_ROOT.exec(key);
    if (dbm) {
      root = dbm[1];
    } else if (ADDON.test(key)) {
      const m = ADDON_LAYOUT.exec(key);
      root = m ? m[1] : key;
    }
    if (root === undefined) continue;
    let real: string;
    try {
      real = realpath(root);
    } catch {
      real = root;
    }
    out.add(real);
  }
  return [...out].sort();
}

export function inspectSqliteImages(stage: SqliteGuardStage, deps: SqliteGuardInspectDeps): SqliteGuardFinding {
  const platform = deps.platform ?? process.platform;
  if (platform === 'win32') {
    return { stage, split: false, reason: 'skipped-win32', viPackageDir: '', paPackageDir: null, loadedCopies: [] };
  }
  const realpath = deps.realpath ?? defaultRealpath;
  const exists = deps.existsSync ?? nodeExistsSync;
  const viPackageDir = (deps.viPackageDir ?? ownSqlitePackageDir)();
  const keys = deps.cacheKeys ? deps.cacheKeys() : Object.keys(createRequire(import.meta.url).cache);
  const loadedCopies = loadedCopiesOf(keys, realpath);

  let paPackageDir: string | null;
  if (deps.resolvePaCopy) {
    paPackageDir = deps.resolvePaCopy();
  } else {
    try {
      const probe = join(deps.repoRoot, 'pa', 'dist', 'src', 'lib', 'sqlite-driver.js');
      const pkg = createRequire(probe).resolve('better-sqlite3/package.json');
      paPackageDir = realpath(dirname(pkg));
    } catch {
      paPackageDir = null;
    }
  }

  const base = { stage, viPackageDir, paPackageDir, loadedCopies };
  if (loadedCopies.length > 1) {
    return { ...base, split: true, reason: 'second-copy-loaded' };
  }
  const paLib = join(deps.repoRoot, 'pa', 'dist', 'src', 'lib');
  if (
    exists(paLib) &&
    !exists(join(paLib, 'sqlite-driver.js')) &&
    paPackageDir !== null &&
    paPackageDir !== viPackageDir
  ) {
    return { ...base, split: true, reason: 'pa-build-predates-fix' };
  }
  return { ...base, split: false, reason: 'ok' };
}

function raiseAlert(deps: SqliteGuardRunDeps, logError: (line: string) => void): void {
  const paBin = join(deps.repoRoot, 'pa', 'dist', 'bin', 'pa.js');
  const exists = deps.existsSync ?? nodeExistsSync;
  if (!exists(paBin)) {
    logError('voice-inbox: sqlite guard could not raise the alert: pa is not built');
    return;
  }
  const spawnFn = deps.spawnFn ?? nodeSpawn;
  const child = spawnFn(
    process.execPath,
    [
      paBin,
      'notify',
      '--subject',
      SQLITE_SPLIT_ALERT_SUBJECT,
      '--body',
      SQLITE_SPLIT_ALERT_BODY,
      '--dedup-key',
      SQLITE_SPLIT_DEDUP_KEY,
      '--severity',
      'error',
    ],
    { windowsHide: true, stdio: 'ignore' },
  );
  child.on('error', (err: Error) => {
    logError(`voice-inbox: sqlite guard could not raise the alert: ${err.message}`);
  });
  child.unref();
}

/** Sync, NEVER throws: an internal error is logged and undefined returned. */
export function runSqliteGuard(
  stage: SqliteGuardStage,
  deps: SqliteGuardRunDeps,
): SqliteGuardFinding | undefined {
  const log = deps.log ?? ((line: string) => console.log(line));
  const logError = deps.logError ?? ((line: string) => console.error(line));
  try {
    const finding = inspectSqliteImages(stage, deps);
    if (finding.reason === 'skipped-win32') {
      log(`voice-inbox: sqlite guard (${stage}): skipped on win32`);
    } else if (!finding.split) {
      log(`voice-inbox: sqlite guard (${stage}): ok — one better-sqlite3 copy (${finding.viPackageDir})`);
    } else {
      logError(
        `voice-inbox: SQLITE SPLIT HAZARD (${stage}): ${finding.reason} — loaded: ${finding.loadedCopies.join('; ')}; pa copy: ${finding.paPackageDir ?? 'none'}; vi copy: ${finding.viPackageDir}`,
      );
      const state = deps.alertState ?? moduleAlertState;
      if (!state.alerted) {
        state.alerted = true;
        raiseAlert(deps, logError);
      }
    }
    return finding;
  } catch (err) {
    try {
      logError(`voice-inbox: sqlite guard (${stage}) failed: ${err instanceof Error ? err.message : String(err)}`);
    } catch {
      /* never throws */
    }
    return undefined;
  }
}
