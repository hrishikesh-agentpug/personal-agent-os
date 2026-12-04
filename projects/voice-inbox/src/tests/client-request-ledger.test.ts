/**
 * Ledger v23 create-idempotency tests (audit-fix wave AF-03): the
 * `task_client_requests` table + its unique index come into being through the
 * schema text itself (no migration function), `createTask` records a send's
 * `client_request_id` in the SAME transaction as the task (tenant-scoped,
 * unique per tenant), and a malformed key is refused before anything is
 * written. Every new export is read at run time through the namespace cast —
 * this file must compile against the v22 base, where none of them exist.
 */

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as ledgerModule from '../ledger.js';
import { getTask, LedgerError, openLedger, upsertTenant, tenantIdForTelegramUser, type TaskRow } from '../ledger.js';

const L = ledgerModule as unknown as Record<string, unknown>;

const T_A = tenantIdForTelegramUser(111);
const T_B = tenantIdForTelegramUser(222);

/** createTask through a widened cast: `CreateTaskInput` has no
 *  `clientRequestId` at the base, and a typed object literal carrying it is
 *  an excess-property error that stops the whole build (noEmitOnError). */
const createTaskW = L['createTask'] as unknown as (
  db: unknown,
  tenantId: string,
  input: Record<string, unknown>
) => TaskRow;

/** findTaskByClientRequestId read at run time — absent at the base (undefined;
 *  calling it throws, which is exactly the red-first CR2 failure). */
function findTaskByClientRequestIdW(db: unknown, tenantId: string, key: string): TaskRow | undefined {
  const fn = L['findTaskByClientRequestId'] as
    | ((db: unknown, tenantId: string, key: string) => TaskRow | undefined)
    | undefined;
  assert.ok(typeof fn === 'function', 'findTaskByClientRequestId must be exported');
  return fn(db, tenantId, key);
}

interface LedgerFixture {
  db: ReturnType<typeof openLedger>;
  dir: string;
  cleanup: () => void;
}

function makeLedger(): LedgerFixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-ledger-cr-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  upsertTenant(db, { telegramUserId: 111, telegramChatId: -100111, displayName: 'Tenant A' });
  upsertTenant(db, { telegramUserId: 222, telegramChatId: -100222, displayName: 'Tenant B' });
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

