import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import Database from 'better-sqlite3';
import { createTempPaHome, cleanup } from './helpers.js';
import { voiceInboxLedgerPath } from '../src/lib/voice-inbox-ledger.js';
import {
  runVoiceInboxFallback,
  DEFAULT_ROUTED_STALE_MS,
  DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS,
  type VoiceInboxModules,
} from '../src/lib/maintenance/jobs/voice-inbox-fallback.js';
import { type VoiceInboxBriefingModule } from '../src/lib/voice-inbox-transcribe.js';
import {
  ONE_SHOT_GUARD,
  REBOOT_DONE_MARKER,
  rebootAppliesSince,
  rebootNote,
} from '../src/lib/reboot-note.js';

// Wave 2 of the reboot-once wave (2026-11-29): the fallback's replay arms
// re-inject the LEDGER row's ORIGINAL request_text with no reboot fact, so a
// session-less dead record ("Restart the machine") dropped by vi's restart
// adoption was re-delivered AFTER the reboot it caused. Wave 1 fixed the
// resume/re-dispatch heads (commit 0667a62); this wave appends the SAME note
// (single home: pa/src/lib/reboot-note.ts) to both replay arms' entry text
// when the task predates the machine's current boot — and leaves the text
// byte-identical when it does not.

let tempDir: string;

// Same fixture topology as voice-inbox-fallback.test.ts: a negative-chat
// telegram topic a task is already routed/stuck on (resolves the telegram
// queue file — the canon for legitimate targets).
const CHAT_ID = -1009999999999;
const OTHER_TOPIC = `${CHAT_ID}_555`;

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(tempDir);
});

function iso(msAgo: number, now: number): string {
  return new Date(now - msAgo).toISOString();
}

function writeConfigYaml(): void {
  writeFileSync(
    join(tempDir, 'config.yaml'),
    `voice_inbox:\n  inbox_topic: "${CHAT_ID}_42"\n`,
    'utf8'
  );
}

function writeTopicsJson(): void {
  writeFileSync(
    join(tempDir, 'telegram-topic-names.json'),
    JSON.stringify({
      [String(CHAT_ID)]: {
        '0': { name: 'general-knowledge', description: 'default topic' },
      },
    }),
    'utf8'
  );
}

/**
 * Hand-copy of projects/voice-inbox/src/ledger.ts's LEDGER_SCHEMA_SQL — the
 * SAME hand-copy discipline as voice-inbox-fallback.test.ts's
 * FIXTURE_SCHEMA_SQL (a pa unit test must not import another package's build
 * artifact; AI-214 follow-up F-A). Kept current with that copy — when the
 * producer schema moves, BOTH hand-copies move in the same wave (the AI-405
 * guard in voice-inbox-fallback.test.ts is the drift catcher for its copy;
 * this copy breaks loudly at fixture insert time if it lags). Schema v25,
 * verified against voice-inbox-fallback.test.ts 2026-11-29.
 */
