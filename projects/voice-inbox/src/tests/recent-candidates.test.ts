/**
 * Recent-list candidate SQL (relay speed RS1, 2026-10-21).
 *
 * The Recent view's candidate query used to decide "done after the view" with
 * a per-conversation correlated scan over `tasks` — O(conversations x tasks),
 * because `tasks` carries no conversation index. The rewrite decides it from
 * TWO aggregates (the newest done-task update and the newest task.completed
 * event of a done task) and fetches the candidate tasks in ONE statement.
 *
 * The rewrite is a LOGICAL IDENTITY: same candidate set, different shape. This
 * file pins that with a differential against the pre-change constant
 * (LEGACY_RECENT_CANDIDATES_SQL, copied verbatim from HEAD's ledger.ts), a
 * built-in can-fail mutant set (E3), a summary-level check (E4) and a timing
 * check (E5).
 *
 * The new constant is read through a NAMESPACE import on purpose: before the
 * `export` landed, a named import of RECENT_CANDIDATES_SQL would not compile
 * and `tsc` runs with `noEmitOnError` — the whole package's build would break
 * before the red-first run could even happen. The namespace read keeps the
 * file compiling and the assertion below is the red-first failure.
 */

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as ledgerModule from '../ledger.js';
import {
  createInputRequest,
  createTask,
  housekeepingCardSql,
  listRecentConversations,
  listVisibleConversationTasks,
  openLedger,
  setConversationViewed,
  transitionTask,
  upsertTenant,
} from '../ledger.js';
import { RECENT_WINDOW_MS, VIEWED_WINDOW_MS } from '../thread-status.js';

const T_A = 't-111';
const T_B = 't-222';
const TOPIC = '-1001234567890_2002';

/** The fixed clock every fixture age is measured from. */
const NOW = new Date('2026-10-21T12:00:00.000Z');

function hoursAgo(hours: number): string {
  return new Date(NOW.getTime() - hours * 3_600_000).toISOString();
}

function minutesAgo(minutes: number): string {
  return new Date(NOW.getTime() - minutes * 60_000).toISOString();
}

/**
 * The PRE-CHANGE candidate query, copied verbatim from
 * `git show HEAD:projects/voice-inbox/src/ledger.ts` and built with the
 * imported housekeepingCardSql — the differential oracle for E1/E3.
 */
const LEGACY_RECENT_CANDIDATES_SQL = `WITH conv AS (
  SELECT conversation_id AS cid,
         MAX(updated_at) AS last_update,
         SUM(CASE WHEN state IN ('received','transcribing','routed','running','awaiting_input') THEN 1 ELSE 0 END) AS live_n,
         SUM(CASE WHEN state IN ('failed','transcribe_failed') AND retried_by IS NULL THEN 1 ELSE 0 END) AS failed_n,
         SUM(CASE WHEN state = 'done' THEN 1 ELSE 0 END) AS done_n
  FROM tasks
  WHERE tenant_id = @tenant AND NOT ${housekeepingCardSql('tasks')}
  GROUP BY conversation_id
)
SELECT conv.cid AS conversation_id
FROM conv
LEFT JOIN conversation_meta m ON m.conversation_id = conv.cid AND m.tenant_id = @tenant
WHERE conv.last_update >= @recentCutoff
   OR conv.live_n > 0
   OR conv.failed_n > 0
   OR (conv.done_n > 0 AND (m.viewed_at IS NULL OR m.viewed_at >= @viewedCutoff))
   OR (conv.done_n > 0 AND EXISTS (
        SELECT 1 FROM tasks d
        WHERE d.tenant_id = @tenant AND d.conversation_id = conv.cid AND d.state = 'done'
          AND NOT ${housekeepingCardSql('d')}
          AND (d.updated_at > m.viewed_at OR EXISTS (
            SELECT 1 FROM events e
            WHERE e.tenant_id = @tenant AND e.task_id = d.task_id
              AND e.kind = 'task.completed' AND e.ts > m.viewed_at))))
   OR conv.cid IN (
        SELECT t.conversation_id FROM input_requests r
        JOIN tasks t ON t.task_id = r.task_id AND t.tenant_id = r.tenant_id
        WHERE r.tenant_id = @tenant AND r.status = 'pending')`;

