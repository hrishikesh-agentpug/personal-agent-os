// Account-isolation W3 (WP-8, SPEC §3.9.6 fallback row + §20 WP-8 Q2 pages):
// the replay arms' ownership floor and the operator pages' request-text rule.
//
//  - A member task whose routed_to names an OPERATOR area is retargeted to
//    her inbox key before the replay writes routed_to (one
//    `ownership-retargeted` log line, from → to); a task on an ALLOWED topic
//    (her own row, or any topic for an operator task) replays byte-identical
//    (the transition payload goldens below are pinned exactly).
//  - Every operator page that quotes a request text names a member's request
//    only as `MEMBER_REQUEST_PLACEHOLDER (<task id>)` — parked, stuck,
//    waiting and never-routed pages — while the same pages for an operator
//    task stay byte-equal to the pre-wave goldens.
//
// Harness discipline is voice-inbox-fallback.test.ts's own (same
// FIXTURE_SCHEMA_SQL hand-copy, same fake modules, same direct-SQL seeding).
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import Database from 'better-sqlite3';
import { createTempPaHome, cleanup } from './helpers.js';
import { flushLog } from '../src/lib/log.js';
import { voiceInboxLedgerPath, MEMBER_REQUEST_PLACEHOLDER } from '../src/lib/voice-inbox-ledger.js';
import { ageMinutes } from '../src/lib/voice-inbox-transcribe.js';
import { resolveConversationChannel } from '../src/lib/topic-registry.js';
import { readTopicRegistry } from '../src/lib/topic-registry.js';
import {
  runVoiceInboxFallback,
  DEFAULT_ROUTED_STALE_MS,
  DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS,
  DEFAULT_REROUTE_MAX_LAPS,
  DEFAULT_REROUTE_ALERT_AFTER,
  type VoiceInboxFallbackDeps,
  type VoiceInboxModules,
} from '../src/lib/maintenance/jobs/voice-inbox-fallback.js';
import { type VoiceInboxBriefingModule } from '../src/lib/voice-inbox-transcribe.js';

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(tempDir);
});

function iso(msAgo: number, now: number): string {
  return new Date(now - msAgo).toISOString();
}

// Fixture topology (the §3.9.2 lane space): the PWA chat '0' holds the inbox
// (0_0), HER Health row (0_3, the WP-7 member-row shape) and an OPERATOR row
// (0_4). All chat-0 keys — the dead-target guard never fires on chat 0, so
// every red below is the OWNERSHIP rule's, not the WP-C guard's.
const MEMBER = 't-1700000000001';
const OPERATOR = 't-1000000000001';
const INBOX_KEY = '0_0';
const HER_KEY = '0_3';
const OPS_KEY = '0_4';

function writeConfigYaml(): void {
  writeFileSync(join(tempDir, 'config.yaml'), `voice_inbox:\n  inbox_topic: "${INBOX_KEY}"\n`, 'utf8');
}

function writeTopicsJson(): void {
  writeFileSync(
    join(tempDir, 'telegram-topic-names.json'),
    JSON.stringify({
      '0': {
        '0': { name: 'Inbox', channel: 'pwa' },
        '3': {
          name: `Health (${MEMBER})`,
          description: 'Doctor visits and medicines',
          channel: 'pwa',
          kind: 'ops',
          hidden: true,
          tenant: MEMBER,
        },
        '4': { name: 'Ops side area', description: 'Operator-only ops desk', channel: 'pwa' },
      },
    }),
    'utf8'
  );
}

