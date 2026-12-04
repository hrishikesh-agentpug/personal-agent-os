/**
 * TH — the WAITING rule and the steer/queue vocabulary (unified routing brain
 * phase-B spec §2.3 / §4.12 WP-B14).
 *
 * One definition, used by thread-status.ts, ledger.ts and (WP-B19) public/app.js:
 * a task is WAITING when its state is `received` or `routed` AND its NEWEST
 * marker event — the newest `task.progress` whose payload has a `steer_outcome`
 * key OR a `landed` key — says `queued` or `queued-instead`.
 *
 * TH1–TH4 are pure (deriveThreadStatus takes rows, not a database); TH5–TH7 go
 * through the real ledger with raw-SQL marker inserts (a marker IS a
 * task.progress row — the same shape task_steer.py writes in WP-B13).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createInputRequest,
  createTask,
  getInputRequest,
  getTask,
  listRecentConversations,
  openLedger,
  setConversationViewed,
  summarizeConversationById,
  taskStatusInputsFor,
  transitionTask,
  upsertTenant,
  type TaskState,
} from '../ledger.js';
import { deriveThreadStatus, type ThreadStatusTask } from '../thread-status.js';
import { __resetScheduledArmsForTests } from '../scheduled-arms.js';

// --- fixtures ----------------------------------------------------------------

const T_A = 't-111';

// Scheduled-visibility (2026-11-04): readScheduledArms reads
// <paHome()>/reminders.json — PA_HOME pinned to a scratch dir (the
// glance-endpoint precedent; every file's suite runs its own process) and the
// module TTL cache is reset around FS-fixture writes.
const PA_HOME_DIR = mkdtempSync(join(tmpdir(), 'voice-inbox-tq-pahome-'));
process.env.PA_HOME = PA_HOME_DIR;

/** An arm fixture in the FS-reminders layer for this suite's PA_HOME. */
function writeReminders(rows: unknown[]): void {
  writeFileSync(join(PA_HOME_DIR, 'reminders.json'), JSON.stringify(rows), 'utf8');
  __resetScheduledArmsForTests();
}
const NOW = new Date('2026-09-28T12:00:00.000Z');
const at = (hhmm: string, day = '2026-09-28'): string => `${day}T${hhmm}:00.000Z`;

/** The same row builder thread-status.test.ts uses (identical shape). */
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

function makeLedger(): LedgerFixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-thread-queued-'));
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

/** A phase-B marker: a task.progress row carrying steer_outcome / landed keys.
 *  Raw SQL on purpose — a marker is never written through a ledger writer, it is
 *  appended by task_steer.py (WP-B13) as an ordinary progress event. */
function insertMarker(f: LedgerFixture, taskId: string, payload: unknown, summary: string): void {
  f.db
    .prepare(
      `INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)
       VALUES (?, ?, ?, 'task.progress', ?, ?, ?)`
    )
    .run(T_A, taskId, 's-0123456789ab', summary, JSON.stringify(payload), new Date().toISOString());
}

/** Same shape, for a real progress event carrying a work step. */
function insertStep(f: LedgerFixture, taskId: string, step: string): void {
  f.db
    .prepare(
      `INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)
       VALUES (?, ?, ?, 'task.progress', NULL, ?, ?)`
    )
    .run(T_A, taskId, 's-0123456789ab', JSON.stringify({ step }), new Date().toISOString());
}

// --- cases -------------------------------------------------------------------

