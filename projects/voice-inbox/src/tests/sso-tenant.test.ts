/**
 * SSO tenancy tests (telegram-elimination WP-01): schema v25 tenants columns
 * (google_sub / google_email / role + the partial UNIQUE index) and
 * `resolveSsoTenant`'s bind/mint semantics (SPEC §2.1). The production
 * exports under test are reached through namespace reads at run time so the
 * file compiles (and fails red) before the production edit lands — the
 * brief's rule-8 convention.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import {
  createTask,
  getTask,
  LEDGER_SCHEMA_VERSION,
  openLedger,
  upsertTenant,
} from '../ledger.js';
import {
  exchangePairingCode,
  PAIRING_CODE_CHARSET,
} from '../identity.js';
import * as identityMod from '../identity.js';

// Session tokens are JWTs — pin the signing secret (get-or-create would
// otherwise write the real ~/.pa/voice-inbox/jwt-secret).
process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-sso-tenant';

// Namespace read at run time — resolveSsoTenant may not exist yet (rule 8).
type ResolveSsoTenant = (
  db: Database.Database,
  principal: { sub: string; email: string; name?: string },
  role: 'operator' | 'member'
) => string;
const identityAny = identityMod as unknown as Record<string, unknown>;
const resolveSsoTenant = identityAny['resolveSsoTenant'] as ResolveSsoTenant | undefined;

function requireResolveSsoTenant(): ResolveSsoTenant {
  assert.ok(resolveSsoTenant, 'identity.resolveSsoTenant is not exported yet');
  return resolveSsoTenant;
}

interface Fx {
  db: ReturnType<typeof openLedger>;
  cleanup: () => void;
}

function makeDb(): Fx {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-sso-tenant-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  return {
    db,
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

function tenantColumns(db: Database.Database): string[] {
  return (db.pragma('table_info(tenants)') as Array<{ name: string }>).map((c) => c.name);
}

function tenantRow(db: Database.Database, tenantId: string):
  { tenant_id: string; telegram_user_id: number; telegram_chat_id: number; display_name: string | null; google_sub: string | null; google_email: string | null; role: string } {
  const row = db
    .prepare(
      'SELECT tenant_id, telegram_user_id, telegram_chat_id, display_name, google_sub, google_email, role FROM tenants WHERE tenant_id = ?'
    )
    .get(tenantId) as
    | { tenant_id: string; telegram_user_id: number; telegram_chat_id: number; display_name: string | null; google_sub: string | null; google_email: string | null; role: string }
    | undefined;
  assert.ok(row, `tenant row ${tenantId} missing`);
  return row;
}

function syntheticIdOf(tenantId: string): bigint {
  assert.match(tenantId, /^t-\d+$/);
  return BigInt(tenantId.slice(2));
}

describe('schema v25 — tenants sso identity columns', () => {
  it('T-1: a fresh ledger carries google_sub / google_email / role, backfills existing rows role=operator with NULL google_*', () => {
    const fx = makeDb();
    try {
      assert.equal(fx.db.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const cols = tenantColumns(fx.db);
      assert.ok(cols.includes('google_sub'), 'tenants.google_sub missing');
      assert.ok(cols.includes('google_email'), 'tenants.google_email missing');
      assert.ok(cols.includes('role'), 'tenants.role missing');
      const t = upsertTenant(fx.db, { telegramUserId: 111, telegramChatId: -100111, displayName: 'Legacy' });
      const row = tenantRow(fx.db, t.tenant_id);
      assert.equal(row.role, 'operator');
      assert.equal(row.google_sub, null);
      assert.equal(row.google_email, null);
    } finally {
      fx.cleanup();
    }
  });

  it('T-2: operator bind — the legacy pairing tenant is reused (same tenant_id, google_sub/email stamped, ledger history intact)', () => {
    const resolve = requireResolveSsoTenant();
    const fx = makeDb();
    try {
      const legacy = upsertTenant(fx.db, { telegramUserId: 111, telegramChatId: -100111, displayName: 'Operator' });
      const task = createTask(fx.db, legacy.tenant_id, { source: 'text', requestText: 'history marker' });
      const tenantId = resolve(fx.db, { sub: 'sub-op-1', email: 'op@example.com', name: 'Operator' }, 'operator');
      assert.equal(tenantId, legacy.tenant_id);
      const row = tenantRow(fx.db, tenantId);
      assert.equal(row.google_sub, 'sub-op-1');
      assert.equal(row.google_email, 'op@example.com');
      assert.equal(row.role, 'operator');
      assert.ok(getTask(fx.db, legacy.tenant_id, task.task_id), 'seeded ledger task lost by the bind');
    } finally {
      fx.cleanup();
    }
  });

  it('T-3: member mint — a new synthetic tenant with telegram_chat_id 0 and role member', () => {
    const resolve = requireResolveSsoTenant();
    const fx = makeDb();
    try {
      const tenantId = resolve(fx.db, { sub: 'sub-m-1', email: 'member@example.com', name: 'Member One' }, 'member');
      const row = tenantRow(fx.db, tenantId);
      assert.equal(row.role, 'member');
      assert.equal(row.google_sub, 'sub-m-1');
      assert.equal(row.google_email, 'member@example.com');
      assert.equal(row.telegram_chat_id, 0);
      const n = syntheticIdOf(tenantId);
      assert.ok(n >= 1_000_000_000_000n && n < 2_000_000_000_000n, `synthetic id ${n} outside [1e12, 2e12)`);
      assert.equal(row.telegram_user_id, Number(n));
    } finally {
      fx.cleanup();
    }
  });

  it('T-4: idempotence — the same sub resolves to the same tenant both via the bind and the mint path', () => {
    const resolve = requireResolveSsoTenant();
    const fxBind = makeDb();
    try {
      upsertTenant(fxBind.db, { telegramUserId: 111, telegramChatId: -100111, displayName: 'Operator' });
      const first = resolve(fxBind.db, { sub: 'sub-op-1', email: 'op@example.com' }, 'operator');
      const second = resolve(fxBind.db, { sub: 'sub-op-1', email: 'op@example.com' }, 'operator');
      assert.equal(first, second);
    } finally {
      fxBind.cleanup();
    }
    const fxMint = makeDb();
    try {
      const first = resolve(fxMint.db, { sub: 'sub-m-9', email: 'm9@example.com' }, 'member');
      const second = resolve(fxMint.db, { sub: 'sub-m-9', email: 'm9@example.com' }, 'member');
      assert.equal(first, second);
      const count = (fxMint.db.prepare('SELECT COUNT(*) AS c FROM tenants').get() as { c: number }).c;
      assert.equal(count, 1, 'a second tenant was minted for the same sub');
    } finally {
      fxMint.cleanup();
    }
  });

  it('T-5: two different members mint two distinct tenants inside [1e12, 2e12)', () => {
    const resolve = requireResolveSsoTenant();
    const fx = makeDb();
    try {
      const a = resolve(fx.db, { sub: 'sub-a', email: 'a@example.com' }, 'member');
      const b = resolve(fx.db, { sub: 'sub-b', email: 'b@example.com' }, 'member');
      assert.notEqual(a, b);
      const na = syntheticIdOf(a);
      const nb = syntheticIdOf(b);
      assert.ok(na >= 1_000_000_000_000n && na < 2_000_000_000_000n);
      assert.ok(nb >= 1_000_000_000_000n && nb < 2_000_000_000_000n);
    } finally {
      fx.cleanup();
    }
  });

  it('T-6: pairing continuity — exchangePairingCode mints and consumes normally against the v25 schema', () => {
    const fx = makeDb();
    try {
      const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-sso-pairing-'));
      const pairingPath = join(dir, 'pairing-codes.json');
      // Every char of the sample code must come from the unambiguous charset.
      const code = 'ABCD2345';
      for (const ch of code) assert.ok(PAIRING_CODE_CHARSET.includes(ch));
      const now = new Date();
      writeFileSync(
        pairingPath,
        JSON.stringify([
          {
            code,
            telegram_user_id: 555,
            telegram_chat_id: -100555,
            first_name: null,
            created_at: now.toISOString(),
            expires_at: new Date(now.getTime() + 10 * 60 * 1000).toISOString(),
          },
        ]),
        'utf8'
      );
      try {
        const result = exchangePairingCode(fx.db, code, {
          pairingCodesPath: pairingPath,
          sessionTtlHours: 168,
        });
        assert.equal(result.ok, true);
        if (result.ok) {
          assert.equal(result.tenantId, 't-555');
          const row = tenantRow(fx.db, 't-555');
          assert.equal(row.role, 'operator');
          assert.equal(row.google_sub, null);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    } finally {
      fx.cleanup();
    }
  });

  it('T-7: the partial UNIQUE index refuses a second tenant with the same google_sub', () => {
    const fx = makeDb();
    try {
      const indexes = (
        fx.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'tenants_google_sub'").all() as Array<{ name: string }>
      ).map((r) => r.name);
      assert.ok(indexes.includes('tenants_google_sub'), 'partial UNIQUE index tenants_google_sub missing');
      fx.db.prepare(
        "INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at, google_sub, google_email, role) VALUES ('t-1', 1, 0, 'A', '2026-11-14T00:00:00.000Z', 'dup-sub', 'a@example.com', 'member')"
      ).run();
      assert.throws(() => {
        fx.db.prepare(
          "INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at, google_sub, google_email, role) VALUES ('t-2', 2, 0, 'B', '2026-11-14T00:00:00.000Z', 'dup-sub', 'b@example.com', 'member')"
        ).run();
      });
    } finally {
      fx.cleanup();
    }
  });
});