const FIXTURE_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS tenants (
  tenant_id        TEXT PRIMARY KEY,
  telegram_user_id INTEGER NOT NULL UNIQUE,
  telegram_chat_id INTEGER NOT NULL,
  display_name     TEXT,
  created_at       TEXT NOT NULL,
  google_sub       TEXT,                      -- v25 (SSO login, 2026-11-14)
  google_email     TEXT,                      -- v25 (SSO login, 2026-11-14)
  role             TEXT NOT NULL DEFAULT 'operator'  -- v25 (SSO login, 2026-11-14)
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
  suggested_items TEXT,                      -- v10
  tg_message_id   INTEGER,                   -- v11
  result_structured TEXT,                    -- v12
  surface         TEXT,                      -- v13
  retried_by      TEXT,                      -- v14
  worker_cli      TEXT,                      -- v15
  worker_model    TEXT,                      -- v15
  worker_effort   TEXT,                      -- v15
  router_decision TEXT,                      -- v16
  router_placement TEXT,                     -- v16
  router_target   TEXT,                      -- v16
  router_steer    TEXT,                      -- v16
  router_steer_by TEXT,                      -- v16
  router_effort_proj TEXT,                   -- v16
  router_failovers INTEGER,                  -- v16
  skill           TEXT,                      -- v17
  device_os       TEXT,                      -- v19
  device_install  TEXT,                      -- v19
  device_timezone TEXT,                      -- v19
  device_locale   TEXT,                      -- v19
  router_confidence TEXT,                    -- v20
  router_decline  TEXT,                      -- v21
  router_resume   TEXT,                      -- v22
  router_operator_select TEXT,               -- v24
  manual_select   TEXT                       -- v24
);
CREATE INDEX IF NOT EXISTS tasks_tenant_created ON tasks(tenant_id, created_at DESC);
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
CREATE INDEX IF NOT EXISTS inputs_task_status ON input_requests(task_id, status);`;

function openFixtureLedger(): Database.Database {
  const dbPath = voiceInboxLedgerPath();
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('busy_timeout = 3000');
  db.pragma('journal_mode = WAL');
  db.exec(FIXTURE_SCHEMA_SQL);
  return db;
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

let tenantUserIdSeq = 20_000;

async function buildFixtureLedger(tasks: FixtureTask[]): Promise<void> {
  const db = openFixtureLedger();
  try {
    const tenantIds = [...new Set(tasks.map((t) => t.tenant_id))];
    const insertTenant = db.prepare(
      'INSERT OR IGNORE INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at) VALUES (?, ?, ?, ?, ?)'
    );
    tenantIds.forEach((tenantId) => {
      insertTenant.run(tenantId, tenantUserIdSeq++, CHAT_ID, null, new Date().toISOString());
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

function setDispatchId(taskId: string, dispatchId: string | null): void {
  const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
  try {
    db.prepare('UPDATE tasks SET worker_dispatch_id = ? WHERE task_id = ?').run(dispatchId, taskId);
  } finally {
    db.close();
  }
}

/** The fake briefing block the fake buildConversationBriefing renders — the
 *  REAL head shape for the requested conversation's own id (the composed-entry
 *  gate matches own-id head lines only; a fixture that lies about the producer
 *  is the inert-check trap). Same fake as voice-inbox-fallback.test.ts. */
const fakeBriefBlock = (conversationId: string): string =>
  `Conversation so far (${conversationId}): 2 earlier turn(s), oldest first.\nBRIEFING\n`;

/** One recorded `buildTargetInjectionText` input (AI-404 shape). */
interface BuilderInput {
  taskId: string;
  requestText: string;
  reason: string;
  repoRoot: string;
  conversationBriefing?: string;
  device?: { device_os: string | null; device_install: 'app' | 'browser' | null; device_timezone: string | null; device_locale: string | null };
}

/** The producer's rendering, mirrored (AI-404): absent device renders ''. */
function renderFakeDeviceSegment(d: BuilderInput['device']): string {
  if (d === undefined) return '';
  const parts: string[] = [];
  if (d.device_os) parts.push(d.device_os);
  if (d.device_install === 'app') parts.push('the installed app (not the browser)');
  else if (d.device_install === 'browser') parts.push('the browser (not an installed app)');
  if (d.device_timezone) parts.push(`timezone ${d.device_timezone}`);
  if (d.device_locale) parts.push(`locale ${d.device_locale}`);
  if (parts.length === 0) return '';
  return `Asked from the operator's device: ${parts.join(', ')}. `;
}

function fakeVoiceInboxModules(): VoiceInboxModules {
  const briefing: VoiceInboxBriefingModule = {
    CONVERSATION_BRIEFING_MIN: 200,
    buildConversationBriefing(_db, _tenantId, options) {
      return fakeBriefBlock(options.conversationId);
    },
    // REAL budget math (hand copy; a generous fake could never reproduce the
    // budget collapse the composer's clamp exists for).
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
        db.prepare(
          `UPDATE tasks SET state = ?, routed_to = COALESCE(?, routed_to),
           routing_reason = COALESCE(?, routing_reason), updated_at = ?
           WHERE task_id = ? AND tenant_id = ?`
        ).run(toState, input.routedTo ?? null, input.routingReason ?? null, ts, taskId, tenantId);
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
        // Channel-aware like the REAL producer: a negative-chat topic with an
        // absent registry entry resolves telegram → route-queue.jsonl (the
        // canon the existing suite pins).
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
        writeFileSync(queuePath, `${JSON.stringify(entry)}\n`, { flag: 'a' });
        return { q_id: entry.q_id, ref_id: entry.ref_id };
      },
      buildTargetInjectionText(input) {
        const passed = input as BuilderInput;
        return `[Voice task ${passed.taskId} routed from inbox — reason: ${passed.reason}] ${passed.conversationBriefing ?? ''}${passed.requestText}.${renderFakeDeviceSegment(passed.device)}`;
      },
    },
    briefing,
  };
}