/** The rewritten constant, read at RUN time (see the file header). */
function newCandidatesSql(): string {
  const value = (ledgerModule as Record<string, unknown>).RECENT_CANDIDATES_SQL;
  assert.equal(
    typeof value,
    'string',
    'RECENT_CANDIDATES_SQL must be exported from src/ledger.ts (relay speed RS1)'
  );
  return value as string;
}

// --- fixture -----------------------------------------------------------------

interface LedgerFixture {
  db: ReturnType<typeof openLedger>;
  dir: string;
  cleanup: () => void;
}

function makeLedger(): LedgerFixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-recent-candidates-'));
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

interface FixtureIds {
  filler: string[];
  b5a: string;
  b5b: string;
  hk: string;
  branch1: string;
  branch2: string;
  branch3: string;
  branch4a: string;
  branch4b: string;
  branch6: string;
  tenantB: string;
}

interface Fixture {
  f: LedgerFixture;
  ids: FixtureIds;
}

/** Create a conversation with `memberCount` operator tasks and return its ids. */
function seedConversation(
  db: ReturnType<typeof openLedger>,
  tenantId: string,
  memberCount: number,
  label: string
): { conversationId: string; taskIds: string[] } {
  const root = createTask(db, tenantId, { source: 'text', requestText: `${label} 0` });
  const taskIds = [root.task_id];
  for (let k = 1; k < memberCount; k++) {
    const member = createTask(db, tenantId, {
      source: 'text',
      requestText: `${label} ${k}`,
      conversationId: root.task_id,
    });
    taskIds.push(member.task_id);
  }
  return { conversationId: root.task_id, taskIds };
}

/** Move a task to `done` and place it (and its task.completed event) in time. */
function markDone(
  db: ReturnType<typeof openLedger>,
  tenantId: string,
  taskId: string,
  updatedAtIso: string,
  completedAtIso: string
): void {
  transitionTask(db, tenantId, taskId, 'routed', { eventKind: 'task.routed', routedTo: TOPIC });
  transitionTask(db, tenantId, taskId, 'done', {
    eventKind: 'task.completed',
    resultSummary: 'delivered',
  });
  db.prepare('UPDATE tasks SET updated_at = ? WHERE task_id = ?').run(updatedAtIso, taskId);
  db
    .prepare("UPDATE events SET ts = ? WHERE task_id = ? AND kind = 'task.completed'")
    .run(completedAtIso, taskId);
}

/** Record the operator's view of a thread and place it in time. */
function markViewed(
  db: ReturnType<typeof openLedger>,
  tenantId: string,
  conversationId: string,
  viewedAtIso: string
): void {
  setConversationViewed(db, tenantId, conversationId, { at: viewedAtIso, now: NOW });
  const row = db
    .prepare('SELECT viewed_at FROM conversation_meta WHERE conversation_id = ? AND tenant_id = ?')
    .get(conversationId, tenantId) as { viewed_at: string | null } | undefined;
  assert.equal(row?.viewed_at, viewedAtIso, 'conversation_meta.viewed_at must land where the fixture wants it');
}

/**
 * A housekeeping card (source='skill', skill='pa-delivery', done, ask-less,
 *  no 'Your background check finished') — written straight into the TEMP ledger because
 * createTask only mints 'voice'/'text' rows.
 */
function insertHousekeepingCard(
  db: ReturnType<typeof openLedger>,
  tenantId: string,
  conversationId: string,
  atIso: string
): void {
  const taskId = 'vi-deadbeef0card';
  db.prepare(
    `INSERT INTO tasks (task_id, tenant_id, source, request_text, state, created_at, updated_at, conversation_id, skill)
     VALUES (?, ?, 'skill', 'Delivery card', 'done', ?, ?, ?, 'pa-delivery')`
  ).run(taskId, tenantId, atIso, atIso, conversationId);
  db.prepare(
    `INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)
     VALUES (?, ?, 's-deadbeef0card', 'task.completed', NULL, '{}', ?)`
  ).run(tenantId, taskId, atIso);
}

