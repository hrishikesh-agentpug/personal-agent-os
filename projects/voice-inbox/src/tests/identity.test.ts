/**
 * Identity tests (AI-201 WP-B, §12 row B): pairing exchange happy/expired/
 * replayed/unused-user paths, hash-at-rest (codes and session tokens are
 * stored only as sha256), and bearer session verification incl. expiry.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { paHome, voiceInboxDir } from '../config.js';
import {
  __resetJwtSecretForTests,
  authenticateSession,
  createSession,
  exchangePairingCode,
  mintPairingCode,
  PAIRING_CODE_CHARSET,
  PAIRING_CODE_LENGTH,
  readPairingFile,
  resolveJwtSecret,
  sha256Hex,
  type SessionRow,
} from '../identity.js';
import { signJwt } from '../jwt.js';
import { openLedger, upsertTenant, type TenantRow } from '../ledger.js';

// Session tokens are JWTs — pin the signing secret so resolution never
// touches the real ~/.pa (a get-or-create would write ~/.pa/voice-inbox/jwt-secret).
process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-identity';

interface Fixture {
  db: ReturnType<typeof openLedger>;
  dir: string;
  pairingPath: string;
  cleanup: () => void;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-identity-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  const pairingPath = join(dir, 'pairing-codes.json');
  return {
    db,
    dir,
    pairingPath,
    cleanup: () => {
      try {
        db.close();
      } catch {
        /* already closed */
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function writePairingEntry(
  pairingPath: string,
  code: string,
  telegramUserId: number,
  opts: { expiresInMinutes?: number; firstName?: string; chatId?: number } = {}
): void {
  const now = Date.now();
  const entry = {
    code,
    telegram_user_id: telegramUserId,
    telegram_chat_id: opts.chatId ?? -1001234567890,
    first_name: opts.firstName ?? 'Operator',
    created_at: new Date(now - 1000).toISOString(),
    expires_at: new Date(now + (opts.expiresInMinutes ?? 10) * 60_000).toISOString(),
  };
  writeFileSync(pairingPath, JSON.stringify([entry]), 'utf8');
}

describe('mintPairingCode', () => {
  it('mints 8-char codes from the unambiguous charset', () => {
    for (let i = 0; i < 50; i++) {
      const code = mintPairingCode();
      assert.equal(code.length, PAIRING_CODE_LENGTH);
      for (const ch of code) {
        assert.ok(PAIRING_CODE_CHARSET.includes(ch), `unexpected char ${ch}`);
      }
    }
  });

  it('excludes ambiguous characters (0/O/1/I/L)', () => {
    for (let i = 0; i < 50; i++) {
      const code = mintPairingCode();
      assert.doesNotMatch(code, /[0O1IL]/);
    }
  });
});

