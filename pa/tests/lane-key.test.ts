import './test-env-guard.js';

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isLaneRoutingKey,
  memberLaneStoreKey,
  isMemberLaneStoreKey,
  routingKeyOfStoreKey,
  laneStoreKeyFor,
  PWA_LANE_STORE_KEY_RE,
  PWA_INBOX_LANE_STORE_KEY_RE,
} from '../src/lib/lane-engine/lane-key.js';
import {
  tenantRole,
  tenantRoleCached,
  voiceInboxTenantRole,
  resetTenantRoleCacheForTest,
} from '../src/lib/voice-inbox-ledger.js';

// WP-2 (member-tenant leak-fence wave, 2026-11-18; spec
// plans/2026-11-18-member-tenant-leak-SPEC.md §3.1): the ONE pure helper that
// turns a routing key into a lane thread-store key. Operator turns keep the
// bare `0_<seq>` key BYTE-IDENTICAL (store file, workdir, resource, env — the
// goldens below pin that); member-class turns derive `0_<seq>.t-<tenantId>`,
// and the suffix doubles as the downstream member marker
// (isMemberLaneStoreKey). Ledger `routed_to` is NEVER suffixed.
describe('lane-key — grammar', () => {
  const TID = 't-1700000000001';

  it('isLaneRoutingKey: the routing-key grammar is unchanged (suffix is NOT a routing key)', () => {
    assert.equal(isLaneRoutingKey('0_0'), true);
    assert.equal(isLaneRoutingKey('0_5'), true);
    assert.equal(isLaneRoutingKey('-100123_45'), true);
    assert.equal(isLaneRoutingKey('0_0.t-1'), false, 'a suffixed store key is not a routing key');
    assert.equal(isLaneRoutingKey('0_'), false);
    assert.equal(isLaneRoutingKey('abc_0'), false);
    assert.equal(isLaneRoutingKey(''), false);
  });

  it('memberLaneStoreKey: suffix is `<routingKey>.<tenantId>`', () => {
    assert.equal(memberLaneStoreKey('0_0', TID), '0_0.t-1700000000001');
    assert.equal(memberLaneStoreKey('-1_2', 't-9'), '-1_2.t-9');
  });

  it('isMemberLaneStoreKey: the suffixed key IS the member mark', () => {
    assert.equal(isMemberLaneStoreKey('0_0.t-1700000000001'), true);
    assert.equal(isMemberLaneStoreKey('-1_2.t-9'), true);
    assert.equal(isMemberLaneStoreKey('0_0'), false);
    assert.equal(isMemberLaneStoreKey('0_0.t-'), false);
    assert.equal(isMemberLaneStoreKey('0_0.t-abc'), false, 'non-numeric tenant suffix is not a member key');
    assert.equal(isMemberLaneStoreKey('0_0.T-1'), false, 'case-sensitive');
    assert.equal(isMemberLaneStoreKey('0_0.t-1.t-2'), false);
  });

  it('routingKeyOfStoreKey: strips the suffix; identity when unsuffixed', () => {
    assert.equal(routingKeyOfStoreKey('0_0.t-1700000000001'), '0_0');
    assert.equal(routingKeyOfStoreKey('-100123_45.t-9'), '-100123_45');
    assert.equal(routingKeyOfStoreKey('0_0'), '0_0');
    assert.equal(routingKeyOfStoreKey('0_5'), '0_5');
    assert.equal(routingKeyOfStoreKey('inbox'), 'inbox', 'non-key strings pass through');
  });

  it('laneStoreKeyFor OPERATOR goldens: the bare routing key, byte-identical', () => {
    assert.equal(laneStoreKeyFor('0_0', TID, true), '0_0');
    assert.equal(laneStoreKeyFor('0_5', TID, true), '0_5');
    assert.equal(laneStoreKeyFor('-100123_45', TID, true), '-100123_45');
    // A falsy tenant id never suffixes, whatever the role resolved to.
    assert.equal(laneStoreKeyFor('0_0', undefined, false), '0_0');
    assert.equal(laneStoreKeyFor('0_0', '', false), '0_0');
    assert.equal(laneStoreKeyFor('0_0', null, false), '0_0');
  });

  it('laneStoreKeyFor member: truthy tenant id + non-operator role derives the suffixed key', () => {
    assert.equal(laneStoreKeyFor('0_0', TID, false), '0_0.t-1700000000001');
    assert.equal(laneStoreKeyFor('0_5', 't-9', false), '0_5.t-9');
  });

  it('round-trip: routingKeyOfStoreKey(laneStoreKeyFor(k, tid, role)) === k for every role', () => {
    for (const key of ['0_0', '0_5', '-100123_45']) {
      for (const operator of [true, false]) {
        assert.equal(routingKeyOfStoreKey(laneStoreKeyFor(key, TID, operator)), key);
      }
    }
  });

  it('PWA_LANE_STORE_KEY_RE: the store-key grammar (routing key with optional member suffix)', () => {
    for (const ok of ['0_0', '0_5', '0_0.t-1700000000001', '-100123_45', '-100123_45.t-9']) {
      assert.equal(PWA_LANE_STORE_KEY_RE.test(ok), true, `accepts ${ok}`);
    }
    for (const bad of ['0_0.t-', 'x_1', '0_', '0_0.T-1', '0_0.t-1.t-2', 'topic-x', '0_0.t-abc']) {
      assert.equal(PWA_LANE_STORE_KEY_RE.test(bad), false, `rejects ${bad}`);
    }
  });

  it('PWA_INBOX_LANE_STORE_KEY_RE: chat-0 anchored (inbox lane only) — negative-chat topics stay out', () => {
    for (const ok of ['0_0', '0_5', '0_0.t-1700000000001']) {
      assert.equal(PWA_INBOX_LANE_STORE_KEY_RE.test(ok), true, `accepts ${ok}`);
    }
    for (const bad of ['-100123_45', '1_2', '0_0.t-', '0_0.t-abc']) {
      assert.equal(PWA_INBOX_LANE_STORE_KEY_RE.test(bad), false, `rejects ${bad}`);
    }
  });
});