describe('TH — thread status and the queued count (phase-B §2.3, WP-B14)', () => {
  it('TH1: a running member owns the chip; a waiting routed member only adds to the count', () => {
    const running = task('vi-000000000001', 'running', at('10:00'));
    const waiting = task('vi-000000000002', 'routed', at('10:05'), { waiting: true });
    const s = deriveThreadStatus([running, waiting], null, 0, NOW);
    assert.equal(s.status, 'running', 'the running member owns the chip, not the waiting one');
    assert.equal(s.queued_count, 1);
  });

  it('TH2: a waiting member does not suppress an unviewed answer', () => {
    const answered = task('vi-000000000003', 'done', at('09:00'), { completed_at: at('09:30') });
    const waiting = task('vi-000000000004', 'routed', at('11:50'), { waiting: true });
    const s = deriveThreadStatus([answered, waiting], null, 0, NOW);
    assert.equal(s.status, 'ready', 'a waiting member is not a live member');
    assert.equal(s.queued_count, 1);
  });

  it('TH3: only a waiting member — work is still queued, so it reads Routed', () => {
    const waiting = task('vi-000000000005', 'routed', at('11:50'), { waiting: true });
    const s = deriveThreadStatus([waiting], null, 0, NOW);
    assert.equal(s.status, 'routed');
    assert.equal(s.queued_count, 1);
  });

  it('TH4: the WAITING rule needs a received/routed state — a running member is never WAITING', () => {
    const running = task('vi-000000000006', 'running', at('10:00'), { waiting: true });
    const s = deriveThreadStatus([running], null, 0, NOW);
    assert.equal(s.queued_count, 0);
    assert.equal(s.status, 'running');
  });

  // Scheduled-visibility (2026-11-04) — delayed/scheduled token tests
  it('S2-1: stale pre-running member + no busy sibling → delayed', () => {
    const staleRouted = task('vi-000000000010', 'routed', at('09:00'));
    const s = deriveThreadStatus([staleRouted], null, 0, NOW);
    assert.equal(s.status, 'delayed');
    assert.equal(s.delayed_count, 1);
    assert.equal(s.scheduled_count, 0);
  });

  it('S2-2: stale pre-running member + running sibling → NOT delayed', () => {
    const staleRouted = task('vi-000000000011', 'routed', at('09:00'));
    const running = task('vi-000000000012', 'running', at('11:55'));
    const s = deriveThreadStatus([staleRouted, running], null, 0, NOW);
    assert.equal(s.delayed_count, 0, 'the running sibling is in the busy set — not stalled');
    // The stale member still names its stage: the pre-running pick is the
    // pre-wave pick (SPEC — 'delayed' only pushes BEFORE it, winning ties),
    // and routed (rank 2) beats running (4).
    assert.equal(s.status, 'routed');
  });

  it('S2-3: stale waiting-marked member + no blocker → delayed', () => {
    const staleWaiting = task('vi-000000000013', 'routed', at('09:00'), { waiting: true });
    const s = deriveThreadStatus([staleWaiting], null, 0, NOW);
    assert.equal(s.status, 'delayed');
    assert.equal(s.delayed_count, 1);
    assert.equal(s.queued_count, 1);
  });

  it('S2-4: rank pins — delayed beats fresh preRunning on tie', () => {
    const freshRouted = task('vi-000000000014', 'routed', at('11:55'));
    const staleRouted = task('vi-000000000015', 'routed', at('09:00'));
    const s = deriveThreadStatus([freshRouted, staleRouted], null, 0, NOW);
    assert.equal(s.status, 'delayed');
  });

  it('S2-5: rank pins — waiting beats scheduled on tie', () => {
    // Stale awaiting_input → needs_you decays to waiting (rank 7)
    const staleAwaiting = task('vi-000000000016', 'awaiting_input', at('09:00'), { updated_at: at('09:00', '2026-09-15') });
    // Armed scheduled callback → candidate 'scheduled' (rank 7, pushed after the
    // existing candidates, so the waiting tie resolves to waiting)
    const scheduledArms = [{ armed: true, next_check_ms: NOW.getTime() + 60000 }];
    const s = deriveThreadStatus([staleAwaiting], null, 0, NOW, {}, scheduledArms);
    assert.equal(s.status, 'waiting');
    assert.equal(s.scheduled_count, 1);
  });

  it('S2-6: empty-candidates fallback → scheduled', () => {
    // No tasks, only scheduled arms from FS reader
    const scheduledArms = [{ armed: true, next_check_ms: NOW.getTime() + 60000 }];
    const s = deriveThreadStatus([], null, 0, NOW, {}, scheduledArms);
    assert.equal(s.status, 'scheduled');
    assert.equal(s.scheduled_count, 1);
  });

  it('S2-7: overdue armed scheduled → delayed', () => {
    const overdue = task('vi-000000000019', 'received', at('11:55'), { scheduled: { armed: true, next_check_ms: NOW.getTime() - 20 * 60 * 1000 } });
    const s = deriveThreadStatus([overdue], null, 0, NOW);
    assert.equal(s.status, 'delayed');
    assert.equal(s.delayed_count, 1);
  });

  it('S2-8: resolved scheduled → cleared', () => {
    const resolved = task('vi-000000000020', 'received', at('11:55'), { scheduled: { armed: false, next_check_ms: null } });
    const s = deriveThreadStatus([resolved], null, 0, NOW);
    assert.equal(s.status, 'recorded');
    assert.equal(s.scheduled_count, 0);
    assert.equal(s.delayed_count, 0);
  });

  it('S2-9: scheduled_count and delayed_count outputs', () => {
    const scheduled = task('vi-000000000021', 'received', at('11:55'), { scheduled: { armed: true, next_check_ms: NOW.getTime() + 60000 } });
    const delayed = task('vi-000000000022', 'routed', at('09:00'));
    const overdue = task('vi-000000000023', 'received', at('11:55'), { scheduled: { armed: true, next_check_ms: NOW.getTime() - 20 * 60 * 1000 } });
    const s = deriveThreadStatus([scheduled, delayed, overdue], null, 0, NOW);
    assert.equal(s.scheduled_count, 1);
    assert.equal(s.delayed_count, 2);
  });

  it('S2-10: a lone stale transcribing member IS delayed — "sibling" excludes the candidate itself', () => {
    // transcribing sits in BOTH the pre-running set and the busy set: a member
    // must never count itself as its own blocker (the Gap-A alarm case).
    const staleTranscribing = task('vi-000000000024', 'transcribing', at('09:00'));
    const s = deriveThreadStatus([staleTranscribing], null, 0, NOW);
    assert.equal(s.status, 'delayed');
    assert.equal(s.delayed_count, 1);
  });

  it('S2-11: two stale transcribing members block each other — each sees a busy sibling', () => {
    const a = task('vi-000000000025', 'transcribing', at('09:00'));
    const b = task('vi-000000000026', 'transcribing', at('09:05'));
    const s = deriveThreadStatus([a, b], null, 0, NOW);
    assert.equal(s.delayed_count, 0, 'each member has a transcribing sibling in the busy set');
    assert.equal(s.status, 'transcribing');
  });
});