describe('exchangePairingCode', () => {
  it('happy path: consumes the code, creates the tenant, returns a session token once', () => {
    const fx = makeFixture();
    try {
      writePairingEntry(fx.pairingPath, 'ABCD2345', 424242);
      const result = exchangePairingCode(fx.db, 'abcd2345', {
        pairingCodesPath: fx.pairingPath,
        sessionTtlHours: 168,
      });
      assert.ok(result.ok, `expected ok, got ${JSON.stringify(result)}`);
      assert.equal(result.tenantId, 't-424242');
      assert.match(result.token, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/); // HS256 compact JWS

      // Tenant created on first exchange (§6).
      const tenant = fx.db.prepare('SELECT * FROM tenants WHERE tenant_id = ?').get('t-424242') as
        | TenantRow
        | undefined;
      assert.ok(tenant);
      assert.equal(tenant.telegram_user_id, 424242);
      assert.equal(tenant.telegram_chat_id, -1001234567890);
      assert.equal(tenant.display_name, 'Operator');

      // The file entry is consumed (app removes it; bot stays sole writer of new codes).
      assert.deepEqual(readPairingFile(fx.pairingPath), []);
    } finally {
      fx.cleanup();
    }
  });

  it('unused user: a code for a brand-new telegram user still creates the tenant row', () => {
    const fx = makeFixture();
    try {
      writePairingEntry(fx.pairingPath, 'PQR56789', 999888, { chatId: -100999 });
      const before = fx.db.prepare('SELECT COUNT(*) AS n FROM tenants').get() as { n: number };
      const result = exchangePairingCode(fx.db, 'PQR56789', {
        pairingCodesPath: fx.pairingPath,
        sessionTtlHours: 168,
      });
      assert.ok(result.ok);
      assert.equal(result.tenantId, 't-999888');
      const after = fx.db.prepare('SELECT COUNT(*) AS n FROM tenants').get() as { n: number };
      assert.equal(after.n, before.n + 1);
    } finally {
      fx.cleanup();
    }
  });

  it('replayed code is rejected as used even if the file entry reappears', () => {
    const fx = makeFixture();
    try {
      writePairingEntry(fx.pairingPath, 'ABCD2345', 424242);
      const first = exchangePairingCode(fx.db, 'ABCD2345', {
        pairingCodesPath: fx.pairingPath,
        sessionTtlHours: 168,
      });
      assert.ok(first.ok);
      // Simulate the bot re-writing the same (already consumed) code.
      writePairingEntry(fx.pairingPath, 'ABCD2345', 424242);
      const second = exchangePairingCode(fx.db, 'ABCD2345', {
        pairingCodesPath: fx.pairingPath,
        sessionTtlHours: 168,
      });
      assert.deepEqual(second, { ok: false, error: 'used-code' });
    } finally {
      fx.cleanup();
    }
  });

  it('expired code is rejected and nothing is consumed', () => {
    const fx = makeFixture();
    try {
      writePairingEntry(fx.pairingPath, 'OLD23456', 424242, { expiresInMinutes: -1 });
      const result = exchangePairingCode(fx.db, 'OLD23456', {
        pairingCodesPath: fx.pairingPath,
        sessionTtlHours: 168,
      });
      assert.deepEqual(result, { ok: false, error: 'expired-code' });
      // Nothing consumed: entry stays, no tenant, no session.
      assert.equal(readPairingFile(fx.pairingPath).length, 1);
      const tenants = fx.db.prepare('SELECT COUNT(*) AS n FROM tenants').get() as { n: number };
      assert.equal(tenants.n, 0);
      const sessions = fx.db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number };
      assert.equal(sessions.n, 0);
    } finally {
      fx.cleanup();
    }
  });

  it('deep-recheck F5: a failing file-entry removal still delivers the session (the ledger burn is authoritative)', () => {
    const fx = makeFixture();
    try {
      writePairingEntry(fx.pairingPath, 'ABCD2345', 424242);
      // Hold the pairing lock dir so removePairingEntry's lockSyncRetry
      // exhausts its 10 attempts and throws — pre-F5 this propagated out of
      // exchangePairingCode and stranded the client: code burned in the
      // ledger, no session token. Post-F5 the session mints FIRST and the
      // removal is best-effort, so the exchange still answers ok.
      mkdirSync(`${fx.pairingPath}.lock`);
      const result = exchangePairingCode(fx.db, 'ABCD2345', {
        pairingCodesPath: fx.pairingPath,
        sessionTtlHours: 168,
      });
      assert.ok(result.ok, `expected ok despite the held lock, got ${JSON.stringify(result)}`);
      assert.equal(result.tenantId, 't-424242');
      assert.match(result.token, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
      // The code IS consumed (ledger row) — a later replay refuses.
      const consumed = fx.db
        .prepare('SELECT code_hash FROM pairing_codes WHERE code_hash = ?')
        .get(sha256Hex('ABCD2345'));
      assert.ok(consumed, 'the code must be burned in the ledger');
      // Remove our held lock so cleanup can delete the temp dir.
      rmSync(`${fx.pairingPath}.lock`, { recursive: true, force: true });
    } finally {
      fx.cleanup();
    }
  });

  it('unknown and malformed codes are invalid, never thrown', () => {
    const fx = makeFixture();
    try {
      writePairingEntry(fx.pairingPath, 'ABCD2345', 424242);
      const opts = { pairingCodesPath: fx.pairingPath, sessionTtlHours: 168 };
      assert.deepEqual(exchangePairingCode(fx.db, 'ZZZZ9999', opts), { ok: false, error: 'invalid-code' });
      assert.deepEqual(exchangePairingCode(fx.db, 'SHORT', opts), { ok: false, error: 'invalid-code' });
      assert.deepEqual(exchangePairingCode(fx.db, undefined, opts), { ok: false, error: 'invalid-code' });
      assert.deepEqual(exchangePairingCode(fx.db, 12345, opts), { ok: false, error: 'invalid-code' });
    } finally {
      fx.cleanup();
    }
  });

  it('hashes at rest: the ledger stores only sha256 of the code and of the token', () => {
    const fx = makeFixture();
    try {
      writePairingEntry(fx.pairingPath, 'HASH1234', 555000);
      const result = exchangePairingCode(fx.db, 'HASH1234', {
        pairingCodesPath: fx.pairingPath,
        sessionTtlHours: 168,
      });
      assert.ok(result.ok);
      const consumed = fx.db
        .prepare('SELECT code_hash, consumed_at FROM pairing_codes')
        .get() as { code_hash: string; consumed_at: string };
      assert.equal(consumed.code_hash, sha256Hex('HASH1234'));
      const session = fx.db.prepare('SELECT token_hash FROM sessions').get() as { token_hash: string };
      assert.equal(session.token_hash, sha256Hex(result.token));
    } finally {
      fx.cleanup();
    }
  });

  it('a code whose file entry vanished after consume is rejected via the ledger row', () => {
    const fx = makeFixture();
    try {
      writePairingEntry(fx.pairingPath, 'ABCD2345', 424242);
      const first = exchangePairingCode(fx.db, 'ABCD2345', {
        pairingCodesPath: fx.pairingPath,
        sessionTtlHours: 168,
      });
      assert.ok(first.ok);
      // File entry removed by the consume; replay finds nothing in the file.
      const second = exchangePairingCode(fx.db, 'ABCD2345', {
        pairingCodesPath: fx.pairingPath,
        sessionTtlHours: 168,
      });
      assert.deepEqual(second, { ok: false, error: 'used-code' });
    } finally {
      fx.cleanup();
    }
  });

  it('WP-1.1: a mint racing the consume is NOT clobbered — the removal rides <file>.lock (witness)', async () => {
    // The F1 defect: the old removePairingEntry was an UNLOCKED
    // read-filter-rewrite — a mint landing between its read and write died
    // silently. Witness construction (the bridge-pair test's holder pattern):
    // a spawned child HOLDS <pairingPath>.lock while a second child blocks in
    // appendPairingCode's retry loop. The consume must ALSO wait on the lock
    // — proving its read+write is one critical section — then serialize
    // against the append either way around; the append can never be lost.
    // Discriminator: a lock-free remove returns in ms (elapsed assert fails);
    // a genuine clobber window would need the remove's own section to leak,
    // which the elapsed assert + final-file assert together rule out.
    const fx = makeFixture();
    try {
      writePairingEntry(fx.pairingPath, 'ABCD2345', 424242);
      const require = createRequire(import.meta.url);
      // dist/tests → <pkg>/dist/tests → repoRoot is FOUR levels up; src/tests
      // → three. The dist layout is what npm test runs.
      const distLayout = dirname(fileURLToPath(import.meta.url)).includes(`${join('dist', 'tests')}`);
      const repoRoot = join(dirname(fileURLToPath(import.meta.url)), distLayout ? '../../../..' : '../../..');
      const paPairingLib = join(repoRoot, 'pa', 'dist', 'src', 'lib', 'pairing-codes.js');
      const lockfilePath = require.resolve('proper-lockfile');

      // Child A: hold <pairingPath>.lock ~1.5 s (stale:30 s — the hold must
      // outlive the test, not proper-lockfile's own stale sweep).
      const holder = spawn(
        process.execPath,
        [
          '-e',
          `const lf = require(${JSON.stringify(lockfilePath)});` +
            `lf.lockSync(${JSON.stringify(fx.pairingPath)}, {stale: 30000, realpath: false});` +
            `setTimeout(() => { try { lf.unlockSync(${JSON.stringify(fx.pairingPath)}, {realpath:false}); } catch {} process.exit(0); }, 1500);`,
        ],
        { windowsHide: true }
      );
      const holderExited = new Promise<void>((resolve) => holder.once('exit', () => resolve()));
      const lockDir = `${fx.pairingPath}.lock`;
      const lockWaitStart = Date.now();
      while (!existsSync(lockDir)) {
        if (Date.now() - lockWaitStart > 15_000) {
          assert.fail(`holder never acquired ${lockDir} within 15 s — the witness cannot discriminate`);
        }
        await new Promise((r) => setTimeout(r, 25));
      }

      // Child B: appendPairingCode — it sits in the lib's lock-retry loop
      // until the hold releases, then writes under the same lock the consume
      // remove uses.
      const appender = spawn(
        process.execPath,
        [
          '-e',
          `const {appendPairingCode} = require(${JSON.stringify(paPairingLib)});` +
            `const e = appendPairingCode({principal: 7, chatId: 0, ttlMinutes: 5, pairingPath: ${JSON.stringify(fx.pairingPath)}});` +
            `process.stdout.write(e.code);`,
        ],
        { windowsHide: true }
      );
      let appendedCode = '';
      appender.stdout?.on('data', (d) => (appendedCode += d));
      const appenderExited = new Promise<number | null>((resolve) =>
        appender.once('close', (code) => resolve(code))
      );

      const started = Date.now();
      const result = exchangePairingCode(fx.db, 'ABCD2345', {
        pairingCodesPath: fx.pairingPath,
        sessionTtlHours: 168,
      });
      const elapsed = Date.now() - started;
      assert.ok(result.ok, `expected ok, got ${JSON.stringify(result)}`);
      assert.ok(
        elapsed >= 500,
        `consume remove landed in ${elapsed}ms despite a held ${lockDir} — the removal is not riding the lib lock (the F1 unlocked-write regression)`,
      );

      const appendStatus = await appenderExited;
      assert.equal(appendStatus, 0, `append child failed`);
      assert.match(appendedCode, /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/);

      // Serialized either way around, exactly ONE entry survives: the minted
      // one (consumed entry gone) or, if the remove ran first, also just the
      // mint — never zero (clobber) and never a stale consumed entry.
      const remaining = readPairingFile(fx.pairingPath);
      assert.equal(remaining.length, 1, 'the racing mint must land — a clobbering remove loses it');
      assert.equal(remaining[0].code, appendedCode);
      await holderExited;
    } finally {
      fx.cleanup();
    }
  });

  it('WP-1.1: a corrupt pairing-codes.json THROWS on consume and is left byte-identical', () => {
    const fx = makeFixture();
    try {
      const corrupt = '[{"code":"AAAAAAAA" , broken';
      writeFileSync(fx.pairingPath, corrupt, 'utf8');
      assert.throws(
        () =>
          exchangePairingCode(fx.db, 'ABCD2345', {
            pairingCodesPath: fx.pairingPath,
            sessionTtlHours: 168,
          }),
        /malformed inside consume/,
        'a corrupt store must fail loud — never read as "no pending codes", never rewrite',
      );
      assert.equal(readFileSync(fx.pairingPath, 'utf8'), corrupt);
      // Nothing reached the ledger either (the strict read precedes the match).
      const consumed = fx.db.prepare('SELECT COUNT(*) AS n FROM pairing_codes').get() as { n: number };
      assert.equal(consumed.n, 0);
    } finally {
      fx.cleanup();
    }
  });
});

