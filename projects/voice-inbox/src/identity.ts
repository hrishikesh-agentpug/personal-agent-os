/**
 * Pairing + session identity (AI-201 WP-B, §6).
 *
 * One-time pairing-code flow: mints write `~/.pa/voice-inbox/pairing-codes.json`
 * through pa's shared `pairing-codes` lib (the bot's /pair, `pa pair`,
 * `POST /api/v1/pair`, and scripts/mint_pairing.mjs — WP-1/WP-1.1, D8). The
 * app is a reader + CONSUMER of that file — but a consume writes too:
 * removing the redeemed entry used to be an UNLOCKED read-filter-rewrite
 * here, which could clobber a mint landing mid-consume (verifier F1). The
 * removal now rides the lib's lock-scoped `removePairingCode` and the
 * pre-match read rides `readPairingCodesStrict` — a corrupt store throws
 * (fail-loud) instead of masquerading as "no pending codes". An exchange
 * hashes the presented code, consumes the matching file entry (removing it
 * from the file AND recording its sha256 in the ledger's `pairing_codes`
 * table, so a replayed code is rejected even if the file write lost the
 * race), creates the tenant row on first exchange, and mints a signed JWT
 * session token (HS256); only its sha256 lands in the ledger's `sessions`
 * audit row.
 *
 * CANONICAL pairing-codes.json shape (written by mint_pairing.mjs; the bot's
 * /pair handler must write the same — the spec leaves the file shape
 * unpinned, so this constant is the pin WP-D copies):
 *
 *   [ { "code": "ABCD2345",              // raw 8-char code, unambiguous charset
 *       "telegram_user_id": 123456789,
 *       "telegram_chat_id": -1001234567890,
 *       "first_name": "…",               // nullable
 *       "created_at": "<iso-8601 Z>",
 *       "expires_at": "<iso-8601 Z>" } ] // bare JSON array of pending codes
 */

import Database from 'better-sqlite3';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { paHome, voiceInboxDir } from './config.js';
import { signJwt, verifyJwt } from './jwt.js';
import type { TenantRow } from './ledger.js';
import { readSecretKey } from './oauth-mint.js';

export const PAIRING_CODE_LENGTH = 8;
/** Unambiguous charset — no 0/O/1/I/L (bot /pair must mint from the same set). */
export const PAIRING_CODE_CHARSET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** 8-char pairing code from the unambiguous charset. */
export function mintPairingCode(random: (bytes: number) => Buffer = (n) => randomBytes(n)): string {
  let out = '';
  while (out.length < PAIRING_CODE_LENGTH) {
    const buf = random(4);
    for (const byte of buf) {
      if (out.length >= PAIRING_CODE_LENGTH) break;
      // Rejection-sample above 248 so 256 % 31 skew cannot bias the charset.
      if (byte < 248) out += PAIRING_CODE_CHARSET[byte % PAIRING_CODE_CHARSET.length];
    }
  }
  return out;
}

// --- JWT session secret -------------------------------------------------------

export const JWT_SECRET_ENV = 'VOICE_INBOX_JWT_SECRET';
const JWT_SECRET_FILE = 'jwt-secret';

/** Module cache keyed by (env value, paHome()) — a fixture that flips PA_HOME
 *  or the env var between calls re-resolves; __resetJwtSecretForTests clears
 *  it for in-process rotation tests. */
const jwtSecretCache = new Map<string, string>();

/** Resolve the HS256 signing secret: `VOICE_INBOX_JWT_SECRET` non-empty wins
 *  verbatim; else get-or-create `<paHome()>/voice-inbox/jwt-secret`
 *  (randomBytes(32) base64url, written mode 0o600 — the VAPID precedent,
 *  bare text). */
export function resolveJwtSecret(): string {
  const envVal = process.env[JWT_SECRET_ENV];
  const home = paHome();
  const key = `${envVal ?? ''}${home}`;
  const cached = jwtSecretCache.get(key);
  if (cached !== undefined) return cached;
  let secret: string;
  if (envVal !== undefined && envVal !== '') {
    secret = envVal;
  } else {
    const dir = voiceInboxDir();
    const filePath = join(dir, JWT_SECRET_FILE);
    let existing = '';
    try {
      existing = readFileSync(filePath, 'utf8').trim();
    } catch {
      /* absent — create below */
    }
    if (existing.length > 0) {
      secret = existing;
    } else {
      secret = randomBytes(32).toString('base64url');
      mkdirSync(dir, { recursive: true });
      writeFileSync(filePath, secret, { mode: 0o600 });
    }
  }
  jwtSecretCache.set(key, secret);
  return secret;
}