function countOf(db: ReturnType<typeof openLedger>, table: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

function clientRequestRows(db: ReturnType<typeof openLedger>): Array<{ name: string; type: string; sql: string | null }> {
  return db
    .prepare("SELECT name, type, sql FROM sqlite_master WHERE name IN ('task_client_requests', 'task_client_requests_key') ORDER BY name")
    .all() as Array<{ name: string; type: string; sql: string | null }>;
}

describe('ledger v23 task_client_requests (AF-03)', () => {
  const fixtures: LedgerFixture[] = [];
  function fresh(): LedgerFixture {
    const fx = makeLedger();
    fixtures.push(fx);
    return fx;
  }
  afterEach(() => {
    for (const fx of fixtures.splice(0)) fx.cleanup();
  });

  it('CR1: a v22 file gains the table and its unique index on open', () => {
    const fx = fresh();
    const task = createTaskW(fx.db, T_A, { source: 'text', requestText: 'cr1 seed' });
    const before = getTask(fx.db, T_A, task.task_id);
    // Demote the file to a pre-v23 shape: drop both names, stamp user_version 22.
    fx.db.exec('DROP INDEX IF EXISTS task_client_requests_key');
    fx.db.exec('DROP TABLE IF EXISTS task_client_requests');
    fx.db.pragma('user_version = 22');
    fx.db.close();

    const db2 = openLedger(join(fx.dir, 'ledger.sqlite'));
    const masterRows = clientRequestRows(db2);
    assert.deepEqual(
      masterRows.map((r) => r.name),
      ['task_client_requests', 'task_client_requests_key'],
      'both names exist in sqlite_master after the reopen',
    );
    const indexList = db2.pragma('index_list(task_client_requests)') as Array<{ name: string; unique: number }>;
    const idx = indexList.find((i) => i.name === 'task_client_requests_key');
    assert.ok(idx, 'task_client_requests_key is an index on the table');
    assert.equal(idx.unique, 1, 'the index is UNIQUE');
    const version = db2.pragma('user_version', { simple: true }) as number;
    assert.equal(version, L['LEDGER_SCHEMA_VERSION'] as number, 'user_version equals the exported LEDGER_SCHEMA_VERSION');
    assert.ok(version >= 23, `user_version is at least 23 (the version that introduced the table), got ${version}`);
    assert.deepEqual(getTask(db2, T_A, task.task_id), before, 'the task row is unchanged');
    const masterSnapshot = masterRows;
    db2.close();

    // A third open leaves the sqlite_master rows for both names identical.
    const db3 = openLedger(join(fx.dir, 'ledger.sqlite'));
    assert.deepEqual(clientRequestRows(db3), masterSnapshot, 'a third open is idempotent on both names');
    db3.close();
  });

  it('CR2: a create with a key records it, tenant-scoped', () => {
    const fx = fresh();
    const task = createTaskW(fx.db, T_A, { source: 'text', requestText: 'a', clientRequestId: 'req-0123456789abcdef' });
    const rows = fx.db
      .prepare('SELECT tenant_id, client_request_id, task_id, created_at FROM task_client_requests')
      .all() as Array<{ tenant_id: string; client_request_id: string; task_id: string; created_at: string }>;
    assert.equal(rows.length, 1, 'exactly one task_client_requests row');
    assert.deepEqual(rows[0], {
      tenant_id: T_A,
      client_request_id: 'req-0123456789abcdef',
      task_id: task.task_id,
      created_at: task.created_at,
    });
    const found = findTaskByClientRequestIdW(fx.db, T_A, 'req-0123456789abcdef');
    assert.deepEqual(found, getTask(fx.db, T_A, task.task_id));
    assert.equal(findTaskByClientRequestIdW(fx.db, T_B, 'req-0123456789abcdef'), undefined, 'the same key under T_B is unknown');
    assert.equal(findTaskByClientRequestIdW(fx.db, T_A, 'req-ffffffffffffffff'), undefined, 'an unknown key under T_A is undefined');
  });

  it('CR3: a repeated key in one tenant writes nothing', () => {
    const fx = fresh();
    const first = createTaskW(fx.db, T_A, { source: 'text', requestText: 'first', clientRequestId: 'rep-0123456789abcdef' });
    const tasksBefore = countOf(fx.db, 'tasks');
    const eventsBefore = countOf(fx.db, 'events');
    const requestsBefore = countOf(fx.db, 'task_client_requests');
    assert.throws(
      () => createTaskW(fx.db, T_A, { source: 'text', requestText: 'second', clientRequestId: 'rep-0123456789abcdef' }),
      (err: unknown) => (err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE',
      'the second create with the same tenant+key fails on the unique index',
    );
    assert.equal(countOf(fx.db, 'tasks'), tasksBefore, 'no second task row');
    assert.equal(countOf(fx.db, 'events'), eventsBefore, 'no second event');
    assert.equal(countOf(fx.db, 'task_client_requests'), requestsBefore, 'no second request row');
    // The same key under T_B succeeds — the unique index is tenant-scoped.
    const otherTenant = createTaskW(fx.db, T_B, { source: 'text', requestText: 'other tenant', clientRequestId: 'rep-0123456789abcdef' });
    assert.notEqual(otherTenant.task_id, first.task_id);
    // Two creates with no key write no request rows beyond the two above.
    createTaskW(fx.db, T_A, { source: 'text', requestText: 'no key 1' });
    createTaskW(fx.db, T_A, { source: 'text', requestText: 'no key 2' });
    assert.equal(countOf(fx.db, 'task_client_requests'), 2, 'key-less creates write no task_client_requests row');
  });

  it('CR4: a malformed key is refused before anything is written', () => {
    const fx = fresh();
    const bad = ['short', 'has spaces in it ok', 'x'.repeat(65), 'bad/slash-0123456789'];
    for (const key of bad) {
      assert.throws(
        () => createTaskW(fx.db, T_A, { source: 'text', requestText: 'cr4', clientRequestId: key }),
        (err: unknown) => err instanceof LedgerError && (err as LedgerError).code === 'invalid-input',
        `clientRequestId ${JSON.stringify(key.length > 20 ? `${key.slice(0, 12)}…` : key)} must throw invalid-input`,
      );
    }
    assert.equal(countOf(fx.db, 'tasks'), 0, 'no task row was written');
    assert.equal(countOf(fx.db, 'task_client_requests'), 0, 'no request row was written');
  });
});
