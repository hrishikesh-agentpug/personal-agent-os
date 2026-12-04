/**
 * Dead-air chip regression (stopped-lane requeue wave WP-04, 2026-11-12,
 * incident vi-b53eb978834b): a WAITING member (WP-01's `queued` steer marker on
 * a held steer) drops out of preRunning and anyLive, so the history band fires
 * — the cancelled elder's rank-9 candidate wins and a conversation with live
 * queued work reads **Cancelled**. Fix under test: the queued fallback pushes
 * 'routed' whenever queued work exists AND every candidate so far is history
 * band or older (rank >= 8); live candidates (rank <= 7) keep their precedence.
 *
 * Case 1 is the incident replay (can-fail: status was 'cancelled' pre-fix).
 * Case 6 pins the old empty-candidates fallback (green both ways — the new
 * gate subsumes it). Case 9 asserts the incident member's shape is
 * sweep-eligible (waiting-sweep), reusing findStuckWaiting over a real temp
 * ledger rather than re-deriving a second sweep suite.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createTask,
  openLedger,
  taskStatusInputsFor,
  transitionTask,
  upsertTenant,
  type TaskState,
} from '../ledger.js';
import { deriveThreadStatus, type ThreadStatusTask } from '../thread-status.js';
import { findStuckWaiting } from '../waiting-sweep.js';

// PA_HOME pinned to a scratch dir: taskStatusInputsFor reads the FS
// reminders layer — the live ~/.pa/reminders.json must never leak arms into
// these fixtures (the glance-endpoint / thread-status-queued precedent).
const PA_HOME_DIR = mkdtempSync(join(tmpdir(), 'voice-inbox-da-pahome-'));
process.env.PA_HOME = PA_HOME_DIR;

const NOW = new Date('2026-11-12T12:00:00.000Z');
const at = (hhmm: string, day = '2026-11-12'): string => `${day}T${hhmm}:00.000Z`;
const T_A = 't-111';

function task(id: string, state: TaskState, created: string, extra: Partial<ThreadStatusTask> = {}): ThreadStatusTask {
  return {
    task_id: id,
    state,
    created_at: created,
    updated_at: created,
    retried_by: null,
    failure_code: null,
    completed_at: null,
    ...extra,
  };
}

interface LedgerFixture {
  db: ReturnType<typeof openLedger>;
  dir: string;
  cleanup: () => void;
}

function makeLedger(name: string): LedgerFixture {
  const dir = mkdtempSync(join(tmpdir(), `voice-inbox-dead-air-${name}-`));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  upsertTenant(db, { telegramUserId: 111, telegramChatId: -100111, displayName: 'Tenant A' });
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

/** A steer marker appended out-of-process style (raw SQL — task_steer.py
 *  writes ordinary task.progress rows), ts backdatable. */
function insertMarker(f: LedgerFixture, taskId: string, payload: unknown, summary: string, ts: string): void {
  f.db
    .prepare(
      `INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)
       VALUES (?, ?, ?, 'task.progress', ?, ?, ?)`
    )
    .run(T_A, taskId, 's-0123456789ab', summary, JSON.stringify(payload), ts);
}

/** The incident shape in a REAL ledger: a cancelled elder (the stopped lane's
 *  thread record) and a younger routed member holding WP-01's queued marker. */
function seedIncident(f: LedgerFixture, opts: { markerAgeMs: number }): { elderId: string; waiterId: string } {
  const past = new Date(Date.now() - opts.markerAgeMs).toISOString();
  const elder = createTask(f.db, T_A, { source: 'text', requestText: 'first request' });
  transitionTask(f.db, T_A, elder.task_id, 'routed', { eventKind: 'task.routed', routedTo: '-1001234567890_5001' });
  transitionTask(f.db, T_A, elder.task_id, 'running', { eventKind: 'task.progress' });
  transitionTask(f.db, T_A, elder.task_id, 'cancelled', { eventKind: 'task.cancelled' });
  f.db.prepare('UPDATE tasks SET updated_at = ? WHERE task_id = ?').run(past, elder.task_id);
  const waiter = createTask(f.db, T_A, {
    source: 'text', requestText: 'follow-up', conversationId: elder.conversation_id,
  });
  transitionTask(f.db, T_A, waiter.task_id, 'routed', { eventKind: 'task.routed', routedTo: '-1001234567890_5001' });
  insertMarker(f, waiter.task_id, { step: 'Queued behind the current task', steer_outcome: 'queued' },
    'Waiting for the current task — next up', past);
  return { elderId: elder.task_id, waiterId: waiter.task_id };
}

