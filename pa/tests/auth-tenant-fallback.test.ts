/**
 * Account isolation C33 (2026-11-23): a machine-started sign-in card resolves
 * its tenant from the ledger when no --tenant / PA_AUTH_TENANT is given, and
 * that fallback must consider ONLY operator-role tenants. Drives the REAL
 * consumer (`mintRequest`) over a real sqlite ledger with `tenants.role`.
 * Before the fix the fallback was "the tenant of the newest input_request",
 * so a member's newest question card pulled the operator's sign-in link and
 * device code into the member's account.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createTempPaHome, cleanup } from './helpers.js';
import { mintRequest, type BrokerDeps } from '../src/lib/auth/broker-api.js';
import { resetTenantRoleCacheForTest } from '../src/lib/voice-inbox-ledger.js';

let dir: string;
let ledgerFile: string;
let seq = 0;
let savedEnv: string | undefined;

function openLedgerDb(path: string, withRole: boolean): any {
  const db = new Database(path);
  const roleCol = withRole ? ", role TEXT NOT NULL DEFAULT 'operator'" : '';
  db.exec(`
    CREATE TABLE IF NOT EXISTS tenants (tenant_id TEXT PRIMARY KEY${roleCol});
    CREATE TABLE IF NOT EXISTS tasks (task_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, state TEXT NOT NULL,
      conversation_id TEXT NOT NULL, routed_to TEXT, worker_resource TEXT);
    CREATE TABLE IF NOT EXISTS input_requests (request_id TEXT PRIMARY KEY, task_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL, kind TEXT NOT NULL, prompt TEXT NOT NULL, params_json TEXT NOT NULL,
      status TEXT NOT NULL, answer_pointer TEXT, created_at TEXT NOT NULL, answered_at TEXT);
  `);
  return db;
}

function modules(withRole: boolean) {
  return {
    ledger: {
      openLedger: (p: string) => openLedgerDb(p, withRole),
      createTask(db: any, tenantId: string, opts: { conversationId?: string }) {
        const taskId = `vi-tf${String(++seq).padStart(6, '0')}`;
        const conversationId = opts.conversationId ?? `cv-${taskId}`;
        db.prepare('INSERT INTO tasks (task_id, tenant_id, state, conversation_id) VALUES (?,?,?,?)').run(
          taskId, tenantId, 'running', conversationId);
        return { task_id: taskId, conversation_id: conversationId };
      },
      transitionTask() {},
      createInputRequest(db: any, tenantId: string, taskId: string, opts: any) {
        const requestId = `ir-tf${String(++seq).padStart(6, '0')}`;
        const params = JSON.stringify(opts.params ?? {});
        db.prepare('INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt, params_json, status, created_at) VALUES (?,?,?,?,?,?,?,?)')
          .run(requestId, taskId, tenantId, opts.kind, opts.prompt, params, 'pending', '2026-11-23T12:00:00.000Z');
        return { request: { request_id: requestId, params_json: params, created_at: '2026-11-23T12:00:00.000Z' } };
      },
    },
    config: { ledgerPath: () => ledgerFile },
    bridgeWriter: {},
    answerResume: {},
  } as any;
}

function deps(withRole = true): BrokerDeps {
  return {
    repoRootFn: async () => '/fake/repo',
    loadVoiceInboxModules: async () => modules(withRole),
    notifyFn: async () => undefined,
  };
}

function seed(
  rows: Array<{ id: string; role: string }>,
  asks: Array<{ tenant: string; at: string }>,
  withRole = true,
): void {
  const db = openLedgerDb(ledgerFile, withRole);
  try {
    for (const r of rows) {
      if (withRole) db.prepare('INSERT INTO tenants (tenant_id, role) VALUES (?, ?)').run(r.id, r.role);
      else db.prepare('INSERT INTO tenants (tenant_id) VALUES (?)').run(r.id);
    }
    asks.forEach((a, i) => {
      db.prepare('INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt, params_json, status, created_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(`ir-seed${i}`, `vi-seed${i}`, a.tenant, 'text', 'q', '{}', 'pending', a.at);
    });
  } finally {
    db.close();
  }
}

function cardsFor(tenant: string): number {
  const db = openLedgerDb(ledgerFile, true);
  try {
    const row = db
      .prepare("SELECT COUNT(*) AS n FROM input_requests WHERE tenant_id = ? AND request_id LIKE 'ir-tf%'")
      .get(tenant) as { n: number };
    return row.n;
  } finally {
    db.close();
  }
}

const SIGNIN = {
  shape: 'S3' as const,
  provider: 'agy',
  prompt: 'Re-login needed for agy.',
  url: 'https://accounts.google.com/o/oauth2/auth?x=1',
};

describe('auth tenant fallback (C33)', () => {
  beforeEach(async () => {
    dir = await createTempPaHome();
    mkdirSync(join(dir, 'voice-inbox'), { recursive: true });
    ledgerFile = join(dir, 'voice-inbox', 'ledger.sqlite');
    savedEnv = process.env.PA_AUTH_TENANT;
    delete process.env.PA_AUTH_TENANT;
    resetTenantRoleCacheForTest();
  });
  afterEach(async () => {
    if (savedEnv === undefined) delete process.env.PA_AUTH_TENANT;
    else process.env.PA_AUTH_TENANT = savedEnv;
    await cleanup(dir);
  });

  it('operator + member, member card newest: the sign-in card goes to the operator', async () => {
    seed(
      [{ id: 't-op', role: 'operator' }, { id: 't-mem', role: 'member' }],
      [{ tenant: 't-op', at: '2026-11-23T10:00:00.000Z' }, { tenant: 't-mem', at: '2026-11-23T11:00:00.000Z' }],
    );
    const res = await mintRequest(SIGNIN, deps());
    assert.equal(res.tenantId, 't-op');
    assert.equal(cardsFor('t-op'), 1);
    assert.equal(cardsFor('t-mem'), 0);
  });

  it('member-only ledger: nothing is delivered and the mint is refused', async () => {
    seed([{ id: 't-mem', role: 'member' }], [{ tenant: 't-mem', at: '2026-11-23T11:00:00.000Z' }]);
    await assert.rejects(() => mintRequest(SIGNIN, deps()), /cannot resolve a tenant/);
    assert.equal(cardsFor('t-mem'), 0);
  });

  it('a tenant whose role cannot be read is not an operator (no role column)', async () => {
    seed([{ id: 't-x', role: 'operator' }], [], false);
    await assert.rejects(() => mintRequest(SIGNIN, deps(false)), /cannot resolve a tenant/);
  });

  it('operator-only ledger: unchanged', async () => {
    seed([{ id: 't-op', role: 'operator' }], []);
    const res = await mintRequest(SIGNIN, deps());
    assert.equal(res.tenantId, 't-op');
  });

  it('two operators: the newest ask among operators wins, a newer member ask is ignored', async () => {
    seed(
      [{ id: 't-op1', role: 'operator' }, { id: 't-op2', role: 'operator' }, { id: 't-mem', role: 'member' }],
      [
        { tenant: 't-op1', at: '2026-11-23T09:00:00.000Z' },
        { tenant: 't-op2', at: '2026-11-23T10:00:00.000Z' },
        { tenant: 't-mem', at: '2026-11-23T11:00:00.000Z' },
      ],
    );
    const res = await mintRequest(SIGNIN, deps());
    assert.equal(res.tenantId, 't-op2');
  });

  it('explicit --tenant and PA_AUTH_TENANT still win, unchanged', async () => {
    seed([{ id: 't-op', role: 'operator' }, { id: 't-mem', role: 'member' }], []);
    assert.equal((await mintRequest({ ...SIGNIN, tenantId: 't-mem' }, deps())).tenantId, 't-mem');
    process.env.PA_AUTH_TENANT = 't-op';
    assert.equal((await mintRequest(SIGNIN, deps())).tenantId, 't-op');
  });
});
