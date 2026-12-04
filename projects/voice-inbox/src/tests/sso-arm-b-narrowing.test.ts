/**
 * Account-isolation WP-14: resolveSsoTenant arm (b) narrowing (SPEC §3.12
 * item 1). Arm (b) — the legacy-operator continuity bind — fires ONLY while
 * NO operator tenant is bound to a Google identity (pre-SSO installs). Once
 * any operator row carries a google_sub, the SELECT's NOT EXISTS guard is
 * false: an unbound operator row is inert (the ghost, surfaced by
 * scripts/tenant_admin.py) and a new operator principal falls through to the
 * arm-(c) mint. X33 red-first: against the pre-edit identity.ts the
 * bound-operator case adopts the ghost instead of minting, so ARM-B-2 reds.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLedger } from '../ledger.js';
import { resolveSsoTenant } from '../identity.js';
import type Database from 'better-sqlite3';

interface Seed {
  tenantId: string;
  telegramUserId: number;
  createdAt: string;
  googleSub?: string | null;
  googleEmail?: string | null;
  role?: 'operator' | 'member';
  displayName?: string;
}

/** Direct INSERT with an explicit created_at — "oldest" ordering is the
 *  arm-(b) tiebreak, so the fixture pins it instead of racing nowIso(). */
function seedTenant(db: Database.Database, s: Seed): void {
  db.prepare(
    `INSERT INTO tenants
       (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at, google_sub, google_email, role)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    s.tenantId,
    s.telegramUserId,
    0,
    s.displayName ?? `Tenant ${s.tenantId}`,
    s.createdAt,
    s.googleSub ?? null,
    s.googleEmail ?? null,
    s.role ?? 'operator'
  );
}

interface Fx {
  db: ReturnType<typeof openLedger>;
  dir: string;
  cleanup: () => void;
}

function makeDb(): Fx {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-sso-arm-b-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  return {
    db,
    dir,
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

function tenantRow(
  db: Database.Database,
  tenantId: string
): { tenant_id: string; google_sub: string | null; google_email: string | null; role: string } {
  const row = db
    .prepare('SELECT tenant_id, google_sub, google_email, role FROM tenants WHERE tenant_id = ?')
    .get(tenantId) as
    | { tenant_id: string; google_sub: string | null; google_email: string | null; role: string }
    | undefined;
  assert.ok(row, `tenant row ${tenantId} missing`);
  return row;
}

function tenantCount(db: Database.Database): number {
  return (db.prepare('SELECT COUNT(*) AS c FROM tenants').get() as { c: number }).c;
}

function syntheticIdOf(tenantId: string): bigint {
  assert.match(tenantId, /^t-\d+$/);
  return BigInt(tenantId.slice(2));
}

describe('resolveSsoTenant arm (b) narrowing — account isolation (WP-14)', () => {
  it('ARM-B-1: no bound operator — an operator sign-in adopts the OLDEST unbound operator tenant (pre-SSO continuity)', () => {
    const fx = makeDb();
    try {
      seedTenant(fx.db, { tenantId: 't-222', telegramUserId: 222, createdAt: '2026-11-20T00:00:00.000Z' });
      seedTenant(fx.db, { tenantId: 't-111', telegramUserId: 111, createdAt: '2026-11-01T00:00:00.000Z' });
      const tenantId = resolveSsoTenant(fx.db, { sub: 'sub-op-1', email: 'op@example.com' }, 'operator');
      assert.equal(tenantId, 't-111', 'the OLDEST unbound operator tenant must be adopted');
      const bound = tenantRow(fx.db, 't-111');
      assert.equal(bound.google_sub, 'sub-op-1');
      assert.equal(bound.google_email, 'op@example.com');
      assert.equal(bound.role, 'operator');
      const untouched = tenantRow(fx.db, 't-222');
      assert.equal(untouched.google_sub, null, 'only the adopted row may gain a google_sub');
      assert.equal(tenantCount(fx.db), 2, 'the continuity bind must never mint a second tenant');
    } finally {
      fx.cleanup();
    }
  });

  it('ARM-B-2 (X33): a bound operator exists — a new operator principal MINTS a fresh tenant and the unbound row stays inert', () => {
    const fx = makeDb();
    try {
      // The bound operator (arm a match target) and the unbound ghost row.
      seedTenant(fx.db, {
        tenantId: 't-111',
        telegramUserId: 111,
        createdAt: '2026-11-01T00:00:00.000Z',
        googleSub: 'sub-op-1',
        googleEmail: 'op@example.com',
      });
      seedTenant(fx.db, { tenantId: 't-222', telegramUserId: 222, createdAt: '2026-11-20T00:00:00.000Z' });
      const before = tenantCount(fx.db);
      const tenantId = resolveSsoTenant(
        fx.db,
        { sub: 'sub-op-2', email: 'second-op@example.com', name: 'Second Op' },
        'operator'
      );
      // Arm (c): a fresh synthetic tenant, never the ghost's id.
      assert.notEqual(tenantId, 't-222', 'arm (b) adopted the unbound ghost row while a bound operator exists');
      assert.notEqual(tenantId, 't-111');
      const n = syntheticIdOf(tenantId);
      assert.ok(n >= 1_000_000_000_000n && n < 2_000_000_000_000n, `minted id ${n} outside [1e12, 2e12)`);
      const minted = tenantRow(fx.db, tenantId);
      assert.equal(minted.google_sub, 'sub-op-2');
      assert.equal(minted.google_email, 'second-op@example.com');
      assert.equal(minted.role, 'operator');
      // The ghost row stays exactly as it was — unbound, operator, inert.
      const ghost = tenantRow(fx.db, 't-222');
      assert.equal(ghost.google_sub, null, 'the narrowed arm (b) must never stamp a google_sub on the ghost');
      assert.equal(ghost.role, 'operator');
      assert.equal(tenantCount(fx.db), before + 1, 'exactly one tenant (the mint) added');
    } finally {
      fx.cleanup();
    }
  });

  it('ARM-B-3: the gate flips on the first bind — a second distinct operator principal mints even after a pre-SSO adoption', () => {
    const fx = makeDb();
    try {
      seedTenant(fx.db, { tenantId: 't-111', telegramUserId: 111, createdAt: '2026-11-01T00:00:00.000Z' });
      const adopted = resolveSsoTenant(fx.db, { sub: 'sub-op-1', email: 'op@example.com' }, 'operator');
      assert.equal(adopted, 't-111', 'precondition: with no bound operator, the legacy row is adopted');
      const second = resolveSsoTenant(
        fx.db,
        { sub: 'sub-op-2', email: 'second-op@example.com' },
        'operator'
      );
      assert.notEqual(second, 't-111', 'after the first bind, arm (b) must never fire again');
      const n = syntheticIdOf(second);
      assert.ok(n >= 1_000_000_000_000n && n < 2_000_000_000_000n);
      const first = tenantRow(fx.db, 't-111');
      assert.equal(first.google_sub, 'sub-op-1', 'the adopted row keeps ITS principal, never the new one');
      assert.equal(tenantCount(fx.db), 2);
    } finally {
      fx.cleanup();
    }
  });
});
