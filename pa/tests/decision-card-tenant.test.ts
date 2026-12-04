/**
 * Account isolation C33 sibling (2026-11-23): an operator decision card that
 * resolves its tenant from the ledger table (no PA_VOICE_INBOX_TENANT, no
 * PA_OPERATOR_USER_ID) must land ONLY in an operator-role tenant. Before the
 * fix `resolveOperatorTenant` took "the only tenants row" whatever its role,
 * so a ledger holding just a member tenant handed that member the operator's
 * card and ask. Drives the REAL resolver and the REAL `openDecisionCard`
 * over a real sqlite `tenants` table with a `role` column.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { join } from 'path';
import { resolveOperatorTenant, openDecisionCard } from '../src/lib/decision-card.js';
import { createTempPaHome, cleanup } from './helpers.js';

const ENV_KEYS = ['PA_VOICE_INBOX_TENANT', 'PA_OPERATOR_USER_ID'] as const;
let saved: Record<string, string | undefined> = {};
let ph: string;

function ledger(rows: Array<{ id: string; role: string }>, withRole = true): any {
  const db = new Database(join(ph, 'ledger-c33.sqlite'));
  db.exec(`CREATE TABLE IF NOT EXISTS tenants (tenant_id TEXT PRIMARY KEY${withRole ? ", role TEXT NOT NULL DEFAULT 'operator'" : ''})`);
  for (const r of rows) {
    if (withRole) db.prepare('INSERT INTO tenants (tenant_id, role) VALUES (?, ?)').run(r.id, r.role);
    else db.prepare('INSERT INTO tenants (tenant_id) VALUES (?)').run(r.id);
  }
  return db;
}

describe('decision card tenant fallback (C33 sibling)', () => {
  beforeEach(async () => {
    ph = await createTempPaHome();
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    for (const k of ENV_KEYS) delete process.env[k];
  });
  afterEach(async () => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k]!;
    }
    await cleanup(ph);
  });

  it('a lone MEMBER tenant row is never the fallback', async () => {
    const db = ledger([{ id: 't-asha', role: 'member' }]);
    try {
      assert.equal(await resolveOperatorTenant(db, ph), undefined);
    } finally {
      db.close();
    }
  });

  it('operator + member rows: the single operator-role tenant is chosen', async () => {
    const db = ledger([{ id: 't-op', role: 'operator' }, { id: 't-asha', role: 'member' }]);
    try {
      assert.equal(await resolveOperatorTenant(db, ph), 't-op');
    } finally {
      db.close();
    }
  });

  it('a lone OPERATOR row: unchanged', async () => {
    const db = ledger([{ id: 't-op', role: 'operator' }]);
    try {
      assert.equal(await resolveOperatorTenant(db, ph), 't-op');
    } finally {
      db.close();
    }
  });

  it('an unreadable role (no role column) is not an operator', async () => {
    const db = ledger([{ id: 't-x', role: 'operator' }], false);
    try {
      assert.equal(await resolveOperatorTenant(db, ph), undefined);
    } finally {
      db.close();
    }
  });

  it('the explicit env chain is untouched by the role filter', async () => {
    const db = ledger([{ id: 't-op', role: 'operator' }, { id: 't-asha', role: 'member' }]);
    try {
      process.env.PA_OPERATOR_USER_ID = 'op';
      assert.equal(await resolveOperatorTenant(db, ph), 't-op');
    } finally {
      db.close();
    }
  });

  it('openDecisionCard over a member-only ledger delivers no card at all', async () => {
    let cards = 0;
    let db: any;
    const res = await openDecisionCard(
      { skill: 'routing-policy', title: 'Needs a tap', body: 'b', short: 's', homeTopic: '0_0', requestText: 'r' },
      {
        cardFn: (async () => {
          cards += 1;
          return { ok: true, taskId: 'vi-0123456789ab' };
        }) as any,
        loadModules: (async () => ({
          ledger: {
            openLedger: () => {
              db = ledger([{ id: 't-asha', role: 'member' }]);
              return db;
            },
          },
        })) as any,
        repoRootFn: () => ph,
        paHomeFn: () => ph,
      },
    );
    try {
      assert.equal(res.ok, false);
      assert.equal(res.tenantId, undefined);
      assert.equal(cards, 0, 'no card may be minted for a member tenant');
    } finally {
      try { db?.close(); } catch { /* closed by openDecisionCard */ }
    }
  });
});