function buildFixture(): Fixture {
  const f = makeLedger();
  const db = f.db;
  const ids: FixtureIds = {
    filler: [],
    b5a: '',
    b5b: '',
    hk: '',
    branch1: '',
    branch2: '',
    branch3: '',
    branch4a: '',
    branch4b: '',
    branch6: '',
    tenantB: '',
  };

  const tx = db.transaction(() => {
    // 200 filler conversations: done 72 h ago, viewed 70 h ago — excluded by
    // both queries, and the reason the legacy form is slow.
    for (let i = 0; i < 200; i++) {
      const conv = seedConversation(db, T_A, 4 + (i % 2), `filler ${i}`);
      ids.filler.push(conv.conversationId);
      for (const taskId of conv.taskIds) markDone(db, T_A, taskId, hoursAgo(72), hoursAgo(72));
      markViewed(db, T_A, conv.conversationId, hoursAgo(70));
    }

    // B5a: the done task was updated 30 h ago (after the 48 h view), its
    // task.completed event is older (50 h) — only the done-task aggregate sees it.
    {
      const conv = seedConversation(db, T_A, 1, 'B5a');
      ids.b5a = conv.conversationId;
      markDone(db, T_A, conv.taskIds[0], hoursAgo(30), hoursAgo(50));
      markViewed(db, T_A, conv.conversationId, hoursAgo(48));
    }

    // B5b: the done task was updated 50 h ago (before the 48 h view), but its
    // task.completed event is newer (40 h) — only the event aggregate sees it.
    {
      const conv = seedConversation(db, T_A, 1, 'B5b');
      ids.b5b = conv.conversationId;
      markDone(db, T_A, conv.taskIds[0], hoursAgo(50), hoursAgo(40));
      markViewed(db, T_A, conv.conversationId, hoursAgo(48));
    }

    // HK: an operator task done 72 h ago (viewed 70 h ago) whose conversation
    // also holds a housekeeping card completed 30 h ago (after the view,
    // outside the 24 h window). The card is hidden — by both queries.
    {
      const conv = seedConversation(db, T_A, 1, 'HK');
      ids.hk = conv.conversationId;
      markDone(db, T_A, conv.taskIds[0], hoursAgo(72), hoursAgo(72));
      insertHousekeepingCard(db, T_A, conv.conversationId, hoursAgo(30));
      markViewed(db, T_A, conv.conversationId, hoursAgo(70));
    }

    // Unchanged branch 1: done 2 h ago, viewed 1.5 h ago (the 24 h window).
    {
      const conv = seedConversation(db, T_A, 1, 'branch1');
      ids.branch1 = conv.conversationId;
      markDone(db, T_A, conv.taskIds[0], hoursAgo(2), hoursAgo(2));
      markViewed(db, T_A, conv.conversationId, hoursAgo(1.5));
    }

    // Unchanged branch 2: a running task 72 h old (a live member).
    {
      const conv = seedConversation(db, T_A, 1, 'branch2');
      ids.branch2 = conv.conversationId;
      transitionTask(db, T_A, conv.taskIds[0], 'running', { eventKind: 'task.progress' });
      db.prepare('UPDATE tasks SET updated_at = ? WHERE task_id = ?').run(hoursAgo(72), conv.taskIds[0]);
    }

    // Unchanged branch 3: an unretried failure 72 h old.
    {
      const conv = seedConversation(db, T_A, 1, 'branch3');
      ids.branch3 = conv.conversationId;
      transitionTask(db, T_A, conv.taskIds[0], 'failed', {
        eventKind: 'task.failed',
        eventPayload: { code: 'infra' },
      });
      db.prepare('UPDATE tasks SET updated_at = ? WHERE task_id = ?').run(hoursAgo(72), conv.taskIds[0]);
    }

    // Unchanged branch 4: done 72 h ago and never viewed / viewed 30 min ago.
    {
      const conv = seedConversation(db, T_A, 1, 'branch4a');
      ids.branch4a = conv.conversationId;
      markDone(db, T_A, conv.taskIds[0], hoursAgo(72), hoursAgo(72));
    }
    {
      const conv = seedConversation(db, T_A, 1, 'branch4b');
      ids.branch4b = conv.conversationId;
      markDone(db, T_A, conv.taskIds[0], hoursAgo(72), hoursAgo(72));
      markViewed(db, T_A, conv.conversationId, minutesAgo(30));
    }

    // Unchanged branch 6: a pending input request on a 72 h old task whose
    // conversation was viewed after everything.
    {
      const conv = seedConversation(db, T_A, 2, 'branch6');
      ids.branch6 = conv.conversationId;
      markDone(db, T_A, conv.taskIds[0], hoursAgo(72), hoursAgo(72));
      transitionTask(db, T_A, conv.taskIds[1], 'running', { eventKind: 'task.progress' });
      db.prepare('UPDATE tasks SET updated_at = ? WHERE task_id = ?').run(hoursAgo(72), conv.taskIds[1]);
      createInputRequest(db, T_A, conv.taskIds[1], {
        kind: 'confirm',
        prompt: 'Proceed?',
        params: {},
      });
      markViewed(db, T_A, conv.conversationId, hoursAgo(71));
    }

    // Tenant B: a copy of the never-viewed case — it belongs to another tenant.
    {
      const conv = seedConversation(db, T_B, 1, 'tenantB');
      ids.tenantB = conv.conversationId;
      markDone(db, T_B, conv.taskIds[0], hoursAgo(72), hoursAgo(72));
    }
  });
  tx();

  return { f, ids };
}