// v27 fixture schema — the hand-copy discipline documented in
// voice-inbox-fallback.test.ts (READ, never imported; moves with the schema).
const FIXTURE_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS tenants (
  tenant_id        TEXT PRIMARY KEY,
  telegram_user_id INTEGER NOT NULL UNIQUE,
  telegram_chat_id INTEGER NOT NULL,
  display_name     TEXT,
  created_at       TEXT NOT NULL,
  google_sub       TEXT,
  google_email     TEXT,
  role             TEXT NOT NULL DEFAULT 'operator'
);
CREATE UNIQUE INDEX IF NOT EXISTS tenants_google_sub ON tenants(google_sub) WHERE google_sub IS NOT NULL;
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
  surface         TEXT,
  retried_by      TEXT,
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
  skill           TEXT,
  device_os       TEXT,
  device_install  TEXT,
  device_timezone TEXT,
  device_locale   TEXT,
  router_confidence TEXT,
  router_decline  TEXT,
  router_resume   TEXT,
  router_operator_select TEXT,
  manual_select   TEXT
);
CREATE INDEX IF NOT EXISTS tasks_tenant_created ON tasks(tenant_id, created_at DESC);
CREATE TABLE IF NOT EXISTS input_requests (
  request_id     TEXT PRIMARY KEY,
  task_id        TEXT NOT NULL REFERENCES tasks(task_id),
  tenant_id      TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN
                   ('secret','text','choice','oauth','file','confirm','form')),
  prompt         TEXT NOT NULL,
  params_json    TEXT NOT NULL DEFAULT '{}',
  status         TEXT NOT NULL CHECK (status IN
                   ('pending','answered','expired','cancelled')),
  answer_pointer TEXT,
  created_at     TEXT NOT NULL,
  answered_at    TEXT
);
CREATE INDEX IF NOT EXISTS inputs_task_status ON input_requests(task_id, status);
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
CREATE INDEX IF NOT EXISTS events_task_ts ON events(task_id, event_id);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash   TEXT PRIMARY KEY,
  tenant_id    TEXT NOT NULL REFERENCES tenants(tenant_id),
  created_at   TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  last_seen_at TEXT
);
CREATE TABLE IF NOT EXISTS pairing_codes (
  code_hash        TEXT PRIMARY KEY,
  telegram_user_id INTEGER NOT NULL,
  telegram_chat_id INTEGER NOT NULL,
  first_name       TEXT,
  created_at       TEXT NOT NULL,
  expires_at       TEXT NOT NULL,
  consumed_at      TEXT
);
CREATE TABLE IF NOT EXISTS conversation_meta (
  conversation_id TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL,
  title           TEXT,
  recap           TEXT,
  next_action     TEXT,
  updated_at      TEXT NOT NULL,
  viewed_at       TEXT,
  title_updated_at TEXT,
  recap_updated_at TEXT,
  manual_select   TEXT
);
CREATE INDEX IF NOT EXISTS conversation_meta_tenant ON conversation_meta(tenant_id);
CREATE TABLE IF NOT EXISTS conversation_shares (
  token           TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  revoked_at      TEXT
);
CREATE INDEX IF NOT EXISTS conversation_shares_lookup
  ON conversation_shares(tenant_id, conversation_id, revoked_at);