describe('authenticateSession', () => {
  it('accepts a valid Bearer token and returns the tenant', () => {
    const fx = makeFixture();
    try {
      upsertTenant(fx.db, { telegramUserId: 424242, telegramChatId: -1001234567890, displayName: 'Op' });
      const { token } = createSession(fx.db, 't-424242', 168);
      const tenant = authenticateSession(fx.db, `Bearer ${token}`);
      assert.ok(tenant);
      assert.equal(tenant.tenant_id, 't-424242');
    } finally {
      fx.cleanup();
    }
  });

  it('rejects missing, malformed, and unknown headers with undefined', () => {
    const fx = makeFixture();
    try {
      upsertTenant(fx.db, { telegramUserId: 1, telegramChatId: -1001 });
      createSession(fx.db, 't-1', 168);
      assert.equal(authenticateSession(fx.db, undefined), undefined);
      assert.equal(authenticateSession(fx.db, ''), undefined);
      assert.equal(authenticateSession(fx.db, 'Basic dXNlcjpwYXNz'), undefined);
      assert.equal(authenticateSession(fx.db, 'Bearer not-a-real-token'), undefined);
    } finally {
      fx.cleanup();
    }
  });

  it('rejects an expired session', () => {
    const fx = makeFixture();
    try {
      upsertTenant(fx.db, { telegramUserId: 2, telegramChatId: -1002 });
      // Negative TTL mints a session whose expires_at is already in the past.
      const { token } = createSession(fx.db, 't-2', -1);
      assert.equal(authenticateSession(fx.db, `Bearer ${token}`), undefined);
    } finally {
      fx.cleanup();
    }
  });

  it('retired legacy path: an opaque token with a live sessions row is rejected and nothing is written', () => {
    const fx = makeFixture();
    try {
      upsertTenant(fx.db, { telegramUserId: 3, telegramChatId: -1003 });
      const t0 = new Date('2026-09-05T10:00:00Z');
      // existingToken seeds an unexpired opaque-shaped audit row — the row a
      // legacy-path lookup would have authenticated. JWT-only auth rejects it
      // anyway (verifyJwt fails on non-JWS input) and never touches the row.
      const { token } = createSession(fx.db, 't-3', 168, () => t0, 'legacy-opaque-token-abc');
      assert.equal(
        authenticateSession(fx.db, `Bearer ${token}`, () => new Date('2026-09-05T11:00:00Z')),
        undefined
      );
      const row = fx.db.prepare('SELECT last_seen_at FROM sessions').get() as { last_seen_at: string };
      assert.equal(row.last_seen_at, '2026-09-05T10:00:00.000Z'); // mint-time stamp, untouched
    } finally {
      fx.cleanup();
    }
  });
});