describe('TH — the WAITING rule (phase-B §2.3, WP-B14)', () => {
  it('TH5: ledger — a queued marker holds the chip on the running root, and the landing marker clears the count', () => {
    const f = makeLedger();
    try {
      const root = createTask(f.db, T_A, { source: 'text', requestText: 'first request' });
      transitionTask(f.db, T_A, root.task_id, 'routed', { eventKind: 'task.routed', routedTo: '-1001234567890_5001' });
      transitionTask(f.db, T_A, root.task_id, 'running', { eventKind: 'task.progress' });
      const follow = createTask(f.db, T_A, {
        source: 'text', requestText: 'follow-up', conversationId: root.conversation_id,
      });
      assert.equal(getTask(f.db, T_A, follow.task_id)?.state, 'received');
      insertMarker(f, follow.task_id, { steer_outcome: 'queued' }, 'Waiting for the current task — next up');

      const held = summarizeConversationById(f.db, T_A, root.conversation_id);
      assert.ok(held);
      assert.equal(held.queued_count, 1, 'the newest marker says queued');
      assert.equal(held.latest_task_id, root.task_id, 'a WAITING member never anchors the chip');
      assert.equal(held.status, 'running');

      insertMarker(f, follow.task_id, { landed: true, batch_head: follow.task_id, batch: [follow.task_id] },
        'Picked up together with your other messages');
      const released = summarizeConversationById(f.db, T_A, root.conversation_id);
      assert.ok(released);
      assert.equal(released.queued_count, 0, 'the NEWEST marker is the landing — not queued any more');
    } finally {
      f.cleanup();
    }
  });

  it('TH6: serial create (K5) — supersedeAtJoin:false leaves the awaiting_input sibling alone', () => {
    const f = makeLedger();
    try {
      const parent = createTask(f.db, T_A, { source: 'text', requestText: 'first request' });
      transitionTask(f.db, T_A, parent.task_id, 'routed', { eventKind: 'task.routed', routedTo: '-1001234567890_5001' });
      transitionTask(f.db, T_A, parent.task_id, 'running', { eventKind: 'task.progress' });
      const requestId = createInputRequest(f.db, T_A, parent.task_id, {
        kind: 'text', prompt: 'the question?', params: {},
      }).request.request_id;
      assert.equal(getTask(f.db, T_A, parent.task_id)?.state, 'awaiting_input');

      createTask(f.db, T_A, {
        source: 'text',
        requestText: 'serial follow-up',
        conversationId: parent.conversation_id,
        supersedeAtJoin: false,
      });
      assert.equal(
        getTask(f.db, T_A, parent.task_id)?.state,
        'awaiting_input',
        'serial mode supersedes at LANDING, not at create'
      );
      assert.equal(getInputRequest(f.db, T_A, parent.task_id, requestId)?.status, 'pending');

      // Control: the default (absent) flag keeps today's supersede-on-join.
      const second = createTask(f.db, T_A, { source: 'text', requestText: 'first request 2' });
      transitionTask(f.db, T_A, second.task_id, 'routed', { eventKind: 'task.routed', routedTo: '-1001234567890_5002' });
      transitionTask(f.db, T_A, second.task_id, 'running', { eventKind: 'task.progress' });
      createInputRequest(f.db, T_A, second.task_id, { kind: 'text', prompt: 'the other question?', params: {} });
      const joined = createTask(f.db, T_A, {
        source: 'text', requestText: 'parallel follow-up', conversationId: second.conversation_id,
      });
      assert.equal(getTask(f.db, T_A, second.task_id)?.state, 'cancelled');
      assert.equal(joined.state, 'received');
    } finally {
      f.cleanup();
    }
  });

  it('TH7: a marker must not blank a running task\'s work step', () => {
    const f = makeLedger();
    try {
      const root = createTask(f.db, T_A, { source: 'text', requestText: 'build the page' });
      transitionTask(f.db, T_A, root.task_id, 'routed', { eventKind: 'task.routed', routedTo: '-1001234567890_5001' });
      transitionTask(f.db, T_A, root.task_id, 'running', { eventKind: 'task.progress' });
      insertStep(f, root.task_id, 'building the page');
      insertMarker(f, root.task_id, { steer_outcome: 'redirected' }, 'Took over from your earlier message');

      const rows = listRecentConversations(f.db, T_A);
      const row = rows.find((r) => r.conversation_id === root.conversation_id);
      assert.ok(row, 'the running conversation is a Recent candidate');
      assert.equal(
        row.latest_step,
        'building the page',
        'a steer marker is not a work step — the newest REAL step must survive it'
      );
    } finally {
      f.cleanup();
    }
  });
});

