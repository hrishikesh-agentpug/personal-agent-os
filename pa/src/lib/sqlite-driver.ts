/**
 * The ONE place pa value-loads `better-sqlite3`.
 *
 * Two SQLite libraries in one process split the WAL on POSIX (a close by one
 * copy drops every POSIX lock the other holds). The voice-inbox server and the
 * pa CLI therefore bind ONE constructor into a process-wide slot; every open
 * in either package goes through `openSqliteDb`, which uses the bound
 * constructor when a host bound one, else this package's own copy.
 *
 * Twin of `projects/voice-inbox/src/sqlite-driver.ts` (owner 'voice-inbox').
 * Contract: plans/2026-11-23-single-sqlite-per-process-SPEC.md section 4.1.
 */
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type Database from 'better-sqlite3';

export const SQLITE_DRIVER_SLOT_KEY = 'pa.sqlite.driver.v1';

export type SqliteDriverOwner = 'pa' | 'voice-inbox';

export interface SqliteDriverSlot {
  /** The constructor every open in this process uses. */
  readonly Database: typeof Database;
  /** Real path of the better-sqlite3 package root it came from. */
  readonly packageDir: string;
  /** The host that bound it. */
  readonly owner: SqliteDriverOwner;
}

const OWNER: SqliteDriverOwner = 'pa';
const OWNERS: readonly string[] = ['pa', 'voice-inbox'];

let ownCopy: typeof Database | undefined;

function loadOwnCopy(): typeof Database {
  if (!ownCopy) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    ownCopy = require('better-sqlite3') as typeof Database;
  }
  return ownCopy;
}

/** Real path of THIS package's own better-sqlite3 root. Resolves only; never loads the module. */
export function ownSqlitePackageDir(): string {
  const pkgJson = require.resolve('better-sqlite3/package.json');
  const dir = dirname(pkgJson);
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
}

/** The bound slot, or undefined. A present value with a wrong shape throws. */
export function readSqliteDriverSlot(): SqliteDriverSlot | undefined {
  const value = (globalThis as Record<symbol, unknown>)[Symbol.for(SQLITE_DRIVER_SLOT_KEY)];
  if (value === undefined) return undefined;
  const slot = value as Partial<SqliteDriverSlot> | null;
  if (
    slot === null ||
    typeof slot !== 'object' ||
    typeof slot.Database !== 'function' ||
    typeof slot.packageDir !== 'string' ||
    typeof slot.owner !== 'string' ||
    !OWNERS.includes(slot.owner)
  ) {
    throw new Error('sqlite driver slot is malformed');
  }
  return slot as SqliteDriverSlot;
}

/**
 * HOST call. Slot present => returned unchanged (first bind wins, never
 * overwritten). Slot absent => bind this package's own copy.
 */
export function bindSqliteDriver(): SqliteDriverSlot {
  const existing = readSqliteDriverSlot();
  if (existing) return existing;
  const value: SqliteDriverSlot = Object.freeze({
    Database: loadOwnCopy(),
    packageDir: ownSqlitePackageDir(),
    owner: OWNER,
  });
  Object.defineProperty(globalThis, Symbol.for(SQLITE_DRIVER_SLOT_KEY), {
    value,
    writable: false,
    configurable: false,
    enumerable: false,
  });
  return value;
}

/**
 * The ONE open path. Resolved at CALL time (pa modules load before a host
 * binds). Unbound => this package's own copy WITHOUT binding.
 *
 * node-abi-gate (2026-11-24): the native addon dlopens LAZILY here — at the
 * first construction, not at `require` — so an install built for a different
 * Node only explodes on this line, where callers like voice-inbox-ledger.ts
 * catch everything and fail open (a wrong-Node `pa` silently skipped ledger
 * data). An ABI-mismatch construction failure now prints the loud block once
 * per process before rethrowing; bin/pa.ts additionally probes this same path
 * before dispatch and re-execs under the install's own node.
 */
export function openSqliteDb(path: string, options?: Database.Options): Database.Database {
  const slot = readSqliteDriverSlot();
  const Ctor = slot ? slot.Database : loadOwnCopy();
  try {
    return new Ctor(path, options);
  } catch (err) {
    const mismatch = describeSqliteAbiMismatch(err);
    if (mismatch) {
      warnSqliteAbiMismatch(mismatch, installNodeCandidate());
    } else if ((typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined) === 'ERR_DLOPEN_FAILED') {
      // A dlopen failure that is NOT an ABI mismatch (missing dylib
      // dependency, corrupt binary) would otherwise vanish into the same
      // fail-open catches — keep it loud too.
      warnSqliteNativeLoadFailure(err);
    }
    throw err;
  }
}

