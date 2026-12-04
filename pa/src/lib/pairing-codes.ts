/**
 * Pairing-code mint + append + operator principal (telegram-optional-channel
 * wave 5, D8) — the ONE writer of `~/.pa/voice-inbox/pairing-codes.json`.
 *
 * Three mint paths converge here: `pa pair` (CLI), `POST /api/v1/pair`
 * (voice-inbox server, via mintPairFn), and the bot's `/pair` handler
 * (voice-inbox-bridge.ts). The write used to be an UNLOCKED
 * read-modify-rewrite inside the bridge — this module lands the lock once
 * and every caller inherits it. The CONSUME side writes too: the app's
 * pairing exchange removes the redeemed entry — `removePairingCode`
 * (WP-1.1, verifier F1) is that locked remove, so a consume can never
 * clobber a racing mint either.
 *
 * Lock doctrine (mirrors topic-registry-lock.ts): `<file>.lock` — a
 * proper-lockfile directory lock beside pairing-codes.json, stale 5 s. The
 * section is SYNCHRONOUS (lockSync + Atomics.wait retries) because the bot's
 * /pair handler is a synchronous command-router arm — an async append would
 * force an await inside the DM verb path for no real gain. Blocking is
 * bounded: the critical section is a small-file read+write and the retry
 * loop gives up (~6 s ceiling) by throwing rather than spinning forever.
 *
 * Strict-parse rule (the W1 doctrine): inside the locked section a file that
 * exists but fails JSON.parse — or parses to a non-array — THROWS and is
 * never rewritten. Append never writes onto a file it could not parse.
 *
 * File shape (canonical, pinned by voice-inbox identity.ts):
 *   [ { code, telegram_user_id, telegram_chat_id, first_name,
 *       created_at, expires_at } ]
 * telegram_user_id stores the operator PRINCIPAL — on telegram installs the
 * Telegram user id (number); a telegram-less `pa pair` stores the
 * PA_OPERATOR_USER_ID value verbatim (a string is legal here:
 * exchangePairingCode's tenant derivation `t-<id>` and display-name fields
 * are string-agnostic, and telegram_chat_id stays numeric — 0 when no
 * Telegram chat is bound).
 */

import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import lockfile from 'proper-lockfile';
import { paHome } from '../paths.js';
import { loadSecretsSync } from '../secrets.js';
import { parse as parseYaml } from 'yaml';

export const PAIRING_CODE_LENGTH = 8;
/** Unambiguous charset — no 0/O/1/I/L (the operator types the code). Must
 *  stay identical to voice-inbox identity.ts's PAIRING_CODE_CHARSET. */
export const PAIRING_CODE_CHARSET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export interface PairingCodeEntry {
  code: string;
  /** The operator principal — a Telegram user id number on telegram
   *  installs, the PA_OPERATOR_USER_ID string on telegram-less `pa pair`
   *  mints. */
  telegram_user_id: number | string;
  telegram_chat_id: number;
  first_name: string | null;
  created_at: string;
  expires_at: string;
}

export function pairingCodesPath(): string {
  return join(paHome(), 'voice-inbox', 'pairing-codes.json');
}

/** 8-char pairing code; rejection-samples bytes ≥ 248 so 256 % 31 skew
 *  cannot bias the charset (the same mint identity.ts and the old bridge
 *  copy use). */
export function mintPairingCode(random: (bytes: number) => Buffer = (n) => randomBytes(n)): string {
  let out = '';
  while (out.length < PAIRING_CODE_LENGTH) {
    for (const byte of random(4)) {
      if (out.length >= PAIRING_CODE_LENGTH) break;
      if (byte < 248) out += PAIRING_CODE_CHARSET[byte % PAIRING_CODE_CHARSET.length];
    }
  }
  return out;
}

/** `voice_inbox.pairing_ttl_minutes` from config.yaml, defaulting to 10 (the
 *  app's default) when the block/key is missing, unparsable, or not a
 *  positive integer. Same rule the bridge's retired local copy applied. */
