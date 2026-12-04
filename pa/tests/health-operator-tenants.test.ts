// account-isolation WP-15 (spec §3.12 item 5): the `pa health` operator-tenant
// standing check. Five ledger outcomes + the never-FAIL rule, each against a
// temp ledger. S1 red-first: the export is reached through a NON-LITERAL
// dynamic import so the pre-edit red is an assertion ("export missing"),
// never a build break. Fixtures use better-sqlite3 directly (S18 allows test
// files outside the dist scans); the production check itself opens the ledger
// through openSqliteDb. Tenant ids are fictional (t-100/t-200/t-300).
import { mkdir, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { before, after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

// Non-literal specifier (S1): tsc cannot type-check a missing export through
// it, so the pre-edit tree builds and the run-level red is the assertion below.
const HEALTH_SPEC = '../src/commands/health.js';

type HealthCheckResult = { name: string; status: string; detail: string };
type CheckOperatorTenants = () => Promise<HealthCheckResult>;

async function getCheckOperatorTenants(): Promise<CheckOperatorTenants> {
  const m = (await import(HEALTH_SPEC)) as Record<string, unknown>;
  assert.equal(
    typeof m.checkOperatorTenants,
    'function',
    'checkOperatorTenants export missing from health.js — WP-15 not landed',
  );
  return m.checkOperatorTenants as CheckOperatorTenants;
}

// The v25+ tenants shape (projects/voice-inbox/src/ledger.ts LEDGER_SCHEMA_SQL,
// tenants table only — the check reads no other table).
const V25_TENANTS_DDL = `CREATE TABLE IF NOT EXISTS tenants (
  tenant_id        TEXT PRIMARY KEY,
  telegram_user_id INTEGER NOT NULL UNIQUE,
  telegram_chat_id INTEGER NOT NULL,
  display_name     TEXT,
  created_at       TEXT NOT NULL,
  google_sub       TEXT,
  google_email     TEXT,
  role             TEXT NOT NULL DEFAULT 'operator'
);`;

// Pre-v25 shape: no role column (and no google_sub — both arrived with v25).
const PRE_V25_TENANTS_DDL = `CREATE TABLE IF NOT EXISTS tenants (
  tenant_id        TEXT PRIMARY KEY,
  telegram_user_id INTEGER NOT NULL UNIQUE,
  telegram_chat_id INTEGER NOT NULL,
  display_name     TEXT,
  created_at       TEXT NOT NULL
);`;

type TenantSeed = { id: string; googleSub: string | null; role?: string };

async function makeLedgerHome(label: string): Promise<string> {
  const home = join(tmpdir(), `pa-health-op-tenants-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  await mkdir(join(home, 'voice-inbox'), { recursive: true });
  return home;
}

function ledgerPath(home: string): string {
  return join(home, 'voice-inbox', 'ledger.sqlite');
}

function createLedger(dbPath: string, schemaSql: string, seeds: TenantSeed[]): void {
  const db = new Database(dbPath);
  db.exec(schemaSql);
  const cols = (db.prepare('PRAGMA table_info(tenants)').all() as Array<{ name: string }>).map((c) => c.name);
  const preV25 = !cols.includes('role');
  const ins = db.prepare(
    preV25
      ? 'INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at) VALUES (?, ?, ?, ?, ?)'
      : 'INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at, google_sub, google_email, role) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  seeds.forEach((s, i) => {
    if (preV25) {
      ins.run(s.id, 10_000 + i, 20_000 + i, s.id, '2026-11-25T00:00:00Z');
    } else {
      ins.run(s.id, 10_000 + i, 20_000 + i, s.id, '2026-11-25T00:00:00Z', s.googleSub, s.googleSub === null ? null : `${s.id}@example.invalid`, s.role ?? 'operator');
    }
  });
  db.close();
}

describe('checkOperatorTenants (account-isolation WP-15)', () => {
  let savedPaHome: string | undefined;
  const homes: string[] = [];

  before(async () => {
    savedPaHome = process.env.PA_HOME;
  });

  after(async () => {
    if (savedPaHome !== undefined) process.env.PA_HOME = savedPaHome;
    else delete process.env.PA_HOME;
    for (const h of homes) await rm(h, { recursive: true, force: true }).catch(() => {});
  });

  async function withLedgerHome(label: string, seed?: (home: string) => Promise<void> | void): Promise<string> {
    const home = await makeLedgerHome(label);
    homes.push(home);
    if (seed) await seed(home);
    process.env.PA_HOME = home;
    return home;
  }

  it('missing ledger ⇒ OK "no ledger", never FAIL', async () => {
    const checkOperatorTenants = await getCheckOperatorTenants();
    await withLedgerHome('missing'); // voice-inbox dir exists, ledger file does not
    const r = await checkOperatorTenants();
    assert.equal(r.status, 'OK');
    assert.notEqual(r.status, 'FAIL');
    assert.ok(r.detail.includes('no ledger'), `detail should say no ledger, got: ${r.detail}`);
  });

  it('pre-v25 ledger (tenants has no role column) ⇒ OK "pre-v25 ledger", never FAIL', async () => {
    const checkOperatorTenants = await getCheckOperatorTenants();
    await withLedgerHome('prev25', (home) => {
      createLedger(ledgerPath(home), PRE_V25_TENANTS_DDL, [{ id: 't-100', googleSub: null }]);
    });
    const r = await checkOperatorTenants();
    assert.equal(r.status, 'OK');
    assert.notEqual(r.status, 'FAIL');
    assert.ok(r.detail.includes('pre-v25'), `detail should say pre-v25 ledger, got: ${r.detail}`);
  });

  it('bound + unbound operators ⇒ WARN listing the exact unbound ids', async () => {
    const checkOperatorTenants = await getCheckOperatorTenants();
    await withLedgerHome('warn', (home) => {
      createLedger(ledgerPath(home), V25_TENANTS_DDL, [
        { id: 't-100', googleSub: 'sub-op-1' },
        { id: 't-200', googleSub: null },
        { id: 't-300', googleSub: null },
      ]);
    });
    const r = await checkOperatorTenants();
    assert.equal(r.status, 'WARN');
    assert.notEqual(r.status, 'FAIL');
    assert.equal(r.detail, '2 operator account(s) with no sign-in identity: t-200, t-300');
  });

  it('bound operators only ⇒ OK, never FAIL', async () => {
    const checkOperatorTenants = await getCheckOperatorTenants();
    await withLedgerHome('bound-only', (home) => {
      createLedger(ledgerPath(home), V25_TENANTS_DDL, [{ id: 't-100', googleSub: 'sub-op-1' }]);
    });
    const r = await checkOperatorTenants();
    assert.equal(r.status, 'OK');
    assert.notEqual(r.status, 'FAIL');
  });

  it('unbound operators with NO bound operator (pre-SSO install) ⇒ OK (S11) — the X35 can-fail case', async () => {
    const checkOperatorTenants = await getCheckOperatorTenants();
    await withLedgerHome('unbound-only', (home) => {
      createLedger(ledgerPath(home), V25_TENANTS_DDL, [
        { id: 't-200', googleSub: null },
        { id: 't-300', googleSub: null },
      ]);
    });
    const r = await checkOperatorTenants();
    assert.equal(r.status, 'OK', 'S11: a pre-SSO install (every operator row paired-only) is OK, not WARN');
    assert.notEqual(r.status, 'FAIL');
    assert.ok(r.detail.includes('pre-SSO'), `detail should name the pre-SSO posture, got: ${r.detail}`);
  });

  it('never FAIL even when the ledger is unreadable (else-OK arm)', async () => {
    const checkOperatorTenants = await getCheckOperatorTenants();
    await withLedgerHome('corrupt', async (home) => {
      await writeFile(ledgerPath(home), Buffer.from('this is not a sqlite database'));
    });
    const r = await checkOperatorTenants();
    assert.notEqual(r.status, 'FAIL', 'spec §3.12 item 5: the check NEVER returns FAIL');
    assert.equal(r.status, 'OK');
  });

  it('healthCommand renders the operator-tenants row (registered in the Promise.all array)', async () => {
    await withLedgerHome('render', (home) => {
      createLedger(ledgerPath(home), V25_TENANTS_DDL, [
        { id: 't-100', googleSub: 'sub-op-1' },
        { id: 't-200', googleSub: null },
      ]);
    });
    // Minimal home: secrets.env + bot lock file, as health-cmd.test.ts does,
    // so the other checks resolve without FAIL-worthy surprises.
    await writeFile(join(process.env.PA_HOME as string, 'secrets.env'), 'TELEGRAM_BOT_TOKEN=test\nTELEGRAM_CHAT_ID=123\nPA_OPERATOR_USER_ID=pa-health-test\n');
    await writeFile(join(process.env.PA_HOME as string, 'telegram-bot.lock'), '99999\n');

    const m = (await import(HEALTH_SPEC)) as Record<string, unknown>;
    assert.equal(typeof m.healthCommand, 'function', 'healthCommand export missing from health.js');
    const healthCommand = m.healthCommand as (args?: string[]) => Promise<void>;
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => { logs.push(args.join(' ')); };
    try {
      process.env.NO_COLOR = '1';
      await healthCommand();
    } finally {
      console.log = originalLog;
    }
    const output = logs.join('\n');
    assert.ok(output.includes('operator-tenants'), 'health output should carry the operator-tenants row');
    assert.ok(output.includes('no sign-in identity'), 'health output should carry the WARN detail');
  });
});