// --- ABI-mismatch classification and loud reporting ---------------------------

export interface SqliteAbiMismatch {
  /** The ABI the native module was compiled for (its NODE_MODULE_VERSION). */
  readonly builtFor: number;
  /** The ABI the running Node requires (process.versions.modules). */
  readonly currentRequires: number;
}

let abiWarned = false;

let dlopenWarned = false;

function warnSqliteNativeLoadFailure(err: unknown): void {
  if (dlopenWarned) return;
  dlopenWarned = true;
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`pa: the better-sqlite3 native module failed to load (not an ABI mismatch): ${message.split('\n')[0]}\n`);
}

function warnSqliteAbiMismatch(mismatch: SqliteAbiMismatch, expectedNode: string | null): void {
  if (abiWarned) return;
  abiWarned = true;
  const expected = expectedNode
    ? `  expected node: ${expectedNode} (the Node pa's native modules were built for)`
    : '  expected node: (not found — run pa via its install launcher, e.g. <install>/node/bin/pa)';
  process.stderr.write(
    [
      'pa: the better-sqlite3 native module cannot load under this Node — ABI mismatch.',
      `  built for NODE_MODULE_VERSION ${mismatch.builtFor}; the current Node requires ${mismatch.currentRequires}.`,
      `  current node:  ${process.execPath}`,
      expected,
    ].join('\n') + '\n',
  );
}

/** Classify a load/construction failure as a NODE_MODULE_VERSION (ABI)
 *  mismatch, parsing both ABIs out of Node's ERR_DLOPEN_FAILED message.
 *  Null for any other failure. */
export function describeSqliteAbiMismatch(err: unknown): SqliteAbiMismatch | null {
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
  const message = err instanceof Error ? err.message : String(err);
  if (code !== 'ERR_DLOPEN_FAILED' && !message.includes('NODE_MODULE_VERSION')) return null;
  const versions = [...message.matchAll(/NODE_MODULE_VERSION\s+(\d+)/g)].map((m) => Number(m[1]));
  if (versions.length === 0) return null;
  // Node's message names the module's own ABI first, then the running
  // Node's; fall back to the live value when the second number is missing.
  const builtFor = versions[0];
  const currentRequires = versions.length > 1 ? versions[1] : Number(process.versions.modules);
  return { builtFor, currentRequires };
}

/** The Node binary sitting beside the pa launcher — the install's own node,
 *  the one pa's native modules were built for. Null when the invocation
 *  names no launcher dir (`node dist/bin/pa.js` has none), the binary is
 *  absent, or it IS the node already running.
 *
 *  argv[1] is anchored to ONE absolute identity first (deep-recheck fix,
 *  2026-11-24): a relative invocation (`node pa.js`) resolves against the
 *  cwd, and a bare candidate name would be existence-checked against the
 *  cwd but PATH-executed by spawnSync — two different binaries. Both the
 *  existsSync and the ABI probe below must name the same file. */
export function installNodeCandidate(): string | null {
  const scriptArg = process.argv[1];
  if (typeof scriptArg !== 'string' || scriptArg === '') return null;
  const script = resolve(scriptArg);
  const exe = process.platform === 'win32' ? 'node.exe' : 'node';
  const candidate = join(dirname(script), exe);
  try {
    if (!existsSync(script)) return null;
    if (!existsSync(candidate)) return null;
    if (realpathSync(candidate) === realpathSync(process.execPath)) return null;
  } catch {
    return null;
  }
  return candidate;
}

/**
 * Force the REAL native load (better-sqlite3 dlopens lazily at first
 * construction — `require` alone never touches the ABI). Opens an in-memory
 * database and closes it; no filesystem side effects. `{ok:false, error}`
 * carries the raw failure — use {@link describeSqliteAbiMismatch} to
 * classify it. bin/pa.ts runs this before dispatching any command.
 */
export function probeSqliteLoad(): { ok: true } | { ok: false; error: unknown } {
  let db: Database.Database | undefined;
  try {
    db = openSqliteDb(':memory:');
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err };
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed or never opened */
    }
  }
}