export function resolvePairingTtlMinutes(configPath: string = join(paHome(), 'config.yaml')): number {
  try {
    const raw = readFileSync(configPath, 'utf8');
    const parsed = parseYaml(raw) as Record<string, unknown> | null;
    const block = parsed && typeof parsed === 'object' ? parsed['voice_inbox'] : undefined;
    const n = block && typeof block === 'object' ? Number((block as Record<string, unknown>)['pairing_ttl_minutes']) : NaN;
    return Number.isInteger(n) && n >= 1 ? n : 10;
  } catch {
    return 10;
  }
}

/** The operator's principal id (frozen resolution order, spec §1.2
 *  addendum): process.env.PA_OPERATOR_USER_ID → secrets.env
 *  PA_OPERATOR_USER_ID. No config knob — a third source invites divergence
 *  (matches attention.ts's existing read). Returns null when neither source
 *  yields a non-empty value. */
export function resolveOperatorPrincipal(): string | null {
  const env = (process.env.PA_OPERATOR_USER_ID ?? '').trim();
  if (env !== '') return env;
  const fromSecrets = (loadSecretsSync()['PA_OPERATOR_USER_ID'] ?? '').trim();
  return fromSecrets !== '' ? fromSecrets : null;
}

// --- synchronous file lock (the topic-registry `.lock` convention, sync twin) --

const LOCK_STALE_MS = 5_000;
const LOCK_RETRIES = 10;
const LOCK_MIN_WAIT_MS = 50;
const LOCK_MAX_WAIT_MS = 500;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** lockSync with bounded retries — proper-lockfile runs NO retry loop on its
 *  sync API (options.retries is an async-only knob), so an ELOCKED throws
 *  immediately. Retry the same {10 attempts, 50–500 ms} envelope the async
 *  path uses; give up by throwing (fail-loud, never unsynchronized). */
function lockSyncRetry(path: string): void {
  let attempt = 0;
  for (;;) {
    try {
      lockfile.lockSync(path, { stale: LOCK_STALE_MS, realpath: false });
      return;
    } catch (err) {
      attempt += 1;
      if (attempt >= LOCK_RETRIES || (err as NodeJS.ErrnoException)?.code !== 'ELOCKED') {
        throw err;
      }
      sleepSync(LOCK_MIN_WAIT_MS + Math.floor(Math.random() * (LOCK_MAX_WAIT_MS - LOCK_MIN_WAIT_MS)));
    }
  }
}

/** Ensure pairing-codes.json exists before locking — lockSync stats the
 *  target and fails on a missing file. Creates it as `[]` (NOT `{}`: the
 *  strict reader below requires an array). 'wx' exclusive create means a
 *  concurrent creator never truncates. */
function ensurePairingFile(path: string): void {
  if (existsSync(path)) return;
  mkdirSync(dirname(path), { recursive: true });
  try {
    const fd = openSync(path, 'wx');
    try {
      writeFileSync(fd, '[]', 'utf8');
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
  }
}

/** Strict read of the pairing array: an absent file reads as []; a file
 *  that exists but fails JSON.parse — or parses to a non-array — THROWS.
 *  The file is never rewritten from an unparsable state (a torn writer's
 *  data outranks a mint/consume). Exported (WP-1.1): the app's consume path
 *  strict-reads before matching a presented code — a corrupt store is a
 *  500-class fault, never a silent "invalid code". `context` names the
 *  calling section in the error (locked callers pass 'append'/'remove'). */
export function readPairingCodesStrict(path: string, context: string = 'read'): unknown[] {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`pairing-codes.json is malformed inside ${context}: ${path} (${(err as Error).message})`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`pairing-codes.json is malformed inside ${context}: ${path} (expected a JSON array)`);
  }
  return parsed;
}

/** tmp + renameSync with a bounded EPERM/EACCES retry — the sync twin of
 *  atomic-write.ts's renameWithRetry (Windows refuses rename over a
 *  concurrently-open file). */
