/**
 * WP-T1 (request-status wave 1): the server's WAITING derivation (ledger.ts
 * taskStatusInputsFor) and the waiting sweep's marker time (waiting-sweep.ts
 * newestMarkerTs) follow the shared steer-marker fixture (W1) and agree with
 * each other (W2). A turn_group-only payload is a turn marker, not a
 * steer/landing marker, so it must not steal the newest-marker slot.
 *
 * Ledger state is a temp ledger seeded the way waiting-sweep.test.ts does;
 * events go in through a raw INSERT (insertEvent's column list) so a
 * {"__raw__": text} fixture entry can store invalid JSON.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTask, openLedger, taskStatusInputsFor, transitionTask, upsertTenant } from '../ledger.js';
import { findStuckWaiting } from '../waiting-sweep.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url)); // dist/tests
const PKG_ROOT = join(TEST_DIR, '..', '..'); // projects/voice-inbox

interface FixtureCase {
  name: string;
  payloads: unknown[];
  newest: number | null;
  waiting: boolean;
}

/** The shared marker vectors; each {"__raw__": text} entry keeps its raw
 *  (invalid) JSON text as the stored payload_json. */
function loadMarkerCases(): FixtureCase[] {
  const raw = JSON.parse(
    readFileSync(join(PKG_ROOT, 'tests', 'fixtures', 'steer-marker-cases.json'), 'utf8')
  ) as { cases: Array<{ name: string; payloads: unknown[]; newest: number | null; waiting: boolean }> };
  return raw.cases.map((c) => ({
    ...c,
    payloads: c.payloads.map((p) =>
      p !== null && typeof p === 'object' && '__raw__' in (p as Record<string, unknown>)
        ? (p as Record<string, unknown>)['__raw__']
        : p
    ),
  }));
}

interface LedgerFixture {
  db: ReturnType<typeof openLedger>;
  dir: string;
  tenant: string;
  cleanup: () => void;
}

function makeFixture(): LedgerFixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-waiting-marker-server-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  const tenant = upsertTenant(db, { telegramUserId: 424242, telegramChatId: 0, displayName: 'Op' });
  return {
    db,
    dir,
    tenant: tenant.tenant_id,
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

/** insertEvent's column list, raw: payloadJson is stored verbatim (a
 *  {"__raw__"} fixture entry is invalid JSON on purpose). */
function insertRawProgress(
  fx: LedgerFixture,
  taskId: string,
  payloadJson: string,
  ts: string
): void {
  fx.db
    .prepare(
      `INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)
       VALUES (?, ?, ?, 'task.progress', ?, ?, ?)`
    )
    .run(fx.tenant, taskId, 's-0000000000t1', null, payloadJson, ts);
}

describe('server WAITING joins the canonical marker test (WP-T1)', () => {
  it('W1 server WAITING follows the steer-marker fixture', () => {
    const fx = makeFixture();
    try {
      const base = Date.parse('2026-11-11T12:00:00.000Z');
      for (const c of loadMarkerCases()) {
        const task = createTask(fx.db, fx.tenant, { source: 'text', requestText: `case ${c.name}` });
        c.payloads.forEach((p, i) => {
          insertRawProgress(
            fx,
            task.task_id,
            typeof p === 'string' ? p : JSON.stringify(p),
            new Date(base + i * 1000).toISOString()
          );
        });
        const waiting = taskStatusInputsFor(fx.db, fx.tenant, [task.task_id]).get(task.task_id)?.waiting;
        assert.equal(
          waiting === true,
          c.waiting,
          `case ${c.name}: server waiting=${String(waiting)} expected ${String(c.waiting)}`
        );
      }
    } finally {
      fx.cleanup();
    }
  });

  it('W2 the sweep uses the same marker as the ledger', () => {
    const fx = makeFixture();
    try {
      const now = new Date();
      const ago = (ms: number): string => new Date(now.getTime() - ms).toISOString();

      // Conversation root R: ran to done, finished 3 h ago.
      const root = createTask(fx.db, fx.tenant, { source: 'text', requestText: 'the blocking work' });
      transitionTask(fx.db, fx.tenant, root.task_id, 'routed', { eventKind: 'task.routed', routedTo: '0_5' });
      transitionTask(fx.db, fx.tenant, root.task_id, 'running', { eventKind: 'task.progress' });
      transitionTask(fx.db, fx.tenant, root.task_id, 'done', { eventKind: 'task.completed' });
      fx.db.prepare('UPDATE tasks SET updated_at = ? WHERE task_id = ?').run(ago(3 * 60 * 60_000), root.task_id);

      // Follower C joins R's conversation, still received, steer-queued 2 h
      // ago, then a turn_group turn marker (with landed:false) 1 min ago.
      const follower = createTask(fx.db, fx.tenant, {
        source: 'text',
        requestText: 'a queued follow-up',
        conversationId: root.task_id,
      });
      insertRawProgress(fx, follower.task_id, JSON.stringify({ steer_outcome: 'queued' }), ago(2 * 60 * 60_000));
      insertRawProgress(
        fx,
        follower.task_id,
        JSON.stringify({ turn_group: 't1', landed: false }),
        ago(60_000)
      );

      const stuck = findStuckWaiting(fx.db, now, 10 * 60_000);
      assert.deepEqual(stuck, [
        { tenantId: fx.tenant, taskId: follower.task_id, conversationId: root.task_id },
      ]);
    } finally {
      fx.cleanup();
    }
  });
});