describe('S2 — scheduled markers through the real ledger (scheduled-visibility 2026-11-04)', () => {
  /** A scheduled_callback marker in the §0 payload shape — raw SQL like the
   *  steer markers above (condition_resume.py appends the same kind). */
  function insertScheduledCallback(f: LedgerFixture, taskId: string, cb: Record<string, unknown>): void {
    insertMarker(f, taskId, {
      step: `Scheduled follow-up: ${cb.label}. Checks ${cb.condition}. Next check ${cb.next_check_at}.`,
      scheduled_callback: cb,
    }, `Scheduled follow-up: ${cb.label}`);
  }
  function insertScheduledResolved(f: LedgerFixture, taskId: string, id: string): void {
    insertMarker(f, taskId, {
      step: 'Scheduled follow-up finished (met): done',
      scheduled_resolved: { id, outcome: 'met' },
    }, 'Scheduled follow-up finished (met)');
  }
  /** Backdate a task's done lifecycle: the completed event's ts AND the row's
   *  updated_at (the same pair backdateCompletion moves in ledger.test). */
  function backdateDone(f: LedgerFixture, taskId: string, iso: string): void {
    f.db.prepare('UPDATE tasks SET updated_at = ? WHERE task_id = ?').run(iso, taskId);
    f.db.prepare("UPDATE events SET ts = ? WHERE task_id = ? AND kind = 'task.completed'").run(iso, taskId);
  }
  /** A done root whose answer landed 3 h ago and was viewed 2 h ago — the
   *  lifecycle clock picks `concluded` (rank 8), so an armed marker's
   *  `scheduled` (7) or an overdue arm's `delayed` (2) owns the chip. */
  function doneViewedRoot(f: LedgerFixture): ReturnType<typeof createTask> {
    const root = createTask(f.db, T_A, { source: 'text', requestText: 'the request' });
    transitionTask(f.db, T_A, root.task_id, 'routed', { eventKind: 'task.routed', routedTo: '-1001234567890_5001' });
    transitionTask(f.db, T_A, root.task_id, 'running', { eventKind: 'task.progress' });
    transitionTask(f.db, T_A, root.task_id, 'done', { eventKind: 'task.completed' });
    backdateDone(f, root.task_id, new Date(Date.now() - 3 * 3_600_000).toISOString());
    setConversationViewed(f.db, T_A, root.conversation_id, {
      at: new Date(Date.now() - 2 * 3_600_000).toISOString(),
      now: new Date(),
    });
    return root;
  }

  it('S2-L1: an armed scheduled_callback marker on the root → taskStatusInputsFor reads armed, chip Scheduled', () => {
    const f = makeLedger();
    try {
      const root = doneViewedRoot(f);
      const nextCheck = new Date(Date.now() + 60 * 60_000).toISOString();
      insertScheduledCallback(f, root.task_id, {
        id: 'cr-deadbeef', label: 'Deploy check', condition: 'the deploy finished',
        next_check_at: nextCheck, attempt: 1, max_attempts: 3,
      });
      const input = taskStatusInputsFor(f.db, T_A, [root.task_id]).get(root.task_id);
      assert.deepEqual(input?.scheduled, {
        armed: true,
        next_check_ms: Date.parse(nextCheck),
        crId: 'cr-deadbeef',
      });
      const row = summarizeConversationById(f.db, T_A, root.conversation_id);
      assert.equal(row?.status, 'scheduled', 'the armed marker beats the concluded answer clock');
    } finally {
      f.cleanup();
    }
  });

  it('S2-L2: an overdue armed marker → chip Delayed; a newer resolved marker clears it back', () => {
    const f = makeLedger();
    try {
      const root = doneViewedRoot(f);
      insertScheduledCallback(f, root.task_id, {
        id: 'cr-feedface', label: 'Deploy check', condition: 'the deploy finished',
        next_check_at: new Date(Date.now() - 20 * 60_000).toISOString(), attempt: 1, max_attempts: 3,
      });
      const overdue = summarizeConversationById(f.db, T_A, root.conversation_id);
      assert.equal(overdue?.status, 'delayed', 'next_check 20 min ago exceeds the 15-min window');

      insertScheduledResolved(f, root.task_id, 'cr-feedface');
      const input = taskStatusInputsFor(f.db, T_A, [root.task_id]).get(root.task_id);
      assert.equal(input?.scheduled?.armed, false, 'newest-wins: resolved clears the arm');
      const cleared = summarizeConversationById(f.db, T_A, root.conversation_id);
      assert.equal(cleared?.status, 'concluded', 'the resolved thread falls back to the answer clock');
    } finally {
      f.cleanup();
    }
  });

  it('S2-L3: the FS-reader dedup — a cr- row whose marker exists is dropped (fresh marker wins over a stale FS row)', () => {
    const f = makeLedger();
    try {
      const root = doneViewedRoot(f);
      insertScheduledCallback(f, root.task_id, {
        id: 'cr-cafef00d', label: 'Deploy check', condition: 'the deploy finished',
        next_check_at: new Date(Date.now() + 60 * 60_000).toISOString(), attempt: 1, max_attempts: 3,
      });
      // The reminder row for the SAME arm is still in the store but its
      // due_at is long overdue — if the FS row were not deduped it would
      // contribute 'delayed' over the marker's fresh 'scheduled'.
      writeReminders([{
        due_at: new Date(Date.now() - 60 * 60_000).toISOString(),
        message: 'Condition-gated resume [Deploy check]: attempt 1/3',
        chat_id: '0',
        resume_action: {
          type: 'voice_inbox_resume',
          conversation_id: root.conversation_id,
          prompt: 'Automatic follow-up [cr-cafef00d]: Deploy check. It resumes on its own once its waiting condition is met. If you are the resumed worker, run: python "C:/example repo/projects/reminders/condition_resume.py" check --id cr-cafef00d and follow the printed instructions.',
        },
      }]);
      const row = summarizeConversationById(f.db, T_A, root.conversation_id);
      assert.equal(row?.status, 'scheduled', 'the crId-deduped FS row contributes nothing — the marker renders alone');
    } finally {
      writeReminders([]);
      f.cleanup();
    }
  });

  it('S2-L4: a pre-wave FS arm (no marker anywhere) surfaces through the reader → chip Scheduled', () => {
    const f = makeLedger();
    try {
      const root = doneViewedRoot(f);
      writeReminders([{
        due_at: new Date(Date.now() + 60 * 60_000).toISOString(),
        message: 'Condition-gated resume [Disk copy]: attempt 1/3',
        chat_id: '0',
        resume_action: {
          type: 'voice_inbox_resume',
          conversation_id: root.conversation_id,
          prompt: 'Automatic follow-up [cr-00112233]: Disk copy. It resumes on its own once its waiting condition is met. If you are the resumed worker, run: python "C:/example repo/projects/reminders/condition_resume.py" check --id cr-00112233 and follow the printed instructions.',
        },
      }]);
      const row = summarizeConversationById(f.db, T_A, root.conversation_id);
      assert.equal(row?.status, 'scheduled', 'the FS arm feeds the derive with no marker present');
    } finally {
      writeReminders([]);
      f.cleanup();
    }
  });

  it('S2-L5: newest-wins is per task — a resolved root arm and an armed follow-up arm coexist', () => {
    const f = makeLedger();
    try {
      const root = doneViewedRoot(f);
      const follow = createTask(f.db, T_A, {
        source: 'text', requestText: 'follow-up', conversationId: root.conversation_id,
      });
      transitionTask(f.db, T_A, follow.task_id, 'routed', { eventKind: 'task.routed', routedTo: '-1001234567890_5001' });
      transitionTask(f.db, T_A, follow.task_id, 'running', { eventKind: 'task.progress' });
      transitionTask(f.db, T_A, follow.task_id, 'done', { eventKind: 'task.completed' });
      // The thread's chip reads the NEWEST done task — backdate the follow to
      // the same landed window so the concluded clock, not ready, is up.
      backdateDone(f, follow.task_id, new Date(Date.now() - 3 * 3_600_000).toISOString());
      insertScheduledCallback(f, root.task_id, {
        id: 'cr-aaaa0001', label: 'First check', condition: 'one',
        next_check_at: new Date(Date.now() + 60 * 60_000).toISOString(), attempt: 1, max_attempts: 3,
      });
      insertScheduledResolved(f, root.task_id, 'cr-aaaa0001');
      insertScheduledCallback(f, follow.task_id, {
        id: 'cr-bbbb0002', label: 'Second check', condition: 'two',
        next_check_at: new Date(Date.now() + 60 * 60_000).toISOString(), attempt: 1, max_attempts: 3,
      });
      const inputs = taskStatusInputsFor(f.db, T_A, [root.task_id, follow.task_id]);
      assert.equal(inputs.get(root.task_id)?.scheduled?.armed, false);
      assert.equal(inputs.get(follow.task_id)?.scheduled?.armed, true);
      const row = summarizeConversationById(f.db, T_A, root.conversation_id);
      assert.equal(row?.status, 'scheduled');
    } finally {
      f.cleanup();
    }
  });
});