describe('DA — dead-air chip: waiting work outranks the history band (WP-04, 2026-11-12)', () => {
  it('DA1 (incident replay, can-fail): cancelled elder + waiting routed member reads Routed/live', () => {
    const elder = task('vi-da00000001', 'cancelled', at('11:50'));
    const waiter = task('vi-da00000002', 'routed', at('11:55'), { waiting: true });
    const s = deriveThreadStatus([elder, waiter], null, 0, NOW);
    assert.equal(s.status, 'routed', 'queued work outranks the cancelled elder (pre-fix: cancelled)');
    assert.equal(s.band, 'live', 'rank 2 lives in the live band (pre-fix: history via cancelled rank 9)');
    assert.equal(s.queued_count, 1);
  });

  it('DA2: waiting member + running sibling — live work still owns the chip', () => {
    const running = task('vi-da00000003', 'running', at('11:55'));
    const waiter = task('vi-da00000004', 'routed', at('11:56'), { waiting: true });
    const s = deriveThreadStatus([running, waiter], null, 0, NOW);
    assert.equal(s.status, 'running', 'rank 4 < 8 — the queued fallback must not fire over it');
    assert.equal(s.queued_count, 1, 'the waiter is counted only in queued_count');
  });

  it('DA3: waiting member + landed unviewed answer — the answer outranks queued work', () => {
    const answered = task('vi-da00000005', 'done', at('10:00'), { completed_at: at('10:30') });
    const waiter = task('vi-da00000006', 'routed', at('11:55'), { waiting: true });
    const s = deriveThreadStatus([answered, waiter], null, 0, NOW);
    assert.equal(s.status, 'ready', 'rank 5 < 8 — landed answer wins');
    assert.equal(s.queued_count, 1);
  });

  it('DA4: waiting member gone stale (>15 min, no busy sibling) — the delayed alarm outranks', () => {
    const waiter = task('vi-da00000007', 'routed', at('09:00'), { waiting: true });
    const s = deriveThreadStatus([waiter], null, 0, NOW);
    assert.equal(s.status, 'delayed', 'rank 2 — the alarm wins over the queued fallback');
    assert.equal(s.delayed_count, 1);
    assert.equal(s.queued_count, 1);
  });

  it('DA5: waiting member + a fresh awaiting_input ask — Needs You outranks', () => {
    const asking = task('vi-da00000008', 'awaiting_input', at('11:55'));
    const waiter = task('vi-da00000009', 'routed', at('11:56'), { waiting: true });
    const s = deriveThreadStatus([asking, waiter], null, 0, NOW);
    assert.equal(s.status, 'needs_you', 'rank 1 wins over the queued fallback');
    assert.equal(s.queued_count, 1);
  });

  it('DA6 (regression pin): waiting only, no terminal elders — still Routed (the old fallback)', () => {
    const waiter = task('vi-da00000010', 'routed', at('11:55'), { waiting: true });
    const s = deriveThreadStatus([waiter], null, 0, NOW);
    assert.equal(s.status, 'routed', 'the empty-candidates fallback case survives the new gate');
    assert.equal(s.band, 'live');
  });

  it('DA7: history band still works when nothing waits — cancelled elder, no waiting member', () => {
    const elder = task('vi-da00000011', 'cancelled', at('11:50'));
    const s = deriveThreadStatus([elder], null, 0, NOW);
    assert.equal(s.status, 'cancelled', 'queued_count 0 — the new gate must not fire');
    assert.equal(s.band, 'history');
  });
});

describe('DA — the marker-input seam through the real ledger (taskStatusInputsFor)', () => {
  it('DA8: newest marker wins — queued holds waiting, started clears it', () => {
    const f = makeLedger('seam');
    try {
      const root = createTask(f.db, T_A, { source: 'text', requestText: 'first request' });
      const follow = createTask(f.db, T_A, {
        source: 'text', requestText: 'follow-up', conversationId: root.conversation_id,
      });
      transitionTask(f.db, T_A, follow.task_id, 'routed', { eventKind: 'task.routed', routedTo: '-1001234567890_5001' });
      insertMarker(f, follow.task_id, { steer_outcome: 'queued' }, 'Waiting for the current task — next up',
        new Date().toISOString());
      let input = taskStatusInputsFor(f.db, T_A, [follow.task_id]).get(follow.task_id);
      assert.equal(input?.waiting, true, 'steer_outcome queued on the newest marker = waiting');

      insertMarker(f, follow.task_id, { steer_outcome: 'started' }, 'Started instead', new Date().toISOString());
      input = taskStatusInputsFor(f.db, T_A, [follow.task_id]).get(follow.task_id);
      assert.equal(input?.waiting, false, 'newest-marker-wins: started is not a waiting outcome');
    } finally {
      f.cleanup();
    }
  });

  it('DA9 (sweep consequence): the incident member is sweep-eligible — redirect mints past the grace', () => {
    const f = makeLedger('sweep');
    try {
      const fiveMin = 5 * 60_000;
      const { waiterId } = seedIncident(f, { markerAgeMs: fiveMin });
      const stuck = findStuckWaiting(f.db, new Date(), 45_000);
      assert.ok(
        stuck.some((s) => s.taskId === waiterId),
        'cancelled elder (terminal) + 45 s past the queued marker => the waiter is a stuck waiting task'
      );
    } finally {
      f.cleanup();
    }
  });
});