CREATE TABLE IF NOT EXISTS attachment_download_tokens (
  token      TEXT PRIMARY KEY,
  task_id    TEXT NOT NULL,
  file_name  TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS attachment_download_tokens_purge
  ON attachment_download_tokens(task_id, expires_at);
CREATE TABLE IF NOT EXISTS task_client_requests (
  tenant_id         TEXT NOT NULL,
  client_request_id TEXT NOT NULL,
  task_id           TEXT NOT NULL REFERENCES tasks(task_id),
  created_at        TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS task_client_requests_key
  ON task_client_requests(tenant_id, client_request_id);
CREATE TABLE IF NOT EXISTS followups (
  task_id         TEXT PRIMARY KEY REFERENCES tasks(task_id),
  tenant_id       TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  seq             INTEGER NOT NULL,
  requested       TEXT NOT NULL,
  kind            TEXT,
  decided_by      TEXT,
  rung            TEXT,
  confidence      REAL,
  reason          TEXT,
  state           TEXT NOT NULL,
  version         INTEGER NOT NULL DEFAULT 1,
  lease_until     TEXT,
  target_key      TEXT,
  target_record   TEXT,
  target_run_seq  INTEGER,
  target_dispatch TEXT,
  target_task     TEXT,
  undo_until      TEXT,
  continued_on    TEXT,
  answer_json     TEXT,
  attempts        INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS followups_conv ON followups(tenant_id, conversation_id, seq);
CREATE INDEX IF NOT EXISTS followups_open ON followups(state);
CREATE TABLE IF NOT EXISTS followup_actions (
  action_id  TEXT NOT NULL,
  tenant_id  TEXT NOT NULL,
  task_id    TEXT NOT NULL,
  action     TEXT NOT NULL,
  result     TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, action_id)
);
CREATE TABLE IF NOT EXISTS todos (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL REFERENCES tenants(tenant_id),
  text        TEXT NOT NULL,
  done        INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS todos_tenant ON todos(tenant_id, created_at);`;

function openFixtureLedger(): Database.Database {
  const dbPath = voiceInboxLedgerPath();
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('busy_timeout = 3000');
  db.pragma('journal_mode = WAL');
  db.exec(FIXTURE_SCHEMA_SQL);
  return db;
}

/** The fake modules double — same shape and same producer-mirroring discipline
 *  as voice-inbox-fallback.test.ts's fakeVoiceInboxModules. */
function fakeVoiceInboxModules(): VoiceInboxModules {
  const briefing: VoiceInboxBriefingModule = {
    CONVERSATION_BRIEFING_MIN: 200,
    buildConversationBriefing(_db, _tenantId, options) {
      return `Conversation so far (${options.conversationId}): 2 earlier turn(s), oldest first.\nBRIEFING\n`;
    },
    ROUTE_TEXT_MAX: 3950,
    briefingBudget(baseLength: number, cap = 1200) {
      return Math.min(cap, 3950 - baseLength);
    },
    conversationBriefingFloor(conversationId: string, ledgerPath: string): number {
      const head = `Conversation so far (${conversationId}): 1 earlier turn(s), oldest first.\n`;
      const lookup =
        `Full turn-by-turn record: sqlite3 "${ledgerPath}" "SELECT created_at, request_text, ` +
        `result_summary FROM tasks WHERE conversation_id = '${conversationId}' ORDER BY created_at ASC".\n`;
      return head.length + lookup.length + 'End of the conversation record.\n'.length;
    },
    steerRequestPointer(repoRoot: string, taskId: string): string {
      return (
        `(The operator's message is long — read it in full with: python ` +
        `"${repoRoot}/projects/voice-inbox/scripts/task_request.py" show --task ${taskId})`
      );
    },
    ledgerPathOf() {
      return 'L';
    },
  };
  return {
    ledger: {
      transitionTask(db, tenantId, taskId, toState, input) {
        const ts = new Date().toISOString();
        const prior = db.prepare('SELECT state FROM tasks WHERE task_id = ?').get(taskId) as { state: string } | undefined;
        db.prepare(
          `UPDATE tasks SET state = ?, routed_to = COALESCE(?, routed_to),
           routing_reason = COALESCE(?, routing_reason), updated_at = ?
           WHERE task_id = ? AND tenant_id = ?`
        ).run(toState, input.routedTo ?? null, input.routingReason ?? null, ts, taskId, tenantId);
        if (prior?.state === 'awaiting_input' && toState !== 'running') {
          db.prepare(`UPDATE input_requests SET status = ?, answered_at = ?
                      WHERE task_id = ? AND tenant_id = ? AND status = 'pending'`)
            .run(toState === 'cancelled' ? 'cancelled' : 'expired', ts, taskId, tenantId);
        }
        const refId = `s-${randomBytes(6).toString('hex')}`;
        db.prepare(
          `INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(tenantId, taskId, refId, input.eventKind, null, JSON.stringify(input.eventPayload ?? {}), ts);
        const task = db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId);
        const event = db.prepare('SELECT * FROM events WHERE ref_id = ?').get(refId);
        return { task, event };
      },
      appendEvent(db, tenantId, taskId, kind, input) {
        const refId = `s-${randomBytes(6).toString('hex')}`;
        const ts = new Date().toISOString();
        db.prepare(
          `INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(tenantId, taskId, refId, kind, input.summary ?? null, JSON.stringify(input.payload ?? {}), ts);
        return db.prepare('SELECT * FROM events WHERE ref_id = ?').get(refId);
      },
    },
    bridgeWriter: {
      async appendRouteEntry(queuePath, input) {
        mkdirSync(dirname(queuePath), { recursive: true });
        const key = `${input.chatId}_${input.threadId}`;
        const filePath =
          resolveConversationChannel(key, readTopicRegistry()).channel === 'pwa'
            ? join(dirname(queuePath), 'route-queue-pwa.jsonl')
            : queuePath;
        const entry = {
          q_id: `rq-${randomBytes(6).toString('hex')}`,
          ts: new Date().toISOString(),
          task_id: input.taskId,
          tenant_id: input.tenantId,
          chat_id: input.chatId,
          thread_id: input.threadId,
          text: input.text,
          ref_id: `s-${randomBytes(6).toString('hex')}`,
        };
        writeFileSync(filePath, `${JSON.stringify(entry)}\n`, { flag: 'a' });
        return { q_id: entry.q_id, ref_id: entry.ref_id };
      },
      buildTargetInjectionText(input) {
        return `[Voice task ${input.taskId} routed from inbox — reason: ${input.reason}] ${input.conversationBriefing ?? ''}${input.requestText}.`;
      },
    },
    briefing,
  };
}

interface FixtureTask {
  task_id: string;
  tenant_id: string;
  source: 'voice' | 'text';
  transcript: string | null;
  request_text: string;
  state: string;
  routed_to?: string | null;
  conversation_id?: string;
  created_at: string;
  updated_at: string;
}

let tenantUserIdSeq = 50_000;

async function buildFixtureLedger(tasks: FixtureTask[]): Promise<void> {
  const db = openFixtureLedger();
  try {
    const tenantIds = [...new Set(tasks.map((t) => t.tenant_id))];
    const insertTenant = db.prepare(
      'INSERT OR IGNORE INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at) VALUES (?, ?, ?, ?, ?)'
    );
    tenantIds.forEach((tenantId) => {
      insertTenant.run(tenantId, tenantUserIdSeq++, 0, null, new Date().toISOString());
    });
    const insertTask = db.prepare(
      `INSERT INTO tasks
       (task_id, tenant_id, source, transcript, request_text, state, routed_to, created_at, updated_at, conversation_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const t of tasks) {
      insertTask.run(
        t.task_id,
        t.tenant_id,
        t.source,
        t.transcript,
        t.request_text,
        t.state,
        t.routed_to ?? null,
        t.created_at,
        t.updated_at,
        t.conversation_id ?? t.task_id
      );
    }
  } finally {
    db.close();
  }
}

function setDispatchId(taskId: string, dispatchId: string): void {
  const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
  try {
    db.prepare('UPDATE tasks SET worker_dispatch_id = ? WHERE task_id = ?').run(dispatchId, taskId);
  } finally {
    db.close();
  }
}

function readTaskRow(taskId: string): any {
  const db = new Database(voiceInboxLedgerPath(), { readonly: true, fileMustExist: true });
  try {
    return db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId);
  } finally {
    db.close();
  }
}

function readEvents(taskId: string): any[] {
  const db = new Database(voiceInboxLedgerPath(), { readonly: true, fileMustExist: true });
  try {
    return db.prepare('SELECT * FROM events WHERE task_id = ? ORDER BY event_id ASC').all(taskId);
  } finally {
    db.close();
  }
}

function readRouteQueuePwaLines(): any[] {
  const path = join(tempDir, 'voice-inbox', 'route-queue-pwa.jsonl');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l));
}

function seedRerouteEvents(taskId: string, tenantId: string, count: number): void {
  if (count <= 0) return;
  const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
  try {
    const insert = db.prepare(
      `INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)
       VALUES (?, ?, ?, 'task.rerouted', NULL, '{}', ?)`
    );
    for (let i = 0; i < count; i += 1) {
      insert.run(tenantId, taskId, `s-${randomBytes(6).toString('hex')}`, new Date().toISOString());
    }
  } finally {
    db.close();
  }
}

function recordingNotifyFn(): {
  notifyFn: NonNullable<VoiceInboxFallbackDeps['notifyFn']>;
  calls: Array<{ subject: string; body: string; dedupKey?: string; dedupInstance?: string; severity?: string }>;
} {
  const calls: Array<{ subject: string; body: string; dedupKey?: string; dedupInstance?: string; severity?: string }> = [];
  const notifyFn: NonNullable<VoiceInboxFallbackDeps['notifyFn']> = async (subject, body, opts) => {
    calls.push({ subject, body, dedupKey: opts?.dedupKey, dedupInstance: opts?.dedupInstance, severity: opts?.severity });
    return { sent: true, suppressed: false };
  };
  return { notifyFn, calls };
}

/** Common replay deps: every gate open, OS reads empty, the registry read
 *  from the temp file (the default topicEntriesFn), the role injected. */
function baseDeps(role: 'operator' | 'member', over: Partial<VoiceInboxFallbackDeps> = {}): VoiceInboxFallbackDeps {
  return {
    loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
    notifyFn: async () => ({ sent: true, suppressed: false }),
    fleetDispatchableFn: async () => true,
    laneStallFn: () => undefined,
    tenantRoleFn: () => role,
    listWorkerPidsFn: async () => [],
    areProcessesAliveFn: async (pids: number[]) => new Map(pids.map((p) => [p, false])),
    findProcessesByCommandLineFn: async () => [],
    liveDispatchIdsFn: async () => new Set<string>(),
    liveTrackedTaskIdsFn: async () => new Set<string>(),
    getProcessSnapshotFn: async () => new Map(),
    ...over,
  };
}

async function readOwnershipLogLines(taskId: string): Promise<Array<Record<string, unknown>>> {
  await flushLog();
  const logPath = join(tempDir, 'app.log.jsonl');
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((l) => l.module === 'voice-inbox-fallback' && l.taskId === taskId && l.action === 'ownership-retargeted');
}

describe('WP-8 fallback ownership — the replay write floors to the inbox (§3.9.6)', () => {
  it('WP8-F1: a member task routed_to an OPERATOR area replays to her inbox with an ownership-retargeted log', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000f1';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: taskId,
        tenant_id: MEMBER,
        source: 'text',
        transcript: null,
        request_text: 'reorder my asthma inhaler',
        state: 'routed',
        routed_to: OPS_KEY,
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 90 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 5 * 60_000, now),
      },
    ]);

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, baseDeps('member'));

    assert.equal(result.touched, 1);
    const row = readTaskRow(taskId);
    assert.equal(row.state, 'routed');
    assert.equal(row.routed_to, INBOX_KEY, 'the disallowed operator target is replaced by her inbox key');
    const events = readEvents(taskId);
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'task.rerouted');
    const payload = JSON.parse(events[0].payload_json);
    assert.equal(payload.to, INBOX_KEY);
    const queued = readRouteQueuePwaLines().filter((l) => l.task_id === taskId);
    assert.equal(queued.length, 1, 'the replay line is injected');
    assert.deepEqual([queued[0].chat_id, queued[0].thread_id], [0, 0], 'the line is delivered to HER inbox lane, never the operator area');
    const retargets = await readOwnershipLogLines(taskId);
    assert.equal(retargets.length, 1, 'exactly one ownership-retargeted log line');
    assert.deepEqual(retargets[0].from, OPS_KEY);
    assert.deepEqual(retargets[0].to, INBOX_KEY);
  });

  it('WP8-F2: a member task on HER OWN area replays unchanged — the transition payload is byte-identical (golden)', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000f2';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: taskId,
        tenant_id: MEMBER,
        source: 'text',
        transcript: null,
        request_text: 'reorder my asthma inhaler',
        state: 'routed',
        routed_to: HER_KEY,
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 90 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 5 * 60_000, now),
      },
    ]);

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, baseDeps('member'));

    assert.equal(result.touched, 1);
    const row = readTaskRow(taskId);
    assert.equal(row.routed_to, HER_KEY, 'her own area is allowed — the write keeps it');
    const events = readEvents(taskId);
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'task.rerouted');
    const minutes = ageMinutes(iso(DEFAULT_ROUTED_STALE_MS + 5 * 60_000, now), now);
    // PRE-WAVE GOLDEN (captured against int/w2 952b119, pre-edit).
    assert.equal(
      events[0].payload_json,
      `{"from":"${HER_KEY}","to":"${HER_KEY}","reason":"No helper picked this up for ${minutes} minutes, so it was placed here automatically"}`
    );
    assert.equal((await readOwnershipLogLines(taskId)).length, 0, 'no ownership-retargeted line on an allowed write');
  });

  it('WP8-F3: an operator task on an operator area replays unchanged — the transition payload is byte-identical (golden)', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000f3';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: taskId,
        tenant_id: OPERATOR,
        source: 'text',
        transcript: null,
        request_text: 'reconcile the compliance export',
        state: 'routed',
        routed_to: OPS_KEY,
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 90 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 5 * 60_000, now),
      },
    ]);

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, baseDeps('operator'));

    assert.equal(result.touched, 1);
    const row = readTaskRow(taskId);
    assert.equal(row.routed_to, OPS_KEY);
    const events = readEvents(taskId);
    assert.equal(events.length, 1);
    const minutes = ageMinutes(iso(DEFAULT_ROUTED_STALE_MS + 5 * 60_000, now), now);
    // PRE-WAVE GOLDEN (captured against int/w2 952b119, pre-edit).
    assert.equal(
      events[0].payload_json,
      `{"from":"${OPS_KEY}","to":"${OPS_KEY}","reason":"No helper picked this up for ${minutes} minutes, so it was placed here automatically"}`
    );
    assert.equal((await readOwnershipLogLines(taskId)).length, 0);
  });
});

describe('WP-8 Q2 — operator pages name a member request only as a family account\'s request (<task id>)', () => {
  it('WP8-Q1: a parked MEMBER task pages with the placeholder, never her request text', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000q1';
    const requestText = 'reconcile the payroll transfer for the cottage';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: taskId,
        tenant_id: MEMBER,
        source: 'text',
        transcript: null,
        request_text: requestText,
        state: 'routed',
        routed_to: HER_KEY,
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 90 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 5 * 60_000, now),
      },
    ]);
    seedRerouteEvents(taskId, MEMBER, DEFAULT_REROUTE_MAX_LAPS); // at the lap cap
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, baseDeps('member', { notifyFn }));

    assert.equal(result.touched, 0, 'a parked task is not re-injected');
    assert.equal(calls.length, 1, 'exactly the park page');
    assert.equal(calls[0].dedupKey, `voice-inbox-reroute-parked:${taskId}`);
    assert.ok(
      calls[0].body.includes(`${MEMBER_REQUEST_PLACEHOLDER} (${taskId})`),
      `the park body names the request as the placeholder: ${calls[0].body}`
    );
    assert.equal(calls[0].body.includes(requestText), false, 'her request text must not reach the page');
  });

  it('WP8-Q2: a stuck MEMBER task pages with the placeholder, never her request text', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000q2';
    const requestText = 'book the physio follow-up for tuesday';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: taskId,
        tenant_id: MEMBER,
        source: 'text',
        transcript: null,
        request_text: requestText,
        state: 'routed',
        routed_to: HER_KEY,
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 90 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 5 * 60_000, now),
      },
    ]);
    seedRerouteEvents(taskId, MEMBER, DEFAULT_REROUTE_ALERT_AFTER); // at the stuck-alert threshold
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, baseDeps('member', { notifyFn }));

    assert.equal(result.touched, 1, 'the replay still proceeds');
    const stuck = calls.find((c) => c.subject === `Voice-inbox task stuck: ${taskId}`);
    assert.ok(stuck, 'the stuck alert fired');
    assert.ok(stuck.body.includes(`${MEMBER_REQUEST_PLACEHOLDER} (${taskId})`), stuck.body);
    assert.equal(stuck.body.includes(requestText), false);
  });

  it('WP8-Q3: a never-routed MEMBER task fails with the placeholder page, never her request text', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000q3';
    const requestText = 'cancel the dentist reminder and move it to friday';
    // NO inbox_topic configured: the member never-routed target is undefined,
    // so the arm fails the task with its one page (the Q2 page).
    writeTopicsJson();
    delete process.env.PA_VOICE_INBOX_FALLBACK_DEFAULT_TOPIC;
    await buildFixtureLedger([
      {
        task_id: taskId,
        tenant_id: MEMBER,
        source: 'text',
        transcript: null,
        request_text: requestText,
        state: 'running',
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      },
    ]);
    setDispatchId(taskId, 'dispatch-q3deaddead');
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, baseDeps('member', { notifyFn }));

    assert.equal(result.touched, 1);
    const row = readTaskRow(taskId);
    assert.equal(row.state, 'failed', 'the never-routed honest end');
    const page = calls.find((c) => c.subject === `Voice-inbox request could not be placed: ${taskId}`);
    assert.ok(page, 'the never-routed page fired');
    assert.ok(page.body.includes(`${MEMBER_REQUEST_PLACEHOLDER} (${taskId})`), page.body);
    assert.equal(page.body.includes(requestText), false);
  });

  it('WP8-Q4 control: the parked OPERATOR page is byte-equal to the pre-wave golden', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000q4';
    const requestText = 'reconcile the compliance export';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: taskId,
        tenant_id: OPERATOR,
        source: 'text',
        transcript: null,
        request_text: requestText,
        state: 'routed',
        routed_to: OPS_KEY,
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 90 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 5 * 60_000, now),
      },
    ]);
    seedRerouteEvents(taskId, OPERATOR, DEFAULT_REROUTE_MAX_LAPS);
    const { notifyFn, calls } = recordingNotifyFn();

    await runVoiceInboxFallback({ now, everyMs: 300_000 }, baseDeps('operator', { notifyFn }));

    assert.equal(calls.length, 1);
    // PRE-WAVE GOLDEN (captured against int/w2 952b119, pre-edit).
    assert.equal(
      calls[0].body,
      `This has been waiting and re-sent ${DEFAULT_REROUTE_MAX_LAPS} times in a row without a helper picking it up — ` +
        `it is parked for your attention.\n` +
        `Target topic: ${OPS_KEY}\n` +
        `Request: ${requestText}\n` +
        `A manual reroute (operator or the next external touch) un-parks it.`
    );
  });

  it('WP8-Q5 control: the stuck OPERATOR page is byte-equal to the pre-wave golden', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000q5';
    const requestText = 'reconcile the compliance export';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: taskId,
        tenant_id: OPERATOR,
        source: 'text',
        transcript: null,
        request_text: requestText,
        state: 'routed',
        routed_to: OPS_KEY,
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 90 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 5 * 60_000, now),
      },
    ]);
    seedRerouteEvents(taskId, OPERATOR, DEFAULT_REROUTE_ALERT_AFTER);
    const { notifyFn, calls } = recordingNotifyFn();

    await runVoiceInboxFallback({ now, everyMs: 300_000 }, baseDeps('operator', { notifyFn }));

    const stuck = calls.find((c) => c.subject === `Voice-inbox task stuck: ${taskId}`);
    assert.ok(stuck, 'the stuck alert fired');
    const age = ageMinutes(iso(DEFAULT_ROUTED_STALE_MS + 90 * 60_000, now), now);
    // PRE-WAVE GOLDEN (captured against int/w2 952b119, pre-edit).
    assert.equal(
      stuck.body,
      `Re-sent ${DEFAULT_REROUTE_ALERT_AFTER} times, still no helper picked it up — flagging for attention ` +
        `(age ${age} min).\n` +
        `Target topic: ${OPS_KEY}\n` +
        `Request: ${requestText}\n` +
        `Re-injecting now; if this keeps repeating, check worker fleet health.`
    );
  });

  it('WP8-Q6 control: the never-routed OPERATOR page is byte-equal to the pre-wave golden', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000q6';
    const requestText = 'reconcile the compliance export';
    writeTopicsJson();
    delete process.env.PA_VOICE_INBOX_FALLBACK_DEFAULT_TOPIC;
    await buildFixtureLedger([
      {
        task_id: taskId,
        tenant_id: OPERATOR,
        source: 'text',
        transcript: null,
        request_text: requestText,
        state: 'running',
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      },
    ]);
    setDispatchId(taskId, 'dispatch-q6deaddead');
    const { notifyFn, calls } = recordingNotifyFn();

    await runVoiceInboxFallback({ now, everyMs: 300_000 }, baseDeps('operator', { notifyFn }));

    const page = calls.find((c) => c.subject === `Voice-inbox request could not be placed: ${taskId}`);
    assert.ok(page, 'the never-routed page fired');
    // PRE-WAVE GOLDEN (captured against int/w2 952b119, pre-edit).
    assert.equal(
      page.body,
      `A request stopped in the inbox without being routed, and no fallback target is configured ` +
        `(voice_inbox.inbox_topic, voice_inbox_fallback.keyword_topics, PA_VOICE_INBOX_FALLBACK_DEFAULT_TOPIC). ` +
        `It was marked failed.\nRequest: ${requestText}`
    );
  });
});
