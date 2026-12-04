/**
 * Single-owner install convergence (2026-11-28; FEATURE-NOTES § Single-owner
 * tenant drift): on a single-owner install — PA_OPERATOR_USER_ID configured —
 * the first Google sign-in and the pairing exchange resolve to the SAME owner
 * tenant, whichever runs first. Before the fix an SSO-first install split the
 * owner: SSO minted `t-<1e12 + sha256(sub) mod 1e12>` while pairing upserts
 * `t-<PA_OPERATOR_USER_ID>`. Placement note: this test lives in vi's
 * src/tests (NOT pa/tests) — the D10 convention forbids pa tests from
 * touching projects/voice-inbox/dist, and identity.ts is vi-only code.
 *
 * Env discipline: every scenario SETS or DELETES PA_OPERATOR_USER_ID
 * explicitly and points PA_HOME at its own temp dir (the secrets.env read is
 * isolated); this machine's ambient PA_OPERATOR_USER_ID must never leak into
 * a verdict. VOICE_INBOX_JWT_SECRET is pinned like the sibling suites so the
 * session mint never touches the real ~/.pa.
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLedger } from '../ledger.js';
import { exchangePairingCode, resolveSsoTenant } from '../identity.js';
import type Database from 'better-sqlite3';

process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-tenant-single-owner';

const PRINCIPAL = '424242';
const OWNER_SUB = 'sub-owner-1';
const OWNER_EMAIL = 'owner@example.com';

const savedPrincipal = process.env.PA_OPERATOR_USER_ID;
const savedHome = process.env.PA_HOME;

interface Fx {
  db: ReturnType<typeof openLedger>;
  dir: string;
  pairingPath: string;
  cleanup: () => void;
}

function makeFx(): Fx {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-tenant-single-owner-'));
  process.env.PA_HOME = dir; // secrets.env (and any paHome default) resolves inside the fixture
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

function setPrincipalEnv(value: string | null): void {
  if (value === null) delete process.env.PA_OPERATOR_USER_ID;
  else process.env.PA_OPERATOR_USER_ID = value;
}

beforeEach(() => {
  setPrincipalEnv(PRINCIPAL);
});

afterEach(() => {
  if (savedPrincipal === undefined) delete process.env.PA_OPERATOR_USER_ID;
  else process.env.PA_OPERATOR_USER_ID = savedPrincipal;
  if (savedHome === undefined) delete process.env.PA_HOME;
  else process.env.PA_HOME = savedHome;
});

function writePairingFile(fx: Fx, telegramUserId: number, code = 'ABCD2345'): void {
  const created = new Date(); // now-relative TTL — a fixed stamp would already be expired at run time
  writeFileSync(
    fx.pairingPath,
    JSON.stringify([
      {
        code,
        telegram_user_id: telegramUserId,
        telegram_chat_id: 0,
        first_name: null,
        created_at: created.toISOString(),
        expires_at: new Date(created.getTime() + 10 * 60 * 1000).toISOString(),
      },
    ]),
    'utf8'
  );
}

function seedBoundOwner(
  db: Database.Database,
  tenantId: string,
  telegramUserId: number
): void {
  db.prepare(
    `INSERT INTO tenants
       (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at, google_sub, google_email, role)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'operator')`
  ).run(
    tenantId,
    telegramUserId,
    0,
    'Owner',
    '2026-11-01T00:00:00.000Z',
    OWNER_SUB,
    OWNER_EMAIL
  );
}

function tenantIds(db: Database.Database): string[] {
  return (
    db.prepare('SELECT tenant_id FROM tenants ORDER BY tenant_id').all() as Array<{
      tenant_id: string;
    }>
  ).map((r) => r.tenant_id);
}

function tenantRow(db: Database.Database, tenantId: string): {
  google_sub: string | null;
  google_email: string | null;
  role: string;
  telegram_chat_id: number;
} {
  const row = db
    .prepare(
      'SELECT google_sub, google_email, role, telegram_chat_id FROM tenants WHERE tenant_id = ?'
    )
    .get(tenantId) as
    | { google_sub: string | null; google_email: string | null; role: string; telegram_chat_id: number }
    | undefined;
  assert.ok(row, `tenant row ${tenantId} missing`);
  return row;
}

describe('single-owner install convergence — SSO and pairing land on ONE owner tenant', () => {
  it('SO-1 (a): SSO first, pairing second — the owner mint adopts t-<PA_OPERATOR_USER_ID> and the exchange lands on it', () => {
    const fx = makeFx();
    try {
      const ssoTenant = resolveSsoTenant(fx.db, { sub: OWNER_SUB, email: OWNER_EMAIL }, 'operator');
      assert.equal(ssoTenant, `t-${PRINCIPAL}`, 'the first owner SSO mint must adopt t-<PA_OPERATOR_USER_ID>');
      writePairingFile(fx, Number(PRINCIPAL));
      const result = exchangePairingCode(fx.db, 'ABCD2345', {
        pairingCodesPath: fx.pairingPath,
        sessionTtlHours: 168,
      });
      assert.ok(result.ok, 'the pairing exchange must succeed');
      if (result.ok) assert.equal(result.tenantId, `t-${PRINCIPAL}`);
      assert.deepEqual(tenantIds(fx.db), [`t-${PRINCIPAL}`], 'exactly ONE owner tenant');
      const row = tenantRow(fx.db, `t-${PRINCIPAL}`);
      assert.equal(row.google_sub, OWNER_SUB, 'the single row keeps the SSO binding');
      assert.equal(row.role, 'operator');
    } finally {
      fx.cleanup();
    }
  });

  it('SO-2 (a): pairing binds a pre-existing Google-bound owner even when its id is NOT t-<principal>', () => {
    const fx = makeFx();
    try {
      // A ledger drifted before the fix: SSO minted a synthetic owner id.
      seedBoundOwner(fx.db, 't-1999999999999', 1999999999999);
      writePairingFile(fx, Number(PRINCIPAL));
      const result = exchangePairingCode(fx.db, 'ABCD2345', {
        pairingCodesPath: fx.pairingPath,
        sessionTtlHours: 168,
      });
      assert.ok(result.ok, 'the pairing exchange must succeed');
      if (result.ok) {
        assert.equal(result.tenantId, 't-1999999999999', 'the exchange must land on the existing owner tenant');
        const tokenClaims = result.token.split('.');
        assert.equal(tokenClaims.length, 3, 'a session JWT is still minted for the bound tenant');
      }
      assert.deepEqual(tenantIds(fx.db), ['t-1999999999999'], 'no second owner row may be minted');
      const row = tenantRow(fx.db, 't-1999999999999');
      assert.equal(row.google_sub, OWNER_SUB, 'the bind must never rewrite the owner identity');
      assert.equal(row.role, 'operator');
    } finally {
      fx.cleanup();
    }
  });

  it('SO-3 (b): pairing first, SSO second — the SSO bind claims the t-<principal> row the exchange minted', () => {
    const fx = makeFx();
    try {
      writePairingFile(fx, Number(PRINCIPAL));
      const result = exchangePairingCode(fx.db, 'ABCD2345', {
        pairingCodesPath: fx.pairingPath,
        sessionTtlHours: 168,
      });
      assert.ok(result.ok);
      if (result.ok) assert.equal(result.tenantId, `t-${PRINCIPAL}`);
      const ssoTenant = resolveSsoTenant(fx.db, { sub: OWNER_SUB, email: OWNER_EMAIL }, 'operator');
      assert.equal(ssoTenant, `t-${PRINCIPAL}`, 'the SSO bind must claim the pairing-minted owner row');
      assert.deepEqual(tenantIds(fx.db), [`t-${PRINCIPAL}`], 'exactly ONE owner tenant');
      const row = tenantRow(fx.db, `t-${PRINCIPAL}`);
      assert.equal(row.google_sub, OWNER_SUB);
      assert.equal(row.role, 'operator');
    } finally {
      fx.cleanup();
    }
  });

  it('SO-4 (c): PA_OPERATOR_USER_ID unset — today\'s behaviour is unchanged', () => {
    const fx = makeFx();
    try {
      setPrincipalEnv(null); // env unset; the fixture home carries no secrets.env either
      const ssoTenant = resolveSsoTenant(fx.db, { sub: OWNER_SUB, email: OWNER_EMAIL }, 'operator');
      const n = BigInt(ssoTenant.slice(2));
      assert.ok(n >= 1_000_000_000_000n && n < 2_000_000_000_000n, 'the SSO mint stays synthetic');
      writePairingFile(fx, 555);
      const result = exchangePairingCode(fx.db, 'ABCD2345', {
        pairingCodesPath: fx.pairingPath,
        sessionTtlHours: 168,
      });
      assert.ok(result.ok);
      if (result.ok) assert.equal(result.tenantId, 't-555', 'pairing keeps t-<telegram_user_id>');
      assert.deepEqual(tenantIds(fx.db).sort(), [ssoTenant, 't-555'], 'two tenants — the documented pre-fix drift');
      assert.equal(tenantRow(fx.db, 't-555').google_sub, null);
    } finally {
      fx.cleanup();
    }
  });

  it('SO-5 (d): a second, different Google account never becomes the owner nor takes t-<principal>', () => {
    const fx = makeFx();
    try {
      const owner = resolveSsoTenant(fx.db, { sub: OWNER_SUB, email: OWNER_EMAIL }, 'operator');
      assert.equal(owner, `t-${PRINCIPAL}`);
      const second = resolveSsoTenant(
        fx.db,
        { sub: 'sub-second-op', email: 'second@example.com', name: 'Second Op' },
        'operator'
      );
      assert.notEqual(second, `t-${PRINCIPAL}`, 'a second operator-allowlisted account must not take the owner id');
      const n = BigInt(second.slice(2));
      assert.ok(n >= 1_000_000_000_000n && n < 2_000_000_000_000n, 'the second account mints synthetic');
      const ownerRow = tenantRow(fx.db, `t-${PRINCIPAL}`);
      assert.equal(ownerRow.google_sub, OWNER_SUB, 'the owner row keeps ITS principal');
      const member = resolveSsoTenant(fx.db, { sub: 'sub-member', email: 'member@example.com' }, 'member');
      assert.notEqual(member, `t-${PRINCIPAL}`);
      assert.equal(tenantRow(fx.db, member).role, 'member');
    } finally {
      fx.cleanup();
    }
  });

  it('SO-6: a member pairing (entry id ≠ principal) still mints its own tenant while the principal is configured', () => {
    const fx = makeFx();
    try {
      seedBoundOwner(fx.db, `t-${PRINCIPAL}`, Number(PRINCIPAL));
      writePairingFile(fx, 777);
      const result = exchangePairingCode(fx.db, 'ABCD2345', {
        pairingCodesPath: fx.pairingPath,
        sessionTtlHours: 168,
      });
      assert.ok(result.ok);
      if (result.ok) assert.equal(result.tenantId, 't-777', 'a non-principal entry mints its own tenant');
      assert.deepEqual(tenantIds(fx.db).sort(), [`t-${PRINCIPAL}`, 't-777']);
      assert.equal(tenantRow(fx.db, 't-777').google_sub, null);
    } finally {
      fx.cleanup();
    }
  });

  it('SO-7: the principal resolves from secrets.env when the env is unset', () => {
    const fx = makeFx();
    try {
      setPrincipalEnv(null);
      writeFileSync(join(fx.dir, 'secrets.env'), `PA_OPERATOR_USER_ID=${PRINCIPAL}\n`, 'utf8');
      const ssoTenant = resolveSsoTenant(fx.db, { sub: OWNER_SUB, email: OWNER_EMAIL }, 'operator');
      assert.equal(ssoTenant, `t-${PRINCIPAL}`, 'the secrets.env fallback must feed the owner adoption');
    } finally {
      fx.cleanup();
    }
  });

  // SO-8..SO-10 (arm-(b) member-pairing guard, 2026-11-28): pairing rows mint
  // with the schema-default role 'operator', so the legacy OLDEST-row bind in
  // resolveSsoTenant arm (b) once handed the owner's first Google sign-in to a
  // MEMBER's row whenever the member paired before the owner ever signed in.
  // With the principal known, arm (b) may bind ONLY the row at
  // `t-<principal>`; without it the legacy behavior stands (a documented
  // limit — SO-10). Stepped exchange clocks keep the older/newer row order
  // deterministic (both instants sit inside writePairingFile's 10-min TTL).
  it('SO-8: principal set — a member pairing FIRST never receives the owner Google binding; the owner lands on t-<principal>', () => {
    const fx = makeFx();
    try {
      const base = Date.now() - 5 * 60_000;
      writePairingFile(fx, 777);
      const member = exchangePairingCode(fx.db, 'ABCD2345', {
        pairingCodesPath: fx.pairingPath,
        sessionTtlHours: 168,
        now: () => new Date(base),
      });
      assert.ok(member.ok, 'the member pairing exchange must succeed');
      if (member.ok) assert.equal(member.tenantId, 't-777');
      const ssoTenant = resolveSsoTenant(fx.db, { sub: OWNER_SUB, email: OWNER_EMAIL }, 'operator');
      assert.equal(
        ssoTenant,
        `t-${PRINCIPAL}`,
        'the owner sign-in must NOT bind the member row; it lands on t-<principal>'
      );
      const memberRow = tenantRow(fx.db, 't-777');
      assert.equal(memberRow.google_sub, null, 'the member row carries no google binding');
      assert.equal(memberRow.google_email, null);
      const ownerRow = tenantRow(fx.db, `t-${PRINCIPAL}`);
      assert.equal(ownerRow.google_sub, OWNER_SUB);
      assert.equal(ownerRow.role, 'operator');
      assert.deepEqual(
        tenantIds(fx.db).sort(),
        [`t-${PRINCIPAL}`, 't-777'],
        'two tenants — the member row is never renamed or renumbered'
      );
    } finally {
      fx.cleanup();
    }
  });

  it('SO-9: principal set — an older unbound member row does not shadow the owner t-<principal> row in arm (b)', () => {
    const fx = makeFx();
    try {
      const base = Date.now() - 5 * 60_000;
      writePairingFile(fx, 777, 'ABCD2345');
      const member = exchangePairingCode(fx.db, 'ABCD2345', {
        pairingCodesPath: fx.pairingPath,
        sessionTtlHours: 168,
        now: () => new Date(base), // the member row mints FIRST — the OLDER row
      });
      assert.ok(member.ok, 'the member pairing exchange must succeed');
      if (member.ok) assert.equal(member.tenantId, 't-777');
      writePairingFile(fx, Number(PRINCIPAL), 'WXYZ6789');
      const owner = exchangePairingCode(fx.db, 'WXYZ6789', {
        pairingCodesPath: fx.pairingPath,
        sessionTtlHours: 168,
        now: () => new Date(base + 60_000), // the owner row mints LATER
      });
      assert.ok(owner.ok, 'the owner pairing exchange must succeed');
      if (owner.ok) assert.equal(owner.tenantId, `t-${PRINCIPAL}`);
      const ssoTenant = resolveSsoTenant(fx.db, { sub: OWNER_SUB, email: OWNER_EMAIL }, 'operator');
      assert.equal(
        ssoTenant,
        `t-${PRINCIPAL}`,
        'arm (b) must bind the principal row, never the older member row'
      );
      assert.equal(tenantRow(fx.db, 't-777').google_sub, null, 'the older member row stays unbound');
      assert.equal(tenantRow(fx.db, `t-${PRINCIPAL}`).google_sub, OWNER_SUB);
      assert.deepEqual(tenantIds(fx.db).sort(), [`t-${PRINCIPAL}`, 't-777']);
    } finally {
      fx.cleanup();
    }
  });

  it('SO-10: principal unset — member-first then SSO keeps the legacy oldest-row bind (documented limit)', () => {
    const fx = makeFx();
    try {
      setPrincipalEnv(null); // owner and member are indistinguishable without the principal
      writePairingFile(fx, 777);
      const member = exchangePairingCode(fx.db, 'ABCD2345', {
        pairingCodesPath: fx.pairingPath,
        sessionTtlHours: 168,
      });
      assert.ok(member.ok, 'the member pairing exchange must succeed');
      if (member.ok) assert.equal(member.tenantId, 't-777');
      const ssoTenant = resolveSsoTenant(fx.db, { sub: OWNER_SUB, email: OWNER_EMAIL }, 'operator');
      assert.equal(
        ssoTenant,
        't-777',
        'without the principal the legacy oldest-row bind stands — the known limit'
      );
      assert.equal(
        tenantRow(fx.db, 't-777').google_sub,
        OWNER_SUB,
        'the member row does receive the binding in this mode'
      );
    } finally {
      fx.cleanup();
    }
  });

  // SO-11..SO-15 (verifier probes, 2026-11-28 adversarial verify): the arm-(b)
  // guard's remaining attack surface — the secrets.env principal source, the
  // env>secrets precedence, digit-principal canonicalization (pair.ts stores
  // digit principals as NUMBERS, so the row id is t-Number(principal)),
  // bind-order independence, and repeat sign-in past a bound owner row.
  it('SO-11: principal from secrets.env ONLY still guards arm (b) — a member pairing first never receives the binding', () => {
    const fx = makeFx();
    try {
      setPrincipalEnv(null); // env unset — the principal must come from secrets.env
      writeFileSync(join(fx.dir, 'secrets.env'), `PA_OPERATOR_USER_ID=${PRINCIPAL}\n`, 'utf8');
      writePairingFile(fx, 777);
      const member = exchangePairingCode(fx.db, 'ABCD2345', {
        pairingCodesPath: fx.pairingPath,
        sessionTtlHours: 168,
      });
      assert.ok(member.ok, 'the member pairing exchange must succeed');
      if (member.ok) assert.equal(member.tenantId, 't-777');
      const ssoTenant = resolveSsoTenant(fx.db, { sub: OWNER_SUB, email: OWNER_EMAIL }, 'operator');
      assert.equal(
        ssoTenant,
        `t-${PRINCIPAL}`,
        'the secrets.env principal must drive the guard exactly like the env one'
      );
      assert.equal(tenantRow(fx.db, 't-777').google_sub, null, 'the member row stays unbound');
      assert.equal(tenantRow(fx.db, `t-${PRINCIPAL}`).google_sub, OWNER_SUB);
    } finally {
      fx.cleanup();
    }
  });

  it('SO-12: the env principal WINS over secrets.env — arm (b) binds the env id, never the secrets one', () => {
    const fx = makeFx();
    try {
      setPrincipalEnv('999999'); // frozen resolution order: env beats secrets.env
      writeFileSync(join(fx.dir, 'secrets.env'), `PA_OPERATOR_USER_ID=${PRINCIPAL}\n`, 'utf8');
      writePairingFile(fx, 777);
      const member = exchangePairingCode(fx.db, 'ABCD2345', {
        pairingCodesPath: fx.pairingPath,
        sessionTtlHours: 168,
      });
      assert.ok(member.ok, 'the member pairing exchange must succeed');
      const ssoTenant = resolveSsoTenant(fx.db, { sub: OWNER_SUB, email: OWNER_EMAIL }, 'operator');
      assert.equal(ssoTenant, 't-999999', 'the ENV principal drives arm (b)');
      assert.equal(tenantRow(fx.db, 't-777').google_sub, null);
      assert.deepEqual(
        tenantIds(fx.db).sort(),
        ['t-777', 't-999999'],
        'the secrets.env principal must NOT mint a second owner row'
      );
    } finally {
      fx.cleanup();
    }
  });

  it('SO-13: a digit principal with leading zeros canonicalizes to the pairing-minted row id — ONE owner tenant', () => {
    const fx = makeFx();
    try {
      // pair.ts stores digit principals as NUMBERS: "0424242" lands in the
      // file as 424242, so the pairing row is t-424242. Arm (b) and the mint
      // adoption must resolve the SAME id or the owner splits in two.
      setPrincipalEnv('0424242');
      writePairingFile(fx, 424242);
      const ownerPairing = exchangePairingCode(fx.db, 'ABCD2345', {
        pairingCodesPath: fx.pairingPath,
        sessionTtlHours: 168,
      });
      assert.ok(ownerPairing.ok, 'the owner pairing exchange must succeed');
      if (ownerPairing.ok) assert.equal(ownerPairing.tenantId, 't-424242');
      const ssoTenant = resolveSsoTenant(fx.db, { sub: OWNER_SUB, email: OWNER_EMAIL }, 'operator');
      assert.equal(
        ssoTenant,
        't-424242',
        'SSO must land on the pairing-minted row t-Number(principal), not t-0424242'
      );
      assert.deepEqual(tenantIds(fx.db), ['t-424242'], 'exactly ONE owner row — never a split');
      const row = tenantRow(fx.db, 't-424242');
      assert.equal(row.google_sub, OWNER_SUB);
      assert.equal(row.role, 'operator');
    } finally {
      fx.cleanup();
    }
  });

  it('SO-14: two unbound rows with the owner row OLDER than the member row — arm (b) still binds the owner row', () => {
    const fx = makeFx();
    try {
      const base = Date.now() - 5 * 60_000;
      writePairingFile(fx, Number(PRINCIPAL), 'WXYZ6789');
      const owner = exchangePairingCode(fx.db, 'WXYZ6789', {
        pairingCodesPath: fx.pairingPath,
        sessionTtlHours: 168,
        now: () => new Date(base), // the owner row mints FIRST — the OLDER row
      });
      assert.ok(owner.ok, 'the owner pairing exchange must succeed');
      writePairingFile(fx, 777, 'ABCD2345');
      const member = exchangePairingCode(fx.db, 'ABCD2345', {
        pairingCodesPath: fx.pairingPath,
        sessionTtlHours: 168,
        now: () => new Date(base + 60_000), // the member row mints LATER
      });
      assert.ok(member.ok, 'the member pairing exchange must succeed');
      const ssoTenant = resolveSsoTenant(fx.db, { sub: OWNER_SUB, email: OWNER_EMAIL }, 'operator');
      assert.equal(
        ssoTenant,
        `t-${PRINCIPAL}`,
        'arm (b) binds by id, never by age — either row order lands on t-<principal>'
      );
      assert.equal(tenantRow(fx.db, 't-777').google_sub, null);
    } finally {
      fx.cleanup();
    }
  });

  it('SO-15: a repeat sign-in past a Google-BOUND owner row takes arm (a) and never touches a newer member row', () => {
    const fx = makeFx();
    try {
      writePairingFile(fx, Number(PRINCIPAL));
      const ownerPairing = exchangePairingCode(fx.db, 'ABCD2345', {
        pairingCodesPath: fx.pairingPath,
        sessionTtlHours: 168,
      });
      assert.ok(ownerPairing.ok);
      const first = resolveSsoTenant(fx.db, { sub: OWNER_SUB, email: OWNER_EMAIL }, 'operator');
      assert.equal(first, `t-${PRINCIPAL}`);
      writePairingFile(fx, 777, 'KLMN3456'); // a fresh code — ABCD2345 is burned
      const member = exchangePairingCode(fx.db, 'KLMN3456', {
        pairingCodesPath: fx.pairingPath,
        sessionTtlHours: 168,
      });
      assert.ok(member.ok, 'the member pairing exchange must succeed');
      const again = resolveSsoTenant(fx.db, { sub: OWNER_SUB, email: 'owner-new@example.com' }, 'operator');
      assert.equal(again, `t-${PRINCIPAL}`, 'arm (a) matches by sub — the bound owner row is returned');
      assert.equal(tenantRow(fx.db, 't-777').google_sub, null, 'the member row never receives a binding');
      assert.equal(tenantRow(fx.db, `t-${PRINCIPAL}`).google_email, 'owner-new@example.com');
      assert.deepEqual(tenantIds(fx.db).sort(), [`t-${PRINCIPAL}`, 't-777']);
    } finally {
      fx.cleanup();
    }
  });
});