describe('lane-key — pa-side fail-closed tenant-role reader (voice-inbox-ledger)', () => {
  const TID = 't-1700000000001';

  beforeEach(() => {
    resetTenantRoleCacheForTest();
  });

  function roleDb(rows: Array<{ tenant_id: string; role: string }>, opts?: { withTable: boolean }): Database.Database {
    const db = new Database(':memory:');
    if (opts?.withTable !== false) {
      db.exec('CREATE TABLE tenants (tenant_id TEXT PRIMARY KEY, role TEXT NOT NULL DEFAULT \'operator\')');
      const ins = db.prepare('INSERT INTO tenants (tenant_id, role) VALUES (?, ?)');
      for (const r of rows) ins.run(r.tenant_id, r.role);
    }
    return db;
  }

  it('tenantRole: operator row reads operator', () => {
    const db = roleDb([{ tenant_id: TID, role: 'operator' }]);
    try {
      assert.equal(tenantRole(db, TID), 'operator');
    } finally {
      db.close();
    }
  });

  it('tenantRole: member row reads member', () => {
    const db = roleDb([{ tenant_id: TID, role: 'member' }]);
    try {
      assert.equal(tenantRole(db, TID), 'member');
    } finally {
      db.close();
    }
  });

  it('tenantRole FAIL-CLOSED: a missing tenant row reads member', () => {
    const db = roleDb([{ tenant_id: 't-9999999999999', role: 'operator' }]);
    try {
      assert.equal(tenantRole(db, TID), 'member');
    } finally {
      db.close();
    }
  });

  it('tenantRole FAIL-CLOSED (R6 fork pin): a ledger hiccup (missing table / throw) reads member — the accepted tradeoff forks the turn into a suffixed store, loudly', () => {
    const db = roleDb([], { withTable: false });
    try {
      assert.equal(tenantRole(db, TID), 'member');
    } finally {
      db.close();
    }
  });

  it('tenantRoleCached: caches clean outcomes (roles are mint-time stable)', () => {
    const db = roleDb([{ tenant_id: TID, role: 'operator' }]);
    try {
      assert.equal(tenantRoleCached(db, TID), 'operator');
      // Mutate the row AFTER the cached read: the cached answer stands.
      db.prepare('UPDATE tenants SET role = \'member\' WHERE tenant_id = ?').run(TID);
      assert.equal(tenantRoleCached(db, TID), 'operator', 'cached read survives the underlying change');
      assert.equal(tenantRole(db, TID), 'member', 'the uncached reader still reads the row');
    } finally {
      db.close();
    }
  });

  it('tenantRoleCached SELF-HEAL: a thrown read is never cached — after the ledger recovers, the operator role resolves', () => {
    const db = roleDb([], { withTable: false });
    try {
      assert.equal(tenantRoleCached(db, TID), 'member', 'hiccup reads member (fail-closed)');
      db.exec('CREATE TABLE tenants (tenant_id TEXT PRIMARY KEY, role TEXT NOT NULL DEFAULT \'operator\')');
      db.prepare('INSERT INTO tenants (tenant_id, role) VALUES (?, ?)').run(TID, 'operator');
      assert.equal(tenantRoleCached(db, TID), 'operator', 'the faulted resolution was not cached — the reader self-heals');
    } finally {
      db.close();
    }
  });

  it('resetTenantRoleCacheForTest clears the cache', () => {
    const db = roleDb([{ tenant_id: TID, role: 'operator' }]);
    try {
      assert.equal(tenantRoleCached(db, TID), 'operator');
      db.prepare('UPDATE tenants SET role = \'member\' WHERE tenant_id = ?').run(TID);
      resetTenantRoleCacheForTest();
      assert.equal(tenantRoleCached(db, TID), 'member', 'after the reset the read reflects the db');
    } finally {
      db.close();
    }
  });

  it('voiceInboxTenantRole: reads the real ledger file by path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pa-lane-key-'));
    try {
      const dbPath = join(dir, 'ledger.sqlite');
      const db = new Database(dbPath);
      db.exec('CREATE TABLE tenants (tenant_id TEXT PRIMARY KEY, role TEXT NOT NULL DEFAULT \'operator\')');
      db.prepare('INSERT INTO tenants (tenant_id, role) VALUES (?, ?)').run(TID, 'operator');
      db.prepare('INSERT INTO tenants (tenant_id, role) VALUES (?, ?)').run('t-1650000001449', 'member');
      db.close();
      assert.equal(voiceInboxTenantRole(dbPath, TID), 'operator');
      assert.equal(voiceInboxTenantRole(dbPath, 't-1650000001449'), 'member');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('voiceInboxTenantRole FAIL-CLOSED: a missing ledger file reads member', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pa-lane-key-'));
    try {
      assert.equal(voiceInboxTenantRole(join(dir, 'absent.sqlite'), TID), 'member');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