/** Test seam: drop the cached secret so the next resolveJwtSecret re-reads
 *  env/PA_HOME — in-process rotation without a restart. */
export function __resetJwtSecretForTests(): void {
  jwtSecretCache.clear();
}

// --- pairing-codes.json -------------------------------------------------------

export interface PairingFileEntry {
  code: string;
  telegram_user_id: number;
  telegram_chat_id: number;
  first_name: string | null;
  created_at: string;
  expires_at: string;
}

export function readPairingFile(path: string): PairingFileEntry[] {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((e) => e !== null && typeof e === 'object') as PairingFileEntry[];
  } catch {
    return []; // torn/corrupt file behaves like "no pending codes" — fail to absent
  }
}

/* pa/dist is required LAZILY (the bridge-writer.ts precedent, WP-1.1): the
 * pairing lib is resolved at first USE inside the consume path via
 * createRequire (pa/dist compiles to CommonJS — a sync lazy require keeps
 * exchangePairingCode's sync signature; `await import()` would force the
 * whole exchange async). Module load needs only this file's own deps —
 * without pa/dist the consume throws at first use, which is the fail-loud
 * direction: a consume that cannot lock is a refuse, never an unlocked
 * read-modify-rewrite fallback (the F1 defect class is a lock-free write). */
const paRequire = createRequire(import.meta.url);
type PaPairingCodes = typeof import('../../../pa/dist/src/lib/pairing-codes.js');
let paPairingCodes: PaPairingCodes | undefined;
function paPairingCodesModule(): PaPairingCodes {
  return (paPairingCodes ??= paRequire('../../../pa/dist/src/lib/pairing-codes.js') as PaPairingCodes);
}

// --- Pairing exchange ----------------------------------------------------------

export type ExchangeErrorCode = 'invalid-code' | 'expired-code' | 'used-code';

export type ExchangeResult =
  | { ok: true; tenantId: string; token: string }
  | { ok: false; error: ExchangeErrorCode };

export interface ExchangeOptions {
  pairingCodesPath: string;
  sessionTtlHours: number;
  now?: () => Date;
}

/**
 * Consume a pairing code: single-use (ledger row + file-entry removal),
 * TTL-checked, hashed at rest. Tenant row is created on first exchange
 * (§6: "creates tenant row on first exchange"); a later exchange for the
 * same user updates the chat id and keeps the existing display name.
 */