let fixture: Fixture | null = null;

function getFixture(): Fixture {
  if (fixture === null) fixture = buildFixture();
  return fixture;
}

after(() => {
  fixture?.f.cleanup();
  fixture = null;
});

// --- query helpers -----------------------------------------------------------

interface CandidateParams {
  tenant: string;
  recentCutoff: string;
  viewedCutoff: string;
}

function paramsFor(tenantId: string, now: Date): CandidateParams {
  return {
    tenant: tenantId,
    recentCutoff: new Date(now.getTime() - RECENT_WINDOW_MS).toISOString(),
    viewedCutoff: new Date(now.getTime() - VIEWED_WINDOW_MS).toISOString(),
  };
}

function candidateIds(
  db: ReturnType<typeof openLedger>,
  sql: string,
  params: CandidateParams
): string[] {
  const rows = db.prepare(sql).all(params) as Array<{ conversation_id: string }>;
  return rows.map((row) => row.conversation_id).sort();
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Median of 5 timed runs (one warm-up first, so the first read is not the cold one). */
function medianMs(
  db: ReturnType<typeof openLedger>,
  sql: string,
  params: CandidateParams
): { median: number; runs: number[] } {
  const stmt = db.prepare(sql);
  stmt.all(params);
  const runs: number[] = [];
  for (let i = 0; i < 5; i++) {
    const started = performance.now();
    stmt.all(params);
    runs.push(performance.now() - started);
  }
  return { median: median(runs), runs };
}

// --- the tests ---------------------------------------------------------------

describe('RECENT_CANDIDATES_SQL (relay speed RS1)', () => {
  it('E1: the rewritten query returns exactly the legacy candidate set', () => {
    const sql = newCandidatesSql();
    const { f, ids } = getFixture();

    const offsetsHours = [0, 2, 12, 30, 72];
    for (const offset of offsetsHours) {
      const now = new Date(NOW.getTime() + offset * 3_600_000);
      const params = paramsFor(T_A, now);
      const legacy = candidateIds(f.db, LEGACY_RECENT_CANDIDATES_SQL, params);
      const rewritten = candidateIds(f.db, sql, params);
      assert.deepEqual(rewritten, legacy, `candidate sets differ at offset ${offset} h`);
      assert.ok(legacy.includes(ids.b5a), `B5a must be a candidate at offset ${offset} h`);
    }

    // Both cutoffs pushed past every timestamp: only the live / failed /
    // done-after-view / pending-ask branches can match.
    const wide = { tenant: T_A, recentCutoff: '9999', viewedCutoff: '9999' };
    assert.deepEqual(
      candidateIds(f.db, sql, wide),
      candidateIds(f.db, LEGACY_RECENT_CANDIDATES_SQL, wide),
      'candidate sets differ with wide cutoffs'
    );
  });

  it('E2: at offset 0 the candidate set is exactly the expected conversations', () => {
    const sql = newCandidatesSql();
    const { f, ids } = getFixture();

    const actual = candidateIds(f.db, sql, paramsFor(T_A, NOW));
    const expected = [
      ids.b5a,
      ids.b5b,
      ids.branch1,
      ids.branch2,
      ids.branch3,
      ids.branch4a,
      ids.branch4b,
      ids.branch6,
    ].sort();
    assert.deepEqual(actual, expected, 'the candidate set at offset 0 is not the expected one');

    for (const fillerId of ids.filler) {
      assert.ok(!actual.includes(fillerId), 'a filler conversation must not be a candidate');
    }
    assert.ok(!actual.includes(ids.hk), 'a housekeeping-card conversation must not be a candidate');
    assert.ok(!actual.includes(ids.tenantB), "another tenant's conversation must not be a candidate");
  });

  it('E3: each mutant of the rewritten query changes the candidate set (can-fail proof)', () => {
    const sql = newCandidatesSql();
    const { f, ids } = getFixture();
    const params = paramsFor(T_A, NOW);
    const legacy = candidateIds(f.db, LEGACY_RECENT_CANDIDATES_SQL, params);

    const mutants: Array<{ name: string; search: string; mustLose: string; mustGain: string }> = [
      {
        name: 'drop the task.completed aggregate',
        search: ' OR dc.last_completed > m.viewed_at',
        mustLose: ids.b5b,
        mustGain: '',
      },
      {
        name: 'drop the done-task aggregate',
        search: 'conv.done_last_update > m.viewed_at OR ',
        mustLose: ids.b5a,
        mustGain: '',
      },
      {
        name: 'drop the housekeeping filter of the event aggregate',
        search: '\n    AND NOT ' + housekeepingCardSql('d'),
        mustLose: '',
        mustGain: ids.hk,
      },
    ];

    for (const mutant of mutants) {
      assert.ok(
        sql.includes(mutant.search),
        `mutation "${mutant.name}": the search string is not present in the query`
      );
      const mutated = sql.replace(mutant.search, '');
      const mutatedIds = candidateIds(f.db, mutated, params);
      assert.notDeepEqual(
        mutatedIds,
        legacy,
        `mutation "${mutant.name}": the mutated set must differ from the legacy set`
      );
      if (mutant.mustLose !== '') {
        assert.ok(
          !mutatedIds.includes(mutant.mustLose),
          `mutation "${mutant.name}": the conversation must disappear`
        );
      }
      if (mutant.mustGain !== '') {
        assert.ok(
          mutatedIds.includes(mutant.mustGain),
          `mutation "${mutant.name}": the conversation must appear`
        );
      }
    }
  });

  it('E4: every recent-summary row is a candidate with the right task list', () => {
    const sql = newCandidatesSql();
    assert.equal(typeof sql, 'string');
    const { f, ids } = getFixture();

    const candidates = candidateIds(f.db, sql, paramsFor(T_A, NOW));
    const expected = new Set([
      ids.b5a,
      ids.b5b,
      ids.branch1,
      ids.branch2,
      ids.branch3,
      ids.branch4a,
      ids.branch4b,
      ids.branch6,
    ]);

    const rows = listRecentConversations(f.db, T_A, { now: NOW });
    assert.ok(rows.length > 0, 'the Recent view must not be empty on this fixture');
    for (const row of rows) {
      assert.ok(expected.has(row.conversation_id), `unexpected conversation ${row.conversation_id}`);
      assert.ok(candidates.includes(row.conversation_id), 'the row is not a candidate');
      const visible = listVisibleConversationTasks(f.db, T_A, row.conversation_id);
      assert.equal(row.task_count, visible.length, `task_count differs for ${row.conversation_id}`);
      assert.ok(
        visible.some((task) => task.task_id === row.latest_task_id),
        `latest_task_id is not one of the visible tasks of ${row.conversation_id}`
      );
    }
  });

  it('E5: the rewritten query is at least four times faster than the legacy one', () => {
    const sql = newCandidatesSql();
    const { f } = getFixture();
    const params = paramsFor(T_A, NOW);

    const legacy = medianMs(f.db, LEGACY_RECENT_CANDIDATES_SQL, params);
    const rewritten = medianMs(f.db, sql, params);
    assert.ok(
      rewritten.median <= legacy.median / 4,
      `the rewritten query took ${rewritten.median.toFixed(1)} ms against the legacy ${legacy.median.toFixed(1)} ms`
    );
  });
});
