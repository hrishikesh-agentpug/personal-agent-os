/**
 * Ledger tests (AI-201 WP-A): schema migration, id formats, the FULL task
 * state-machine matrix (every illegal transition rejected, state untouched),
 * tenant isolation (tenant B never reads or writes tenant A), and the input
 * request lifecycle including the answer-pointer rule (the ledger never
 * stores an answer value).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LedgerError,
  TASK_STATES,
  TASK_TRANSITIONS,
  answerInputRequest,
  appendEvent,
  clearRecapRefresh,
  createInputRequest,
  createTask,
  deferRecapRefresh,
  forkRefOf,
  getActiveConversationShare,
  getConversationMeta,
  getTask,
  getTenant,
  getTenantByTelegramUser,
  getInputRequest,
  LEDGER_SCHEMA_SQL,
  LEDGER_SCHEMA_VERSION,
  listEvents,
  listInputRequests,
  listPendingRecapRefreshes,
  listTasks,
  makeRefId,
  manualSelectsForTasks,
  mintConversationShare,
  mintRequestId,
  mintTaskId,
  openLedger,
  renameConversation,
  resolveConversationShareToken,
  revokeConversationShare,
  seedForkConversation,
  setConversationMeta,
  setConversationPinned,
  setConversationViewed,
  summarizeConversationById,
  tenantIdForTelegramUser,
  transitionTask,
  upsertTenant,
  writeRefreshedRecap,
  type TaskState,
} from '../ledger.js';
import { TASK_EVENT_KINDS } from '../contracts.js';
import type { TaskEventKind } from '../contracts.js';

const T_A = tenantIdForTelegramUser(111);
const T_B = tenantIdForTelegramUser(222);

/** A minimal valid request body, reused across suites. */
const VALID_REQUEST = { kind: 'secret', prompt: 'API key?', params: {} };

/** The paired event kind for each target state (§3 state-machine table).
 * `received` is a transition target since schema v2: the transcription
 * write-back lands there carrying `task.transcribed` (§1.3). */
const KIND_FOR_TARGET: Record<TaskState, TaskEventKind> = {
  received: 'task.transcribed',
  transcribing: 'task.transcribed',
  routed: 'task.routed',
  running: 'task.progress',
  awaiting_input: 'task.input_needed',
  transcribe_failed: 'task.failed',
  done: 'task.completed',
  failed: 'task.failed',
  cancelled: 'task.cancelled',
};

/** Canonical path from `received` to each state, using only legal moves.
 * `transcribing`/`transcribe_failed` are INSERT-only entry points — no
 * transition targets `transcribing`, so `driveTo` below seeds them
 * directly instead of walking PATH_TO. */
const PATH_TO: Record<TaskState, TaskState[]> = {
  received: [],
  transcribing: [],
  routed: ['routed'],
  running: ['routed', 'running'],
  awaiting_input: ['routed', 'running', 'awaiting_input'],
  transcribe_failed: [],
  done: ['routed', 'running', 'done'],
  failed: ['failed'],
  cancelled: ['cancelled'],
};

/** Create a task already at `transcribing` (the voice INSERT path). */
function seedTranscribing(fixture: LedgerFixture, tenantId: string): string {
  return createTask(fixture.db, tenantId, {
    source: 'voice',
    initialState: 'transcribing',
    requestText: '(voice recording)',
  }).task_id;
}

/** Drive a task to `from` using only legal moves (INSERT for the transcribing
 * family, transitions for everything else). */
function driveTo(fixture: LedgerFixture, tenantId: string, from: TaskState): string {
  if (from === 'transcribing' || from === 'transcribe_failed') {
    const taskId = seedTranscribing(fixture, tenantId);
    if (from === 'transcribe_failed') {
      transitionTask(fixture.db, tenantId, taskId, 'transcribe_failed', {
        eventKind: 'task.failed',
        eventPayload: { reason: 'test seed' },
      });
    }
    return taskId;
  }
  const taskId = freshTask(fixture, tenantId);
  for (const step of PATH_TO[from]) {
    transitionTask(fixture.db, tenantId, taskId, step as TaskState, { eventKind: KIND_FOR_TARGET[step] });
  }
  return taskId;
}

interface LedgerFixture {
  db: ReturnType<typeof openLedger>;
  dir: string;
  cleanup: () => void;
}