export function exchangePairingCode(
  db: Database.Database,
  rawCode: unknown,
  opts: ExchangeOptions
): ExchangeResult {
  const now = opts.now ?? (() => new Date());
  const nowIso = now().toISOString();
  if (typeof rawCode !== 'string') return { ok: false, error: 'invalid-code' };
  const code = rawCode.trim().toUpperCase();
  if (code.length !== PAIRING_CODE_LENGTH) return { ok: false, error: 'invalid-code' };
  const codeHash = sha256Hex(code);

  // Replay guard first: a consumed code is already in the ledger even if the
  // file still carries the entry (torn consume), so replay always rejects.
  const consumed = db
    .prepare('SELECT code_hash FROM pairing_codes WHERE code_hash = ?')
    .get(codeHash);
  if (consumed) return { ok: false, error: 'used-code' };

  // STRICT read (WP-1.1): the shared lib's reader — a corrupt
  // pairing-codes.json throws here (500-class store fault) instead of
  // reading as [] and reporting 'invalid-code' for a code that exists.
  // Tolerant shape-filter kept: non-object entries are skipped in the match
  // loop below, never fatal to a valid sibling entry.
  const entries = paPairingCodesModule()
    .readPairingCodesStrict(opts.pairingCodesPath, 'consume')
    .filter((e) => e !== null && typeof e === 'object') as PairingFileEntry[];
  const idx = entries.findIndex((e) => {
    if (typeof e.code !== 'string') return false;
    try {
      return timingSafeEqual(Buffer.from(sha256Hex(e.code)), Buffer.from(codeHash));
    } catch {
      return false;
    }
  });
  if (idx === -1) return { ok: false, error: 'invalid-code' };

  const entry = entries[idx];
  const expiresAt = typeof entry.expires_at === 'string' ? entry.expires_at : '';
  let expired = true;
  const parsedExpiry = Date.parse(expiresAt);
  if (!Number.isNaN(parsedExpiry)) {
    expired = parsedExpiry <= now().getTime();
  }
  if (expired) return { ok: false, error: 'expired-code' };

  // Single-use consume: the hashed row is the durable consume record.
  db.prepare(
    `INSERT INTO pairing_codes
       (code_hash, telegram_user_id, telegram_chat_id, first_name, created_at, expires_at, consumed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(
    codeHash,
    entry.telegram_user_id,
    entry.telegram_chat_id,
    entry.first_name ?? null,
    typeof entry.created_at === 'string' ? entry.created_at : nowIso,
    expiresAt,
    nowIso
  );

  // Tenant row created on first exchange; later exchanges refresh the chat id
  // but keep the operator's existing display name (COALESCE semantics).
  // Single-owner install convergence (2026-11-28): when THIS entry carries
  // the operator principal and a Google-bound owner tenant already exists
  // (SSO ran first — under any id, including a pre-fix synthetic one), the
  // exchange lands on THAT tenant instead of minting a second owner row.
  // Member entries (principal unset or mismatched) keep `t-<telegram_user_id>`.
  const operatorPrincipal = resolveOperatorPrincipalId();
  const ownerTenantId =
    operatorPrincipal !== null && String(entry.telegram_user_id) === operatorPrincipal
      ? findBoundOwnerTenantId(db)
      : undefined;
  const tenantId = ownerTenantId ?? `t-${entry.telegram_user_id}`;
  db.prepare(
    `INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(tenant_id) DO UPDATE SET
       telegram_chat_id = excluded.telegram_chat_id,
       display_name = COALESCE(display_name, excluded.display_name)`
  ).run(tenantId, entry.telegram_user_id, entry.telegram_chat_id, entry.first_name ?? null, nowIso);

  // Mint the session BEFORE the file-entry removal (deep-recheck F5): the
  // ledger row above is the durable consume record, so a code is already
  // burned at this point — a throw in removePairingEntry (lock contention,
  // io fault) must not strand the client with a burned code and no session.
  // A lingering file entry is harmless: the replay guard above reads the
  // ledger first, so a re-exchange of the stale entry answers 'used-code',
  // and appendPairingCode never consults the old entries when minting.
  const { token } = createSession(db, tenantId, opts.sessionTtlHours, now);
  try {
    removePairingEntry(opts.pairingCodesPath, codeHash);
  } catch {
    /* best-effort cleanup — the ledger burn is authoritative */
  }
  // One token minted once: the response carries it, the ledger stores only
  // its hash — they cannot diverge (the exact-wire-it-once rule).
  return { ok: true, tenantId, token };
}

/** Lock-scoped consume-side removal (WP-1.1, verifier F1): delegates the
 *  read-filter-rewrite to the shared lib's `removePairingCode`, so a mint
 *  racing this consume serializes instead of being silently clobbered. The
 *  predicate preserves the old keep-on-error rule byte-for-byte: an entry
 *  whose code cannot be hashed stays (we keep data rather than drop it). */
function removePairingEntry(path: string, codeHash: string): void {
  paPairingCodesModule().removePairingCode({
    pairingPath: path,
    remove: (e) => {
      try {
        return sha256Hex(String((e as PairingFileEntry).code)) === codeHash;
      } catch {
        return false; // unhashable entry: keep it rather than silently drop data
      }
    },
  });
}

// --- Sessions -------------------------------------------------------------------

export interface SessionRow {
  token_hash: string;
  tenant_id: string;
  created_at: string;
  expires_at: string;
  last_seen_at: string | null;
}

/**
 * Mint + persist a session (only the sha256 of the token is stored, as a
 * mint-time AUDIT row the auth path never reads) and return the token + row.
 * Production mints an HS256 JWT (`iss`/`sub`/`iat`/`exp`/`jti`). `existingToken`
 * is a TEST-ONLY SEAM — it seeds audit-row fixtures (arbitrary token text, no
 * jti, no signature) so tests can prove the auth path ignores the `sessions`
 * table; the opaque-token auth path no longer exists. Nothing in production
 * passes it. The raw token never appears in any stored value —
 * callers keep it in the exchange response only.
 */
export function createSession(
  db: Database.Database,
  tenantId: string,
  sessionTtlHours: number,
  now: () => Date = () => new Date(),
  existingToken?: string
): { token: string; row: SessionRow } {
  const createdAt = now();
  let token: string;
  let expiresAt: Date;
  if (existingToken !== undefined) {
    // Audit-row seed for test fixtures only — the legacy opaque-token auth
    // path was retired 2026-09-26. No production caller passes this;
    // production mints JWTs.
    token = existingToken;
    expiresAt = new Date(createdAt.getTime() + sessionTtlHours * 3_600_000);
  } else {
    const iat = Math.floor(createdAt.getTime() / 1000);
    const exp = iat + sessionTtlHours * 3600;
    token = signJwt(
      {
        iss: 'voice-inbox',
        sub: tenantId,
        iat,
        exp,
        jti: randomBytes(16).toString('base64url'),
      },
      resolveJwtSecret()
    );
    expiresAt = new Date(exp * 1000);
  }
  const row: SessionRow = {
    token_hash: sha256Hex(token),
    tenant_id: tenantId,
    created_at: createdAt.toISOString(),
    expires_at: expiresAt.toISOString(),
    last_seen_at: createdAt.toISOString(),
  };
  db.prepare(
    `INSERT INTO sessions (token_hash, tenant_id, created_at, expires_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(row.token_hash, row.tenant_id, row.created_at, row.expires_at, row.last_seen_at);
  return { token, row };
}

// --- SSO tenant resolve/bind/mint (telegram-elimination WP-01) ------------------

/**
 * The canonical row-id form of a digit principal. `pa pair` stores a digit
 * principal as a NUMBER in the pairing file (pair.ts: "a digit value stores
 * as a number"), so the exchange mints `t-Number(principal)` — principal
 * text that is not number-canonical (e.g. leading zeros) must resolve to
 * that same id or arm (b) misses the owner's row and the mint's
 * telegram_user_id UNIQUE guard kills the sign-in. Non-digit values pass
 * through verbatim (the pairing side stores those verbatim too). The
 * Number() precision behavior mirrors pair.ts's identical conversion, so
 * both sides stay consistent by construction.
 */
function canonicalPrincipalId(value: string): string {
  return /^\d+$/.test(value) ? String(Number(value)) : value;
}

/**
 * The operator principal id (frozen resolution order, the pa
 * `resolveOperatorPrincipal` convention): `process.env.PA_OPERATOR_USER_ID`
 * → `<paHome()>/secrets.env` `PA_OPERATOR_USER_ID`. Null when neither source
 * yields a non-empty value. Digit values are canonicalized to the pairing
 * side's number form (`canonicalPrincipalId`) so the tenant id matches the
 * row `pa pair`-driven exchanges mint. No cache — the read runs only on the
 * rare mint/exchange paths; the env is fixed per process, the secrets file
 * is re-read so an operator edit lands without a restart.
 */
function resolveOperatorPrincipalId(): string | null {
  const env = (process.env.PA_OPERATOR_USER_ID ?? '').trim();
  if (env !== '') return canonicalPrincipalId(env);
  const fromSecrets = (
    readSecretKey(join(paHome(), 'secrets.env'), 'PA_OPERATOR_USER_ID') ?? ''
  ).trim();
  return fromSecrets !== '' ? canonicalPrincipalId(fromSecrets) : null;
}

/** The Google-BOUND owner tenant (role 'operator' carrying a google_sub),
 *  oldest first — the single-owner install's owner row, whatever id it
 *  carries. Undefined on an owner-less ledger. */
function findBoundOwnerTenantId(db: Database.Database): string | undefined {
  const row = db
    .prepare(
      `SELECT tenant_id FROM tenants
       WHERE role = 'operator' AND google_sub IS NOT NULL
       ORDER BY created_at ASC LIMIT 1`
    )
    .get() as { tenant_id: string } | undefined;
  return row?.tenant_id;
}

/**
 * Resolve the tenant for a Google SSO principal (SPEC §2.1, ordered
 * semantics, one BEGIN IMMEDIATE transaction):
 *
 *   (a) match by `google_sub` — the returning user; refresh `google_email`
 *       when it changed and return the matched tenant;
 *   (b) `role === 'operator'` — pre-SSO continuity, GATED: while NO
 *       operator tenant is bound to a Google identity, bind the OLDEST
 *       tenant with `google_sub IS NULL AND role = 'operator'` (the
 *       operator's ledger history keeps its tenant_id — never a second
 *       tenant for the operator) and stamp the sub/email on it. Once ANY
 *       operator row carries a google_sub, arm (b) never fires: the
 *       SELECT's NOT EXISTS guard is false and an unbound operator row is
 *       inert (the ghost — surfaced by `pa health` / demoted by
 *       scripts/tenant_admin.py); the new principal falls through to (c).
 *       Account isolation WP-14, 2026-11-25: the unguarded SELECT let a
 *       second operator sign-in silently hijack the ghost row.
 *   (c) otherwise MINT a synthetic tenant: id `t-<1e12 + sha256(sub) mod
 *       1e12>` — deterministic from the sub, so a repeated mint after a
 *       partial failure converges — with `telegram_user_id` = that integer
 *       (frozen vocabulary: synthetic ids satisfy the NOT NULL UNIQUE
 *       column), `telegram_chat_id` = 0, display name = the principal's name
 *       or the email local-part, `role` from the allowlist entry. The
 *       partial UNIQUE index on google_sub is the race backstop: on a
 *       UNIQUE violation, re-run step (a) and return the winner.
 *       Single-owner install convergence (2026-11-28): an OPERATOR mint on
 *       an owner-less ledger adopts `t-<PA_OPERATOR_USER_ID>` instead of the
 *       synthetic id, so the first Google sign-in and the pairing exchange
 *       land on ONE owner tenant whichever runs first; a Google-bound owner
 *       row disarms the adoption and the synthetic mint runs.
 */
export function resolveSsoTenant(
  db: Database.Database,
  principal: { sub: string; email: string; name?: string },
  role: 'operator' | 'member'
): string {
  const findBySub = (): { tenant_id: string } | undefined =>
    db.prepare('SELECT tenant_id FROM tenants WHERE google_sub = ?').get(principal.sub) as
      | { tenant_id: string }
      | undefined;
  const tx = db.transaction((): string => {
    const existing = findBySub();
    if (existing) {
      db.prepare('UPDATE tenants SET google_email = ? WHERE tenant_id = ?').run(
        principal.email,
        existing.tenant_id
      );
      return existing.tenant_id;
    }
    if (role === 'operator') {
      // Arm-(b) member-pairing guard (2026-11-28, S18 residual 1): pairing
      // rows mint with the schema-default role 'operator', so the unguarded
      // OLDEST-row bind once handed the owner's first Google sign-in to a
      // MEMBER's row whenever the member paired before the owner ever signed
      // in. With the principal known, arm (b) binds ONLY the unbound row at
      // `t-<principal>`; any other unbound row is never bound, and a miss
      // falls through to the mint path below (which adopts `t-<principal>`
      // when free, else mints synthetic). Principal UNKNOWN (unset
      // everywhere): owner and member are indistinguishable — the legacy
      // oldest-row query stands byte-identical (the documented limit, SO-10).
      const armBPrincipal = resolveOperatorPrincipalId();
      const legacy = (
        armBPrincipal !== null
          ? db
              .prepare(
                `SELECT tenant_id FROM tenants
                 WHERE google_sub IS NULL AND role = 'operator'
                   AND tenant_id = ?
                   AND NOT EXISTS (SELECT 1 FROM tenants WHERE role = 'operator' AND google_sub IS NOT NULL)
                 ORDER BY created_at ASC LIMIT 1`
              )
              .get(`t-${armBPrincipal}`)
          : db
              .prepare(
                `SELECT tenant_id FROM tenants
                 WHERE google_sub IS NULL AND role = 'operator'
                   AND NOT EXISTS (SELECT 1 FROM tenants WHERE role = 'operator' AND google_sub IS NOT NULL)
                 ORDER BY created_at ASC LIMIT 1`
              )
              .get()
      ) as { tenant_id: string } | undefined;
      if (legacy) {
        db.prepare('UPDATE tenants SET google_sub = ?, google_email = ? WHERE tenant_id = ?').run(
          principal.sub,
          principal.email,
          legacy.tenant_id
        );
        return legacy.tenant_id;
      }
    }
    const n =
      1_000_000_000_000n + BigInt('0x' + sha256Hex(principal.sub).slice(0, 12)) % 1_000_000_000_000n;
    // Single-owner install convergence (2026-11-28): on an owner-less ledger
    // — arm (b) above already consumed every unbound operator row, so
    // reaching this mint with role 'operator' means NO operator tenant
    // exists — the first operator mint adopts the pairing-side owner id
    // `t-<PA_OPERATOR_USER_ID>` so SSO and pairing land on ONE owner tenant,
    // whichever runs first. A Google-bound owner row disarms the adoption (a
    // second operator-allowlisted account never takes the owner id — the
    // WP-14 ARM-B-2 narrowing), and a pre-existing row at t-<principal>
    // (e.g. a member row) is never hijacked: the synthetic mint runs
    // instead. Digit principals only — the tenants vocabulary is
    // `t-<number>` (pair.ts stores digit principals as numbers); anything
    // else stays synthetic, and the pairing-side bind in
    // exchangePairingCode still converges the pair.
    let tenantId = `t-${n}`;
    let mintedTelegramUserId = Number(n);
    if (role === 'operator') {
      const operatorPrincipal = resolveOperatorPrincipalId();
      const principalIdFree =
        operatorPrincipal !== null &&
        /^\d+$/.test(operatorPrincipal) &&
        db.prepare('SELECT 1 FROM tenants WHERE tenant_id = ?').get(`t-${operatorPrincipal}`) ===
          undefined;
      if (principalIdFree && findBoundOwnerTenantId(db) === undefined) {
        tenantId = `t-${operatorPrincipal}`;
        mintedTelegramUserId = Number(operatorPrincipal);
      }
    }
    const displayName =
      principal.name && principal.name.length > 0
        ? principal.name
        : (principal.email.split('@')[0] ?? principal.email);
    try {
      db.prepare(
        `INSERT INTO tenants
           (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at, google_sub, google_email, role)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        tenantId,
        mintedTelegramUserId,
        0,
        displayName,
        new Date().toISOString(),
        principal.sub,
        principal.email,
        role
      );
    } catch (err) {
      // Race backstop: a concurrent resolve for the same sub minted first —
      // re-run step (a) and return the winner; never a second tenant.
      const winner = findBySub();
      if (winner) return winner.tenant_id;
      throw err;
    }
    return tenantId;
  });
  return tx.immediate();
}

/**
 * Bearer-token authentication — JWT-only. EVERY Bearer is verified as a JWT:
 * signature + claims, then `SELECT tenants` on `sub`. The `sessions` table is
 * mint-time audit storage the auth path never reads or writes; a token that
 * fails verification is rejected even when a matching audit row exists — the
 * hash lookup would authenticate any minted JWT under a rotated secret and
 * silently defeat the kill-switch (the rotation-bypass rule). The legacy
 * opaque sha256-lookup path was retired 2026-09-26; a dotless token simply
 * fails verifyJwt. Returns the tenant row, or undefined for anything
 * malformed/expired/unknown — the server maps undefined to the spec's exact
 * 401 body.
 */
export function authenticateSession(
  db: Database.Database,
  authHeader: string | undefined,
  now: () => Date = () => new Date()
): TenantRow | undefined {
  if (typeof authHeader !== 'string' || authHeader.length === 0) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match) return undefined;
  const token = match[1].trim();
  // JWT-only: every Bearer verifies by signature + claims and NEVER reaches
  // the sessions hash lookup — a sha256(jwt) hit would authenticate minted
  // JWTs under a rotated secret (the rotation-bypass rule).
  const claims = verifyJwt(token, resolveJwtSecret(), Math.floor(now().getTime() / 1000));
  if (claims === undefined) return undefined;
  return db.prepare('SELECT * FROM tenants WHERE tenant_id = ?').get(claims.sub) as
    | TenantRow
    | undefined;
}