function readRouteQueueLines(): any[] {
  const path = join(tempDir, 'voice-inbox', 'route-queue.jsonl');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l));
}

/** OS-truth readers canned for the dead-dispatch arm (never touches the real
 *  OS): no registry pids alive, no command-line scan hits, no live dispatches. */
function cannedOsReads() {
  return {
    areProcessesAliveFn: async (pids: number[]) => new Map(pids.map((p) => [p, false])),
    findProcessesByCommandLineFn: async () => [],
    liveDispatchIdsFn: async () => new Set<string>(),
  };
}

describe('voice-inbox-fallback reboot-once note (wave 2, 2026-11-29)', () => {
  const BOOT = 1_800_000_000_000; // fixed injected boot instant (deterministic note text)

  it('FB1a stale-routed: a task created BEFORE the boot carries the note exactly once and keeps its original request', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    const request = 'Restart the machine once the backup finishes';
    await buildFixtureLedger([
      {
        task_id: 'vi-100000000001',
        tenant_id: 't-reboot-stale',
        source: 'text',
        transcript: null,
        request_text: request,
        state: 'routed',
        routed_to: OTHER_TOPIC,
        // created 60 min beyond the stale window — well BEFORE the injected boot
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 60_000, now),
      },
    ]);

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      { loadVoiceInboxModules: async () => fakeVoiceInboxModules(), bootTimeMs: now - 60_000 }
    );

    assert.equal(result.touched, 1);
    const queued = readRouteQueueLines().filter((l) => l.task_id === 'vi-100000000001');
    assert.equal(queued.length, 1);
    const text = queued[0].text as string;
    const note = rebootNote(now - 60_000);
    assert.equal(text.split(note).length - 1, 1, 'the reboot note appears exactly once');
    assert.ok(text.includes(request), 'the original request text still rides the entry');
    assert.equal(text.split(ONE_SHOT_GUARD).length - 1, 1, 'the one-shot guard rides exactly once');
    assert.ok(text.endsWith(`${note} ${ONE_SHOT_GUARD}`), 'the note line is appended as the tail');
    assert.ok(text.includes(fakeBriefBlock('vi-100000000001')), 'the composed briefing block is still present');
  });

  it('FB1b dead-dispatch: same rule on the running dead-dispatch replay', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    const request = 'Restart the machine to finish the driver install';
    await buildFixtureLedger([
      {
        task_id: 'vi-100000000002',
        tenant_id: 't-reboot-dead',
        source: 'text',
        transcript: null,
        request_text: request,
        state: 'running',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      },
    ]);
    setDispatchId('vi-100000000002', 'dispatch-cccccccccccc');

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [],
        ...cannedOsReads(),
        killProcessFn: () => {},
        removeWorkerPidFn: async () => {},
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn: async () => ({ sent: true, suppressed: false }),
        bootTimeMs: now - 60_000,
      }
    );

    assert.equal(result.touched, 1);
    const queued = readRouteQueueLines().filter((l) => l.task_id === 'vi-100000000002');
    assert.equal(queued.length, 1);
    const text = queued[0].text as string;
    const note = rebootNote(now - 60_000);
    assert.equal(text.split(note).length - 1, 1, 'the reboot note appears exactly once');
    assert.ok(text.includes(request), 'the original request text still rides the entry');
    assert.ok(text.endsWith(`${note} ${ONE_SHOT_GUARD}`), 'the note line is appended as the tail');
    const row = new Database(voiceInboxLedgerPath(), { readonly: true, fileMustExist: true })
      .prepare('SELECT state FROM tasks WHERE task_id = ?')
      .get('vi-100000000002') as { state: string };
    assert.equal(row.state, 'routed', 'the dead-dispatch replay still lands its transition');
  });

  it('FB2 created AFTER the boot: the entry text is byte-identical to the plain render (no reboot fact anywhere)', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    const taskId = 'vi-100000000003';
    const request = 'summarize the meeting notes';
    const createdAt = iso(DEFAULT_ROUTED_STALE_MS + 5 * 60_000, now); // 7 min ago — AFTER the boot
    await buildFixtureLedger([
      {
        task_id: taskId,
        tenant_id: 't-reboot-fresh',
        source: 'text',
        transcript: null,
        request_text: request,
        state: 'routed',
        routed_to: OTHER_TOPIC,
        created_at: createdAt,
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 60_000, now),
      },
    ]);

    // Boot an HOUR ago: before the task was created.
    const bootTimeMs = now - 60 * 60_000;
    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      { loadVoiceInboxModules: async () => fakeVoiceInboxModules(), bootTimeMs }
    );

    assert.equal(result.touched, 1);
    const queued = readRouteQueueLines().filter((l) => l.task_id === taskId);
    assert.equal(queued.length, 1);
    const text = queued[0].text as string;
    // The composed render the pre-wave-2 code produced for this fixture —
    // header + briefing block + request, device segment empty.
    const minutes = Math.floor((DEFAULT_ROUTED_STALE_MS + 60_000) / 60_000);
    const reason = `No helper picked this up for ${minutes} minutes, so it was placed here automatically`;
    const expected = `[Voice task ${taskId} routed from inbox — reason: ${reason}] ${fakeBriefBlock(taskId)}${request}.`;
    assert.equal(text, expected);
    assert.equal(text.includes('ALREADY HAPPENED'), false, 'no reboot fact on a post-boot task');
    assert.equal(text.includes(ONE_SHOT_GUARD), false, 'no one-shot guard on a post-boot task');
  });

  it('FB3 a text that already carries the note is not decorated twice', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    const taskId = 'vi-100000000004';
    // A request whose text already carries a carried note (the realistic
    // shape: the operator's message quotes an earlier head that carried one).
    const carriedBoot = BOOT;
    const request = `Restart the machine after the backup. ${rebootNote(carriedBoot)}`;
    await buildFixtureLedger([
      {
        task_id: taskId,
        tenant_id: 't-reboot-carried',
        source: 'text',
        transcript: null,
        request_text: request,
        state: 'routed',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 60_000, now),
      },
    ]);

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      { loadVoiceInboxModules: async () => fakeVoiceInboxModules(), bootTimeMs: now - 60_000 }
    );

    assert.equal(result.touched, 1);
    const queued = readRouteQueueLines().filter((l) => l.task_id === taskId);
    assert.equal(queued.length, 1);
    const text = queued[0].text as string;
    assert.equal(
      text.split(REBOOT_DONE_MARKER).length - 1,
      1,
      'the carried marker stays exactly once — the note is not doubled'
    );
    const minutes = Math.floor((DEFAULT_ROUTED_STALE_MS + 60_000) / 60_000);
    const reason = `No helper picked this up for ${minutes} minutes, so it was placed here automatically`;
    const expected = `[Voice task ${taskId} routed from inbox — reason: ${reason}] ${fakeBriefBlock(taskId)}${request}.`;
    assert.equal(text, expected, 'byte-identical to the plain render — nothing appended');
  });
});