function writeJsonAtomicSync(path: string, data: unknown): void {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    let attempt = 0;
    for (;;) {
      try {
        renameSync(tmp, path);
        return;
      } catch (err) {
        attempt += 1;
        const code = (err as NodeJS.ErrnoException)?.code;
        if (attempt >= 5 || (code !== 'EPERM' && code !== 'EACCES')) throw err;
        sleepSync(50 * 2 ** (attempt - 1) + Math.floor(Math.random() * 50));
      }
    }
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch { /* cleanup-only */ }
    throw err;
  }
}

export interface AppendPairingCodeOpts {
  /** The operator principal (Telegram user id number, or any stable id
   *  string on telegram-less installs). */
  principal: number | string;
  /** Telegram chat id the mint came from; 0 on telegram-less installs
   *  (field stays numeric for shape-stability — the consumer only checks
   *  code validity + expiry). */
  chatId: number;
  firstName?: string | null;
  ttlMinutes?: number;
  /** Injectable file path (tests); defaults to pairingCodesPath(). */
  pairingPath?: string;
  /** Injectable clock (ms epoch); defaults Date.now. */
  now?: () => number;
}

/**
 * Mint + append one pairing code under `<pairingPath>.lock`. Returns the
 * appended entry. `created_at` is backdated 1 s (the reference writer's
 * convention: an operator who starts typing immediately is never told the
 * code is not yet valid). A corrupt file THROWS inside the lock and is left
 * untouched; a missing file is created as `[]` under the same lock.
 */
export function appendPairingCode(opts: AppendPairingCodeOpts): PairingCodeEntry {
  const path = opts.pairingPath ?? pairingCodesPath();
  const now = opts.now ?? Date.now;
  const ttlMinutes = opts.ttlMinutes ?? resolvePairingTtlMinutes();
  const entry: PairingCodeEntry = {
    code: mintPairingCode(),
    telegram_user_id: opts.principal,
    telegram_chat_id: opts.chatId,
    first_name: opts.firstName ?? null,
    created_at: new Date(now() - 1000).toISOString(),
    expires_at: new Date(now() + ttlMinutes * 60_000).toISOString(),
  };

  ensurePairingFile(path);
  lockSyncRetry(path);
  try {
    const pending = readPairingCodesStrict(path, 'append');
    pending.push(entry);
    writeJsonAtomicSync(path, pending);
  } finally {
    try {
      lockfile.unlockSync(path, { realpath: false });
    } catch {
      /* unlock failure after a written append — the lock dir goes stale in
         5 s; surfacing it would misreport a completed mint as failed */
    }
  }
  return entry;
}

export interface RemovePairingCodeOpts {
  /** Injectable file path (tests); defaults to pairingCodesPath(). */
  pairingPath?: string;
  /** Entries for which this returns true are removed. Runs INSIDE the lock
   *  on the strict-read array — predicate failures are not caught (a caller
   *  bug surfaces, it does not get reinterpreted as "keep"). */
  remove: (entry: unknown) => boolean;
}

/**
 * Lock-scoped remove (WP-1.1, verifier F1): strict-read → filter → atomic
 * rewrite, all under `<pairingPath>.lock` — the consume-side twin of
 * `appendPairingCode`. A mint landing while a remove is in flight CANNOT be
 * lost: the remove's read+write is one critical section, so the append
 * serializes before or after it whole. Returns the number of entries
 * removed; when the predicate matches nothing the file is left
 * byte-identical (no pointless rewrite — and on Windows no pointless rename
 * race). A corrupt file THROWS inside the lock and is left untouched, the
 * same strict-parse doctrine as the append.
 */
export function removePairingCode(opts: RemovePairingCodeOpts): number {
  const path = opts.pairingPath ?? pairingCodesPath();
  ensurePairingFile(path);
  lockSyncRetry(path);
  try {
    const pending = readPairingCodesStrict(path, 'remove');
    const remaining = pending.filter((e) => !opts.remove(e));
    if (remaining.length === pending.length) return 0;
    writeJsonAtomicSync(path, remaining);
    return pending.length - remaining.length;
  } finally {
    try {
      lockfile.unlockSync(path, { realpath: false });
    } catch {
      /* same reasoning as the append path — the lock dir goes stale in 5 s */
    }
  }
}