function makeLedger(): LedgerFixture {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-ledger-'));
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

function freshTask(fixture: LedgerFixture, tenantId: string, text = 'please summarize the report'): string {
  return createTask(fixture.db, tenantId, { source: 'text', requestText: text }).task_id;
}

function throwsLedger(fn: () => unknown, code: string): void {
  assert.throws(fn, (err: unknown) => err instanceof LedgerError && err.code === code);
}

describe('openLedger — schema v4 migration', () => {
  it('creates all tables and indexes with user_version = the current version and WAL', () => {
    const f = makeLedger();
    try {
      assert.equal(f.db.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      assert.equal(String(f.db.pragma('journal_mode', { simple: true })).toLowerCase(), 'wal');
      const names = new Set(
        (f.db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','index')").all() as { name: string }[])
          .map((r) => r.name)
      );
      for (const expected of [
        'tenants',
        'tasks',
        'input_requests',
        'events',
        'sessions',
        'pairing_codes',
        'conversation_meta',
        'conversation_shares',
        'tasks_tenant_created',
        'inputs_task_status',
        'events_task_ts',
        'conversation_shares_lookup',
        'task_client_requests',
        'task_client_requests_key',
        'conversation_notes',
        'conversation_asks',
        'conversation_notes_state',
        'conversation_notes_conv',
        'conversation_asks_conv',
        'conversation_asks_client',
      ]) {
        assert.ok(names.has(expected), `missing table/index ${expected}`);
      }
      // C10 column-order pin (covering the v3/v4 columns, the v15
      // provenance tail, the v16 routing-metadata tail and the v17 skill
      // column), on a FRESHLY created ledger.
      const columns = (f.db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name);
      assert.deepEqual(
        columns.slice(-33),
        ['conversation_id', 'worker_resource', 'worker_dispatch_id', 'steer_mode', 'feedback_about', 'result_short', 'suggested_items', 'tg_message_id', 'result_structured', 'surface', 'retried_by', 'worker_cli', 'worker_model', 'worker_effort', 'router_decision', 'router_placement', 'router_target', 'router_steer', 'router_steer_by', 'router_effort_proj', 'router_failovers', 'skill', 'device_os', 'device_install', 'device_timezone', 'device_locale', 'router_confidence', 'router_decline', 'router_resume', 'router_operator_select', 'manual_select', 'last_heartbeat_at', 'router_model_source']
      );
    } finally {
      f.cleanup();
    }
  });

  it('re-opening is idempotent: user_version stays the current version and data survives', () => {
    const f = makeLedger();
    try {
      const taskId = freshTask(f, T_A);
      f.db.close();
      const reopened = openLedger(join(f.dir, 'ledger.sqlite'));
      assert.equal(reopened.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      assert.ok(getTask(reopened, T_A, taskId));
      reopened.close();
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  });
});

describe('schema v16 — routing metadata columns', () => {
  const ROUTER_COLUMNS = [
    'router_decision',
    'router_placement',
    'router_target',
    'router_steer',
    'router_steer_by',
    'router_effort_proj',
    'router_failovers',
  ];

  it('fresh LEDGER_SCHEMA_SQL carries all seven router_* columns on tasks, after worker_effort', () => {
    const tasksBody = LEDGER_SCHEMA_SQL.slice(
      LEDGER_SCHEMA_SQL.indexOf('CREATE TABLE IF NOT EXISTS tasks'),
      LEDGER_SCHEMA_SQL.indexOf('CREATE INDEX IF NOT EXISTS tasks_tenant_created')
    );
    for (const col of ROUTER_COLUMNS) {
      assert.ok(new RegExp(`\\b${col}\\s+(TEXT|INTEGER)`).test(tasksBody), `LEDGER_SCHEMA_SQL missing ${col}`);
    }
    assert.ok(
      tasksBody.indexOf('router_decision') > tasksBody.indexOf('worker_effort'),
      'v16 columns must sit after the v15 provenance tail'
    );
  });

  it('migrates a hand-built v15 file: seven router_* columns added, user_version the current version, old rows read NULL, idempotent on reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-ledger-v15-'));
    const dbPath = join(dir, 'ledger.sqlite');
    {
      const v15 = new Database(dbPath);
      v15.pragma('busy_timeout = 3000');
      // The v15-era schema: the current tasks table minus the six v16 columns.
      v15.exec(`CREATE TABLE IF NOT EXISTS tenants (
  tenant_id        TEXT PRIMARY KEY,
  telegram_user_id INTEGER NOT NULL UNIQUE,
  telegram_chat_id INTEGER NOT NULL,
  display_name     TEXT,
  created_at       TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  task_id        TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL REFERENCES tenants(tenant_id),
  source         TEXT NOT NULL CHECK (source IN ('voice','text')),
  transcript     TEXT,
  request_text   TEXT NOT NULL,
  state          TEXT NOT NULL CHECK (state IN
                   ('received','transcribing','routed','running','awaiting_input','transcribe_failed','done','failed','cancelled')),
  routed_to      TEXT,
  routing_reason TEXT,
  result_summary TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  conversation_id TEXT NOT NULL DEFAULT '',
  worker_resource TEXT,
  worker_dispatch_id TEXT,
  steer_mode      TEXT,
  feedback_about  TEXT,
  result_short    TEXT,
  suggested_items TEXT,
  tg_message_id   INTEGER,
  result_structured TEXT,
  surface        TEXT,
  retried_by     TEXT,
  worker_cli      TEXT,
  worker_model    TEXT,
  worker_effort   TEXT
);
CREATE TABLE IF NOT EXISTS events (
  event_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    TEXT NOT NULL,
  task_id      TEXT NOT NULL,
  ref_id       TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN
                 ('task.received','task.routed','task.progress','task.input_needed',
                  'task.input_received','task.result_ready','task.completed',
                  'task.failed','task.cancelled','task.rerouted','task.transcribed')),
  summary      TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  ts           TEXT NOT NULL
);`);
      v15.pragma('user_version = 15');
      v15.prepare(
        `INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)
         VALUES ('t-1515', 1515, -1001515, 'Tenant V15', '2026-09-01T00:00:00.000Z')`
      ).run();
      v15.prepare(
        `INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text, state, created_at, updated_at)
         VALUES ('vi-000000000015', 't-1515', 'text', NULL, 'v15 request', 'done', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')`
      ).run();
      v15.close();
    }
    const db = openLedger(dbPath);
    try {
      assert.equal(db.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const columnNames = (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name);
      const columns = new Set(columnNames);
      for (const col of ROUTER_COLUMNS) {
        assert.ok(columns.has(col), `missing ${col}`);
      }
      // Migrated tail matches a fresh ledger's column tail, in order —
      // the v16 routing-metadata tail, the v17 skill column and the v19
      // device-metadata tail.
      assert.deepEqual(
        columnNames.slice(-19),
        ['router_decision', 'router_placement', 'router_target', 'router_steer', 'router_steer_by', 'router_effort_proj', 'router_failovers', 'skill', 'device_os', 'device_install', 'device_timezone', 'device_locale', 'router_confidence', 'router_decline', 'router_resume', 'router_operator_select', 'manual_select', 'last_heartbeat_at', 'router_model_source']
      );
      // Old rows read NULL — fail-open for every pre-v16 consumer.
      const task = getTask(db, 't-1515', 'vi-000000000015');
      assert.ok(task);
      assert.equal(task.router_decision, null);
      assert.equal(task.router_placement, null);
      assert.equal(task.router_target, null);
      assert.equal(task.router_steer, null);
      assert.equal(task.router_steer_by, null);
      assert.equal(task.router_effort_proj, null);
      assert.equal(task.router_failovers, null);
    } finally {
      db.close();
    }
    const reopened = openLedger(dbPath);
    try {
      assert.equal(reopened.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
    } finally {
      reopened.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('schema v17 — skill source + column', () => {
  it('fresh LEDGER_SCHEMA_SQL admits the skill source and carries the skill column last', () => {
    const tasksBody = LEDGER_SCHEMA_SQL.slice(
      LEDGER_SCHEMA_SQL.indexOf('CREATE TABLE IF NOT EXISTS tasks'),
      LEDGER_SCHEMA_SQL.indexOf('CREATE INDEX IF NOT EXISTS tasks_tenant_created')
    );
    assert.ok(
      tasksBody.includes("CHECK (source IN ('voice','text','skill'))"),
      'the source CHECK must admit skill deliverable rows'
    );
    const skillColumn = tasksBody.search(/^  skill\s+TEXT/m);
    assert.ok(skillColumn !== -1, 'LEDGER_SCHEMA_SQL missing the skill TEXT column');
    assert.ok(
      skillColumn > tasksBody.indexOf('router_failovers'),
      'the skill column must sit after router_failovers (the new last column)'
    );
  });

  it('migrates a hand-built v16 file: tasks rebuilt with the skill source and column, user_version the current version, old rows read NULL, idempotent on reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-ledger-v16-'));
    const dbPath = join(dir, 'ledger.sqlite');
    {
      const v16 = new Database(dbPath);
      v16.pragma('busy_timeout = 3000');
      // The v16-era schema: the current tasks table minus the v17 skill
      // column, still carrying the two-value source CHECK.
      v16.exec(`CREATE TABLE IF NOT EXISTS tenants (
  tenant_id        TEXT PRIMARY KEY,
  telegram_user_id INTEGER NOT NULL UNIQUE,
  telegram_chat_id INTEGER NOT NULL,
  display_name     TEXT,
  created_at       TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  task_id        TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL REFERENCES tenants(tenant_id),
  source         TEXT NOT NULL CHECK (source IN ('voice','text')),
  transcript     TEXT,
  request_text   TEXT NOT NULL,
  state          TEXT NOT NULL CHECK (state IN
                   ('received','transcribing','routed','running','awaiting_input','transcribe_failed','done','failed','cancelled')),
  routed_to      TEXT,
  routing_reason TEXT,
  result_summary TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  conversation_id TEXT NOT NULL DEFAULT '',
  worker_resource TEXT,
  worker_dispatch_id TEXT,
  steer_mode      TEXT,
  feedback_about  TEXT,
  result_short    TEXT,
  suggested_items TEXT,
  tg_message_id   INTEGER,
  result_structured TEXT,
  surface        TEXT,
  retried_by     TEXT,
  worker_cli      TEXT,
  worker_model    TEXT,
  worker_effort   TEXT,
  router_decision TEXT,
  router_placement TEXT,
  router_target   TEXT,
  router_steer    TEXT,
  router_steer_by TEXT,
  router_effort_proj TEXT,
  router_failovers INTEGER
);
CREATE TABLE IF NOT EXISTS events (
  event_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    TEXT NOT NULL,
  task_id      TEXT NOT NULL,
  ref_id       TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN
                 ('task.received','task.routed','task.progress','task.input_needed',
                  'task.input_received','task.result_ready','task.completed',
                  'task.failed','task.cancelled','task.rerouted','task.transcribed')),
  summary      TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  ts           TEXT NOT NULL
);`);
      v16.pragma('user_version = 16');
      v16.prepare(
        `INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)
         VALUES ('t-1616', 1616, -1001616, 'Tenant V16', '2026-09-01T00:00:00.000Z')`
      ).run();
      v16.prepare(
        `INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text, state, created_at, updated_at)
         VALUES ('vi-000000000016', 't-1616', 'text', NULL, 'v16 request', 'done', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')`
      ).run();
      // KNOWN-BAD CONTROL: the v16 CHECK must refuse 'skill' — proves the
      // post-open positive assertion below is not vacuous.
      assert.throws(() =>
        v16.prepare(
          `INSERT INTO tasks (task_id, tenant_id, source, request_text, state, created_at, updated_at)
           VALUES ('vi-0000000000aa', 't-1616', 'skill', 'x', 'done', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')`
        ).run()
      );
      v16.close();
    }
    const db = openLedger(dbPath);
    try {
      assert.equal(db.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const columnNames = (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name);
      assert.equal(columnNames.length, 43 + 1); // +1: the v31 router_model_source tail column (prompt-model-steering, 2026-12-06)
      assert.equal(columnNames[columnNames.length - 1], 'router_model_source');
      // Order stays PROVED, not just membership: the columns before the new
      // last are the v24/v22/v21/v20/v19 tail's ends, so the migrated order
      // matches the schema's.
      assert.equal(columnNames[columnNames.length - 2], 'last_heartbeat_at');
      assert.equal(columnNames[columnNames.length - 3], 'manual_select');
      assert.equal(columnNames[columnNames.length - 4], 'router_operator_select');
      assert.equal(columnNames[columnNames.length - 5], 'router_resume');
      assert.equal(columnNames[columnNames.length - 6], 'router_decline');
      assert.equal(columnNames[columnNames.length - 7], 'router_confidence');
      assert.equal(columnNames[columnNames.length - 8], 'device_locale');
      // The migrated row reads NULL on the new column.
      const task = getTask(db, 't-1616', 'vi-000000000016');
      assert.ok(task);
      assert.equal(task.skill, null);
      // The rebuilt CHECK admits the new source value.
      db.prepare(
        `INSERT INTO tasks (task_id, tenant_id, source, request_text, state, skill, created_at, updated_at, conversation_id)
         VALUES ('vi-0000000000bb', 't-1616', 'skill', 'deliverable', 'done', 'daily-mail-brief', '2026-09-02T00:00:00.000Z', '2026-09-02T00:00:00.000Z', 'vi-0000000000bb')`
      ).run();
      assert.equal(getTask(db, 't-1616', 'vi-0000000000bb')?.skill, 'daily-mail-brief');
    } finally {
      db.close();
    }
    const reopened = openLedger(dbPath);
    try {
      assert.equal(reopened.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      assert.equal((reopened.pragma('table_info(tasks)') as unknown[]).length, 44);
    } finally {
      reopened.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('summarizeConversation surfaces source and skill off the conversation root task', () => {
    const f = makeLedger();
    try {
      // createTask refuses 'skill' (the API surface keeps voice|text, A-D11) —
      // skill rows are born via task_complete.py --create, so the test seeds
      // the row with a direct insert like the other fixtures do.
      const ts = new Date().toISOString();
      f.db.prepare(
        `INSERT INTO tasks (task_id, tenant_id, source, request_text, state, skill, created_at, updated_at, conversation_id)
         VALUES ('vi-000000000017', ?, 'skill', 'a skill deliverable', 'done', 'daily-mail-brief', ?, ?, 'vi-000000000017')`
      ).run(T_A, ts, ts);
      const summary = summarizeConversationById(f.db, T_A, 'vi-000000000017', new Date());
      assert.ok(summary);
      assert.equal(summary.source, 'skill');
      assert.equal(summary.skill, 'daily-mail-brief');
    } finally {
      f.cleanup();
    }
  });
});

describe('schema v4', () => {
  it('fresh open accepts transcribing / transcribe_failed / task.transcribed rows', () => {
    const f = makeLedger();
    try {
      const taskId = seedTranscribing(f, T_A);
      assert.equal(getTask(f.db, T_A, taskId)?.state, 'transcribing');
      appendEvent(f.db, T_A, taskId, 'task.transcribed', { payload: { chars: 5 } });
      const { task } = transitionTask(f.db, T_A, taskId, 'transcribe_failed', {
        eventKind: 'task.failed',
        eventPayload: { reason: 'no engine' },
      });
      assert.equal(task.state, 'transcribe_failed');
    } finally {
      f.cleanup();
    }
  });

  it('rebuilds a v1 ledger to v3: rows and event ids survive, new events continue at max+1', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-ledger-v1-'));
    const dbPath = join(dir, 'ledger.sqlite');
    const KNOWN_EVENT_ID = 500;
    {
      const v1 = new Database(dbPath);
      v1.pragma('busy_timeout = 3000');
      v1.exec(`CREATE TABLE IF NOT EXISTS tenants (
  tenant_id        TEXT PRIMARY KEY,
  telegram_user_id INTEGER NOT NULL UNIQUE,
  telegram_chat_id INTEGER NOT NULL,
  display_name     TEXT,
  created_at       TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  task_id        TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL REFERENCES tenants(tenant_id),
  source         TEXT NOT NULL CHECK (source IN ('voice','text')),
  transcript     TEXT,
  request_text   TEXT NOT NULL,
  state          TEXT NOT NULL CHECK (state IN
                   ('received','routed','running','awaiting_input','done','failed','cancelled')),
  routed_to      TEXT,
  routing_reason TEXT,
  result_summary TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  event_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    TEXT NOT NULL,
  task_id      TEXT NOT NULL,
  ref_id       TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN
                 ('task.received','task.routed','task.progress','task.input_needed',
                  'task.input_received','task.result_ready','task.completed',
                  'task.failed','task.cancelled','task.rerouted')),
  summary      TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  ts           TEXT NOT NULL
);`);
      v1.pragma('user_version = 1');
      v1.prepare(
        `INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)
         VALUES ('t-111', 111, -100111, 'Tenant A', '2026-09-01T00:00:00.000Z')`
      ).run();
      v1.prepare(
        `INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text, state, created_at, updated_at)
         VALUES ('vi-000000000001', 't-111', 'voice', NULL, 'old request', 'received', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')`
      ).run();
      v1.prepare(
        `INSERT INTO events (event_id, tenant_id, task_id, ref_id, kind, summary, payload_json, ts)
         VALUES (?, 't-111', 'vi-000000000001', 's-000000000001', 'task.received', NULL, '{}', '2026-09-01T00:00:00.000Z')`
      ).run(KNOWN_EVENT_ID);
      v1.close();
    }
    const db = openLedger(dbPath);
    try {
      assert.equal(db.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const task = getTask(db, 't-111', 'vi-000000000001');
      assert.ok(task);
      assert.equal(task.state, 'received');
      // v3 backfill: a legacy row with no conversation_id is self-rooted.
      assert.equal(task.conversation_id, 'vi-000000000001');
      assert.equal(task.worker_resource, null);
      // v4 additive columns: a pre-v4 row was never recorded as a steer and
      // never captured a dispatch identity, and NULL says exactly that.
      assert.equal(task.worker_dispatch_id, null);
      assert.equal(task.steer_mode, null);
      const events = listEvents(db, 't-111', 'vi-000000000001');
      assert.equal(events.length, 1);
      assert.equal(events[0].event_id, KNOWN_EVENT_ID);
      const fresh = appendEvent(db, 't-111', 'vi-000000000001', 'task.result_ready', {});
      assert.equal(fresh.event_id, KNOWN_EVENT_ID + 1);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('migrates a hand-built v2 file (no v3 columns) and backfills conversation_id', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-ledger-v2-'));
    const dbPath = join(dir, 'ledger.sqlite');
    {
      const v2 = new Database(dbPath);
      v2.pragma('busy_timeout = 3000');
      // The current LEDGER_SCHEMA_SQL's tasks table, minus the two v3 columns.
      v2.exec(`CREATE TABLE IF NOT EXISTS tenants (
  tenant_id        TEXT PRIMARY KEY,
  telegram_user_id INTEGER NOT NULL UNIQUE,
  telegram_chat_id INTEGER NOT NULL,
  display_name     TEXT,
  created_at       TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  task_id        TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL REFERENCES tenants(tenant_id),
  source         TEXT NOT NULL CHECK (source IN ('voice','text')),
  transcript     TEXT,
  request_text   TEXT NOT NULL,
  state          TEXT NOT NULL CHECK (state IN
                   ('received','transcribing','routed','running','awaiting_input','transcribe_failed','done','failed','cancelled')),
  routed_to      TEXT,
  routing_reason TEXT,
  result_summary TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  event_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    TEXT NOT NULL,
  task_id      TEXT NOT NULL,
  ref_id       TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN
                 ('task.received','task.routed','task.progress','task.input_needed',
                  'task.input_received','task.result_ready','task.completed',
                  'task.failed','task.cancelled','task.rerouted','task.transcribed')),
  summary      TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  ts           TEXT NOT NULL
);`);
      v2.pragma('user_version = 2');
      v2.prepare(
        `INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)
         VALUES ('t-222', 222, -100222, 'Tenant B', '2026-09-01T00:00:00.000Z')`
      ).run();
      v2.prepare(
        `INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text, state, created_at, updated_at)
         VALUES ('vi-000000000002', 't-222', 'text', NULL, 'v2 request', 'received', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')`
      ).run();
      v2.close();
    }
    const db = openLedger(dbPath);
    try {
      assert.equal(db.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const columnNames = (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name);
      const columns = new Set(columnNames);
      assert.ok(columns.has('conversation_id'));
      assert.ok(columns.has('worker_resource'));
      assert.ok(columns.has('worker_dispatch_id'));
      assert.ok(columns.has('steer_mode'));
      assert.ok(columns.has('worker_cli'));
      assert.ok(columns.has('worker_model'));
      assert.ok(columns.has('worker_effort'));
      // C10 column-order pin (covering the v3/v4 columns, the v15
      // provenance tail, the v16 routing-metadata tail and the v17 skill
      // column), on a MIGRATED ledger.
      assert.deepEqual(
        columnNames.slice(-33),
        ['conversation_id', 'worker_resource', 'worker_dispatch_id', 'steer_mode', 'feedback_about', 'result_short', 'suggested_items', 'tg_message_id', 'result_structured', 'surface', 'retried_by', 'worker_cli', 'worker_model', 'worker_effort', 'router_decision', 'router_placement', 'router_target', 'router_steer', 'router_steer_by', 'router_effort_proj', 'router_failovers', 'skill', 'device_os', 'device_install', 'device_timezone', 'device_locale', 'router_confidence', 'router_decline', 'router_resume', 'router_operator_select', 'manual_select', 'last_heartbeat_at', 'router_model_source']
      );
      const task = getTask(db, 't-222', 'vi-000000000002');
      assert.ok(task);
      assert.equal(task.conversation_id, 'vi-000000000002');
      assert.equal(task.worker_resource, null);
      assert.equal(task.worker_dispatch_id, null);
      assert.equal(task.steer_mode, null);
      assert.equal(
        (db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE conversation_id = ''").get() as { n: number }).n,
        0
      );
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('migrates a hand-built v3 file (no v4 columns) to v4: legacy row NULL in both new columns, idempotent on reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-ledger-v3-'));
    const dbPath = join(dir, 'ledger.sqlite');
    {
      // The current LEDGER_SCHEMA_SQL's tasks table, minus the two v4 columns
      // (i.e. the actual v3 shape: conversation_id + worker_resource present).
      const v3 = new Database(dbPath);
      v3.pragma('busy_timeout = 3000');
      v3.exec(`CREATE TABLE IF NOT EXISTS tenants (
  tenant_id        TEXT PRIMARY KEY,
  telegram_user_id INTEGER NOT NULL UNIQUE,
  telegram_chat_id INTEGER NOT NULL,
  display_name     TEXT,
  created_at       TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  task_id        TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL REFERENCES tenants(tenant_id),
  source         TEXT NOT NULL CHECK (source IN ('voice','text')),
  transcript     TEXT,
  request_text   TEXT NOT NULL,
  state          TEXT NOT NULL CHECK (state IN
                   ('received','transcribing','routed','running','awaiting_input','transcribe_failed','done','failed','cancelled')),
  routed_to      TEXT,
  routing_reason TEXT,
  result_summary TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  conversation_id TEXT NOT NULL DEFAULT '',
  worker_resource TEXT
);
CREATE TABLE IF NOT EXISTS events (
  event_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    TEXT NOT NULL,
  task_id      TEXT NOT NULL,
  ref_id       TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN
                 ('task.received','task.routed','task.progress','task.input_needed',
                  'task.input_received','task.result_ready','task.completed',
                  'task.failed','task.cancelled','task.rerouted','task.transcribed')),
  summary      TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  ts           TEXT NOT NULL
);`);
      v3.pragma('user_version = 3');
      v3.prepare(
        `INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)
         VALUES ('t-333', 333, -100333, 'Tenant C', '2026-09-01T00:00:00.000Z')`
      ).run();
      v3.prepare(
        `INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text, state, created_at, updated_at, conversation_id, worker_resource)
         VALUES ('vi-000000000003', 't-333', 'text', NULL, 'v3 request', 'received', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z', 'vi-000000000003', NULL)`
      ).run();
      v3.close();
    }
    const db = openLedger(dbPath);
    try {
      assert.equal(db.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const task = getTask(db, 't-333', 'vi-000000000003');
      assert.ok(task);
      assert.equal(task.worker_dispatch_id, null);
      assert.equal(task.steer_mode, null);
      // Second open is a no-op: same user_version, same row.
      db.close();
      const reopened = openLedger(dbPath);
      assert.equal(reopened.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      assert.deepEqual(getTask(reopened, 't-333', 'vi-000000000003'), task);
      reopened.close();
    } finally {
      try { db.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a second openLedger on the same file is a no-op (idempotent v3 migration)', () => {
    const f = makeLedger();
    try {
      const taskId = freshTask(f, T_A);
      const before = getTask(f.db, T_A, taskId);
      f.db.close();
      const reopened = openLedger(join(f.dir, 'ledger.sqlite'));
      assert.equal(reopened.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const after = getTask(reopened, T_A, taskId);
      assert.deepEqual(after, before);
      assert.equal(
        (reopened.prepare("SELECT COUNT(*) AS n FROM tasks WHERE conversation_id = ''").get() as { n: number }).n,
        0
      );
      reopened.close();
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it('createTask self-roots conversation_id by default and honors an explicit conversationId', () => {
    const f = makeLedger();
    try {
      const selfRooted = createTask(f.db, T_A, { source: 'text', requestText: 'self rooted' });
      assert.equal(selfRooted.conversation_id, selfRooted.task_id);
      assert.equal(selfRooted.worker_resource, null);

      const followUp = createTask(f.db, T_A, {
        source: 'text',
        requestText: 'a follow-up',
        conversationId: selfRooted.task_id,
      });
      assert.equal(followUp.conversation_id, selfRooted.task_id);
      assert.notEqual(followUp.task_id, selfRooted.task_id);

      throwsLedger(
        () => createTask(f.db, T_A, { source: 'text', requestText: 'x', conversationId: '' }),
        'invalid-input'
      );

      assert.equal(
        (f.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE conversation_id = ''").get() as { n: number }).n,
        0
      );
    } finally {
      f.cleanup();
    }
  });

  it('does not demote a newer user_version', () => {
    // Bumped 13 -> 14 with the P6 schema bump, 14 -> 15 with the v14 thread-lifecycle bump, 15 -> 16 with the v15 answer-provenance bump, 16 -> 17 with the v17 skill-source bump, 18 -> 20 with the v20 router-confidence bump (unified routing brain phase B).
    // At 13 this assertion still
    // PASSED, but for the wrong reason: setUserVersion returns early on
    // `13 >= LEDGER_SCHEMA_VERSION`, so the never-demote branch was never
    // reached. A check that cannot distinguish the good state from the bad
    // one is worse than no check. Whoever bumps the schema next bumps this.
    const f = makeLedger();
    try {
      f.db.pragma(`user_version = ${LEDGER_SCHEMA_VERSION + 1}`);
      f.db.close();
      const reopened = openLedger(join(f.dir, 'ledger.sqlite'));
      assert.equal(reopened.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION + 1);
      reopened.close();
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  });
});

describe('openLedger — schema v5 conversation_meta migration (AI-222)', () => {
  it('creates conversation_meta on a hand-built v4 file, bumps user_version, and preserves v3/v4 columns', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-ledger-v4-'));
    const dbPath = join(dir, 'ledger.sqlite');
    {
      // The current LEDGER_SCHEMA_SQL's tasks table (i.e. the actual v4
      // shape: all four v3/v4 columns present), minus conversation_meta.
      const v4 = new Database(dbPath);
      v4.pragma('busy_timeout = 3000');
      v4.exec(`CREATE TABLE IF NOT EXISTS tenants (
  tenant_id        TEXT PRIMARY KEY,
  telegram_user_id INTEGER NOT NULL UNIQUE,
  telegram_chat_id INTEGER NOT NULL,
  display_name     TEXT,
  created_at       TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  task_id        TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL REFERENCES tenants(tenant_id),
  source         TEXT NOT NULL CHECK (source IN ('voice','text')),
  transcript     TEXT,
  request_text   TEXT NOT NULL,
  state          TEXT NOT NULL CHECK (state IN
                   ('received','transcribing','routed','running','awaiting_input','transcribe_failed','done','failed','cancelled')),
  routed_to      TEXT,
  routing_reason TEXT,
  result_summary TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  conversation_id TEXT NOT NULL DEFAULT '',
  worker_resource TEXT,
  worker_dispatch_id TEXT,
  steer_mode      TEXT
);
CREATE TABLE IF NOT EXISTS events (
  event_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    TEXT NOT NULL,
  task_id      TEXT NOT NULL,
  ref_id       TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN
                 ('task.received','task.routed','task.progress','task.input_needed',
                  'task.input_received','task.result_ready','task.completed',
                  'task.failed','task.cancelled','task.rerouted','task.transcribed')),
  summary      TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  ts           TEXT NOT NULL
);`);
      v4.pragma('user_version = 4');
      v4.prepare(
        `INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)
         VALUES ('t-444', 444, -100444, 'Tenant D', '2026-09-01T00:00:00.000Z')`
      ).run();
      v4.prepare(
        `INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text, state, created_at, updated_at, conversation_id, worker_resource, worker_dispatch_id, steer_mode)
         VALUES ('vi-000000000004', 't-444', 'text', NULL, 'v4 request', 'received', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z', 'vi-000000000004', NULL, NULL, NULL)`
      ).run();
      // Known-bad control: conversation_meta must not exist on this v4 file —
      // proves the post-open assertion below is not vacuous.
      assert.equal((v4.pragma('table_info(conversation_meta)') as unknown[]).length, 0);
      v4.close();
    }
    const db = openLedger(dbPath);
    try {
      assert.equal(db.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const columns = (
        db.pragma('table_info(conversation_meta)') as Array<{ name: string }>
      ).map((c) => c.name);
      assert.deepEqual(columns, [
        'conversation_id', 'tenant_id', 'title', 'recap', 'next_action', 'updated_at', 'viewed_at',
        'title_updated_at', 'recap_updated_at', 'manual_select', 'pinned_at', 'forked_from', 'recap_refresh_at',
      ]);
      const task = getTask(db, 't-444', 'vi-000000000004');
      assert.ok(task);
      assert.equal(task.conversation_id, 'vi-000000000004');
      assert.equal(task.worker_resource, null);
      assert.equal(task.worker_dispatch_id, null);
      assert.equal(task.steer_mode, null);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a written meta row survives close+reopen, with user_version and table_info unchanged', () => {
    const f = makeLedger();
    try {
      const before = (
        f.db.pragma('table_info(conversation_meta)') as Array<{ name: string }>
      ).map((c) => c.name);
      setConversationMeta(f.db, T_A, 'vi-conv-0000001', { title: 'Renew passport' }, '2026-09-10T00:00:00.000Z');
      f.db.close();
      const reopened = openLedger(join(f.dir, 'ledger.sqlite'));
      assert.equal(reopened.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const after = (
        reopened.pragma('table_info(conversation_meta)') as Array<{ name: string }>
      ).map((c) => c.name);
      assert.deepEqual(after, before);
      // The written row must have survived: this is the assertion that fails
      // if anyone writes CREATE TABLE without IF NOT EXISTS, or adds a DROP.
      const meta = getConversationMeta(reopened, T_A, 'vi-conv-0000001');
      assert.equal(meta?.title, 'Renew passport');
      reopened.close();
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  });
});

describe('openLedger — schema v7 feedback_about migration', () => {
  it('adds feedback_about to a hand-built v6 file, bumps user_version, keeps the seeded row readable, idempotent on reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-ledger-v6-'));
    const dbPath = join(dir, 'ledger.sqlite');
    {
      // TODAY's (pre-v7) tasks table: all four v3/v4 columns, NO feedback_about.
      const v6 = new Database(dbPath);
      v6.pragma('busy_timeout = 3000');
      v6.exec(`CREATE TABLE IF NOT EXISTS tenants (
  tenant_id        TEXT PRIMARY KEY,
  telegram_user_id INTEGER NOT NULL UNIQUE,
  telegram_chat_id INTEGER NOT NULL,
  display_name     TEXT,
  created_at       TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  task_id        TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL REFERENCES tenants(tenant_id),
  source         TEXT NOT NULL CHECK (source IN ('voice','text')),
  transcript     TEXT,
  request_text   TEXT NOT NULL,
  state          TEXT NOT NULL CHECK (state IN
                   ('received','transcribing','routed','running','awaiting_input','transcribe_failed','done','failed','cancelled')),
  routed_to      TEXT,
  routing_reason TEXT,
  result_summary TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  conversation_id TEXT NOT NULL DEFAULT '',
  worker_resource TEXT,
  worker_dispatch_id TEXT,
  steer_mode      TEXT
);
CREATE TABLE IF NOT EXISTS events (
  event_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    TEXT NOT NULL,
  task_id      TEXT NOT NULL,
  ref_id       TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN
                 ('task.received','task.routed','task.progress','task.input_needed',
                  'task.input_received','task.result_ready','task.completed',
                  'task.failed','task.cancelled','task.rerouted','task.transcribed')),
  summary      TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  ts           TEXT NOT NULL
);`);
      v6.pragma('user_version = 6');
      v6.prepare(
        `INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)
         VALUES ('t-666', 666, -100666, 'Tenant F', '2026-09-01T00:00:00.000Z')`
      ).run();
      v6.prepare(
        `INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text, state, created_at, updated_at, conversation_id, worker_resource, worker_dispatch_id, steer_mode)
         VALUES ('vi-000000000006', 't-666', 'text', NULL, 'v6 request', 'received', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z', 'vi-000000000006', NULL, NULL, NULL)`
      ).run();
      // Known-bad control: the column must not exist on this v6 file —
      // proves the post-open assertion below is not vacuous.
      const v6Columns = (v6.pragma('table_info(tasks)') as Array<{ name: string }>).map(
        (c) => c.name
      );
      assert.equal(v6Columns.includes('feedback_about'), false);
      v6.close();
    }
    const db = openLedger(dbPath);
    try {
      assert.equal(db.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const columnNames = (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name);
      assert.equal(columnNames.includes('feedback_about'), true);
      assert.equal(columnNames.includes('result_short'), true);
      assert.equal(columnNames.includes('suggested_items'), true);
      const task = getTask(db, 't-666', 'vi-000000000006');
      assert.ok(task);
      assert.equal(task.conversation_id, 'vi-000000000006');
      assert.equal(task.feedback_about, null);
      // Reopen is idempotent: version and column stay.
      db.close();
      const reopened = openLedger(dbPath);
      assert.equal(reopened.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const reopenedColumns = (
        reopened.pragma('table_info(tasks)') as Array<{ name: string }>
      ).map((c) => c.name);
      assert.equal(reopenedColumns[reopenedColumns.length - 1], 'router_model_source');
      reopened.close();
    } finally {
      try { db.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('createTask stores feedbackAbout, returns it on the row, and rejects a malformed id', () => {
    const f = makeLedger();
    try {
      const task = createTask(f.db, T_A, {
        source: 'text',
        requestText: 'the caption is too long',
        feedbackAbout: 'vi-abcdef123456',
      });
      assert.equal(task.feedback_about, 'vi-abcdef123456');
      const reread = getTask(f.db, T_A, task.task_id);
      assert.equal(reread?.feedback_about, 'vi-abcdef123456');

      throwsLedger(
        () => createTask(f.db, T_A, { source: 'text', requestText: 'x', feedbackAbout: 'nope' }),
        'invalid-input'
      );
    } finally {
      f.cleanup();
    }
  });
});

describe('openLedger — schema v8 result_short migration', () => {
  it('adds result_short to a hand-built v7 file, bumps user_version, keeps the seeded row readable, idempotent on reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-ledger-v7-'));
    const dbPath = join(dir, 'ledger.sqlite');
    {
      // TODAY's (pre-v8) tasks table: all four v3/v4 columns plus feedback_about,
      // NO result_short.
      const v7 = new Database(dbPath);
      v7.pragma('busy_timeout = 3000');
      v7.exec(`CREATE TABLE IF NOT EXISTS tenants (
  tenant_id        TEXT PRIMARY KEY,
  telegram_user_id INTEGER NOT NULL UNIQUE,
  telegram_chat_id INTEGER NOT NULL,
  display_name     TEXT,
  created_at       TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  task_id        TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL REFERENCES tenants(tenant_id),
  source         TEXT NOT NULL CHECK (source IN ('voice','text')),
  transcript     TEXT,
  request_text   TEXT NOT NULL,
  state          TEXT NOT NULL CHECK (state IN
                   ('received','transcribing','routed','running','awaiting_input','transcribe_failed','done','failed','cancelled')),
  routed_to      TEXT,
  routing_reason TEXT,
  result_summary TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  conversation_id TEXT NOT NULL DEFAULT '',
  worker_resource TEXT,
  worker_dispatch_id TEXT,
  steer_mode      TEXT,
  feedback_about  TEXT
);
CREATE TABLE IF NOT EXISTS events (
  event_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    TEXT NOT NULL,
  task_id      TEXT NOT NULL,
  ref_id       TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN
                 ('task.received','task.routed','task.progress','task.input_needed',
                  'task.input_received','task.result_ready','task.completed',
                  'task.failed','task.cancelled','task.rerouted','task.transcribed')),
  summary      TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  ts           TEXT NOT NULL
);`);
      v7.pragma('user_version = 7');
      v7.prepare(
        `INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)
         VALUES ('t-777', 777, -100777, 'Tenant G', '2026-09-01T00:00:00.000Z')`
      ).run();
      v7.prepare(
        `INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text, state, created_at, updated_at, conversation_id, worker_resource, worker_dispatch_id, steer_mode, feedback_about)
         VALUES ('vi-000000000007', 't-777', 'text', NULL, 'v7 request', 'received', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z', 'vi-000000000007', NULL, NULL, NULL, NULL)`
      ).run();
      // Known-bad control: the column must not exist on this v7 file —
      // proves the post-open assertion below is not vacuous.
      const v7Columns = (v7.pragma('table_info(tasks)') as Array<{ name: string }>).map(
        (c) => c.name
      );
      assert.equal(v7Columns.includes('result_short'), false);
      v7.close();
    }
    const db = openLedger(dbPath);
    try {
      assert.equal(db.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const columnNames = (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name);
      assert.equal(columnNames.includes('result_short'), true);
      assert.equal(columnNames[columnNames.length - 1], 'router_model_source');
      const task = getTask(db, 't-777', 'vi-000000000007');
      assert.ok(task);
      assert.equal(task.conversation_id, 'vi-000000000007');
      assert.equal(task.result_short, null);
      assert.equal(task.suggested_items, null);
      // Reopen is idempotent: version and column count stay.
      const columnCount = columnNames.length;
      db.close();
      const reopened = openLedger(dbPath);
      assert.equal(reopened.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const reopenedColumns = (
        reopened.pragma('table_info(tasks)') as Array<{ name: string }>
      ).map((c) => c.name);
      assert.equal(reopenedColumns.length, columnCount);
      reopened.close();
    } finally {
      try { db.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('openLedger — schema v9 form-kind rebuild', () => {
  /** The TEN input_requests columns, in schema order. */
  const INPUT_COLUMNS = [
    'request_id', 'task_id', 'tenant_id', 'kind', 'prompt', 'params_json',
    'status', 'answer_pointer', 'created_at', 'answered_at',
  ];

  function buildV8Fixture(dbPath: string): void {
    const v8 = new Database(dbPath);
    v8.pragma('busy_timeout = 3000');
    // TODAY's (pre-v9) schema text: the input_requests kind CHECK WITHOUT
    // 'form', the tasks table at its full v8 shape.
    v8.exec(`CREATE TABLE IF NOT EXISTS tenants (
  tenant_id        TEXT PRIMARY KEY,
  telegram_user_id INTEGER NOT NULL UNIQUE,
  telegram_chat_id INTEGER NOT NULL,
  display_name     TEXT,
  created_at       TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  task_id        TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL REFERENCES tenants(tenant_id),
  source         TEXT NOT NULL CHECK (source IN ('voice','text')),
  transcript     TEXT,
  request_text   TEXT NOT NULL,
  state          TEXT NOT NULL CHECK (state IN
                   ('received','transcribing','routed','running','awaiting_input','transcribe_failed','done','failed','cancelled')),
  routed_to      TEXT,
  routing_reason TEXT,
  result_summary TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  conversation_id TEXT NOT NULL DEFAULT '',
  worker_resource TEXT,
  worker_dispatch_id TEXT,
  steer_mode      TEXT,
  feedback_about  TEXT,
  result_short    TEXT
);
CREATE TABLE IF NOT EXISTS input_requests (
  request_id     TEXT PRIMARY KEY,
  task_id        TEXT NOT NULL REFERENCES tasks(task_id),
  tenant_id      TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN
                   ('secret','text','choice','oauth','file','confirm')),
  prompt         TEXT NOT NULL,
  params_json    TEXT NOT NULL DEFAULT '{}',
  status         TEXT NOT NULL CHECK (status IN
                   ('pending','answered','expired','cancelled')),
  answer_pointer TEXT,
  created_at     TEXT NOT NULL,
  answered_at    TEXT
);
CREATE INDEX IF NOT EXISTS inputs_task_status ON input_requests(task_id, status);`);
    v8.pragma('user_version = 8');
    v8.prepare(
      `INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)
       VALUES ('t-999', 999, -100999, 'Tenant V9', '2026-09-01T00:00:00.000Z')`
    ).run();
    v8.prepare(
      `INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text, state, created_at, updated_at, conversation_id, worker_resource, worker_dispatch_id, steer_mode, feedback_about, result_short)
       VALUES ('vi-000000000009', 't-999', 'text', NULL, 'v9 request', 'awaiting_input', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z', 'vi-000000000009', NULL, NULL, NULL, NULL, NULL)`
    ).run();
    // Three rows populating ALL TEN columns across the status family.
    v8.prepare(
      `INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt, params_json, status, answer_pointer, created_at, answered_at)
       VALUES ('ir-000000000001', 'vi-000000000009', 't-999', 'secret', 'API key?', '{}', 'pending', NULL, '2026-09-01T00:00:01.000Z', NULL)`
    ).run();
    v8.prepare(
      `INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt, params_json, status, answer_pointer, created_at, answered_at)
       VALUES ('ir-000000000002', 'vi-000000000009', 't-999', 'choice', 'Pick one?', '{"options":["a","b"]}', 'answered', '~/.pa/voice-inbox/answers/vi-000000000009/ir-000000000002.txt', '2026-09-01T00:00:02.000Z', '2026-09-01T00:05:02.000Z')`
    ).run();
    v8.prepare(
      `INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt, params_json, status, answer_pointer, created_at, answered_at)
       VALUES ('ir-000000000003', 'vi-000000000009', 't-999', 'confirm', 'Proceed?', '{}', 'expired', NULL, '2026-09-01T00:00:03.000Z', NULL)`
    ).run();
    // KNOWN-BAD CONTROL: the old CHECK must reject 'form' — proves the
    // post-open positive assertion below is not vacuous.
    assert.throws(() =>
      v8.prepare(
        `INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt, params_json, status, created_at)
         VALUES ('ir-000000000004', 'vi-000000000009', 't-999', 'form', 'p', '{}', 'pending', '2026-09-01T00:00:04.000Z')`
      ).run()
    );
    v8.close();
  }

  it('rebuilds input_requests: form admitted, junk still rejected, all rows and columns preserved', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-ledger-v8-'));
    const dbPath = join(dir, 'ledger.sqlite');
    buildV8Fixture(dbPath);
    const db = openLedger(dbPath);
    try {
      assert.equal(db.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      // Positive: the widened CHECK admits a pending form row (then removed).
      db.prepare(
        `INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt, params_json, status, created_at)
         VALUES ('ir-000000000004', 'vi-000000000009', 't-999', 'form', 'p', '{}', 'pending', '2026-09-01T00:00:04.000Z')`
      ).run();
      db.prepare("DELETE FROM input_requests WHERE request_id = 'ir-000000000004'").run();
      // Negative: junk kinds still reject.
      assert.throws(() =>
        db.prepare(
          `INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt, params_json, status, created_at)
           VALUES ('ir-000000000005', 'vi-000000000009', 't-999', 'nope', 'p', '{}', 'pending', '2026-09-01T00:00:05.000Z')`
        ).run()
      );
      // Every seeded row survives with ALL TEN columns intact.
      const rows = db.prepare(
        'SELECT * FROM input_requests ORDER BY request_id'
      ).all() as Array<Record<string, unknown>>;
      assert.deepEqual(rows, [
        {
          request_id: 'ir-000000000001',
          task_id: 'vi-000000000009',
          tenant_id: 't-999',
          kind: 'secret',
          prompt: 'API key?',
          params_json: '{}',
          status: 'pending',
          answer_pointer: null,
          created_at: '2026-09-01T00:00:01.000Z',
          answered_at: null,
        },
        {
          request_id: 'ir-000000000002',
          task_id: 'vi-000000000009',
          tenant_id: 't-999',
          kind: 'choice',
          prompt: 'Pick one?',
          params_json: '{"options":["a","b"]}',
          status: 'answered',
          answer_pointer: '~/.pa/voice-inbox/answers/vi-000000000009/ir-000000000002.txt',
          created_at: '2026-09-01T00:00:02.000Z',
          answered_at: '2026-09-01T00:05:02.000Z',
        },
        {
          request_id: 'ir-000000000003',
          task_id: 'vi-000000000009',
          tenant_id: 't-999',
          kind: 'confirm',
          prompt: 'Proceed?',
          params_json: '{}',
          status: 'expired',
          answer_pointer: null,
          created_at: '2026-09-01T00:00:03.000Z',
          answered_at: null,
        },
      ]);
      // Column names and order match the schema's ten columns.
      const columns = (db.pragma('table_info(input_requests)') as Array<{ name: string }>).map((c) => c.name);
      assert.deepEqual(columns, INPUT_COLUMNS);
      // The index a DROP TABLE removed is recreated by openLedger's second
      // schema exec.
      const indexes = db.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'inputs_task_status'"
      ).all() as Array<{ name: string }>;
      assert.equal(indexes.length, 1);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reopen is idempotent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-ledger-v8b-'));
    const dbPath = join(dir, 'ledger.sqlite');
    buildV8Fixture(dbPath);
    const db = openLedger(dbPath);
    try {
      db.close();
      const reopened = openLedger(dbPath);
      assert.equal(reopened.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const rows = reopened.prepare('SELECT COUNT(*) AS n FROM input_requests').get() as { n: number };
      assert.equal(rows.n, 3);
      const columns = (reopened.pragma('table_info(input_requests)') as Array<{ name: string }>).map((c) => c.name);
      assert.deepEqual(columns, INPUT_COLUMNS);
      reopened.close();
    } finally {
      try { db.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('openLedger — schema v10 suggested_items migration (AI-234)', () => {
  it('adds suggested_items to a hand-built v9 file, bumps user_version, keeps the seeded row readable, idempotent on reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-ledger-v9-'));
    const dbPath = join(dir, 'ledger.sqlite');
    {
      // TODAY's (pre-v10) tasks table: full v9 shape with result_short but
      // NO suggested_items.
      const v9 = new Database(dbPath);
      v9.pragma('busy_timeout = 3000');
      v9.exec(`CREATE TABLE IF NOT EXISTS tenants (
  tenant_id        TEXT PRIMARY KEY,
  telegram_user_id INTEGER NOT NULL UNIQUE,
  telegram_chat_id INTEGER NOT NULL,
  display_name     TEXT,
  created_at       TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  task_id        TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL REFERENCES tenants(tenant_id),
  source         TEXT NOT NULL CHECK (source IN ('voice','text')),
  transcript     TEXT,
  request_text   TEXT NOT NULL,
  state          TEXT NOT NULL CHECK (state IN
                   ('received','transcribing','routed','running','awaiting_input','transcribe_failed','done','failed','cancelled')),
  routed_to      TEXT,
  routing_reason TEXT,
  result_summary TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  conversation_id TEXT NOT NULL DEFAULT '',
  worker_resource TEXT,
  worker_dispatch_id TEXT,
  steer_mode      TEXT,
  feedback_about  TEXT,
  result_short    TEXT
);
CREATE TABLE IF NOT EXISTS events (
  event_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    TEXT NOT NULL,
  task_id      TEXT NOT NULL,
  ref_id       TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN
                 ('task.received','task.routed','task.progress','task.input_needed',
                  'task.input_received','task.result_ready','task.completed',
                  'task.failed','task.cancelled','task.rerouted','task.transcribed')),
  summary      TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  ts           TEXT NOT NULL
);`);
      v9.pragma('user_version = 9');
      v9.prepare(
        `INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)
         VALUES ('t-aaa', 111, -100111, 'Tenant V10', '2026-09-01T00:00:00.000Z')`
      ).run();
      v9.prepare(
        `INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text, state, created_at, updated_at, conversation_id, worker_resource, worker_dispatch_id, steer_mode, feedback_about, result_short)
         VALUES ('vi-000000000010', 't-aaa', 'text', NULL, 'v10 request', 'running', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z', 'vi-000000000010', NULL, NULL, NULL, NULL, NULL)`
      ).run();
      // Known-bad control: the column must not exist on this v9 file.
      const v9Columns = (v9.pragma('table_info(tasks)') as Array<{ name: string }>).map(
        (c) => c.name
      );
      assert.equal(v9Columns.includes('suggested_items'), false);
      v9.close();
    }
    const db = openLedger(dbPath);
    try {
      assert.equal(db.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const columnNames = (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name);
      assert.equal(columnNames.includes('suggested_items'), true);
      assert.equal(columnNames[columnNames.length - 1], 'router_model_source');
      const task = getTask(db, 't-aaa', 'vi-000000000010');
      assert.ok(task);
      assert.equal(task.conversation_id, 'vi-000000000010');
      assert.equal(task.suggested_items, null);
      // Reopen is idempotent: version and column count stay.
      const columnCount = columnNames.length;
      db.close();
      const reopened = openLedger(dbPath);
      assert.equal(reopened.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const reopenedColumns = (
        reopened.pragma('table_info(tasks)') as Array<{ name: string }>
      ).map((c) => c.name);
      assert.equal(reopenedColumns.length, columnCount);
      assert.equal(reopenedColumns[reopenedColumns.length - 1], 'router_model_source');
      reopened.close();
    } finally {
      try { db.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('openLedger — schema v11 tg_message_id migration (AI-218)', () => {
  it('adds tg_message_id to a hand-built v10 file, bumps user_version, keeps the seeded row readable, idempotent on reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-ledger-v10-'));
    const dbPath = join(dir, 'ledger.sqlite');
    {
      // TODAY's (pre-v11) tasks table: full v10 shape with suggested_items but
      // NO tg_message_id.
      const v10 = new Database(dbPath);
      v10.pragma('busy_timeout = 3000');
      v10.exec(`CREATE TABLE IF NOT EXISTS tenants (
  tenant_id        TEXT PRIMARY KEY,
  telegram_user_id INTEGER NOT NULL UNIQUE,
  telegram_chat_id INTEGER NOT NULL,
  display_name     TEXT,
  created_at       TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  task_id        TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL REFERENCES tenants(tenant_id),
  source         TEXT NOT NULL CHECK (source IN ('voice','text')),
  transcript     TEXT,
  request_text   TEXT NOT NULL,
  state          TEXT NOT NULL CHECK (state IN
                   ('received','transcribing','routed','running','awaiting_input','transcribe_failed','done','failed','cancelled')),
  routed_to      TEXT,
  routing_reason TEXT,
  result_summary TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  conversation_id TEXT NOT NULL DEFAULT '',
  worker_resource TEXT,
  worker_dispatch_id TEXT,
  steer_mode      TEXT,
  feedback_about  TEXT,
  result_short    TEXT,
  suggested_items TEXT
);
CREATE TABLE IF NOT EXISTS events (
  event_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    TEXT NOT NULL,
  task_id      TEXT NOT NULL,
  ref_id       TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN
                 ('task.received','task.routed','task.progress','task.input_needed',
                  'task.input_received','task.result_ready','task.completed',
                  'task.failed','task.cancelled','task.rerouted','task.transcribed')),
  summary      TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  ts           TEXT NOT NULL
);`);
      v10.pragma('user_version = 10');
      v10.prepare(
        `INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)
         VALUES ('t-bbb', 222, -100222, 'Tenant V11', '2026-09-14T00:00:00.000Z')`
      ).run();
      v10.prepare(
        `INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text, state, created_at, updated_at, conversation_id, worker_resource, worker_dispatch_id, steer_mode, feedback_about, result_short, suggested_items)
         VALUES ('vi-000000000011', 't-bbb', 'voice', NULL, 'v11 request', 'done', '2026-09-14T00:00:00.000Z', '2026-09-14T00:00:00.000Z', 'vi-000000000011', NULL, NULL, NULL, NULL, NULL, NULL)`
      ).run();
      // Known-bad control: the column must not exist on this v10 file.
      const v10Columns = (v10.pragma('table_info(tasks)') as Array<{ name: string }>).map(
        (c) => c.name
      );
      assert.equal(v10Columns.includes('tg_message_id'), false);
      v10.close();
    }
    const db = openLedger(dbPath);
    try {
      assert.equal(db.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const columnNames = (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name);
      assert.equal(columnNames.includes('tg_message_id'), true);
      assert.equal(columnNames[columnNames.length - 1], 'router_model_source');
      const task = getTask(db, 't-bbb', 'vi-000000000011');
      assert.ok(task);
      assert.equal(task.conversation_id, 'vi-000000000011');
      assert.equal(task.tg_message_id, null);
      // Reopen is idempotent: version and column count stay.
      const columnCount = columnNames.length;
      db.close();
      const reopened = openLedger(dbPath);
      assert.equal(reopened.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const reopenedColumns = (
        reopened.pragma('table_info(tasks)') as Array<{ name: string }>
      ).map((c) => c.name);
      assert.equal(reopenedColumns.length, columnCount);
      assert.equal(reopenedColumns[reopenedColumns.length - 1], 'router_model_source');
      reopened.close();
    } finally {
      try { db.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('openLedger — schema v12 result_structured migration', () => {
  it('adds result_structured to a hand-built v11 file, bumps user_version, keeps the seeded row readable, idempotent on reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-ledger-v11-'));
    const dbPath = join(dir, 'ledger.sqlite');
    {
      // TODAY's (pre-v12) tasks table: full v11 shape with tg_message_id but
      // NO result_structured.
      const v11 = new Database(dbPath);
      v11.pragma('busy_timeout = 3000');
      v11.exec(`CREATE TABLE IF NOT EXISTS tenants (
  tenant_id        TEXT PRIMARY KEY,
  telegram_user_id INTEGER NOT NULL UNIQUE,
  telegram_chat_id INTEGER NOT NULL,
  display_name     TEXT,
  created_at       TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  task_id        TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL REFERENCES tenants(tenant_id),
  source         TEXT NOT NULL CHECK (source IN ('voice','text')),
  transcript     TEXT,
  request_text   TEXT NOT NULL,
  state          TEXT NOT NULL CHECK (state IN
                   ('received','transcribing','routed','running','awaiting_input','transcribe_failed','done','failed','cancelled')),
  routed_to      TEXT,
  routing_reason TEXT,
  result_summary TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  conversation_id TEXT NOT NULL DEFAULT '',
  worker_resource TEXT,
  worker_dispatch_id TEXT,
  steer_mode      TEXT,
  feedback_about  TEXT,
  result_short    TEXT,
  suggested_items TEXT,
  tg_message_id   INTEGER
);
CREATE TABLE IF NOT EXISTS events (
  event_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    TEXT NOT NULL,
  task_id      TEXT NOT NULL,
  ref_id       TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN
                 ('task.received','task.routed','task.progress','task.input_needed',
                  'task.input_received','task.result_ready','task.completed',
                  'task.failed','task.cancelled','task.rerouted','task.transcribed')),
  summary      TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  ts           TEXT NOT NULL
);`);
      v11.pragma('user_version = 11');
      v11.prepare(
        `INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)
         VALUES ('t-ccc', 333, -100333, 'Tenant V12', '2026-09-15T00:00:00.000Z')`
      ).run();
      v11.prepare(
        `INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text, state, created_at, updated_at, conversation_id, worker_resource, worker_dispatch_id, steer_mode, feedback_about, result_short, suggested_items, tg_message_id)
         VALUES ('vi-000000000012', 't-ccc', 'text', NULL, 'v12 request', 'done', '2026-09-15T00:00:00.000Z', '2026-09-15T00:00:00.000Z', 'vi-000000000012', NULL, NULL, NULL, NULL, NULL, NULL, NULL)`
      ).run();
      // Known-bad control: the column must not exist on this v11 file.
      const v11Columns = (v11.pragma('table_info(tasks)') as Array<{ name: string }>).map(
        (c) => c.name
      );
      assert.equal(v11Columns.includes('result_structured'), false);
      v11.close();
    }
    const db = openLedger(dbPath);
    try {
      assert.equal(db.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const columnNames = (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name);
      assert.equal(columnNames.includes('result_structured'), true);
      assert.equal(columnNames[columnNames.length - 1], 'router_model_source');
      const task = getTask(db, 't-ccc', 'vi-000000000012');
      assert.ok(task);
      assert.equal(task.conversation_id, 'vi-000000000012');
      assert.equal(task.result_structured, null);
      // Reopen is idempotent: version and column count stay.
      const columnCount = columnNames.length;
      db.close();
      const reopened = openLedger(dbPath);
      assert.equal(reopened.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const reopenedColumns = (
        reopened.pragma('table_info(tasks)') as Array<{ name: string }>
      ).map((c) => c.name);
      assert.equal(reopenedColumns.length, columnCount);
      assert.equal(reopenedColumns[reopenedColumns.length - 1], 'router_model_source');
      reopened.close();
    } finally {
      try { db.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('transcribing state machine', () => {
  it('moves transcribing → received with task.transcribed and transcribing → transcribe_failed with task.failed', () => {
    const f = makeLedger();
    try {
      const okId = seedTranscribing(f, T_A);
      const { task, event } = transitionTask(f.db, T_A, okId, 'received', {
        eventKind: 'task.transcribed',
      });
      assert.equal(task.state, 'received');
      assert.equal(event.kind, 'task.transcribed');

      const failId = seedTranscribing(f, T_A);
      const failed = transitionTask(f.db, T_A, failId, 'transcribe_failed', {
        eventKind: 'task.failed',
        eventPayload: { reason: 'no engine' },
      });
      assert.equal(failed.task.state, 'transcribe_failed');
      assert.equal(failed.event.kind, 'task.failed');
    } finally {
      f.cleanup();
    }
  });

  it('refuses transcribing → routed/done/failed, leaving the state untouched', () => {
    const f = makeLedger();
    try {
      const taskId = seedTranscribing(f, T_A);
      for (const to of ['routed', 'done', 'failed'] as const) {
        throwsLedger(
          () => transitionTask(f.db, T_A, taskId, to, { eventKind: KIND_FOR_TARGET[to] }),
          'illegal-transition'
        );
      }
      assert.equal(getTask(f.db, T_A, taskId)?.state, 'transcribing');
    } finally {
      f.cleanup();
    }
  });

  it('transcribe_failed leaves only by the operator cancel — every other target throws', () => {
    // v14 (B5): failed / transcribe_failed gained exactly one outgoing edge,
    // ->cancelled (the operator's dismissal through the API) — the ONLY state
    // this exhaustive loop must now accept; TASK_TRANSITIONS.transcribe_failed
    // itself is pinned at ['cancelled'] by the state-machine test above.
    const f = makeLedger();
    try {
      const taskId = seedTranscribing(f, T_A);
      transitionTask(f.db, T_A, taskId, 'transcribe_failed', {
        eventKind: 'task.failed',
        eventPayload: { reason: 'no engine' },
      });
      for (const to of TASK_STATES) {
        if (to === 'cancelled') continue;
        throwsLedger(
          () => transitionTask(f.db, T_A, taskId, to, { eventKind: KIND_FOR_TARGET[to] }),
          'illegal-transition'
        );
      }
      assert.equal(getTask(f.db, T_A, taskId)?.state, 'transcribe_failed');
      transitionTask(f.db, T_A, taskId, 'cancelled', { eventKind: 'task.cancelled' });
      assert.equal(getTask(f.db, T_A, taskId)?.state, 'cancelled');
    } finally {
      f.cleanup();
    }
  });

  it('accepts only task.transcribed on a transition to received', () => {
    const f = makeLedger();
    try {
      const taskId = seedTranscribing(f, T_A);
      for (const kind of TASK_EVENT_KINDS) {
        if (kind === 'task.transcribed') continue;
        throwsLedger(
          () => transitionTask(f.db, T_A, taskId, 'received', { eventKind: kind }),
          'illegal-transition'
        );
      }
      assert.equal(getTask(f.db, T_A, taskId)?.state, 'transcribing');
      transitionTask(f.db, T_A, taskId, 'received', { eventKind: 'task.transcribed' });
      assert.equal(getTask(f.db, T_A, taskId)?.state, 'received');
    } finally {
      f.cleanup();
    }
  });
});

describe('id formats', () => {
  it('mints vi-/ir-/s- ids with 12 hex chars, unique across mints', () => {
    assert.match(mintTaskId(), /^vi-[0-9a-f]{12}$/);
    assert.match(mintRequestId(), /^ir-[0-9a-f]{12}$/);
    assert.match(makeRefId(), /^s-[0-9a-f]{12}$/);
    assert.equal(tenantIdForTelegramUser(12345), 't-12345');
    const seen = new Set<string>();
    for (let i = 0; i < 100; i++) seen.add(mintTaskId());
    assert.equal(seen.size, 100);
  });
});

describe('tenants', () => {
  it('upserts, then reads back by tenant id and telegram user id', () => {
    const f = makeLedger();
    try {
      const row = getTenant(f.db, T_A);
      assert.ok(row);
      assert.equal(row.telegram_user_id, 111);
      assert.match(row.created_at, /Z$/);
      const byUser = getTenantByTelegramUser(f.db, 111);
      assert.equal(byUser?.tenant_id, T_A);
      assert.equal(getTenantByTelegramUser(f.db, 999999), undefined);
    } finally {
      f.cleanup();
    }
  });

  it('re-exchange updates chat id without changing the tenant id', () => {
    const f = makeLedger();
    try {
      upsertTenant(f.db, { telegramUserId: 111, telegramChatId: -100111, displayName: 'Tenant A' });
      upsertTenant(f.db, { telegramUserId: 111, telegramChatId: -100333 });
      const row = getTenant(f.db, T_A);
      assert.equal(row?.telegram_chat_id, -100333);
      // COALESCE keeps the earlier display name when the update omits one.
      assert.equal(row?.display_name, 'Tenant A');
    } finally {
      f.cleanup();
    }
  });
});

describe('task creation', () => {
  it('creates a received text task with a task.received event', () => {
    const f = makeLedger();
    try {
      const task = createTask(f.db, T_A, { source: 'text', requestText: 'book the flight' });
      assert.match(task.task_id, /^vi-[0-9a-f]{12}$/);
      assert.equal(task.state, 'received');
      assert.equal(task.source, 'text');
      assert.equal(task.transcript, null);
      assert.equal(task.tenant_id, T_A);
      assert.match(task.created_at, /Z$/);
      const events = listEvents(f.db, T_A, task.task_id);
      assert.equal(events.length, 1);
      assert.equal(events[0].kind, 'task.received');
      assert.match(events[0].ref_id, /^s-[0-9a-f]{12}$/);
      assert.deepEqual(JSON.parse(events[0].payload_json), { source: 'text', chars: 'book the flight'.length });
    } finally {
      f.cleanup();
    }
  });

  it('creates a voice task carrying its transcript', () => {
    const f = makeLedger();
    try {
      const task = createTask(f.db, T_A, { source: 'voice', transcript: 'summarize', requestText: 'summarize' });
      assert.equal(task.source, 'voice');
      assert.equal(task.transcript, 'summarize');
    } finally {
      f.cleanup();
    }
  });

  it('rejects invalid create input', () => {
    const f = makeLedger();
    try {
      throwsLedger(() => createTask(f.db, T_A, { source: 'fax' as unknown as 'text', requestText: 'x' }), 'invalid-input');
      throwsLedger(() => createTask(f.db, T_A, { source: 'text', requestText: '' }), 'invalid-input');
      throwsLedger(
        () => createTask(f.db, T_A, { source: 'text', requestText: 'x', initialState: 'received' as unknown as 'transcribing' }),
        'invalid-input'
      );
    } finally {
      f.cleanup();
    }
  });

  it('a fresh createTask row has steer_mode and worker_dispatch_id null by default', () => {
    const f = makeLedger();
    try {
      const task = createTask(f.db, T_A, { source: 'text', requestText: 'plain task' });
      assert.equal(task.steer_mode, null);
      assert.equal(task.worker_dispatch_id, null);
    } finally {
      f.cleanup();
    }
  });

  it('createTask with steerMode stores it', () => {
    const f = makeLedger();
    try {
      const task = createTask(f.db, T_A, { source: 'text', requestText: 'a follow-up', steerMode: 'interrupt' });
      assert.equal(task.steer_mode, 'interrupt');
      assert.equal(task.worker_dispatch_id, null); // never written at creation — only task_telemetry.py writes it
    } finally {
      f.cleanup();
    }
  });

  it('rejects an invalid steerMode', () => {
    const f = makeLedger();
    try {
      throwsLedger(
        () => createTask(f.db, T_A, { source: 'text', requestText: 'x', steerMode: 'loud' as unknown as 'interrupt' }),
        'invalid-input'
      );
    } finally {
      f.cleanup();
    }
  });
});

describe('tenant isolation — tenant B never touches tenant A', () => {
  it('hides tasks, events, and requests across tenants', () => {
    const f = makeLedger();
    try {
      const taskId = freshTask(f, T_A);
      transitionTask(f.db, T_A, taskId, 'routed', { eventKind: 'task.routed', routedTo: '-100123_1040' });
      transitionTask(f.db, T_A, taskId, 'running', { eventKind: 'task.progress' });
      const { request } = createInputRequest(f.db, T_A, taskId, {
        kind: 'secret',
        prompt: 'API key?',
        params: {},
      });

      assert.equal(getTask(f.db, T_B, taskId), undefined);
      assert.deepEqual(listTasks(f.db, T_B), []);
      assert.deepEqual(listEvents(f.db, T_B, taskId), []);
      assert.equal(getInputRequest(f.db, T_B, taskId, request.request_id), undefined);
      assert.deepEqual(listInputRequests(f.db, T_B, taskId), []);

      throwsLedger(() => transitionTask(f.db, T_B, taskId, 'done', { eventKind: 'task.completed' }), 'task-not-found');
      throwsLedger(() => appendEvent(f.db, T_B, taskId, 'task.result_ready', { payload: { preview: 'x' } }), 'task-not-found');
      throwsLedger(() => createInputRequest(f.db, T_B, taskId, VALID_REQUEST), 'task-not-found');
      throwsLedger(
        () => answerInputRequest(f.db, T_B, taskId, request.request_id, { answerPointer: '/tmp/a.txt' }),
        'request-not-found'
      );

      // A's data is intact and unchanged after all of B's failed attempts.
      assert.equal(getTask(f.db, T_A, taskId)?.state, 'awaiting_input');
      assert.ok(getInputRequest(f.db, T_A, taskId, request.request_id));
    } finally {
      f.cleanup();
    }
  });
});

describe('task state machine — the full transition matrix', () => {
  it('TASK_TRANSITIONS covers every state; done and cancelled are terminal; a failure can only be cancelled', () => {
    for (const state of TASK_STATES) {
      assert.ok(Array.isArray(TASK_TRANSITIONS[state]), `no transition row for ${state}`);
    }
    for (const terminal of ['done', 'cancelled'] as const) {
      assert.deepEqual([...TASK_TRANSITIONS[terminal]], [], `${terminal} must be terminal`);
    }
    for (const failure of ['transcribe_failed', 'failed'] as const) {
      assert.deepEqual([...TASK_TRANSITIONS[failure]], ['cancelled'], `${failure} leaves only by the operator's cancel`);
    }
    assert.equal(TASK_TRANSITIONS.awaiting_input.includes('done'), false, 'closing an asking task dropped its question');
  });

  it('accepts every legal (from, to) pair and rejects every illegal one with state untouched', () => {
    for (const from of TASK_STATES) {
      for (const to of TASK_STATES) {
        const f = makeLedger();
        try {
          const taskId = driveTo(f, T_A, from);
          const before = getTask(f.db, T_A, taskId)?.state;
          assert.equal(before, from, `drive to ${from} failed`);
          const legal = TASK_TRANSITIONS[from].includes(to);
          if (legal) {
            const { task } = transitionTask(f.db, T_A, taskId, to as TaskState, {
              eventKind: KIND_FOR_TARGET[to],
            });
            assert.equal(task.state, to, `expected ${from} -> ${to} to succeed`);
          } else {
            throwsLedger(
              () => transitionTask(f.db, T_A, taskId, to as TaskState, { eventKind: KIND_FOR_TARGET[to] }),
              'illegal-transition'
            );
            assert.equal(getTask(f.db, T_A, taskId)?.state, from, `illegal ${from} -> ${to} must not write`);
          }
        } finally {
          f.cleanup();
        }
      }
    }
  });

  it('rejects event kinds that may not accompany a target state', () => {
    const f = makeLedger();
    try {
      const taskId = freshTask(f, T_A);
      throwsLedger(
        () => transitionTask(f.db, T_A, taskId, 'routed', { eventKind: 'task.completed' }),
        'illegal-transition'
      );
      // received -> routed with the right kind succeeds.
      transitionTask(f.db, T_A, taskId, 'routed', {
        eventKind: 'task.routed',
        routedTo: '-100123_1040',
        routingReason: 'needs the travel topic',
      });
      const task = getTask(f.db, T_A, taskId);
      assert.equal(task?.state, 'routed');
      assert.equal(task?.routed_to, '-100123_1040');
      assert.equal(task?.routing_reason, 'needs the travel topic');
    } finally {
      f.cleanup();
    }
  });

  // The matrix test above already drives every (from, to) pair straight off
  // TASK_TRANSITIONS/KIND_FOR_TARGET, so received -> running is already
  // exercised there once the table allows it. This is a small, focused
  // confirmation of the specific transcribed-while-worker-already-progressing
  // shortcut (D5): a task.progress event on a `received` task now succeeds.
  it('received -> running succeeds via a task.progress event (transcribed shortcut)', () => {
    const f = makeLedger();
    try {
      const taskId = freshTask(f, T_A);
      const { task } = transitionTask(f.db, T_A, taskId, 'running', { eventKind: 'task.progress' });
      assert.equal(task.state, 'running');
    } finally {
      f.cleanup();
    }
  });
});

describe('the live_run conditional edge — done → cancelled with a proven live run (2026-10-29)', () => {
  it('refuses done → cancelled without the opt-in; the opt-in never widens any other pair', () => {
    const f = makeLedger();
    try {
      const taskId = driveTo(f, T_A, 'done');
      throwsLedger(
        () => transitionTask(f.db, T_A, taskId, 'cancelled', { eventKind: 'task.cancelled' }),
        'illegal-transition'
      );
      assert.equal(getTask(f.db, T_A, taskId)?.state, 'done', 'no live run: the answer is history');
      throwsLedger(
        () => transitionTask(f.db, T_A, taskId, 'done', {
          eventKind: 'task.completed',
          allowDoneWithLiveRun: true,
        }),
        'illegal-transition'
      );
      assert.equal(getTask(f.db, T_A, taskId)?.state, 'done', 'the opt-in is scoped to cancelled');
    } finally {
      f.cleanup();
    }
  });

  it('accepts done → cancelled with allowDoneWithLiveRun, writing the paired event', () => {
    const f = makeLedger();
    try {
      const taskId = driveTo(f, T_A, 'done');
      const { task, event } = transitionTask(f.db, T_A, taskId, 'cancelled', {
        eventKind: 'task.cancelled',
        eventPayload: { by: 'operator', stop_background_run: true },
        allowDoneWithLiveRun: true,
      });
      assert.equal(task.state, 'cancelled');
      assert.equal(event.kind, 'task.cancelled');
      const payload = JSON.parse(event.payload_json) as Record<string, unknown>;
      assert.equal(payload['stop_background_run'], true, 'the allowance is visible in history');
    } finally {
      f.cleanup();
    }
  });

  it('failed → cancelled still lands with and without the opt-in (existing edge unchanged)', () => {
    for (const withFlag of [false, true] as const) {
      const f = makeLedger();
      try {
        const taskId = driveTo(f, T_A, 'failed');
        const { task } = transitionTask(f.db, T_A, taskId, 'cancelled', {
          eventKind: 'task.cancelled',
          ...(withFlag ? { allowDoneWithLiveRun: true } : {}),
        });
        assert.equal(task.state, 'cancelled', `withFlag=${withFlag}`);
      } finally {
        f.cleanup();
      }
    }
  });
});

describe('transitionTask — entering routed clears worker identity (2026-09-12 orphan fix)', () => {
  function claimAsWorker(fixture: LedgerFixture, tenantId: string, taskId: string): void {
    fixture.db
      .prepare('UPDATE tasks SET worker_resource = ?, worker_dispatch_id = ? WHERE task_id = ?')
      .run('topic--1_1-th9', 'dispatch-1234567890ab', taskId);
  }

  it('a running to routed transition clears worker_resource and worker_dispatch_id', () => {
    const f = makeLedger();
    try {
      const taskId = driveTo(f, T_A, 'running');
      claimAsWorker(f, T_A, taskId);
      transitionTask(f.db, T_A, taskId, 'routed', { eventKind: 'task.rerouted' });
      const task = getTask(f.db, T_A, taskId);
      assert.equal(task?.state, 'routed');
      assert.equal(task?.worker_resource, null);
      assert.equal(task?.worker_dispatch_id, null);
    } finally {
      f.cleanup();
    }
  });

  it('every legal transition into routed lands with cleared worker identity', () => {
    for (const from of ['received', 'routed', 'running', 'awaiting_input'] as const) {
      const f = makeLedger();
      try {
        const taskId = driveTo(f, T_A, from);
        claimAsWorker(f, T_A, taskId);
        transitionTask(f.db, T_A, taskId, 'routed', { eventKind: KIND_FOR_TARGET.routed });
        const task = getTask(f.db, T_A, taskId);
        assert.equal(task?.state, 'routed', `from ${from}: expected routed`);
        assert.equal(task?.worker_resource, null, `from ${from}: worker_resource must clear`);
        assert.equal(task?.worker_dispatch_id, null, `from ${from}: worker_dispatch_id must clear`);
      } finally {
        f.cleanup();
      }
    }
  });

  it('non-routed transitions keep worker identity as history', () => {
    const f = makeLedger();
    try {
      // running -> awaiting_input keeps the claim (the worker is mid-ask).
      const askId = driveTo(f, T_A, 'running');
      claimAsWorker(f, T_A, askId);
      transitionTask(f.db, T_A, askId, 'awaiting_input', { eventKind: 'task.input_needed' });
      const asked = getTask(f.db, T_A, askId);
      assert.equal(asked?.worker_resource, 'topic--1_1-th9');
      assert.equal(asked?.worker_dispatch_id, 'dispatch-1234567890ab');

      // running -> done keeps the claim as history (a terminal sibling must
      // never block the fallback's replay of a later routed sibling).
      const doneId = driveTo(f, T_A, 'running');
      claimAsWorker(f, T_A, doneId);
      transitionTask(f.db, T_A, doneId, 'done', { eventKind: 'task.completed' });
      const done = getTask(f.db, T_A, doneId);
      assert.equal(done?.worker_resource, 'topic--1_1-th9');
      assert.equal(done?.worker_dispatch_id, 'dispatch-1234567890ab');
    } finally {
      f.cleanup();
    }
  });
});

describe('input request lifecycle', () => {
  it('creates only on a running task, per the state machine', () => {
    const f = makeLedger();
    try {
      const taskId = freshTask(f, T_A);
      throwsLedger(() => createInputRequest(f.db, T_A, taskId, VALID_REQUEST), 'illegal-transition');
      transitionTask(f.db, T_A, taskId, 'routed', { eventKind: 'task.routed', routedTo: '-100123_1040' });
      throwsLedger(() => createInputRequest(f.db, T_A, taskId, VALID_REQUEST), 'illegal-transition');
      transitionTask(f.db, T_A, taskId, 'running', { eventKind: 'task.progress' });
      const { request, task } = createInputRequest(f.db, T_A, taskId, {
        kind: 'choice',
        prompt: 'Which hotel?',
        params: { options: ['A', 'B'] },
      });
      assert.match(request.request_id, /^ir-[0-9a-f]{12}$/);
      assert.equal(request.status, 'pending');
      assert.equal(request.kind, 'choice');
      assert.deepEqual(JSON.parse(request.params_json), { options: ['A', 'B'] });
      assert.equal(request.answer_pointer, null);
      assert.equal(task.state, 'awaiting_input');
      const needed = listEvents(f.db, T_A, taskId).at(-1);
      assert.equal(needed?.kind, 'task.input_needed');
      assert.deepEqual(JSON.parse(needed?.payload_json ?? '{}'), { request_id: request.request_id, kind: 'choice' });
    } finally {
      f.cleanup();
    }
  });

  it('rejects a hostile request body through the same validator', () => {
    const f = makeLedger();
    try {
      const taskId = freshTask(f, T_A);
      transitionTask(f.db, T_A, taskId, 'routed', { eventKind: 'task.routed', routedTo: '-100123_1040' });
      transitionTask(f.db, T_A, taskId, 'running', { eventKind: 'task.progress' });
      throwsLedger(
        () => createInputRequest(f.db, T_A, taskId, { kind: 'oauth', prompt: 'p', params: { provider: 'google', auth_url: 'https://evil.example' } }),
        'invalid-input'
      );
      throwsLedger(
        () => createInputRequest(f.db, T_A, taskId, { kind: 'nope', prompt: 'p', params: {} }),
        'invalid-input'
      );
    } finally {
      f.cleanup();
    }
  });

  it('answers once, stores only a pointer, and returns the task to running', () => {
    const f = makeLedger();
    try {
      const taskId = freshTask(f, T_A);
      transitionTask(f.db, T_A, taskId, 'routed', { eventKind: 'task.routed', routedTo: '-100123_1040' });
      transitionTask(f.db, T_A, taskId, 'running', { eventKind: 'task.progress' });
      const { request } = createInputRequest(f.db, T_A, taskId, VALID_REQUEST);

      const secretValue = 'sk-live-top-secret-value';
      const answersDir = join(f.dir, 'answers');
      mkdirSync(answersDir, { recursive: true });
      writeFileSync(join(answersDir, `${request.request_id}.txt`), secretValue, 'utf8');
      const pointer = join(answersDir, `${request.request_id}.txt`);

      const { request: answered, task } = answerInputRequest(f.db, T_A, taskId, request.request_id, {
        answerPointer: pointer,
      });
      assert.equal(answered.status, 'answered');
      assert.equal(answered.answer_pointer, pointer);
      assert.match(answered.answered_at ?? '', /Z$/);
      assert.equal(task.state, 'running');
      const received = listEvents(f.db, T_A, taskId).at(-1);
      assert.equal(received?.kind, 'task.input_received');
      assert.deepEqual(JSON.parse(received?.payload_json ?? '{}'), { request_id: request.request_id, kind: 'secret' });

      // The ledger never holds the value — only the pointer.
      assert.ok(!JSON.stringify(answered).includes(secretValue));
      const rowJson = JSON.stringify(
        f.db.prepare('SELECT * FROM input_requests').all()
      );
      assert.ok(!rowJson.includes(secretValue));

      throwsLedger(
        () => answerInputRequest(f.db, T_A, taskId, request.request_id, { answerPointer: pointer }),
        'request-already-answered'
      );
    } finally {
      f.cleanup();
    }
  });

  it('refuses an answer while the task is not awaiting_input', () => {
    const f = makeLedger();
    try {
      const taskId = freshTask(f, T_A);
      transitionTask(f.db, T_A, taskId, 'routed', { eventKind: 'task.routed', routedTo: '-100123_1040' });
      transitionTask(f.db, T_A, taskId, 'running', { eventKind: 'task.progress' });
      const { request } = createInputRequest(f.db, T_A, taskId, VALID_REQUEST);
      // Operator cancels while the request is pending; a late answer must
      // bounce. The cancel transition itself closes the request out (see the
      // "closes a pending request..." test below), so this now fails the
      // earlier already-answered check rather than the state-transition one.
      transitionTask(f.db, T_A, taskId, 'cancelled', { eventKind: 'task.cancelled' });
      throwsLedger(
        () => answerInputRequest(f.db, T_A, taskId, request.request_id, { answerPointer: '/tmp/x.txt' }),
        'request-already-answered'
      );
    } finally {
      f.cleanup();
    }
  });

  it('closes a pending request instead of leaving it stale when the task is cancelled out from under it', () => {
    const f = makeLedger();
    try {
      const taskId = freshTask(f, T_A);
      transitionTask(f.db, T_A, taskId, 'routed', { eventKind: 'task.routed', routedTo: '-100123_1040' });
      transitionTask(f.db, T_A, taskId, 'running', { eventKind: 'task.progress' });
      const { request } = createInputRequest(f.db, T_A, taskId, VALID_REQUEST);
      transitionTask(f.db, T_A, taskId, 'cancelled', { eventKind: 'task.cancelled' });
      const after = getInputRequest(f.db, T_A, taskId, request.request_id);
      // Before this fix the row stayed 'pending' forever — nothing else ever
      // closes it out — which is what made the conversation list keep
      // reporting "needs you" for a task the operator had already cancelled.
      assert.equal(after?.status, 'cancelled');
      assert.notEqual(after?.answered_at, null);
      assert.equal(listInputRequests(f.db, T_A, taskId, { status: 'pending' }).length, 0);
    } finally {
      f.cleanup();
    }
  });

  it('expires a pending request when the task is rerouted out from under it', () => {
    const f = makeLedger();
    try {
      const taskId = freshTask(f, T_A);
      transitionTask(f.db, T_A, taskId, 'routed', { eventKind: 'task.routed', routedTo: '-100123_1040' });
      transitionTask(f.db, T_A, taskId, 'running', { eventKind: 'task.progress' });
      const { request } = createInputRequest(f.db, T_A, taskId, VALID_REQUEST);
      transitionTask(f.db, T_A, taskId, 'routed', {
        eventKind: 'task.rerouted',
        routedTo: '-100999_2',
        eventPayload: { from: '-100123_1040', to: '-100999_2', reason: 'operator reroute' },
      });
      const after = getInputRequest(f.db, T_A, taskId, request.request_id);
      assert.equal(after?.status, 'expired');
      assert.equal(listInputRequests(f.db, T_A, taskId, { status: 'pending' }).length, 0);
    } finally {
      f.cleanup();
    }
  });

  it('filters by status and hides cross-tenant rows', () => {
    const f = makeLedger();
    try {
      // One request per task: a task holds awaiting_input while its request is
      // pending, so a second createInputRequest on the same task is (correctly)
      // an illegal transition.
      const task1 = freshTask(f, T_A);
      transitionTask(f.db, T_A, task1, 'routed', { eventKind: 'task.routed', routedTo: '-100123_1040' });
      transitionTask(f.db, T_A, task1, 'running', { eventKind: 'task.progress' });
      const a = createInputRequest(f.db, T_A, task1, VALID_REQUEST);
      answerInputRequest(f.db, T_A, task1, a.request.request_id, { answerPointer: '/tmp/a.txt' });

      const task2 = freshTask(f, T_A);
      transitionTask(f.db, T_A, task2, 'routed', { eventKind: 'task.routed', routedTo: '-100123_1040' });
      transitionTask(f.db, T_A, task2, 'running', { eventKind: 'task.progress' });
      createInputRequest(f.db, T_A, task2, { kind: 'confirm', prompt: 'Proceed?', params: {} });

      assert.equal(listInputRequests(f.db, T_A, task1, { status: 'answered' }).length, 1);
      assert.equal(listInputRequests(f.db, T_A, task1, { status: 'pending' }).length, 0);
      assert.equal(listInputRequests(f.db, T_A, task2, { status: 'pending' }).length, 1);
      assert.deepEqual(listInputRequests(f.db, T_B, task1), []);
    } finally {
      f.cleanup();
    }
  });
});

describe('events', () => {
  it('appendEvent writes without a state change and validates the kind', () => {
    const f = makeLedger();
    try {
      const taskId = freshTask(f, T_A);
      transitionTask(f.db, T_A, taskId, 'routed', { eventKind: 'task.routed', routedTo: '-100123_1040' });
      transitionTask(f.db, T_A, taskId, 'running', { eventKind: 'task.progress' });
      const event = appendEvent(f.db, T_A, taskId, 'task.result_ready', { payload: { preview: 'half done' } });
      assert.match(event.ref_id, /^s-[0-9a-f]{12}$/);
      assert.equal(getTask(f.db, T_A, taskId)?.state, 'running');
      throwsLedger(() => appendEvent(f.db, T_A, taskId, 'task.unknown' as unknown as TaskEventKind, {}), 'invalid-input');
    } finally {
      f.cleanup();
    }
  });

  it('listEvents(afterEventId) returns only strictly newer rows, ascending', () => {
    const f = makeLedger();
    try {
      const taskId = freshTask(f, T_A);
      const all = listEvents(f.db, T_A, taskId);
      assert.equal(all.length, 1);
      appendEvent(f.db, T_A, taskId, 'task.result_ready', {});
      appendEvent(f.db, T_A, taskId, 'task.result_ready', {});
      assert.equal(listEvents(f.db, T_A, taskId).length, 3);
      const afterFirst = listEvents(f.db, T_A, taskId, { afterEventId: all[0].event_id });
      assert.equal(afterFirst.length, 2);
      assert.ok(afterFirst[0].event_id > all[0].event_id);
      assert.deepEqual(listEvents(f.db, T_B, taskId), []);
    } finally {
      f.cleanup();
    }
  });
});

describe('listTasks', () => {
  it('orders newest-first, filters by state, and honors limit', () => {
    const f = makeLedger();
    try {
      const first = freshTask(f, T_A, 'one');
      freshTask(f, T_A, 'two');
      const third = freshTask(f, T_A, 'three');
      transitionTask(f.db, T_A, third, 'cancelled', { eventKind: 'task.cancelled' });

      const all = listTasks(f.db, T_A);
      assert.equal(all.length, 3);
      for (let i = 1; i < all.length; i++) {
        assert.ok(all[i - 1].created_at >= all[i].created_at, 'must be created_at DESC');
      }
      assert.deepEqual(listTasks(f.db, T_A, { status: 'cancelled' }).map((t) => t.task_id), [third]);
      assert.equal(listTasks(f.db, T_A, { limit: 2 }).length, 2);
      assert.ok(all.some((t) => t.task_id === first));
      assert.deepEqual(listTasks(f.db, T_B), []);
    } finally {
      f.cleanup();
    }
  });
});

describe('happy path end-to-end (received → done)', () => {
  it('walks the whole §3 state machine and records result_summary', () => {
    const f = makeLedger();
    try {
      const taskId = freshTask(f, T_A);
      transitionTask(f.db, T_A, taskId, 'routed', {
        eventKind: 'task.routed',
        routedTo: '-100123_1040',
        routingReason: 'travel topic',
      });
      transitionTask(f.db, T_A, taskId, 'running', { eventKind: 'task.progress', eventSummary: 'starting' });
      const { request } = createInputRequest(f.db, T_A, taskId, {
        kind: 'confirm',
        prompt: 'Book economy?',
        params: {},
      });
      answerInputRequest(f.db, T_A, taskId, request.request_id, { answerPointer: '/tmp/c.txt' });
      const kinds = listEvents(f.db, T_A, taskId).map((e) => e.kind);
      assert.deepEqual(kinds, [
        'task.received',
        'task.routed',
        'task.progress',
        'task.input_needed',
        'task.input_received',
      ]);
      const { task } = transitionTask(f.db, T_A, taskId, 'done', {
        eventKind: 'task.completed',
        resultSummary: 'Booked economy, confirmation ABC123',
      });
      assert.equal(task.state, 'done');
      assert.equal(task.result_summary, 'Booked economy, confirmation ABC123');
      assert.equal(task.routed_to, '-100123_1040');
    } finally {
      f.cleanup();
    }
  });
});

describe('conversation shares (AI-227, schema v6)', () => {
  it('mints an active share for an existing conversation', () => {
    const f = makeLedger();
    try {
      const taskId = freshTask(f, T_A);
      const share = mintConversationShare(f.db, T_A, taskId);
      assert.equal(share.tenant_id, T_A);
      assert.equal(share.conversation_id, taskId);
      assert.equal(share.revoked_at, null);
      assert.ok(share.token.length > 0);
      assert.deepEqual(getActiveConversationShare(f.db, T_A, taskId), share);
    } finally {
      f.cleanup();
    }
  });

  it('throws task-not-found when the conversation does not exist for the tenant', () => {
    const f = makeLedger();
    try {
      throwsLedger(() => mintConversationShare(f.db, T_A, 'vi-doesnotexist'), 'task-not-found');
      // Cross-tenant: a real conversation under T_B is still not-found for T_A.
      const otherTask = freshTask(f, T_B);
      throwsLedger(() => mintConversationShare(f.db, T_A, otherTask), 'task-not-found');
    } finally {
      f.cleanup();
    }
  });

  it('idempotent minting: a second mint while one is active returns the identical token', () => {
    const f = makeLedger();
    try {
      const taskId = freshTask(f, T_A);
      const first = mintConversationShare(f.db, T_A, taskId);
      const second = mintConversationShare(f.db, T_A, taskId);
      assert.deepEqual(second, first);
    } finally {
      f.cleanup();
    }
  });

  it('revocation sets revoked_at and renders the token unresolvable', () => {
    const f = makeLedger();
    try {
      const taskId = freshTask(f, T_A);
      const share = mintConversationShare(f.db, T_A, taskId);
      assert.ok(resolveConversationShareToken(f.db, share.token));
      const revoked = revokeConversationShare(f.db, T_A, taskId);
      assert.equal(revoked, true);
      assert.equal(resolveConversationShareToken(f.db, share.token), null);
      assert.equal(getActiveConversationShare(f.db, T_A, taskId), null);
    } finally {
      f.cleanup();
    }
  });

  it('revocation with nothing active returns false without error', () => {
    const f = makeLedger();
    try {
      const taskId = freshTask(f, T_A);
      assert.equal(revokeConversationShare(f.db, T_A, taskId), false);
      mintConversationShare(f.db, T_A, taskId);
      revokeConversationShare(f.db, T_A, taskId);
      // Already revoked — a second revoke call is a no-op, not an error.
      assert.equal(revokeConversationShare(f.db, T_A, taskId), false);
    } finally {
      f.cleanup();
    }
  });

  it('minting after revocation mints a new, distinct token', () => {
    const f = makeLedger();
    try {
      const taskId = freshTask(f, T_A);
      const first = mintConversationShare(f.db, T_A, taskId);
      revokeConversationShare(f.db, T_A, taskId);
      const second = mintConversationShare(f.db, T_A, taskId);
      assert.notEqual(second.token, first.token);
      assert.equal(second.revoked_at, null);
      assert.equal(resolveConversationShareToken(f.db, first.token), null);
      assert.deepEqual(resolveConversationShareToken(f.db, second.token), {
        tenant_id: T_A,
        conversation_id: taskId,
      });
    } finally {
      f.cleanup();
    }
  });

  it('resolves a valid token, and returns null for an unknown or revoked token', () => {
    const f = makeLedger();
    try {
      const taskId = freshTask(f, T_A);
      const share = mintConversationShare(f.db, T_A, taskId);
      assert.deepEqual(resolveConversationShareToken(f.db, share.token), {
        tenant_id: T_A,
        conversation_id: taskId,
      });
      assert.equal(resolveConversationShareToken(f.db, 'not-a-real-token'), null);
      revokeConversationShare(f.db, T_A, taskId);
      assert.equal(resolveConversationShareToken(f.db, share.token), null);
    } finally {
      f.cleanup();
    }
  });
});

describe('openLedger — schema v13 surface migration', () => {
  it('adds surface to a hand-built v12 file, bumps user_version, keeps the seeded row readable, idempotent on reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-ledger-v12-'));
    const dbPath = join(dir, 'ledger.sqlite');
    {
      // TODAY's (pre-v13) tasks table: full v12 shape with result_structured
      // but NO surface.
      const v12 = new Database(dbPath);
      v12.pragma('busy_timeout = 3000');
      v12.exec(`CREATE TABLE IF NOT EXISTS tenants (
  tenant_id        TEXT PRIMARY KEY,
  telegram_user_id INTEGER NOT NULL UNIQUE,
  telegram_chat_id INTEGER NOT NULL,
  display_name     TEXT,
  created_at       TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  task_id        TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL REFERENCES tenants(tenant_id),
  source         TEXT NOT NULL CHECK (source IN ('voice','text')),
  transcript     TEXT,
  request_text   TEXT NOT NULL,
  state          TEXT NOT NULL CHECK (state IN
                   ('received','transcribing','routed','running','awaiting_input','transcribe_failed','done','failed','cancelled')),
  routed_to      TEXT,
  routing_reason TEXT,
  result_summary TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  conversation_id TEXT NOT NULL DEFAULT '',
  worker_resource TEXT,
  worker_dispatch_id TEXT,
  steer_mode      TEXT,
  feedback_about  TEXT,
  result_short    TEXT,
  suggested_items TEXT,
  tg_message_id   INTEGER,
  result_structured TEXT
);
CREATE TABLE IF NOT EXISTS events (
  event_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    TEXT NOT NULL,
  task_id      TEXT NOT NULL,
  ref_id       TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN
                 ('task.received','task.routed','task.progress','task.input_needed',
                  'task.input_received','task.result_ready','task.completed',
                  'task.failed','task.cancelled','task.rerouted','task.transcribed')),
  summary      TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  ts           TEXT NOT NULL
);`);
      v12.pragma('user_version = 12');
      v12.prepare(
        `INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)
         VALUES ('t-ddd', 444, -100444, 'Tenant V13', '2026-09-16T00:00:00.000Z')`
      ).run();
      v12.prepare(
        `INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text, state, created_at, updated_at, conversation_id, worker_resource, worker_dispatch_id, steer_mode, feedback_about, result_short, suggested_items, tg_message_id, result_structured)
         VALUES ('vi-000000000013', 't-ddd', 'text', NULL, 'v13 request', 'done', '2026-09-16T00:00:00.000Z', '2026-09-16T00:00:00.000Z', 'vi-000000000013', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`
      ).run();
      // Known-bad control: the column must not exist on this v12 file.
      const v12Columns = (v12.pragma('table_info(tasks)') as Array<{ name: string }>).map(
        (c) => c.name
      );
      assert.equal(v12Columns.includes('surface'), false);
      v12.close();
    }
    const db = openLedger(dbPath);
    try {
      assert.equal(db.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const columnNames = (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name);
      assert.equal(columnNames.includes('surface'), true);
      assert.equal(columnNames[columnNames.length - 1], 'router_model_source');
      const task = getTask(db, 't-ddd', 'vi-000000000013');
      assert.ok(task);
      assert.equal(task.conversation_id, 'vi-000000000013');
      assert.equal(task.request_text, 'v13 request');
      // THE regression this test exists for: a pre-v13 row reads NULL, which
      // the PWA renders exactly as it did before P6 (no layout class at all).
      assert.equal(task.surface, null);
      assert.equal(task.result_structured, null);
      // Reopen is idempotent: version and column count stay.
      const columnCount = columnNames.length;
      db.close();
      const reopened = openLedger(dbPath);
      assert.equal(reopened.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const reopenedColumns = (
        reopened.pragma('table_info(tasks)') as Array<{ name: string }>
      ).map((c) => c.name);
      assert.equal(reopenedColumns.length, columnCount);
      assert.equal(reopenedColumns[reopenedColumns.length - 1], 'router_model_source');
      reopened.close();
    } finally {
      try { db.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('createTask stores an explicit surface and rejects anything else', () => {
    const f = makeLedger();
    try {
      const phone = createTask(f.db, T_A, { source: 'voice', requestText: 'from the phone', surface: 'phone' });
      assert.equal(phone.surface, 'phone');
      const desktop = createTask(f.db, T_A, { source: 'text', requestText: 'from the desk', surface: 'desktop' });
      assert.equal(desktop.surface, 'desktop');
      // Omitted is NULL — never a silent 'phone' default (P6 C3).
      const none = createTask(f.db, T_A, { source: 'text', requestText: 'no hint' });
      assert.equal(none.surface, null);
      throwsLedger(
        () => createTask(f.db, T_A, { source: 'text', requestText: 'bad hint', surface: 'tablet' as 'phone' }),
        'invalid-input'
      );
    } finally {
      f.cleanup();
    }
  });
});

describe('openLedger — schema v14 thread-lifecycle migration', () => {
  /** A v13 file: today's pre-v14 tasks table (surface, no retried_by) and a
   *  v5 conversation_meta (no viewed_at). */
  function buildV13(dbPath: string): InstanceType<typeof Database> {
    const v13 = new Database(dbPath);
    v13.pragma('busy_timeout = 3000');
    v13.exec(`CREATE TABLE IF NOT EXISTS tenants (
  tenant_id        TEXT PRIMARY KEY,
  telegram_user_id INTEGER NOT NULL UNIQUE,
  telegram_chat_id INTEGER NOT NULL,
  display_name     TEXT,
  created_at       TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  task_id        TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL REFERENCES tenants(tenant_id),
  source         TEXT NOT NULL CHECK (source IN ('voice','text')),
  transcript     TEXT,
  request_text   TEXT NOT NULL,
  state          TEXT NOT NULL CHECK (state IN
                   ('received','transcribing','routed','running','awaiting_input','transcribe_failed','done','failed','cancelled')),
  routed_to      TEXT,
  routing_reason TEXT,
  result_summary TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  conversation_id TEXT NOT NULL DEFAULT '',
  worker_resource TEXT,
  worker_dispatch_id TEXT,
  steer_mode      TEXT,
  feedback_about  TEXT,
  result_short    TEXT,
  suggested_items TEXT,
  tg_message_id   INTEGER,
  result_structured TEXT,
  surface        TEXT
);
CREATE TABLE IF NOT EXISTS events (
  event_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    TEXT NOT NULL,
  task_id      TEXT NOT NULL,
  ref_id       TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN
                 ('task.received','task.routed','task.progress','task.input_needed',
                  'task.input_received','task.result_ready','task.completed',
                  'task.failed','task.cancelled','task.rerouted','task.transcribed')),
  summary      TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  ts           TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS conversation_meta (
  conversation_id TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL,
  title           TEXT,
  recap           TEXT,
  next_action     TEXT,
  updated_at      TEXT NOT NULL
);`);
    v13.pragma('user_version = 13');
    v13.prepare(
      `INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)
       VALUES ('t-eee', 555, -100555, 'Tenant V14', '2026-09-01T00:00:00.000Z')`
    ).run();
    return v13;
  }

  it('adds retried_by and viewed_at to a hand-built v13 file, bumps user_version to the current version, idempotent on reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-ledger-v13-'));
    const dbPath = join(dir, 'ledger.sqlite');
    const stamp = new Date().toISOString();
    {
      const v13 = buildV13(dbPath);
      v13.prepare(
        `INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text, state, created_at, updated_at, conversation_id)
         VALUES ('vi-000000000014', 't-eee', 'text', NULL, 'v14 request', 'received', ?, ?, 'vi-000000000014')`
      ).run(stamp, stamp);
      // Known-bad controls: neither column exists on this v13 file.
      const taskColumns = (v13.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name);
      const metaColumns = (v13.pragma('table_info(conversation_meta)') as Array<{ name: string }>).map((c) => c.name);
      assert.equal(taskColumns.includes('retried_by'), false);
      assert.equal(metaColumns.includes('viewed_at'), false);
      v13.close();
    }
    const db = openLedger(dbPath);
    try {
      assert.equal(db.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const taskColumns = (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name);
      const metaColumns = (db.pragma('table_info(conversation_meta)') as Array<{ name: string }>).map((c) => c.name);
      assert.equal(taskColumns[taskColumns.length - 1], 'router_model_source');
      assert.equal(metaColumns[metaColumns.length - 1], 'recap_refresh_at');
      assert.equal(getTask(db, 't-eee', 'vi-000000000014')?.retried_by, null);
      db.close();
      const reopened = openLedger(dbPath);
      assert.equal(reopened.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      assert.equal((reopened.pragma('table_info(tasks)') as unknown[]).length, taskColumns.length);
      assert.equal((reopened.pragma('table_info(conversation_meta)') as unknown[]).length, metaColumns.length);
      reopened.close();
    } finally {
      try { db.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the v14 migration stamps viewed_at on threads with a done task last updated over 24 hours ago, once', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-ledger-v13-stamp-'));
    const dbPath = join(dir, 'ledger.sqlite');
    const nowMs = Date.now();
    const iso = (hoursAgo: number): string => new Date(nowMs - hoursAgo * 3_600_000).toISOString();
    {
      const v13 = buildV13(dbPath);
      const insertTask = v13.prepare(
        `INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text, state, created_at, updated_at, conversation_id)
         VALUES (?, 't-eee', 'text', NULL, 'request', ?, ?, ?, ?)`
      );
      const insertEvent = v13.prepare(
        `INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)
         VALUES ('t-eee', ?, 's-000000000000', ?, NULL, '{}', ?)`
      );
      // Old answered thread: completed 72 h ago, a later metadata bump at 71 h.
      insertTask.run('vi-00000000a001', 'done', iso(73), iso(71), 'vi-00000000a001');
      insertEvent.run('vi-00000000a001', 'task.completed', iso(72));
      // Recent answered thread: stays unviewed (Ready).
      insertTask.run('vi-00000000b001', 'done', iso(3), iso(2), 'vi-00000000b001');
      insertEvent.run('vi-00000000b001', 'task.completed', iso(2));
      // Old failure-only thread: nothing to view.
      insertTask.run('vi-00000000c001', 'failed', iso(80), iso(80), 'vi-00000000c001');
      v13.close();
    }
    const db = openLedger(dbPath);
    try {
      assert.equal(getConversationMeta(db, 't-eee', 'vi-00000000a001')?.viewed_at, iso(72));
      assert.equal(getConversationMeta(db, 't-eee', 'vi-00000000b001')?.viewed_at ?? null, null);
      assert.equal(getConversationMeta(db, 't-eee', 'vi-00000000c001')?.viewed_at ?? null, null);
      // Once: an old answered thread written after the v14 bump is not stamped on reopen.
      db.prepare(
        `INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text, state, created_at, updated_at, conversation_id)
         VALUES ('vi-00000000d001', 't-eee', 'text', NULL, 'request', 'done', ?, ?, 'vi-00000000d001')`
      ).run(iso(90), iso(90));
      db.close();
      const reopened = openLedger(dbPath);
      assert.equal(getConversationMeta(reopened, 't-eee', 'vi-00000000d001')?.viewed_at ?? null, null);
      reopened.close();
    } finally {
      try { db.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('task state machine — v14 edges', () => {
  it('awaiting_input -> done is refused and the pending ask stays pending', () => {
    const f = makeLedger();
    try {
      const taskId = driveTo(f, T_A, 'running');
      const { request } = createInputRequest(f.db, T_A, taskId, VALID_REQUEST);
      throwsLedger(() => transitionTask(f.db, T_A, taskId, 'done', { eventKind: 'task.completed' }), 'illegal-transition');
      assert.equal(getTask(f.db, T_A, taskId)?.state, 'awaiting_input');
      assert.equal(getInputRequest(f.db, T_A, taskId, request.request_id)?.status, 'pending');
      assert.equal(listEvents(f.db, T_A, taskId).some((e) => e.kind === 'task.completed'), false);
    } finally {
      f.cleanup();
    }
  });
});

describe('createTask — the v14 retry link', () => {
  const taskCount = (f: LedgerFixture): number =>
    (f.db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n;

  it('createTask with retryOf stamps retried_by in the same transaction and records retry_of', () => {
    const f = makeLedger();
    try {
      const failedId = driveTo(f, T_A, 'failed');
      const retry = createTask(f.db, T_A, { source: 'text', requestText: 'try again', conversationId: failedId, retryOf: failedId });
      assert.equal(getTask(f.db, T_A, failedId)?.retried_by, retry.task_id);
      assert.equal(getTask(f.db, T_A, failedId)?.state, 'failed');
      assert.equal(retry.retried_by, null);
      const received = listEvents(f.db, T_A, retry.task_id)[0];
      assert.equal(received.kind, 'task.received');
      assert.deepEqual(JSON.parse(received.payload_json), { source: 'text', chars: 'try again'.length, retry_of: failedId });
      const plain = createTask(f.db, T_A, { source: 'text', requestText: 'no retry' });
      assert.deepEqual(JSON.parse(listEvents(f.db, T_A, plain.task_id)[0].payload_json), { source: 'text', chars: 'no retry'.length });
    } finally {
      f.cleanup();
    }
  });

  it('createTask with retryOf refuses a task that is not an unresolved failure and writes nothing', () => {
    const f = makeLedger();
    try {
      const doneId = driveTo(f, T_A, 'done');
      const before = taskCount(f);
      throwsLedger(() => createTask(f.db, T_A, { source: 'text', requestText: 'retry a done task', retryOf: doneId }), 'illegal-transition');
      assert.equal(taskCount(f), before, 'a refused retry leaves no task row behind');
      const failedId = driveTo(f, T_A, 'failed');
      createTask(f.db, T_A, { source: 'text', requestText: 'first retry', retryOf: failedId });
      const afterFirst = taskCount(f);
      throwsLedger(() => createTask(f.db, T_A, { source: 'text', requestText: 'second retry', retryOf: failedId }), 'illegal-transition');
      assert.equal(taskCount(f), afterFirst);
      const otherTenantFailure = driveTo(f, T_A, 'failed');
      throwsLedger(() => createTask(f.db, T_B, { source: 'text', requestText: 'cross tenant', retryOf: otherTenantFailure }), 'illegal-transition');
      throwsLedger(() => createTask(f.db, T_A, { source: 'text', requestText: 'bad id', retryOf: 'nope' }), 'invalid-input');
    } finally {
      f.cleanup();
    }
  });
});

describe('setConversationViewed — the v14 server view time', () => {
  function answer(f: LedgerFixture, conversationId?: string): string {
    const taskId = createTask(f.db, T_A, { source: 'text', requestText: 'question', ...(conversationId ? { conversationId } : {}) }).task_id;
    for (const step of ['routed', 'running', 'done'] as const) {
      transitionTask(f.db, T_A, taskId, step, { eventKind: KIND_FOR_TARGET[step] });
    }
    return taskId;
  }
  function backdateCompletion(f: LedgerFixture, taskId: string, hoursAgo: number): string {
    const ts = new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
    f.db.prepare("UPDATE events SET ts = ? WHERE task_id = ? AND kind = 'task.completed'").run(ts, taskId);
    return ts;
  }

  it('setConversationViewed writes once per answer, never restarts on re-open, and reopens for a new answer', () => {
    const f = makeLedger();
    try {
      const root = answer(f);
      backdateCompletion(f, root, 2);
      const viewedAt = new Date(Date.now() - 3_600_000);
      assert.deepEqual(setConversationViewed(f.db, T_A, root, { now: viewedAt }), { changed: true, viewed_at: viewedAt.toISOString() });
      assert.deepEqual(setConversationViewed(f.db, T_A, root, { now: new Date() }), { changed: false, viewed_at: viewedAt.toISOString() });
      answer(f, root); // a second answer lands now, after the view
      const later = new Date(Date.now() + 1000);
      assert.deepEqual(setConversationViewed(f.db, T_A, root, { now: later }), { changed: true, viewed_at: later.toISOString() });
      const open = createTask(f.db, T_A, { source: 'text', requestText: 'still open' }).task_id;
      assert.deepEqual(setConversationViewed(f.db, T_A, open, { now: new Date() }), { changed: false, viewed_at: null });
      throwsLedger(() => setConversationViewed(f.db, T_B, root, { now: new Date() }), 'task-not-found');
    } finally {
      f.cleanup();
    }
  });

  it('setConversationViewed honours an explicit at only when no view time exists', () => {
    const f = makeLedger();
    try {
      const root = answer(f);
      const markAt = new Date(Date.now() + 1000).toISOString();
      assert.deepEqual(
        setConversationViewed(f.db, T_A, root, { at: markAt, now: new Date(Date.now() + 5000) }),
        { changed: true, viewed_at: markAt }
      );
      const root2 = answer(f);
      const staleAt = '2020-01-01T00:00:00.000Z';
      assert.deepEqual(setConversationViewed(f.db, T_A, root2, { at: staleAt, now: new Date() }), { changed: true, viewed_at: staleAt });
      const nowLater = new Date(Date.now() + 2000);
      assert.deepEqual(
        setConversationViewed(f.db, T_A, root2, { at: '2021-01-01T00:00:00.000Z', now: nowLater }),
        { changed: true, viewed_at: nowLater.toISOString() },
        'a view time exists, so at is ignored and now is written'
      );
    } finally {
      f.cleanup();
    }
  });
});

describe('createTask supersede — one live question per conversation (2026-09-22, WP-3)', () => {
  /**
   * INVARIANT: at most one live question per conversation — only the NEWEST
   * task may hold a pending ask. A task created WITH an existing
   * conversationId (a join) cancels every OTHER task in that conversation
   * still at awaiting_input (event task.cancelled, payload
   * {superseded_by: <new task_id>}); transitionTask's awaiting→cancelled path
   * flips the sibling's pending input_requests to 'cancelled' for free.
   */
  function driveToAwaiting(f: LedgerFixture, tenantId: string, taskId: string, prompt = 'the question?'): string {
    transitionTask(f.db, tenantId, taskId, 'routed', { eventKind: 'task.routed' });
    transitionTask(f.db, tenantId, taskId, 'running', { eventKind: 'task.progress' });
    const created = createInputRequest(f.db, tenantId, taskId, { kind: 'text', prompt, params: {} });
    return created.request.request_id;
  }

  it('LK-S1: joining a conversation cancels its awaiting_input sibling and that sibling\'s pending ask', () => {
    const f = makeLedger();
    try {
      const parent = createTask(f.db, T_A, { source: 'text', requestText: 'first request' });
      const requestId = driveToAwaiting(f, T_A, parent.task_id);
      const joined = createTask(f.db, T_A, {
        source: 'text', requestText: 'follow-up', conversationId: parent.conversation_id,
      });
      assert.equal(getTask(f.db, T_A, parent.task_id)?.state, 'cancelled');
      assert.equal(getInputRequest(f.db, T_A, parent.task_id, requestId)?.status, 'cancelled');
      const cancelledEvents = listEvents(f.db, T_A, parent.task_id).filter((e) => e.kind === 'task.cancelled');
      assert.equal(cancelledEvents.length, 1);
      assert.deepEqual(JSON.parse(cancelledEvents[0].payload_json), { superseded_by: joined.task_id });
      assert.equal(joined.state, 'received');
      assert.equal(joined.conversation_id, parent.conversation_id);
    } finally {
      f.cleanup();
    }
  });

  it('LK-S2 control: a running sibling is not superseded by the join', () => {
    const f = makeLedger();
    try {
      const parent = createTask(f.db, T_A, { source: 'text', requestText: 'first request' });
      transitionTask(f.db, T_A, parent.task_id, 'routed', { eventKind: 'task.routed' });
      transitionTask(f.db, T_A, parent.task_id, 'running', { eventKind: 'task.progress' });
      createTask(f.db, T_A, { source: 'text', requestText: 'follow-up', conversationId: parent.conversation_id });
      assert.equal(getTask(f.db, T_A, parent.task_id)?.state, 'running');
      assert.equal(
        listEvents(f.db, T_A, parent.task_id).filter((e) => e.kind === 'task.cancelled').length, 0);
    } finally {
      f.cleanup();
    }
  });

  it('LK-S3 control: a self-rooted create (no conversationId) supersedes nothing', () => {
    const f = makeLedger();
    try {
      const other = createTask(f.db, T_A, { source: 'text', requestText: 'unrelated' });
      driveToAwaiting(f, T_A, other.task_id);
      const solo = createTask(f.db, T_A, { source: 'text', requestText: 'self rooted' });
      assert.equal(solo.conversation_id, solo.task_id);
      assert.equal(getTask(f.db, T_A, other.task_id)?.state, 'awaiting_input');
      assert.equal(
        listEvents(f.db, T_A, other.task_id).filter((e) => e.kind === 'task.cancelled').length, 0);
    } finally {
      f.cleanup();
    }
  });

  it('LK-S4 control: awaiting siblings in OTHER conversations and failed siblings are untouched', () => {
    const f = makeLedger();
    try {
      const root = createTask(f.db, T_A, { source: 'text', requestText: 'root request' });
      const other = createTask(f.db, T_A, { source: 'text', requestText: 'separate conversation' });
      driveToAwaiting(f, T_A, other.task_id); // different conversation_id (self-rooted)
      const failedSib = createTask(f.db, T_A, {
        source: 'text', requestText: 'same conv, will fail', conversationId: root.task_id,
      });
      transitionTask(f.db, T_A, failedSib.task_id, 'failed', {
        eventKind: 'task.failed', eventPayload: { reason: 'seed' },
      });
      const joined = createTask(f.db, T_A, {
        source: 'text', requestText: 'joiner', conversationId: root.task_id,
      });
      assert.equal(getTask(f.db, T_A, other.task_id)?.state, 'awaiting_input');
      assert.equal(getTask(f.db, T_A, failedSib.task_id)?.state, 'failed');
      assert.equal(
        listEvents(f.db, T_A, failedSib.task_id).filter((e) => e.kind === 'task.cancelled').length, 0);
      assert.equal(joined.state, 'received');
    } finally {
      f.cleanup();
    }
  });

  it('LK-S5: a join cancels TWO awaiting siblings and leaves an already-cancelled one untouched', () => {
    const f = makeLedger();
    try {
      const root = createTask(f.db, T_A, { source: 'text', requestText: 'root request' });
      const s1 = createTask(f.db, T_A, { source: 'text', requestText: 'sibling one' });
      const s2 = createTask(f.db, T_A, { source: 'text', requestText: 'sibling two' });
      const s3 = createTask(f.db, T_A, { source: 'text', requestText: 'sibling three' });
      // Fixture surgery: place all three in the root conversation and park
      // s1/s2 at awaiting_input — two awaiting siblings cannot be seeded
      // through createTask itself (the second join would supersede the first).
      f.db.prepare('UPDATE tasks SET conversation_id = ? WHERE task_id IN (?, ?, ?)')
        .run(root.task_id, s1.task_id, s2.task_id, s3.task_id);
      driveToAwaiting(f, T_A, s1.task_id, 'q1?');
      driveToAwaiting(f, T_A, s2.task_id, 'q2?');
      transitionTask(f.db, T_A, s3.task_id, 'cancelled', { eventKind: 'task.cancelled' });
      const s3EventsBefore = listEvents(f.db, T_A, s3.task_id);
      const joined = createTask(f.db, T_A, {
        source: 'text', requestText: 'joiner', conversationId: root.task_id,
      });
      assert.equal(getTask(f.db, T_A, s1.task_id)?.state, 'cancelled');
      assert.equal(getTask(f.db, T_A, s2.task_id)?.state, 'cancelled');
      assert.equal(getTask(f.db, T_A, s3.task_id)?.state, 'cancelled');
      const s1Cancelled = listEvents(f.db, T_A, s1.task_id).filter((e) => e.kind === 'task.cancelled');
      assert.equal(s1Cancelled.length, 1);
      assert.deepEqual(JSON.parse(s1Cancelled[0].payload_json), { superseded_by: joined.task_id });
      assert.deepEqual(listEvents(f.db, T_A, s3.task_id), s3EventsBefore,
        'already-terminal sibling gains no new event');
    } finally {
      f.cleanup();
    }
  });
});

describe('openLedger — schema v19 device metadata migration', () => {
  it('adds the four device columns to a hand-built v18 file, bumps user_version, keeps the seeded row readable, idempotent on reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-ledger-v18-'));
    const dbPath = join(dir, 'ledger.sqlite');
    {
      // TODAY's (pre-v19) tasks table: the full v18 shape ending in skill,
      // with NO device columns.
      const v18 = new Database(dbPath);
      v18.pragma('busy_timeout = 3000');
      v18.exec(`CREATE TABLE IF NOT EXISTS tenants (
  tenant_id        TEXT PRIMARY KEY,
  telegram_user_id INTEGER NOT NULL UNIQUE,
  telegram_chat_id INTEGER NOT NULL,
  display_name     TEXT,
  created_at       TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  task_id        TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL REFERENCES tenants(tenant_id),
  source         TEXT NOT NULL CHECK (source IN ('voice','text','skill')),
  transcript     TEXT,
  request_text   TEXT NOT NULL,
  state          TEXT NOT NULL CHECK (state IN
                   ('received','transcribing','routed','running','awaiting_input','transcribe_failed','done','failed','cancelled')),
  routed_to      TEXT,
  routing_reason TEXT,
  result_summary TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  conversation_id TEXT NOT NULL DEFAULT '',
  worker_resource TEXT,
  worker_dispatch_id TEXT,
  steer_mode      TEXT,
  feedback_about  TEXT,
  result_short    TEXT,
  suggested_items TEXT,
  tg_message_id   INTEGER,
  result_structured TEXT,
  surface        TEXT,
  retried_by     TEXT,
  worker_cli      TEXT,
  worker_model    TEXT,
  worker_effort   TEXT,
  router_decision TEXT,
  router_placement TEXT,
  router_target   TEXT,
  router_steer    TEXT,
  router_steer_by TEXT,
  router_effort_proj TEXT,
  router_failovers INTEGER,
  skill          TEXT
);
CREATE TABLE IF NOT EXISTS events (
  event_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    TEXT NOT NULL,
  task_id      TEXT NOT NULL,
  ref_id       TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN
                 ('task.received','task.routed','task.progress','task.input_needed',
                  'task.input_received','task.result_ready','task.completed',
                  'task.failed','task.cancelled','task.rerouted','task.transcribed')),
  summary      TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  ts           TEXT NOT NULL
);`);
      v18.pragma('user_version = 18');
      v18.prepare(
        `INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)
         VALUES ('t-v19', 1919, -1001919, 'Tenant V19', '2026-09-30T00:00:00.000Z')`
      ).run();
      v18.prepare(
        `INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text, state, created_at, updated_at, conversation_id, worker_resource, worker_dispatch_id, steer_mode, feedback_about, result_short, suggested_items, tg_message_id, result_structured, surface, retried_by, worker_cli, worker_model, worker_effort, router_decision, router_placement, router_target, router_steer, router_steer_by, router_effort_proj, router_failovers, skill)
         VALUES ('vi-000000000019', 't-v19', 'text', NULL, 'v19 request', 'done', '2026-09-30T00:00:00.000Z', '2026-09-30T00:00:00.000Z', 'vi-000000000019', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`
      ).run();
      // Known-bad control: none of the device columns exists on this v18 file.
      const v18Columns = (v18.pragma('table_info(tasks)') as Array<{ name: string }>).map(
        (c) => c.name
      );
      for (const col of ['device_os', 'device_install', 'device_timezone', 'device_locale']) {
        assert.equal(v18Columns.includes(col), false, `${col} must not exist on the hand-built v18 file`);
      }
      v18.close();
    }
    const db = openLedger(dbPath);
    try {
      assert.equal(db.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const columnNames = (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name);
      // ORDER MATTERS: the migrated tail matches a fresh ledger's tail exactly.
      assert.deepEqual(
        columnNames.slice(-11),
        ['device_os', 'device_install', 'device_timezone', 'device_locale', 'router_confidence', 'router_decline', 'router_resume', 'router_operator_select', 'manual_select', 'last_heartbeat_at', 'router_model_source']
      );
      const task = getTask(db, 't-v19', 'vi-000000000019');
      assert.ok(task);
      assert.equal(task.conversation_id, 'vi-000000000019');
      assert.equal(task.request_text, 'v19 request');
      // THE regression this test exists for: a pre-v19 row reads NULL on all
      // four device fields.
      assert.equal(task.device_os, null);
      assert.equal(task.device_install, null);
      assert.equal(task.device_timezone, null);
      assert.equal(task.device_locale, null);
      // Reopen is idempotent: version and column tail stay.
      const columnCount = columnNames.length;
      db.close();
      const reopened = openLedger(dbPath);
      assert.equal(reopened.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const reopenedColumns = (
        reopened.pragma('table_info(tasks)') as Array<{ name: string }>
      ).map((c) => c.name);
      assert.equal(reopenedColumns.length, columnCount);
      assert.deepEqual(
        reopenedColumns.slice(-11),
        ['device_os', 'device_install', 'device_timezone', 'device_locale', 'router_confidence', 'router_decline', 'router_resume', 'router_operator_select', 'manual_select', 'last_heartbeat_at', 'router_model_source']
      );
      reopened.close();
    } finally {
      try { db.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('createTask stores the device metadata and rejects malformed values', () => {
    const f = makeLedger();
    try {
      const full = createTask(f.db, T_A, {
        source: 'voice',
        requestText: 'from the phone',
        deviceOs: 'Android',
        deviceInstall: 'app',
        deviceTimezone: 'Asia/Kolkata',
        deviceLocale: 'en-IN',
      });
      assert.equal(full.device_os, 'Android');
      assert.equal(full.device_install, 'app');
      assert.equal(full.device_timezone, 'Asia/Kolkata');
      assert.equal(full.device_locale, 'en-IN');
      const stored = getTask(f.db, T_A, full.task_id);
      assert.ok(stored);
      assert.equal(stored.device_os, 'Android');
      assert.equal(stored.device_install, 'app');
      assert.equal(stored.device_timezone, 'Asia/Kolkata');
      assert.equal(stored.device_locale, 'en-IN');
      // Omitted is NULL on all four — never a silent default.
      const none = createTask(f.db, T_A, { source: 'text', requestText: 'no metadata' });
      assert.equal(none.device_os, null);
      assert.equal(none.device_install, null);
      assert.equal(none.device_timezone, null);
      assert.equal(none.device_locale, null);
      throwsLedger(
        () => createTask(f.db, T_A, {
          source: 'text', requestText: 'bad install', deviceInstall: 'sideload' as 'app',
        }),
        'invalid-input'
      );
      throwsLedger(
        () => createTask(f.db, T_A, { source: 'text', requestText: 'bad os', deviceOs: '<script>' }),
        'invalid-input'
      );
      throwsLedger(
        () => createTask(f.db, T_A, { source: 'text', requestText: 'bad tz', deviceTimezone: 'Asia/Kolkata!' }),
        'invalid-input'
      );
      throwsLedger(
        () => createTask(f.db, T_A, { source: 'text', requestText: 'bad locale', deviceLocale: 'en IN' }),
        'invalid-input'
      );
    } finally {
      f.cleanup();
    }
  });
});

describe('schema v20 — router_confidence', () => {
  it('L1: a fresh ledger carries router_confidence in the tasks tail (v21 appends router_decline, v22 router_resume, v24 manual_select after it)', () => {
    const f = makeLedger();
    try {
      const columns = (f.db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name);
      assert.equal(columns[columns.length - 1], 'router_model_source');
      assert.equal(columns.includes('router_confidence'), true);
      // The declared schema agrees with the migrated table: a fresh file is
      // born from LEDGER_SCHEMA_SQL, so a drift between the two is a real bug.
      const tasksBody = LEDGER_SCHEMA_SQL.slice(
        LEDGER_SCHEMA_SQL.indexOf('CREATE TABLE IF NOT EXISTS tasks'),
        LEDGER_SCHEMA_SQL.indexOf('CREATE INDEX IF NOT EXISTS tasks_tenant_created')
      );
      const declared = Array.from(tasksBody.matchAll(/^ {2}(\w+)\s+(?:TEXT|INTEGER)\b/gm)).map((m) => m[1]);
      assert.equal(declared[declared.length - 1], 'router_model_source');
      assert.deepEqual(declared, columns);
    } finally {
      f.cleanup();
    }
  });

  it('L2: a hand-built v19 file gains the column on open, old rows read NULL, reopen is idempotent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-ledger-v19-'));
    const dbPath = join(dir, 'ledger.sqlite');
    {
      // The v19-era schema: the full current tasks table MINUS the v20
      // router_confidence column, at user_version 19.
      const v19 = new Database(dbPath);
      v19.pragma('busy_timeout = 3000');
      v19.exec(`CREATE TABLE IF NOT EXISTS tenants (
  tenant_id        TEXT PRIMARY KEY,
  telegram_user_id INTEGER NOT NULL UNIQUE,
  telegram_chat_id INTEGER NOT NULL,
  display_name     TEXT,
  created_at       TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  task_id        TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL REFERENCES tenants(tenant_id),
  source         TEXT NOT NULL CHECK (source IN ('voice','text','skill')),
  transcript     TEXT,
  request_text   TEXT NOT NULL,
  state          TEXT NOT NULL CHECK (state IN
                   ('received','transcribing','routed','running','awaiting_input','transcribe_failed','done','failed','cancelled')),
  routed_to      TEXT,
  routing_reason TEXT,
  result_summary TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  conversation_id TEXT NOT NULL DEFAULT '',
  worker_resource TEXT,
  worker_dispatch_id TEXT,
  steer_mode      TEXT,
  feedback_about  TEXT,
  result_short    TEXT,
  suggested_items TEXT,
  tg_message_id   INTEGER,
  result_structured TEXT,
  surface        TEXT,
  retried_by     TEXT,
  worker_cli      TEXT,
  worker_model    TEXT,
  worker_effort   TEXT,
  router_decision TEXT,
  router_placement TEXT,
  router_target   TEXT,
  router_steer    TEXT,
  router_steer_by TEXT,
  router_effort_proj TEXT,
  router_failovers INTEGER,
  skill          TEXT,
  device_os      TEXT,
  device_install TEXT,
  device_timezone TEXT,
  device_locale  TEXT
);
CREATE TABLE IF NOT EXISTS events (
  event_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    TEXT NOT NULL,
  task_id      TEXT NOT NULL,
  ref_id       TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN
                 ('task.received','task.routed','task.progress','task.input_needed',
                  'task.input_received','task.result_ready','task.completed',
                  'task.failed','task.cancelled','task.rerouted','task.transcribed')),
  summary      TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  ts           TEXT NOT NULL
);`);
      v19.pragma('user_version = 19');
      v19.prepare(
        `INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)
         VALUES ('t-v20', 2020, -1002020, 'Tenant V20', '2026-10-01T00:00:00.000Z')`
      ).run();
      v19.prepare(
        `INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text, state, created_at, updated_at, conversation_id)
         VALUES ('vi-000000000020', 't-v20', 'text', NULL, 'v20 request', 'done', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z', 'vi-000000000020')`
      ).run();
      // KNOWN-BAD CONTROL: the column must NOT exist on the hand-built v19 file,
      // so the post-open positive assertion is not vacuous.
      const v19Columns = (v19.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name);
      assert.equal(v19Columns.includes('router_confidence'), false);
      v19.close();
    }
    const db = openLedger(dbPath);
    let columnCount = 0;
    try {
      assert.equal(db.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const columnNames = (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name);
      // ORDER MATTERS: the migrated tail matches a fresh ledger's tail exactly.
      assert.equal(columnNames[columnNames.length - 1], 'router_model_source');
      assert.deepEqual(
        columnNames.slice(-8),
        ['device_locale', 'router_confidence', 'router_decline', 'router_resume', 'router_operator_select', 'manual_select', 'last_heartbeat_at', 'router_model_source']
      );
      // A pre-v20 row reads NULL on the new column.
      const task = getTask(db, 't-v20', 'vi-000000000020');
      assert.ok(task);
      assert.equal(task.request_text, 'v20 request');
      const raw = db
        .prepare('SELECT router_confidence FROM tasks WHERE task_id = ?')
        .get('vi-000000000020') as { router_confidence: string | null } | undefined;
      assert.equal(raw?.router_confidence, null);
      columnCount = columnNames.length;
    } finally {
      db.close();
    }
    // Reopen is idempotent: the probe must not re-ALTER an existing column.
    const reopened = openLedger(dbPath);
    try {
      assert.equal(reopened.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const reopenedColumns = (
        reopened.pragma('table_info(tasks)') as Array<{ name: string }>
      ).map((c) => c.name);
      assert.equal(reopenedColumns.length, columnCount);
      assert.equal(reopenedColumns[reopenedColumns.length - 1], 'router_model_source');
    } finally {
      reopened.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('L3: createTask rows read router_confidence as null', () => {
    const f = makeLedger();
    try {
      // createTask never writes the column: the value rides the worker's
      // PA_ROUTING_CONFIDENCE env through task_telemetry.py, so a fresh card
      // reads NULL - fail-open, never a guessed default.
      const task = createTask(f.db, T_A, { source: 'text', requestText: 'uninstrumented turn' });
      assert.equal(task.router_confidence, null);
      const stored = f.db
        .prepare('SELECT router_confidence FROM tasks WHERE task_id = ?')
        .get(task.task_id) as { router_confidence: string | null } | undefined;
      assert.equal(stored?.router_confidence, null);
    } finally {
      f.cleanup();
    }
  });
});

describe('schema v21 — router_decline', () => {
  it('V21-1: a v20 file (the column dropped) gains router_decline on open, reads NULL on old rows, reopen is idempotent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-ledger-v21-'));
    const dbPath = join(dir, 'ledger.sqlite');
    {
      // Rewind a fresh ledger to the v20 shape: the full current schema MINUS
      // the v21 router_decline column, at user_version 20.
      const v20 = new Database(dbPath);
      v20.pragma('busy_timeout = 3000');
      v20.exec(LEDGER_SCHEMA_SQL);
      // A real v20 file carries NONE of the later columns — drop all four, so
      // the migration re-adds them in schema order (decline, then resume,
      // then the v24 pair: router_operator_select, manual_select).
      v20.exec('ALTER TABLE tasks DROP COLUMN router_decline');
      v20.exec('ALTER TABLE tasks DROP COLUMN router_resume');
      v20.exec('ALTER TABLE tasks DROP COLUMN router_operator_select');
      v20.exec('ALTER TABLE tasks DROP COLUMN manual_select');
      v20.exec('ALTER TABLE tasks DROP COLUMN last_heartbeat_at');
      // v31 rewind (prompt-model-steering, 2026-12-06): the v31 column goes too, so
      // the migration re-adds BOTH in schema order (heartbeat, then model_source).
      v20.exec('ALTER TABLE tasks DROP COLUMN router_model_source');
      v20.pragma('user_version = 20');
      const cols = (v20.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name);
      // KNOWN-BAD CONTROL: the columns must NOT exist on the rewound file, so
      // the post-open positive assertion is not vacuous.
      assert.equal(cols.includes('router_decline'), false);
      assert.equal(cols.includes('router_resume'), false);
      assert.equal(cols.includes('router_operator_select'), false);
      assert.equal(cols.includes('manual_select'), false);
      v20.prepare(
        `INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)
         VALUES ('t-v21', 2121, -1002121, 'Tenant V21', '2026-10-01T00:00:00.000Z')`
      ).run();
      v20.prepare(
        `INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text, state, created_at, updated_at, conversation_id)
         VALUES ('vi-000000000021', 't-v21', 'text', NULL, 'v21 request', 'done', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z', 'vi-000000000021')`
      ).run();
      v20.close();
    }
    const db = openLedger(dbPath);
    let columnCount = 0;
    try {
      assert.equal(db.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const columnNames = (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name);
      // ORDER MATTERS: the migrated tail matches a fresh ledger's tail exactly
      // (v22 appends router_resume after the v21 pair; v24 appends
      // manual_select after that).
      assert.deepEqual(
        columnNames.slice(-7),
        ['router_confidence', 'router_decline', 'router_resume', 'router_operator_select', 'manual_select', 'last_heartbeat_at', 'router_model_source']
      );
      // A pre-v21 row reads NULL on the new column — no backfill.
      const raw = db
        .prepare('SELECT router_decline FROM tasks WHERE task_id = ?')
        .get('vi-000000000021') as { router_decline: string | null } | undefined;
      assert.equal(raw?.router_decline, null);
      columnCount = columnNames.length;
    } finally {
      db.close();
    }
    // Reopen is idempotent: the probe must not re-ALTER an existing column.
    const reopened = openLedger(dbPath);
    try {
      assert.equal(reopened.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const reopenedColumns = (
        reopened.pragma('table_info(tasks)') as Array<{ name: string }>
      ).map((c) => c.name);
      assert.equal(reopenedColumns.length, columnCount);
      assert.equal(reopenedColumns[reopenedColumns.length - 1], 'router_model_source');
    } finally {
      reopened.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('V21-2: createTask rows read router_decline as null (the value rides route_task.py, never the API)', () => {
    const f = makeLedger();
    try {
      const task = createTask(f.db, T_A, { source: 'text', requestText: 'judged turn' });
      assert.equal(task.router_decline, null);
    } finally {
      f.cleanup();
    }
  });
});

describe('schema v22 — router_resume', () => {
  it('V22-1: a v21 file (the column dropped) gains router_resume on open, reads NULL on old rows, reopen is idempotent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-ledger-v22-'));
    const dbPath = join(dir, 'ledger.sqlite');
    {
      // Rewind a fresh ledger to the v21 shape: the full current schema MINUS
      // the v22 router_resume column, at user_version 21.
      const v21 = new Database(dbPath);
      v21.pragma('busy_timeout = 3000');
      v21.exec(LEDGER_SCHEMA_SQL);
      // A real v21 file carries NONE of the later columns — drop all three,
      // so the migration re-adds them in schema order (resume, then the v24
      // pair: router_operator_select, manual_select).
      v21.exec('ALTER TABLE tasks DROP COLUMN router_resume');
      v21.exec('ALTER TABLE tasks DROP COLUMN router_operator_select');
      v21.exec('ALTER TABLE tasks DROP COLUMN manual_select');
      v21.exec('ALTER TABLE tasks DROP COLUMN last_heartbeat_at');
      // v31 rewind (prompt-model-steering, 2026-12-06): the v31 column goes too, so
      // the migration re-adds BOTH in schema order (heartbeat, then model_source).
      v21.exec('ALTER TABLE tasks DROP COLUMN router_model_source');
      v21.pragma('user_version = 21');
      const cols = (v21.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name);
      // KNOWN-BAD CONTROL: the columns must NOT exist on the rewound file, so
      // the post-open positive assertion is not vacuous.
      assert.equal(cols.includes('router_resume'), false);
      assert.equal(cols.includes('router_operator_select'), false);
      assert.equal(cols.includes('manual_select'), false);
      v21.prepare(
        `INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)
         VALUES ('t-v22', 2222, -1002222, 'Tenant V22', '2026-10-01T00:00:00.000Z')`
      ).run();
      v21.prepare(
        `INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text, state, created_at, updated_at, conversation_id)
         VALUES ('vi-000000000022', 't-v22', 'text', NULL, 'v22 request', 'done', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z', 'vi-000000000022')`
      ).run();
      v21.close();
    }
    const db = openLedger(dbPath);
    let columnCount = 0;
    try {
      assert.equal(db.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const columnNames = (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name);
      // ORDER MATTERS: the migrated tail matches a fresh ledger's tail exactly.
      assert.deepEqual(
        columnNames.slice(-7),
        ['router_confidence', 'router_decline', 'router_resume', 'router_operator_select', 'manual_select', 'last_heartbeat_at', 'router_model_source']
      );
      // A pre-v22 row reads NULL on the new column — no backfill.
      const raw = db
        .prepare('SELECT router_resume FROM tasks WHERE task_id = ?')
        .get('vi-000000000022') as { router_resume: string | null } | undefined;
      assert.equal(raw?.router_resume, null);
      columnCount = columnNames.length;
    } finally {
      db.close();
    }
    // Reopen is idempotent: the probe must not re-ALTER an existing column.
    const reopened = openLedger(dbPath);
    try {
      assert.equal(reopened.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const reopenedColumns = (
        reopened.pragma('table_info(tasks)') as Array<{ name: string }>
      ).map((c) => c.name);
      assert.equal(reopenedColumns.length, columnCount);
      assert.equal(reopenedColumns[reopenedColumns.length - 1], 'router_model_source');
    } finally {
      reopened.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('V22-2: the fresh-ledger declared schema and the migrated table agree on the router_resume tail', () => {
    const f = makeLedger();
    try {
      const columns = (f.db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name);
      assert.equal(columns[columns.length - 1], 'router_model_source');
      // The declared schema agrees with the migrated table: a fresh file is
      // born from LEDGER_SCHEMA_SQL, so a drift between the two is a real bug.
      const tasksBody = LEDGER_SCHEMA_SQL.slice(
        LEDGER_SCHEMA_SQL.indexOf('CREATE TABLE IF NOT EXISTS tasks'),
        LEDGER_SCHEMA_SQL.indexOf('CREATE INDEX IF NOT EXISTS tasks_tenant_created')
      );
      const declared = Array.from(tasksBody.matchAll(/^ {2}(\w+)\s+(?:TEXT|INTEGER)\b/gm)).map((m) => m[1]);
      assert.equal(declared[declared.length - 1], 'router_model_source');
      assert.deepEqual(declared, columns);
    } finally {
      f.cleanup();
    }
  });

  it('V22-3: createTask rows read router_resume as null (the value rides PA_ROUTING_RESUME, never the API)', () => {
    const f = makeLedger();
    try {
      const task = createTask(f.db, T_A, { source: 'text', requestText: 'uninstrumented continuation' });
      assert.equal(task.router_resume, null);
    } finally {
      f.cleanup();
    }
  });

  it('V22-4: createTask accepts steer_mode \'auto\' (the client did not pick; the brain settles)', () => {
    const f = makeLedger();
    try {
      const task = createTask(f.db, T_A, {
        source: 'text',
        requestText: 'a follow-up without an explicit pick',
        steerMode: 'auto',
      });
      const stored = f.db
        .prepare('SELECT steer_mode FROM tasks WHERE task_id = ?')
        .get(task.task_id) as { steer_mode: string | null } | undefined;
      assert.equal(stored?.steer_mode, 'auto');
      assert.throws(
        () => createTask(f.db, T_A, { source: 'text', requestText: 'x', steerMode: 'bogus' as 'auto' }),
        /steerMode must be/,
      );
    } finally {
      f.cleanup();
    }
  });

  it('V22-5: never demote — a file already at user_version 23 stays there through openLedger (now 24 — bumped with the manual-select wave)', () => {
    // Bumped 20 -> 21 with the router-decline bump, 21 -> 22 with the
    // router-resume bump (routing-brain-owns-dispatch, 2026-10-19). Whoever
    // bumps the schema next bumps this.
    const f = makeLedger();
    try {
      f.db.pragma(`user_version = ${LEDGER_SCHEMA_VERSION + 1}`);
      f.db.close();
      const reopened = openLedger(join(f.dir, 'ledger.sqlite'));
      assert.equal(reopened.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION + 1);
      reopened.close();
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  });
});

describe('schema v24 — manual_select', () => {
  const PICK_JSON = '{"cli":"zclaude","model":"glm-5.3-flash","effort":"high"}';

  it('V24-1: a v23 file (the columns dropped) gains BOTH manual_select columns on open, reads NULL on old rows, reopen is idempotent, tail order asserted', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-ledger-v24-'));
    const dbPath = join(dir, 'ledger.sqlite');
    {
      // Rewind a fresh ledger to the v23 shape: the full current schema MINUS
      // the three v24 columns, at user_version 23.
      const v23 = new Database(dbPath);
      v23.pragma('busy_timeout = 3000');
      v23.exec(LEDGER_SCHEMA_SQL);
      v23.exec('ALTER TABLE tasks DROP COLUMN router_operator_select');
      v23.exec('ALTER TABLE tasks DROP COLUMN manual_select');
      v23.exec('ALTER TABLE tasks DROP COLUMN last_heartbeat_at');
      // v31 rewind (prompt-model-steering, 2026-12-06): the v31 column goes too, so
      // the migration re-adds BOTH in schema order (heartbeat, then model_source).
      v23.exec('ALTER TABLE tasks DROP COLUMN router_model_source');
      v23.exec('ALTER TABLE conversation_meta DROP COLUMN manual_select');
      v23.exec('ALTER TABLE conversation_meta DROP COLUMN pinned_at');
      v23.exec('ALTER TABLE conversation_meta DROP COLUMN forked_from');
      v23.exec('ALTER TABLE conversation_meta DROP COLUMN recap_refresh_at');
      v23.pragma('user_version = 23');
      const taskCols = (v23.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name);
      const metaCols = (v23.pragma('table_info(conversation_meta)') as Array<{ name: string }>).map(
        (c) => c.name
      );
      // KNOWN-BAD CONTROL: the columns must NOT exist on the rewound file, so
      // the post-open positive assertions are not vacuous.
      assert.equal(taskCols.includes('router_operator_select'), false);
      assert.equal(taskCols.includes('manual_select'), false);
      assert.equal(metaCols.includes('manual_select'), false);
      assert.equal(metaCols.includes('pinned_at'), false);
      assert.equal(metaCols.includes('forked_from'), false);
      assert.equal(metaCols.includes('recap_refresh_at'), false);
      v23.prepare(
        `INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)
         VALUES ('t-v24', 2424, -1002424, 'Tenant V24', '2026-11-01T00:00:00.000Z')`
      ).run();
      v23.prepare(
        `INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text, state, created_at, updated_at, conversation_id)
         VALUES ('vi-000000000024', 't-v24', 'text', NULL, 'v24 request', 'done', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', 'vi-000000000024')`
      ).run();
      v23.close();
    }
    const db = openLedger(dbPath);
    let taskColumnCount = 0;
    let metaColumnCount = 0;
    try {
      assert.equal(db.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const taskColumns = (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name);
      const metaColumns = (db.pragma('table_info(conversation_meta)') as Array<{ name: string }>).map(
        (c) => c.name
      );
      // ORDER MATTERS on BOTH tables: the migrated tails match a fresh
      // ledger's tails exactly (the router_* provenance column first,
      // manual_select LAST on each).
      assert.deepEqual(
        taskColumns.slice(-5),
        ['router_resume', 'router_operator_select', 'manual_select', 'last_heartbeat_at', 'router_model_source']
      );
      assert.deepEqual(
        metaColumns.slice(-5),
        ['recap_updated_at', 'manual_select', 'pinned_at', 'forked_from', 'recap_refresh_at']
      );
      // Pre-v24 rows read NULL — no backfill.
      const raw = db
        .prepare('SELECT manual_select FROM tasks WHERE task_id = ?')
        .get('vi-000000000024') as { manual_select: string | null } | undefined;
      assert.equal(raw?.manual_select, null);
      taskColumnCount = taskColumns.length;
      metaColumnCount = metaColumns.length;
    } finally {
      db.close();
    }
    // Reopen is idempotent: the probe must not re-ALTER an existing column.
    const reopened = openLedger(dbPath);
    try {
      assert.equal(reopened.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const reopenedTasks = (reopened.pragma('table_info(tasks)') as Array<{ name: string }>).map(
        (c) => c.name
      );
      const reopenedMeta = (
        reopened.pragma('table_info(conversation_meta)') as Array<{ name: string }>
      ).map((c) => c.name);
      assert.equal(reopenedTasks.length, taskColumnCount);
      assert.equal(reopenedMeta.length, metaColumnCount);
      assert.equal(reopenedTasks[reopenedTasks.length - 1], 'router_model_source');
      assert.equal(reopenedMeta[reopenedMeta.length - 1], 'recap_refresh_at');
    } finally {
      reopened.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('V24-2: the fresh-ledger declared schema and the migrated tables agree on BOTH tails (tasks and conversation_meta)', () => {
    const f = makeLedger();
    try {
      const taskColumns = (f.db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name);
      const metaColumns = (
        f.db.pragma('table_info(conversation_meta)') as Array<{ name: string }>
      ).map((c) => c.name);
      assert.equal(taskColumns[taskColumns.length - 1], 'router_model_source');
      assert.equal(metaColumns[metaColumns.length - 1], 'recap_refresh_at');
      // The declared schema agrees with both migrated tables: a fresh file is
      // born from LEDGER_SCHEMA_SQL, so a drift between the two is a real bug.
      const tasksBody = LEDGER_SCHEMA_SQL.slice(
        LEDGER_SCHEMA_SQL.indexOf('CREATE TABLE IF NOT EXISTS tasks'),
        LEDGER_SCHEMA_SQL.indexOf('CREATE INDEX IF NOT EXISTS tasks_tenant_created')
      );
      const declaredTasks = Array.from(tasksBody.matchAll(/^ {2}(\w+)\s+(?:TEXT|INTEGER)\b/gm)).map((m) => m[1]);
      assert.equal(declaredTasks[declaredTasks.length - 1], 'router_model_source');
      assert.deepEqual(declaredTasks, taskColumns);
      const metaBody = LEDGER_SCHEMA_SQL.slice(
        LEDGER_SCHEMA_SQL.indexOf('CREATE TABLE IF NOT EXISTS conversation_meta'),
        LEDGER_SCHEMA_SQL.indexOf('CREATE INDEX IF NOT EXISTS conversation_meta_tenant')
      );
      const declaredMeta = Array.from(metaBody.matchAll(/^ {2}(\w+)\s+(?:TEXT|INTEGER)\b/gm)).map((m) => m[1]);
      assert.equal(declaredMeta[declaredMeta.length - 1], 'recap_refresh_at');
      assert.deepEqual(declaredMeta, metaColumns);
    } finally {
      f.cleanup();
    }
  });

  it('V24-3: createTask snapshots the conversation\'s current conversation_meta.manual_select RAW, and NULL on a self-rooted create or a pick-less conversation', () => {
    const f = makeLedger();
    try {
      // Root conversation A, created self-rooted before any pick exists.
      const rootA = createTask(f.db, T_A, { source: 'text', requestText: 'the original ask' });
      assert.equal(rootA.manual_select, null);
      // The operator pins the conversation (raw JSON-TEXT, endpoint-validated).
      setConversationMeta(f.db, T_A, rootA.task_id, { manualSelect: PICK_JSON }, '2026-11-13T00:00:00.000Z');
      // The next turn in the conversation carries the pick verbatim.
      const followUp = createTask(f.db, T_A, {
        source: 'text',
        requestText: 'a follow-up under the pick',
        conversationId: rootA.task_id,
      });
      assert.equal(followUp.manual_select, PICK_JSON);
      // A conversation WITHOUT a meta row snapshots NULL (fail-open).
      const rootB = createTask(f.db, T_A, { source: 'text', requestText: 'another root' });
      const followUpB = createTask(f.db, T_A, {
        source: 'text',
        requestText: 'follow-up without a pick',
        conversationId: rootB.task_id,
      });
      assert.equal(followUpB.manual_select, null);
      // Cleared to Auto (null) — the next turn snapshots NULL again.
      setConversationMeta(f.db, T_A, rootA.task_id, { manualSelect: null }, '2026-11-13T01:00:00.000Z');
      const afterClear = createTask(f.db, T_A, {
        source: 'text',
        requestText: 'follow-up after clearing the pick',
        conversationId: rootA.task_id,
      });
      assert.equal(afterClear.manual_select, null);
    } finally {
      f.cleanup();
    }
  });

  it('V24-4: setConversationMeta writes and clears manualSelect — the patch field round-trips and the title/recap sticky gates do NOT apply to it', () => {
    const f = makeLedger();
    try {
      const root = createTask(f.db, T_A, { source: 'text', requestText: 'the original ask' });
      setConversationMeta(f.db, T_A, root.task_id, { title: 'Renew passport' }, '2026-11-13T00:00:00.000Z');
      // The sticky title gate would suppress a paraphrase-level rewrite; the
      // manualSelect patch in the SAME call must still write.
      setConversationMeta(
        f.db,
        T_A,
        root.task_id,
        { title: 'Renew the passport', manualSelect: PICK_JSON },
        '2026-11-13T00:05:00.000Z'
      );
      const meta = getConversationMeta(f.db, T_A, root.task_id);
      assert.ok(meta);
      assert.equal(meta.manual_select, PICK_JSON);
      assert.equal(meta.title, 'Renew passport'); // sticky gate held the title
      // Clearing to Auto stores NULL.
      setConversationMeta(f.db, T_A, root.task_id, { manualSelect: null }, '2026-11-13T00:10:00.000Z');
      assert.equal(getConversationMeta(f.db, T_A, root.task_id)?.manual_select, null);
    } finally {
      f.cleanup();
    }
  });

  it('V24-5: manualSelectsForTasks returns the raw JSON-TEXT per task id, tenant-scoped, missing ids absent from the map', () => {
    const f = makeLedger();
    try {
      const root = createTask(f.db, T_A, { source: 'text', requestText: 'the original ask' });
      setConversationMeta(f.db, T_A, root.task_id, { manualSelect: PICK_JSON }, '2026-11-13T00:00:00.000Z');
      const picked = createTask(f.db, T_A, {
        source: 'text',
        requestText: 'follow-up under the pick',
        conversationId: root.task_id,
      });
      const bare = createTask(f.db, T_A, { source: 'text', requestText: 'no pick here' });
      const foreign = createTask(f.db, T_B, { source: 'text', requestText: 'tenant B task' });
      const map = manualSelectsForTasks(f.db, T_A, [picked.task_id, bare.task_id, foreign.task_id, 'vi-0000000000ff']);
      assert.equal(map.size, 2);
      assert.equal(map.get(picked.task_id), PICK_JSON);
      assert.equal(map.get(bare.task_id), null);
      assert.equal(map.has(foreign.task_id), false); // another tenant's row never resolves
      assert.equal(map.has('vi-0000000000ff'), false); // unknown id absent
    } finally {
      f.cleanup();
    }
  });
});

describe('schema v25 — tenants sso identity', () => {
  it('V25-1: a v24 file (the tenants columns + index dropped) gains all THREE columns on open, backfills role=operator, reads NULL google_* on old rows, reopen is idempotent, tail order asserted', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-ledger-v25-'));
    const dbPath = join(dir, 'ledger.sqlite');
    let tenantColumnCount = 0;
    {
      // Rewind a fresh ledger to the v24 tenants shape: the full current
      // schema MINUS the index and the three v25 tenants columns, at
      // user_version 24 — with one pre-v25 paired tenant row seeded.
      const v24 = new Database(dbPath);
      v24.pragma('busy_timeout = 3000');
      v24.exec(LEDGER_SCHEMA_SQL);
      v24.exec('DROP INDEX IF EXISTS tenants_google_sub');
      v24.exec('ALTER TABLE tenants DROP COLUMN google_sub');
      v24.exec('ALTER TABLE tenants DROP COLUMN google_email');
      v24.exec('ALTER TABLE tenants DROP COLUMN role');
      v24.exec(
        `INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)
         VALUES ('t-2424', 4242, -1004242, 'Paired Before SSO', '2026-11-01T00:00:00.000Z')`
      );
      v24.pragma('user_version = 24');
      const tenantCols = (v24.pragma('table_info(tenants)') as Array<{ name: string }>).map((c) => c.name);
      // KNOWN-BAD CONTROL: the columns must NOT exist on the rewound file, so
      // the post-open positive assertions are not vacuous.
      assert.equal(tenantCols.includes('google_sub'), false);
      assert.equal(tenantCols.includes('google_email'), false);
      assert.equal(tenantCols.includes('role'), false);
      const indexRows = v24
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'tenants_google_sub'")
        .all();
      assert.equal(indexRows.length, 0);
      v24.close();
    }
    const db = openLedger(dbPath);
    try {
      assert.equal(db.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const tenantColumns = (db.pragma('table_info(tenants)') as Array<{ name: string }>).map(
        (c) => c.name
      );
      assert.deepEqual(
        tenantColumns.slice(-3),
        ['google_sub', 'google_email', 'role']
      );
      // The pre-v25 row backfills operator with NULL google_* — the same
      // paired tenant keeps resolving, now with a role.
      const seeded = db
        .prepare('SELECT google_sub, google_email, role FROM tenants WHERE tenant_id = ?')
        .get('t-2424') as { google_sub: string | null; google_email: string | null; role: string };
      assert.equal(seeded.role, 'operator');
      assert.equal(seeded.google_sub, null);
      assert.equal(seeded.google_email, null);
      // The partial UNIQUE index came back with the migration.
      const indexRows = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'tenants_google_sub'")
        .all();
      assert.equal(indexRows.length, 1);
      tenantColumnCount = tenantColumns.length;
    } finally {
      db.close();
    }
    // Reopen is idempotent: the probe must not re-ALTER an existing column.
    const reopened = openLedger(dbPath);
    try {
      assert.equal(reopened.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const reopenedTenants = (
        reopened.pragma('table_info(tenants)') as Array<{ name: string }>
      ).map((c) => c.name);
      assert.equal(reopenedTenants.length, tenantColumnCount);
      assert.equal(reopenedTenants[reopenedTenants.length - 1], 'role');
    } finally {
      reopened.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('V25-2: the fresh-ledger declared tenants schema agrees with the migrated table, carries the partial UNIQUE index, and the ADD COLUMN lines exist in the migration', () => {
    const f = makeLedger();
    try {
      assert.equal(f.db.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const tenantColumns = (f.db.pragma('table_info(tenants)') as Array<{ name: string }>).map(
        (c) => c.name
      );
      assert.equal(tenantColumns[tenantColumns.length - 1], 'role');
      // The declared schema agrees with the migrated table: a fresh file is
      // born from LEDGER_SCHEMA_SQL, so a drift between the two is a real bug.
      const tenantsBody = LEDGER_SCHEMA_SQL.slice(
        LEDGER_SCHEMA_SQL.indexOf('CREATE TABLE IF NOT EXISTS tenants'),
        LEDGER_SCHEMA_SQL.indexOf('CREATE UNIQUE INDEX IF NOT EXISTS tenants_google_sub')
      );
      const declared = Array.from(tenantsBody.matchAll(/^ {2}(\w+)\s+(?:TEXT|INTEGER)\b/gm)).map(
        (m) => m[1]
      );
      assert.equal(declared[declared.length - 1], 'role');
      assert.deepEqual(declared, tenantColumns);
      // The partial index line itself is present in the declared schema.
      assert.ok(
        LEDGER_SCHEMA_SQL.includes(
          'CREATE UNIQUE INDEX IF NOT EXISTS tenants_google_sub ON tenants(google_sub) WHERE google_sub IS NOT NULL'
        )
      );
      // And a fresh ledger actually has the index.
      const indexRows = f.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'tenants_google_sub'")
        .all();
      assert.equal(indexRows.length, 1);
    } finally {
      f.cleanup();
    }
  });
});

describe('schema v29 — pinned_at', () => {
  it('V29-1: a v28 file (the column dropped) gains conversation_meta.pinned_at on open, reads NULL on old rows, keeps the row, reopen is idempotent, tail order asserted', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-ledger-v29-'));
    const dbPath = join(dir, 'ledger.sqlite');
    {
      const v28 = new Database(dbPath);
      v28.pragma('busy_timeout = 3000');
      v28.exec(LEDGER_SCHEMA_SQL);
      v28.exec('ALTER TABLE conversation_meta DROP COLUMN pinned_at');
      v28.exec('ALTER TABLE conversation_meta DROP COLUMN forked_from');
      v28.exec('ALTER TABLE conversation_meta DROP COLUMN recap_refresh_at');
      v28.pragma('user_version = 28');
      const metaCols = (v28.pragma('table_info(conversation_meta)') as Array<{ name: string }>).map((c) => c.name);
      // KNOWN-BAD CONTROL: the column must NOT exist on the rewound file.
      assert.equal(metaCols.includes('pinned_at'), false);
      assert.equal(metaCols.includes('forked_from'), false);
      assert.equal(metaCols.includes('recap_refresh_at'), false);
      v28.prepare(
        `INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)
         VALUES ('t-v29', 2929, -1002929, 'Tenant V29', '2026-11-01T00:00:00.000Z')`
      ).run();
      v28.prepare(
        `INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text, state, created_at, updated_at, conversation_id)
         VALUES ('vi-000000000029', 't-v29', 'text', NULL, 'v29 request', 'done', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', 'vi-000000000029')`
      ).run();
      v28.prepare(
        `INSERT INTO conversation_meta (conversation_id, tenant_id, title, updated_at)
         VALUES ('vi-000000000029', 't-v29', 'Old title', '2026-11-01T00:00:00.000Z')`
      ).run();
      v28.close();
    }
    const db = openLedger(dbPath);
    let metaColumnCount = 0;
    try {
      assert.ok(LEDGER_SCHEMA_VERSION >= 29);
      assert.equal(db.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const metaColumns = (db.pragma('table_info(conversation_meta)') as Array<{ name: string }>).map((c) => c.name);
      assert.deepEqual(metaColumns.slice(-4), ['manual_select', 'pinned_at', 'forked_from', 'recap_refresh_at']);
      const meta = getConversationMeta(db, 't-v29', 'vi-000000000029');
      assert.equal(meta?.pinned_at, null);
      assert.equal(meta?.title, 'Old title');
      metaColumnCount = metaColumns.length;
    } finally {
      db.close();
    }
    const reopened = openLedger(dbPath);
    try {
      assert.equal(reopened.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const cols = (reopened.pragma('table_info(conversation_meta)') as Array<{ name: string }>).map((c) => c.name);
      assert.equal(cols.length, metaColumnCount);
      assert.equal(cols[cols.length - 1], 'recap_refresh_at');
    } finally {
      reopened.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('V29-2: setConversationPinned stamps once, clears, reports changed, never moves an existing row\'s updated_at, and is tenant-scoped', () => {
    const f = makeLedger();
    try {
      const root = createTask(f.db, T_A, { source: 'text', requestText: 'pin me' });
      const t1 = new Date('2026-11-30T10:00:00.000Z');
      // No meta row yet: the pin creates it (updated_at = the pin time, the insert-only rule).
      assert.deepEqual(setConversationPinned(f.db, T_A, root.task_id, true, t1), { changed: true, pinned_at: t1.toISOString() });
      assert.equal(getConversationMeta(f.db, T_A, root.task_id)?.updated_at, t1.toISOString());
      // A repeat pin keeps the first stamp and writes nothing.
      assert.deepEqual(
        setConversationPinned(f.db, T_A, root.task_id, true, new Date('2026-11-30T10:05:00.000Z')),
        { changed: false, pinned_at: t1.toISOString() }
      );
      // An existing row's updated_at never moves on a pin write.
      setConversationMeta(f.db, T_A, root.task_id, { title: 'Pinned thing' }, '2026-11-30T11:00:00.000Z');
      assert.deepEqual(
        setConversationPinned(f.db, T_A, root.task_id, false, new Date('2026-11-30T12:00:00.000Z')),
        { changed: true, pinned_at: null }
      );
      assert.deepEqual(
        setConversationPinned(f.db, T_A, root.task_id, false, new Date('2026-11-30T12:05:00.000Z')),
        { changed: false, pinned_at: null }
      );
      const t3 = new Date('2026-11-30T13:00:00.000Z');
      assert.deepEqual(setConversationPinned(f.db, T_A, root.task_id, true, t3), { changed: true, pinned_at: t3.toISOString() });
      const meta = getConversationMeta(f.db, T_A, root.task_id);
      assert.equal(meta?.updated_at, '2026-11-30T11:00:00.000Z');
      assert.equal(meta?.title, 'Pinned thing');
      // Another tenant's id and an unknown id are refused; nothing is written.
      for (const [tenant, id] of [[T_B, root.task_id], [T_A, 'vi-0000000000ff']] as const) {
        assert.throws(
          () => setConversationPinned(f.db, tenant, id, true, t1),
          (e: unknown) => e instanceof LedgerError && e.code === 'task-not-found'
        );
      }
      assert.equal(getConversationMeta(f.db, T_A, 'vi-0000000000ff'), undefined);
      assert.equal(getConversationMeta(f.db, T_A, root.task_id)?.pinned_at, t3.toISOString());
    } finally {
      f.cleanup();
    }
  });
});

describe('v29 → v30 migration (tasks.last_heartbeat_at)', () => {
  it('adds the nullable column at the tail of a v29 ledger, idempotent on reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-ledger-v29-'));
    const dbPath = join(dir, 'ledger.sqlite');
    const columns = (d: ReturnType<typeof openLedger>): string[] =>
      (d.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name);
    try {
      const v29 = openLedger(dbPath);
      v29.exec('ALTER TABLE tasks DROP COLUMN last_heartbeat_at');
      // v31 rewind (prompt-model-steering, 2026-12-06): the v31 column goes too, so
      // the migration re-adds BOTH in schema order (heartbeat, then model_source).
      v29.exec('ALTER TABLE tasks DROP COLUMN router_model_source');
      v29.pragma('user_version = 29');
      assert.equal(columns(v29).includes('last_heartbeat_at'), false);
      v29.close();
      const db = openLedger(dbPath);
      assert.equal(db.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      assert.equal(columns(db).at(-1), 'router_model_source');
      db.close();
      const reopened = openLedger(dbPath);
      assert.equal(columns(reopened).filter((c) => c === 'last_heartbeat_at').length, 1);
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('v30 → v31 migration (tasks.router_model_source)', () => {
  it('M31-1: a v30 file (both tail columns dropped) gains router_model_source LAST — fresh tail = migrated tail, NULL on old rows, idempotent on reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-ledger-v31-'));
    const dbPath = join(dir, 'ledger.sqlite');
    const colsOf = (d: ReturnType<typeof openLedger>): string[] =>
      (d.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name);
    try {
      {
        // Rewind a fresh ledger to the v30 shape: the full current schema
        // MINUS the v31 column, at user_version 30.
        const v30 = openLedger(dbPath);
        v30.exec('ALTER TABLE tasks DROP COLUMN router_model_source');
        v30.pragma('user_version = 30');
        assert.equal(colsOf(v30).includes('router_model_source'), false, 'known-bad control');
        // Seed one pre-v31 row so the NULL read below has a row to read.
        v30.prepare(
          `INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)
           VALUES ('t-v31', 3131, -1003131, 'Tenant V31', '2026-12-06T00:00:00.000Z')`
        ).run();
        v30.prepare(
          `INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text, state, created_at, updated_at, conversation_id)
           VALUES ('vi-000000000031', 't-v31', 'text', NULL, 'v31 request', 'done', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z', 'vi-000000000031')`
        ).run();
        v30.close();
      }
      const db = openLedger(dbPath);
      try {
        assert.equal(db.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
        const migrated = colsOf(db);
        assert.equal(migrated[migrated.length - 1], 'router_model_source');
        assert.equal(migrated[migrated.length - 2], 'last_heartbeat_at',
          'the v30 column stays ahead — the migration re-adds in schema order');
        // Fresh-tail = migrated-tail (the invariant every ALTER migration keeps).
        const fresh = openLedger(join(dir, 'fresh.sqlite'));
        try {
          assert.deepEqual(colsOf(fresh), migrated);
        } finally {
          fresh.close();
        }
        // Old rows read NULL — no backfill.
        const raw = db
          .prepare('SELECT router_model_source FROM tasks WHERE task_id = ?')
          .get('vi-000000000031') as { router_model_source: string | null } | undefined;
        assert.ok(raw !== undefined);
        assert.equal(raw.router_model_source, null);
        // Reopen is idempotent: same columns, same version.
        db.close();
        const reopened = openLedger(dbPath);
        try {
          assert.equal(reopened.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
          assert.deepEqual(colsOf(reopened), migrated);
        } finally {
          reopened.close();
        }
      } finally {
        try { db.close(); } catch { /* already closed */ }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('M31-2: createTask stores manualSelectOverride RAW in place of the meta snapshot; absent = the snapshot, exactly today', () => {
    const f = makeLedger();
    try {
      const root = createTask(f.db, T_A, { source: 'text', requestText: 'conversation root' });
      setConversationMeta(f.db, T_A, root.task_id, { manualSelect: '{"cli":"claude"}' }, '2026-12-06T00:00:00.000Z');
      // Without the override: the meta snapshot rides, unchanged (the v24 rule).
      const snap = createTask(f.db, T_A, { source: 'text', requestText: 'snapshot turn', conversationId: root.task_id });
      assert.equal(snap.manual_select, '{"cli":"claude"}');
      // With the override: the per-prompt pick wins for THIS turn; the meta
      // row is untouched.
      const perPrompt = createTask(f.db, T_A, {
        source: 'text',
        requestText: 'per-prompt turn',
        conversationId: root.task_id,
        manualSelectOverride: '{"cli":"agy","model":"gemini-3.8-flash-medium"}',
      });
      assert.equal(perPrompt.manual_select, '{"cli":"agy","model":"gemini-3.8-flash-medium"}');
      assert.equal(getConversationMeta(f.db, T_A, root.task_id)?.manual_select, '{"cli":"claude"}');
      // The next turn (no override) snaps the meta default again.
      const next = createTask(f.db, T_A, { source: 'text', requestText: 'after', conversationId: root.task_id });
      assert.equal(next.manual_select, '{"cli":"claude"}');
      // A non-string override is refused, never stored.
      throwsLedger(
        () => createTask(f.db, T_A, {
          source: 'text',
          requestText: 'bad override',
          manualSelectOverride: 7 as unknown as string,
        }),
        'invalid-input'
      );
    } finally {
      f.cleanup();
    }
  });
});

describe('schema v30 — fork lineage + summary refresh', () => {
  it('V30-1: a v29 file (the two v30 columns dropped) gains BOTH columns on open, reads NULL on old rows, reopen is idempotent, tail order asserted', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-ledger-v30-'));
    const dbPath = join(dir, 'ledger.sqlite');
    let metaColumnCount = 0;
    {
      // Rewind a fresh ledger to the v29 shape: the full current schema MINUS
      // the two v30 columns, at user_version 29.
      const v29 = new Database(dbPath);
      v29.pragma('busy_timeout = 3000');
      v29.exec(LEDGER_SCHEMA_SQL);
      v29.exec('ALTER TABLE conversation_meta DROP COLUMN forked_from');
      v29.exec('ALTER TABLE conversation_meta DROP COLUMN recap_refresh_at');
      v29.pragma('user_version = 29');
      const metaCols = (v29.pragma('table_info(conversation_meta)') as Array<{ name: string }>).map((c) => c.name);
      // KNOWN-BAD CONTROL: the columns must NOT exist on the rewound file, so
      // the post-open positive assertions are not vacuous.
      assert.equal(metaCols.includes('forked_from'), false);
      assert.equal(metaCols.includes('recap_refresh_at'), false);
      v29.prepare(
        `INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)
         VALUES ('t-v30', 3030, -1003030, 'Tenant V30', '2026-11-01T00:00:00.000Z')`
      ).run();
      v29.prepare(
        `INSERT INTO conversation_meta (conversation_id, tenant_id, title, updated_at)
         VALUES ('vi-000000000030', 't-v30', 'Pre-fork title', '2026-11-01T00:00:00.000Z')`
      ).run();
      v29.close();
    }
    const db = openLedger(dbPath);
    try {
      assert.equal(db.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const metaColumns = (db.pragma('table_info(conversation_meta)') as Array<{ name: string }>).map((c) => c.name);
      assert.deepEqual(metaColumns.slice(-4), ['manual_select', 'pinned_at', 'forked_from', 'recap_refresh_at']);
      // Pre-v30 rows read NULL — no backfill.
      const meta = getConversationMeta(db, 't-v30', 'vi-000000000030');
      assert.equal(meta?.forked_from, null);
      assert.equal(meta?.recap_refresh_at, null);
      assert.equal(meta?.title, 'Pre-fork title');
      metaColumnCount = metaColumns.length;
    } finally {
      db.close();
    }
    // Reopen is idempotent: the probe must not re-ALTER an existing column.
    const reopened = openLedger(dbPath);
    try {
      assert.equal(reopened.pragma('user_version', { simple: true }), LEDGER_SCHEMA_VERSION);
      const cols = (reopened.pragma('table_info(conversation_meta)') as Array<{ name: string }>).map((c) => c.name);
      assert.equal(cols.length, metaColumnCount);
      assert.equal(cols[cols.length - 1], 'recap_refresh_at');
    } finally {
      reopened.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('V30-2: seedForkConversation copies lineage + title + the parent recap; the stamps follow the operator-named rule; seeding never moves updated_at', () => {
    const f = makeLedger();
    try {
      const t0 = '2026-12-07T08:00:00.000Z';
      const t1 = '2026-12-07T09:00:00.000Z';
      const parent = createTask(f.db, T_A, { source: 'text', requestText: 'the original ask' });
      setConversationMeta(f.db, T_A, parent.task_id, { title: 'ACS pack', recap: 'Letters done.' }, t0);
      // (a) the operator KEPT the parent's title verbatim: no title stamp, no refresh marker.
      const kept = seedForkConversation(f.db, T_A, 'vi-a00000000001', { from: parent.task_id, title: 'ACS pack' }, t1);
      assert.deepEqual(kept, { title: 'ACS pack', summaryRefresh: false });
      const keptMeta = getConversationMeta(f.db, T_A, 'vi-a00000000001');
      assert.equal(keptMeta?.title, 'ACS pack');
      assert.equal(keptMeta?.title_updated_at, null);
      assert.equal(keptMeta?.recap, 'Letters done.');
      assert.equal(keptMeta?.recap_updated_at, null);
      assert.equal(keptMeta?.forked_from, parent.task_id);
      assert.equal(keptMeta?.recap_refresh_at, null);
      // (b) the operator typed a DIFFERENT title: stamp now + refresh marker.
      const named = seedForkConversation(f.db, T_A, 'vi-a00000000002', { from: parent.task_id, title: 'EPFO leg' }, t1);
      assert.deepEqual(named, { title: 'EPFO leg', summaryRefresh: true });
      const namedMeta = getConversationMeta(f.db, T_A, 'vi-a00000000002');
      assert.equal(namedMeta?.title, 'EPFO leg');
      assert.equal(namedMeta?.title_updated_at, t1);
      assert.equal(namedMeta?.forked_from, parent.task_id);
      assert.equal(namedMeta?.recap_refresh_at, t1);
      // (c) a fork whose parent has NO meta row still seeds — recap NULL, no throw.
      const lone = seedForkConversation(f.db, T_A, 'vi-a00000000003', { from: 'vi-0000000000ff', title: 'Lone fork' }, t1);
      assert.deepEqual(lone, { title: 'Lone fork', summaryRefresh: true });
      const loneMeta = getConversationMeta(f.db, T_A, 'vi-a00000000003');
      assert.equal(loneMeta?.recap, null);
      assert.equal(loneMeta?.forked_from, 'vi-0000000000ff');
      // (d) seeding never moves an EXISTING row's updated_at.
      setConversationMeta(f.db, T_A, 'vi-a00000000004', { title: 'Prior title' }, t0);
      seedForkConversation(f.db, T_A, 'vi-a00000000004', { from: parent.task_id, title: 'ACS pack' }, t1);
      const priorMeta = getConversationMeta(f.db, T_A, 'vi-a00000000004');
      assert.equal(priorMeta?.updated_at, t0);
      assert.equal(priorMeta?.forked_from, parent.task_id);
    } finally {
      f.cleanup();
    }
  });

  it('V30-3: renameConversation writes unconditionally, queues the refresh only with a finished turn, skips an unchanged title, never moves updated_at', () => {
    const f = makeLedger();
    try {
      const t0 = '2026-12-07T08:00:00.000Z';
      const t1 = '2026-12-07T09:00:00.000Z';
      const t2 = '2026-12-07T10:00:00.000Z';
      // (a) a conversation WITH a done task: rename queues the recap refresh.
      const doneTask = driveTo(f, T_A, 'done');
      const renamed = renameConversation(f.db, T_A, doneTask, 'Renamed thread', t1);
      assert.deepEqual(renamed, { changed: true, title: 'Renamed thread', summaryRefresh: 'queued' });
      const meta = getConversationMeta(f.db, T_A, doneTask);
      assert.equal(meta?.title, 'Renamed thread');
      assert.equal(meta?.title_updated_at, t1);
      assert.equal(meta?.recap_refresh_at, t1);
      // (b) the SAME title again: nothing written, no queued refresh.
      const same = renameConversation(f.db, T_A, doneTask, 'Renamed thread', t2);
      assert.deepEqual(same, { changed: false, title: 'Renamed thread', summaryRefresh: 'not-needed' });
      assert.equal(getConversationMeta(f.db, T_A, doneTask)?.title_updated_at, t1);
      // (c) NO done task: nothing to re-summarize — not-needed, marker NULL.
      const openTask = driveTo(f, T_A, 'received');
      const fresh = renameConversation(f.db, T_A, openTask, 'Nothing finished yet', t1);
      assert.deepEqual(fresh, { changed: true, title: 'Nothing finished yet', summaryRefresh: 'not-needed' });
      assert.equal(getConversationMeta(f.db, T_A, openTask)?.recap_refresh_at, null);
      // (d) an EXISTING meta row's updated_at is byte-identical before/after.
      setConversationMeta(f.db, T_A, openTask, { recap: 'Earlier recap.' }, t0);
      const before = getConversationMeta(f.db, T_A, openTask)?.updated_at;
      renameConversation(f.db, T_A, openTask, 'Renamed again', t2);
      const after = getConversationMeta(f.db, T_A, openTask)?.updated_at;
      assert.equal(after, before);
    } finally {
      f.cleanup();
    }
  });

  it('V30-4: the recap-refresh queue — a future marker waits, defer moves it, writeRefreshedRecap writes + clears and never touches updated_at or next_action', () => {
    const f = makeLedger();
    try {
      const t0 = '2026-12-07T08:00:00.000Z';
      const t1 = '2026-12-07T09:00:00.000Z';
      const t2 = '2026-12-07T10:00:00.000Z';
      const t3 = '2026-12-07T11:00:00.000Z';
      const task = createTask(f.db, T_A, { source: 'text', requestText: 'the original ask' }).task_id;
      setConversationMeta(f.db, T_A, task, { next_action: 'Check the mailbox' }, t0);
      const updatedAt = getConversationMeta(f.db, T_A, task)?.updated_at;
      // A marker in the future is NOT listed at now, IS listed after its time.
      deferRecapRefresh(f.db, T_A, task, t3);
      assert.deepEqual(listPendingRecapRefreshes(f.db, t1, 10).filter((r) => r.conversation_id === task), []);
      assert.deepEqual(listPendingRecapRefreshes(f.db, t3, 10).filter((r) => r.conversation_id === task), [
        { tenant_id: T_A, conversation_id: task },
      ]);
      // deferRecapRefresh moves the SAME marker forward (earlier here — the retry shape).
      deferRecapRefresh(f.db, T_A, task, t2);
      assert.deepEqual(listPendingRecapRefreshes(f.db, t2, 10).filter((r) => r.conversation_id === task), [
        { tenant_id: T_A, conversation_id: task },
      ]);
      assert.deepEqual(listPendingRecapRefreshes(f.db, t1, 10).filter((r) => r.conversation_id === task), []);
      // The job's write: recap + stamp in, marker cleared, needs-you freshness untouched.
      writeRefreshedRecap(f.db, T_A, task, 'Fresh recap for the new name.', t2);
      const meta = getConversationMeta(f.db, T_A, task);
      assert.equal(meta?.recap, 'Fresh recap for the new name.');
      assert.equal(meta?.recap_updated_at, t2);
      assert.equal(meta?.recap_refresh_at, null);
      assert.equal(meta?.updated_at, updatedAt);
      assert.equal(meta?.next_action, 'Check the mailbox');
      assert.deepEqual(listPendingRecapRefreshes(f.db, t3, 10).filter((r) => r.conversation_id === task), []);
      // clearRecapRefresh is idempotent on an already-cleared marker.
      clearRecapRefresh(f.db, T_A, task);
      assert.equal(getConversationMeta(f.db, T_A, task)?.recap_refresh_at, null);
      // An empty recap and an over-long recap both throw LedgerError.
      throwsLedger(() => writeRefreshedRecap(f.db, T_A, task, '', t2), 'invalid-input');
      throwsLedger(() => writeRefreshedRecap(f.db, T_A, task, 'x'.repeat(401), t2), 'invalid-input');
    } finally {
      f.cleanup();
    }
  });

  it('V30-5: forkRefOf — undefined for a non-fork, defined with title null for a parentless fork, defined with the parent\'s CURRENT title otherwise', () => {
    const f = makeLedger();
    try {
      const t0 = '2026-12-07T08:00:00.000Z';
      const t1 = '2026-12-07T09:00:00.000Z';
      // A self-rooted conversation is not a fork.
      const root = createTask(f.db, T_A, { source: 'text', requestText: 'the original ask' });
      assert.equal(forkRefOf(f.db, T_A, root.task_id), undefined);
      // A fork whose parent has NO meta row: defined, title null.
      seedForkConversation(f.db, T_A, 'vi-b00000000001', { from: 'vi-0000000000ff', title: 'Orphan fork' }, t1);
      assert.deepEqual(forkRefOf(f.db, T_A, 'vi-b00000000001'), { conversationId: 'vi-0000000000ff', title: null });
      // A fork of a real parent reads the parent's CURRENT title.
      const parent = createTask(f.db, T_A, { source: 'text', requestText: 'the parent ask' });
      setConversationMeta(f.db, T_A, parent.task_id, { title: 'ACS pack' }, t0);
      seedForkConversation(f.db, T_A, 'vi-b00000000002', { from: parent.task_id, title: 'ACS pack' }, t1);
      assert.deepEqual(forkRefOf(f.db, T_A, 'vi-b00000000002'), { conversationId: parent.task_id, title: 'ACS pack' });
      renameConversation(f.db, T_A, parent.task_id, 'ACS pack renamed', t1);
      assert.deepEqual(forkRefOf(f.db, T_A, 'vi-b00000000002'), {
        conversationId: parent.task_id,
        title: 'ACS pack renamed',
      });
      // Another tenant's fork never resolves.
      assert.equal(forkRefOf(f.db, T_B, 'vi-b00000000002'), undefined);
    } finally {
      f.cleanup();
    }
  });
});