describe('reboot-note unit contract (rebootAppliesSince)', () => {
  const BOOT = 1_800_000_000_000;
  const BEFORE = new Date(BOOT - 60_000).toISOString(); // one minute before the boot
  const AFTER = new Date(BOOT + 60_000).toISOString(); // one minute after the boot

  it('applies only when both instants are finite and the boot is strictly after the start', () => {
    assert.equal(rebootAppliesSince(BEFORE, BOOT), true);
    assert.equal(rebootAppliesSince(AFTER, BOOT), false);
    assert.equal(rebootAppliesSince(new Date(BOOT).toISOString(), BOOT), false, 'boot == start is not strictly after');
  });

  it('garbage or missing start reads false; a missing boot reads false; it never throws', () => {
    assert.equal(rebootAppliesSince(undefined, BOOT), false);
    assert.equal(rebootAppliesSince('', BOOT), false);
    assert.equal(rebootAppliesSince('not-a-date', BOOT), false);
    assert.equal(rebootAppliesSince(BEFORE, undefined), false);
    assert.doesNotThrow(() => rebootAppliesSince(undefined, undefined));
  });

  it('the note text keeps its pinned shape (marker inside, one line)', () => {
    const note = rebootNote(BOOT);
    assert.ok(note.startsWith('The machine itself rebooted at '));
    assert.ok(note.includes(REBOOT_DONE_MARKER));
    assert.ok(note.endsWith('close the task.'));
    assert.equal(note.includes('\n'), false, 'ONE line — it lives inside a head line');
  });
});