describe('readPairingFile', () => {
  it('fails to absent: missing or corrupt file yields no pending codes', () => {
    const fx = makeFixture();
    try {
      assert.deepEqual(readPairingFile(join(fx.dir, 'missing.json')), []);
      writeFileSync(fx.pairingPath, '{not json', 'utf8');
      assert.deepEqual(readPairingFile(fx.pairingPath), []);
    } finally {
      fx.cleanup();
    }
  });

  it('reads back the canonical array shape', () => {
    const fx = makeFixture();
    try {
      writePairingEntry(fx.pairingPath, 'ABCD2345', 424242);
      const entries = readPairingFile(fx.pairingPath);
      assert.equal(entries.length, 1);
      assert.equal(entries[0].code, 'ABCD2345');
      assert.equal(entries[0].telegram_user_id, 424242);
      assert.equal(typeof entries[0].expires_at, 'string');
    } finally {
      fx.cleanup();
    }
  });
});

describe('JWT sessions', () => {
  const NOW_S = Math.floor(Date.now() / 1000);
  const claims = (over: Record<string, unknown> = {}) => ({
    iss: 'voice-inbox',
    sub: 't-3',
    iat: NOW_S,
    exp: NOW_S + 3600,
    jti: 'test-jti',
    ...over,
  });

  it('createSession mints a compact JWS (three base64url segments)', () => {
    const fx = makeFixture();
    try {
      upsertTenant(fx.db, { telegramUserId: 3, telegramChatId: -1003 });
      const { token } = createSession(fx.db, 't-3', 168);
      assert.match(token, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
      assert.equal(encodeURIComponent(token), token); // query-safe for ?token= paths
      const row = fx.db.prepare('SELECT * FROM sessions').get() as SessionRow & { token_hash: string };
      assert.equal(row.token_hash, sha256Hex(token));
    } finally {
      fx.cleanup();
    }
  });

  it('a minted JWT authenticates and returns the tenant', () => {
    const fx = makeFixture();
    try {
      upsertTenant(fx.db, { telegramUserId: 3, telegramChatId: -1003 });
      const { token } = createSession(fx.db, 't-3', 168);
      const tenant = authenticateSession(fx.db, `Bearer ${token}`);
      assert.ok(tenant);
      assert.equal(tenant.tenant_id, 't-3');
    } finally {
      fx.cleanup();
    }
  });

  it('ROTATION-BYPASS (tampered): a dotted token failing verify is 401 even when its sha256 row exists', () => {
    const fx = makeFixture();
    try {
      upsertTenant(fx.db, { telegramUserId: 3, telegramChatId: -1003 });
      // Forge a JWT signed under a DIFFERENT secret, then seed its exact
      // audit row via existingToken. The hash lookup would hit — and must
      // never run for a dotted token.
      const forged = signJwt(claims(), 'a-different-secret');
      createSession(fx.db, 't-3', 168, () => new Date(), forged);
      assert.equal(authenticateSession(fx.db, `Bearer ${forged}`), undefined);
    } finally {
      fx.cleanup();
    }
  });

  it('ROTATION-BYPASS (rotated secret): a JWT minted under the old secret is 401 with its audit row present', () => {
    const fx = makeFixture();
    try {
      upsertTenant(fx.db, { telegramUserId: 3, telegramChatId: -1003 });
      const jwtA = signJwt(claims(), 'vi-test-jwt-secret-identity');
      createSession(fx.db, 't-3', 168, () => new Date(), jwtA); // matching sha256 row
      process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-rotated';
      __resetJwtSecretForTests();
      assert.equal(authenticateSession(fx.db, `Bearer ${jwtA}`), undefined);
      process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-identity';
      __resetJwtSecretForTests();
    } finally {
      process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-identity';
      __resetJwtSecretForTests();
      fx.cleanup();
    }
  });

  it('authenticateSession performs ZERO sessions reads or writes (instrumented prepare)', () => {
    const fx = makeFixture();
    try {
      upsertTenant(fx.db, { telegramUserId: 3, telegramChatId: -1003 });
      const { token } = createSession(fx.db, 't-3', 168);
      const sqlSeen: string[] = [];
      const origPrepare = fx.db.prepare.bind(fx.db);
      (fx.db as unknown as { prepare: (sql: string) => unknown }).prepare = (sql: string) => {
        sqlSeen.push(sql);
        return origPrepare(sql);
      };
      assert.ok(authenticateSession(fx.db, `Bearer ${token}`));
      assert.equal(
        sqlSeen.filter((s) => /sessions/i.test(s)).length,
        0,
        `JWT path must not touch sessions, saw: ${sqlSeen.join(' | ')}`
      );
      // Positive control (the check can fail): the tenants SELECT does appear —
      // the instrumented prepare demonstrably captures queries.
      assert.ok(
        sqlSeen.some((s) => /FROM tenants/i.test(s)),
        `control: tenant SELECT must be captured, saw: ${sqlSeen.join(' | ')}`
      );
    } finally {
      fx.cleanup();
    }
  });

  it('the JWT path does NOT update last_seen_at', () => {
    const fx = makeFixture();
    try {
      upsertTenant(fx.db, { telegramUserId: 3, telegramChatId: -1003 });
      const t0 = new Date('2026-09-05T10:00:00Z');
      const { token } = createSession(fx.db, 't-3', 168, () => t0);
      const tenant = authenticateSession(fx.db, `Bearer ${token}`, () => new Date('2026-09-05T11:00:00Z'));
      assert.ok(tenant);
      const row = fx.db.prepare('SELECT last_seen_at FROM sessions').get() as { last_seen_at: string };
      assert.equal(row.last_seen_at, '2026-09-05T10:00:00.000Z'); // mint-time stamp, untouched
    } finally {
      fx.cleanup();
    }
  });

  it('dotted garbage never reaches the sessions lookup and rejects', () => {
    const fx = makeFixture();
    try {
      upsertTenant(fx.db, { telegramUserId: 3, telegramChatId: -1003 });
      for (const bad of ['Bearer a.b.c', 'Bearer x.y', 'Bearer ..', 'Bearer a..c', 'Bearer a.b.c.d']) {
        assert.equal(authenticateSession(fx.db, bad), undefined, bad);
      }
    } finally {
      fx.cleanup();
    }
  });

  it('expired JWT is rejected (exp + 60s leeway < now)', () => {
    const fx = makeFixture();
    try {
      upsertTenant(fx.db, { telegramUserId: 3, telegramChatId: -1003 });
      const t0 = new Date('2026-09-05T10:00:00Z');
      const { token } = createSession(fx.db, 't-3', 1, () => t0); // 1 h ttl
      const past = new Date(t0.getTime() + (3600 + 61) * 1000);
      assert.equal(authenticateSession(fx.db, `Bearer ${token}`, () => past), undefined);
      const inside = new Date(t0.getTime() + (3600 + 59) * 1000);
      assert.ok(authenticateSession(fx.db, `Bearer ${token}`, () => inside));
    } finally {
      fx.cleanup();
    }
  });

  it('a JWT for a deleted/unknown tenant rejects (membership check)', () => {
    const fx = makeFixture();
    try {
      const token = signJwt(claims({ sub: 't-ghost' }), 'vi-test-jwt-secret-identity');
      assert.equal(authenticateSession(fx.db, `Bearer ${token}`), undefined);
    } finally {
      fx.cleanup();
    }
  });

  it('audit row expires_at is the JWT exp as ISO (seconds, not ms)', () => {
    const fx = makeFixture();
    try {
      upsertTenant(fx.db, { telegramUserId: 3, telegramChatId: -1003 });
      const t0 = new Date('2026-09-05T10:00:00.500Z');
      createSession(fx.db, 't-3', 168, () => t0);
      const row = fx.db.prepare('SELECT expires_at FROM sessions').get() as { expires_at: string };
      // floor expectation: exp = floor(created/1000) + ttl*3600, so the row
      // is within 1 s of created+ttl (never assert an exact-edge ms value).
      const expected = t0.getTime() + 168 * 3_600_000;
      assert.ok(Math.abs(Date.parse(row.expires_at) - expected) <= 1000, row.expires_at);
    } finally {
      fx.cleanup();
    }
  });

  it('file secret: get-or-create under PA_HOME writes jwt-secret 0600, re-reads, rotates via reset', () => {
    const dirA = mkdtempSync(join(tmpdir(), 'vi-jwt-a-'));
    const dirB = mkdtempSync(join(tmpdir(), 'vi-jwt-b-'));
    const prevEnv = process.env.VOICE_INBOX_JWT_SECRET;
    const prevHome = process.env.PA_HOME;
    try {
      delete process.env.VOICE_INBOX_JWT_SECRET;
      process.env.PA_HOME = dirA;
      __resetJwtSecretForTests();
      const s1 = resolveJwtSecret();
      const fileA = join(dirA, 'voice-inbox', 'jwt-secret');
      assert.equal(readFileSync(fileA, 'utf8').trim(), s1);
      assert.equal(resolveJwtSecret(), s1); // cache hit — same paHome
      if (process.platform !== 'win32') {
        assert.equal(statSync(fileA).mode & 0o777, 0o600);
      }
      process.env.PA_HOME = dirB;
      __resetJwtSecretForTests();
      const s2 = resolveJwtSecret();
      assert.notEqual(s2, s1); // keyed by paHome — different home, different secret
      process.env.PA_HOME = dirA;
      unlinkSync(fileA); // production rotation = delete file + restart
      __resetJwtSecretForTests();
      const s3 = resolveJwtSecret();
      assert.notEqual(s3, s1);
    } finally {
      if (prevEnv === undefined) delete process.env.VOICE_INBOX_JWT_SECRET;
      else process.env.VOICE_INBOX_JWT_SECRET = prevEnv;
      if (prevHome === undefined) delete process.env.PA_HOME;
      else process.env.PA_HOME = prevHome;
      __resetJwtSecretForTests();
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  it('source pin: the secret file is written mode 0o600 (the Windows-unassertable half)', () => {
    const src = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'identity.ts'),
      'utf8'
    );
    assert.ok(src.includes('writeFileSync(filePath, secret, { mode: 0o600 })'),
      'jwt-secret must be written with mode 0o600');
  });
});
