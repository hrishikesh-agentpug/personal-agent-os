/**
 * The ONE place voice-inbox value-loads `better-sqlite3`.
 *
 * Two SQLite libraries in one process split the WAL on POSIX (a close by one
 * copy drops every POSIX lock the other holds). The voice-inbox server and the
 * pa CLI therefore bind ONE constructor into a process-wide slot; every open
 * in either package goes through `openSqliteDb`, which uses the bound
 * constructor when a host bound one, else this package's own copy.
 *
 * Twin of `pa/src/lib/sqlite-driver.ts` (owner 'pa'); keep the two byte-for-byte
 * in contract. Contract: plans/2026-11-23-single-sqlite-per-process-SPEC.md section 4.1.
 */
import { createRequire } from 'node:module';
import { realpathSync } from 'node:fs';
import { dirname } from 'node:path';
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

const OWNER: SqliteDriverOwner = 'voice-inbox';
const OWNERS: readonly string[] = ['pa', 'voice-inbox'];

const nodeRequire = createRequire(import.meta.url);

let ownCopy: typeof Database | undefined;

function loadOwnCopy(): typeof Database {
  if (!ownCopy) {
    ownCopy = nodeRequire('better-sqlite3') as typeof Database;
  }
  return ownCopy;
}

/** Real path of THIS package's own better-sqlite3 root. Resolves only; never loads the module. */
export function ownSqlitePackageDir(): string {
  const pkgJson = nodeRequire.resolve('better-sqlite3/package.json');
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
 * The ONE open path. Resolved at CALL time. Unbound => this package's own
 * copy WITHOUT binding.
 */
export function openSqliteDb(path: string, options?: Database.Options): Database.Database {
  const slot = readSqliteDriverSlot();
  const Ctor = slot ? slot.Database : loadOwnCopy();
  return new Ctor(path, options);
}
