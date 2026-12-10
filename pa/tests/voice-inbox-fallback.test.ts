import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, utimesSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import Database from 'better-sqlite3';
import { createTempPaHome, cleanup } from './helpers.js';
import { repoRootFromModule } from '../src/lib/git-root.js';
import { busRepoSlug } from '../src/lib/observations.js';
import { flushLog } from '../src/lib/log.js';
import { addWorkerPid, adoptOrphanedWorkers } from '../src/worker-pids.js';
import { killProcessTree, _resetSnapshotCacheForTest } from '../src/process-tree.js';
import { voiceInboxLedgerPath } from '../src/lib/voice-inbox-ledger.js';
import {
  runVoiceInboxFallback,
  selectStuckTasks,
  resolveTarget,
  resolveTargetDetailed,
  readFallbackAppConfig,
  DEFAULT_TRANSCRIBING_STALE_MS,
  DEFAULT_RECEIVED_STALE_MS,
  DEFAULT_ROUTED_STALE_MS,
  DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS,
  DEFAULT_AWAITING_DEAD_DISPATCH_STALE_MS,
  DEFAULT_THREAD_LIVE_STALE_MS,
  DEFAULT_REROUTE_MAX_LAPS,
  liveThreadCoversTask,
  topicThreadsStorePath,
  NEVER_ROUTED_FAILED_REASON,
  DEFAULT_MIN_AUDIO_BYTES,
  DEFAULT_TRANSCRIBE_INFRA_MAX_ATTEMPTS,
  DEFAULT_TRANSCRIBE_INFRA_WINDOW_MS,
  freshestSupervisionAgeMs,
  voiceInboxFallbackJob,
  type TranscribeEnvelope,
  type VoiceInboxFallbackDeps,
  type VoiceInboxModules,
} from '../src/lib/maintenance/jobs/voice-inbox-fallback.js';
import * as fallbackJob from '../src/lib/maintenance/jobs/voice-inbox-fallback.js';
import { type VoiceInboxBriefingModule } from '../src/lib/voice-inbox-transcribe.js';
import {
  transcribeVoiceInboxTask,
  acquireTranscribeClaim,
  defaultRunScript,
  findAudioFile,
  fileSize,
} from '../src/lib/voice-inbox-transcribe.js';
import {
  buildVoiceRouteRetryMessage,
  returnVoiceTaskForRouting,
  voiceInboxRouteRetryPendingIds,
  VOICE_ROUTE_RETRY_REASON,
  VOICE_ROUTE_RETRY_REQUEST_MAX_CHARS,
} from '../src/lib/voice-inbox-route-retry.js';
import {
  markTopicLaneStalled,
  clearTopicLaneStall,
  _resetTopicLaneHealthForTest,
} from '../src/lib/topic-lane-health.js';
import { _setDefaultProbeForTest } from '../src/lib/voice-inbox-transcribe.js';
import { readTopicRegistry, resolveConversationChannel, type TopicRegistryEntry } from '../src/lib/topic-registry.js';

// Interpreter preflight is covered by voice-inbox-transcribe-preflight.test.ts; keep this suite from
// spawning a real python per transcription attempt.
_setDefaultProbeForTest(async () => ({ ok: true }));

let tempDir: string;
let repoRoot: string;

// Fixture topology: one chat, inbox topic at thread 42, general-knowledge at
// thread 0 (the deterministic default target), and an unrelated topic at
// thread 555 that a task is already routed to (the stale-routed scenario).
const CHAT_ID = -1009999999999;
const INBOX_TOPIC = `${CHAT_ID}_42`;
const GENERAL_KNOWLEDGE_TOPIC = `${CHAT_ID}_0`;
const OTHER_TOPIC = `${CHAT_ID}_555`;

beforeEach(async () => {
  tempDir = await createTempPaHome();
  repoRoot = await repoRootFromModule(__filename);
  // WP-E collapse-episode state is module-level (the production runner is one
  // long-lived catchup-loop process); clear it so every test starts a fresh
  // episode. Optional call so the reference compiles against a pre-fix build.
  (fallbackJob as { resetCollapseEpisodeForTest?: () => void }).resetCollapseEpisodeForTest?.();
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
    `voice_inbox:\n  inbox_topic: "${INBOX_TOPIC}"\n`,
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
 * A pa unit test must not depend on another package's build artifact: this
 * used to dynamically `import()` voice-inbox's compiled dist/ledger.js to
 * build the fixture schema, which made every test in this file fail in a
 * clean worktree/CI where projects/voice-inbox is never built (fixed
 * 2026-09-09, AI-214 follow-up F-A gate fix — the fallback job's own
 * production code keeps the equivalent dynamic import behind the injectable
 * `loadVoiceInboxModules` seam; see the "fails open" test below).
 *
 * FIXTURE_SCHEMA_SQL is a hand-copy of
 * projects/voice-inbox/src/ledger.ts's `LEDGER_SCHEMA_SQL` (schema v25,
 * verified current 2026-11-14) — READ, never imported. If that schema
 * changes, this copy must move with it in the same wave (same discipline as
 * the buildTargetInjectionText / EXPECTED_TARGET_TEXT triple-copy documented
 * in projects/voice-inbox/CLAUDE.md). The copy has drifted twice, both times
 * with the same signature (route_task.py does SELECT * then indexes the new
 * columns, so every test routing through the real script fails with
 * scriptExit 1): the feedback long-press wave (schema v7/v8, feedback_about +
 * result_short + conversation_shares) landed without bumping it, and the
 * v19/v20 renumber window (abac332 device_* columns, 1a18d40
 * router_confidence) did it again — 7 received-route tests red with
 * IndexError on task["device_os"] until this copy caught up (AI-405). The
 * v25 SSO window (google_sub/google_email/role + tenants_google_sub, landed
 * 2026-11-14) made the AI-405 guard itself the catcher.
 */
const FIXTURE_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS tenants (
  tenant_id        TEXT PRIMARY KEY,
  telegram_user_id INTEGER NOT NULL UNIQUE,
  telegram_chat_id INTEGER NOT NULL,
  display_name     TEXT,
  created_at       TEXT NOT NULL,
  google_sub       TEXT,                      -- v25 (SSO login, 2026-11-14): the bound Google account's subject id ('sub' claim); NULL = paired-only tenant
  google_email     TEXT,                      -- v25 (SSO login, 2026-11-14): the bound account's verified email (the allowlist match); NULL = paired-only tenant
  role             TEXT NOT NULL DEFAULT 'operator'  -- v25 (SSO login, 2026-11-14): 'operator' | 'member' — member-role tenants get 403 on the operator surfaces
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
  device_os       TEXT,                      -- v19 — route_task.py indexes task["device_os"] (AI-405)
  device_install  TEXT,                      -- v19
  device_timezone TEXT,                      -- v19
  device_locale   TEXT,                      -- v19
  router_confidence TEXT,                    -- v20
  router_decline  TEXT,                      -- v21 — route_task.py writes it in the routed transition (AI-405)
  router_resume   TEXT,                      -- v22 — task_telemetry.py writes it from PA_ROUTING_RESUME (2026-10-19)
  router_operator_select TEXT,               -- v24 — task_telemetry.py writes it from PA_ROUTING_OPERATOR_SELECT ('operator' | 'overridden')
  manual_select   TEXT,                      -- v24 — the conversation's pick, snapshotted RAW from conversation_meta at createTask (operator model select, 2026-11-13); NULL = Auto
  last_heartbeat_at TEXT,                    -- v30 — last proof of life from the task's run (task_telemetry.py)
  router_model_source TEXT                    -- v31 - why the model was picked for the task (prompt-model-steering)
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
  conversation_id TEXT PRIMARY KEY,           -- v5: the conversation's root task_id ('vi-<12 hex>')
  tenant_id       TEXT NOT NULL,
  title           TEXT,                       -- v5: worker-set noun phrase, <=60 chars; NULL means the client derives one
  recap           TEXT,                       -- v5: worker-set state sentences, <=400 chars; NULL means the client derives one
  next_action     TEXT,                       -- v5: worker-set action line, <=200 chars; NULL means none
  updated_at      TEXT NOT NULL,
  viewed_at       TEXT,                       -- v14: ISO Z time the operator first viewed the current answer; NULL = never viewed. Written only by POST /conversations/:id/viewed and the v14 migration
  title_updated_at TEXT,                      -- sticky summary lines: ISO Z time the stored title last actually changed (setConversationMeta's gates); NULL = never rewritten
  recap_updated_at TEXT,                      -- sticky summary lines: ISO Z time the stored recap last actually changed (setConversationMeta's gates); NULL = never rewritten
  manual_select   TEXT,                       -- v24 — the operator's model pick for the conversation, raw JSON-TEXT as validated by the PUT endpoint (operator model select, 2026-11-13); NULL = Auto
  pinned_at       TEXT,                       -- v29 — the operator's pin time (pinned conversations, 2026-11-30); NULL = not pinned
  forked_from     TEXT,                       -- v30 — the conversation this one was forked from; NULL = not a fork
  recap_refresh_at TEXT                       -- v30 — when the recap became due for a refresh; NULL = none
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
  token      TEXT PRIMARY KEY,               -- base64url(randomBytes(32)); stored raw by deliberate design (the conversation_shares precedent — a short-lived passive grant, not account auth)
  tenant_id  TEXT NOT NULL,
  task_id    TEXT NOT NULL,
  file_name  TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL                   -- ISO-8601 Z; mint time + ATTACHMENT_DOWNLOAD_TTL_SECONDS
);
CREATE INDEX IF NOT EXISTS attachment_download_tokens_purge
  ON attachment_download_tokens(task_id, expires_at);
CREATE TABLE IF NOT EXISTS task_client_requests (
  tenant_id         TEXT NOT NULL,
  client_request_id TEXT NOT NULL,           -- v23: the creating client's idempotency key for ONE send; the retry of that send carries the same value
  task_id           TEXT NOT NULL REFERENCES tasks(task_id),
  created_at        TEXT NOT NULL            -- ISO-8601 Z; the created task's created_at
);
CREATE UNIQUE INDEX IF NOT EXISTS task_client_requests_key
  ON task_client_requests(tenant_id, client_request_id);
CREATE TABLE IF NOT EXISTS followups (
  task_id         TEXT PRIMARY KEY REFERENCES tasks(task_id), -- v26: the follow-up's own task
  tenant_id       TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  seq             INTEGER NOT NULL,        -- send order within the conversation
  requested       TEXT NOT NULL,           -- auto | queue | redirect | ask | answer (the operator's pick)
  kind            TEXT,                    -- queue | redirect | ask | answer (decided)
  decided_by      TEXT,                    -- operator | brain | fallback
  rung            TEXT,                    -- typesafe | model | groq (which model answered)
  confidence      REAL,
  reason          TEXT,                    -- <= 4 plain words, shown on an automatic decision
  state           TEXT NOT NULL,           -- new | deciding | decided | queued | redirect_waiting | redirecting | redirected | picked_up | answering | answered | answered_input | released | removed | failed
  version         INTEGER NOT NULL DEFAULT 1,
  lease_until     TEXT,                    -- deciding/answering lease (ISO); an expired lease may be taken over
  target_key      TEXT,                    -- lane key (0_<n>)
  target_record   TEXT,                    -- t-<n>
  target_run_seq  INTEGER,                 -- the run a redirect stops
  target_dispatch TEXT,                    -- that run's dispatch id (proof of identity)
  target_task     TEXT,                    -- the turn an Ask describes / the task an Answer answers
  undo_until      TEXT,                    -- automatic redirect: the undo window's end (ISO)
  continued_on    TEXT,                    -- JSON {from, to} when a redirect continued on another CLI
  answer_json     TEXT,                    -- Ask: {ack, source, by}
  attempts        INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS followups_conv ON followups(tenant_id, conversation_id, seq);
CREATE INDEX IF NOT EXISTS followups_open ON followups(state);
CREATE TABLE IF NOT EXISTS followup_actions (
  action_id  TEXT NOT NULL,                -- v26: the client's idempotency key for ONE tap
  tenant_id  TEXT NOT NULL,
  task_id    TEXT NOT NULL,
  action     TEXT NOT NULL,
  result     TEXT NOT NULL,                -- JSON response body returned for a repeat
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, action_id)       -- scoped per tenant: another tenant's id never collides
);
CREATE TABLE IF NOT EXISTS todos (
  id          TEXT PRIMARY KEY,             -- v27: 'td-<12 hex>' server-minted
  tenant_id   TEXT NOT NULL REFERENCES tenants(tenant_id),
  text        TEXT NOT NULL,                -- v27: trimmed, 1..500 chars
  done        INTEGER NOT NULL DEFAULT 0,   -- v27: 0 = active, 1 = done
  created_at  TEXT NOT NULL,                -- v27: ISO-8601 Z, server-stamped
  updated_at  TEXT NOT NULL                 -- v27: ISO-8601 Z, server-stamped
);
CREATE INDEX IF NOT EXISTS todos_tenant ON todos(tenant_id, created_at);
CREATE TABLE IF NOT EXISTS conversation_notes (
  note_id         TEXT PRIMARY KEY,             -- v28: 'cn-<12 hex>' server-minted
  tenant_id       TEXT NOT NULL,
  conversation_id TEXT NOT NULL,                -- v28: the conversation's root task_id
  text            TEXT NOT NULL,                -- v28: markdown, trimmed, 1..2000 chars
  source          TEXT NOT NULL CHECK (source IN ('auto','you','ask')),
  edited          INTEGER NOT NULL DEFAULT 0,   -- v28: 1 once the operator edited the text
  pinned          INTEGER NOT NULL DEFAULT 0,   -- v28: 1 while pinned
  status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','dismissed')),
  source_task_id  TEXT,                         -- v28: the turn the note came from; NULL = unknown
  source_ask_id   TEXT,                         -- v28: the ask the note was saved from; NULL = none
  version         INTEGER NOT NULL DEFAULT 1,   -- v28: bumped on every write (compare-and-set)
  created_at      TEXT NOT NULL,                -- v28: ISO-8601 Z
  updated_at      TEXT NOT NULL,                -- v28: ISO-8601 Z
  locked          INTEGER NOT NULL DEFAULT 0    -- 1 = the assistant never changes this note
);
CREATE INDEX IF NOT EXISTS conversation_notes_conv ON conversation_notes(tenant_id, conversation_id, status);
CREATE TABLE IF NOT EXISTS conversation_asks (
  ask_id            TEXT PRIMARY KEY,           -- v28: 'ca-<12 hex>' server-minted
  tenant_id         TEXT NOT NULL,
  conversation_id   TEXT NOT NULL,
  seq               INTEGER NOT NULL,           -- v28: order within the conversation's side thread, from 1
  origin            TEXT NOT NULL CHECK (origin IN ('thread','busy')),
  task_id           TEXT,                       -- v28: the busy-time Ask's own follow-up task; NULL for a thread ask
  question          TEXT NOT NULL,              -- v28: trimmed, 1..2000 chars
  question_source   TEXT NOT NULL DEFAULT 'typed' CHECK (question_source IN ('typed','spoken')),
  state             TEXT NOT NULL CHECK (state IN ('answering','answered','failed')),
  lease_until       TEXT,                       -- v28: ISO; an expired lease may be taken over
  attempts          INTEGER NOT NULL DEFAULT 0,
  last_error        TEXT,                       -- v28: plain-language failure shown to the operator
  answer            TEXT,
  ack               INTEGER NOT NULL DEFAULT 0, -- v28: 1 = a thanks-only busy-time Ask
  answered_by       TEXT,                       -- v28: 'model' | 'groq' | 'template'
  source_line       TEXT,
  usage_json        TEXT,                       -- v28: token counts incl. cache reads/writes, latency
  client_request_id TEXT,                       -- v28: the client's idempotency key for one send
  created_at        TEXT NOT NULL,
  answered_at       TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS conversation_asks_conv ON conversation_asks(tenant_id, conversation_id, seq);
CREATE UNIQUE INDEX IF NOT EXISTS conversation_asks_client ON conversation_asks(tenant_id, client_request_id) WHERE client_request_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS conversation_notes_state (
  tenant_id         TEXT NOT NULL,
  conversation_id   TEXT NOT NULL,
  cursor_event_id   INTEGER NOT NULL DEFAULT 0, -- v28: newest finished-turn task.completed event folded into the notes
  refresh_state     TEXT NOT NULL DEFAULT 'idle' CHECK (refresh_state IN ('idle','due','running','failed')),
  due_at            TEXT,
  lease_until       TEXT,
  attempts          INTEGER NOT NULL DEFAULT 0,
  last_error        TEXT,
  last_refreshed_at TEXT,
  digest_text       TEXT,                       -- v28: the stored worker-prompt digest; NULL or '' = none
  digest_updated_at TEXT,
  version           INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, conversation_id)
);`;

/** Opens (creating if needed) a real ledger.sqlite fixture built directly
 *  with better-sqlite3 — same WAL/busy_timeout convention as the app's own
 *  openLedger, schema applied from FIXTURE_SCHEMA_SQL above. Caller closes
 *  the handle before any subprocess touches the same file. */
function openFixtureLedger(): Database.Database {
  const dbPath = voiceInboxLedgerPath();
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('busy_timeout = 3000');
  db.pragma('journal_mode = WAL');
  db.exec(FIXTURE_SCHEMA_SQL);
  return db;
}

/**
 * Fakes for the two voice-inbox-package accessors `handleStaleRouted`
 * dynamically imports via the job's own injectable `loadVoiceInboxModules`
 * seam (never the real dist/ledger.js + dist/bridge-writer.js). Writes real
 * rows into the real db handle / queue file the job hands it, so the
 * assertions still read back genuine state — only the two functions'
 * INTERNAL behaviour is faked; voice-inbox's own test suite owns proving
 * that transitionTask/appendRouteEntry are correct.
 */
/** AI-404: the device segment the REAL bridge-writer renders, byte-exactly
 *  (projects/voice-inbox/src/bridge-writer.ts buildDeviceSegment — its twin
 *  route_task.py build_device_segment and both goldens own the wording; this
 *  copy exists so the fake builder below can render it the way the producer
 *  does. DF4 pins the producer's key names against the columns pa threads). */
const FAKE_DEVICE_SEGMENT = "Asked from the operator's device: Android, the installed app (not the browser), timezone Asia/Kolkata, locale en-IN. ";

/** One recorded `buildTargetInjectionText` input (AI-404). */
interface BuilderInput {
  taskId: string;
  requestText: string;
  reason: string;
  repoRoot: string;
  conversationBriefing?: string;
  device?: { device_os: string | null; device_install: 'app' | 'browser' | null; device_timezone: string | null; device_locale: string | null };
}

/** The producer's rendering, mirrored (AI-404): absent device renders '', so a
 *  metadata-less task's bytes are unchanged. DF4 pins the key names. */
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

/** The four device values the AI-404 tests put on a fixture task. */
const DEVICE = {
  device_os: 'Android',
  device_install: 'app' as const,
  device_timezone: 'Asia/Kolkata',
  device_locale: 'en-IN',
};

/** The fake briefing block the fake `buildConversationBriefing` renders — the
 *  REAL head shape for the REQUESTED conversation's own id, not a bare token
 *  and not a hard-coded foreign id: the WP3 composed-entry gate matches a full
 *  head line for the task's OWN conversation id, so a fixture block carrying a
 *  foreign id would — correctly — trip the refusal (a fixture that lies about
 *  the producer, the inert-check trap). */
const fakeBriefBlock = (conversationId: string): string =>
  `Conversation so far (${conversationId}): 2 earlier turn(s), oldest first.\nBRIEFING\n`;

function fakeVoiceInboxModules(recorder?: { inputs: BuilderInput[] }): VoiceInboxModules {
  // WP2 2026-10-19: the fallback now composes with the producer's REAL
  // budget/floor/clamp members, so the fake carries them verbatim — hand
  // copies of conversation-briefing.ts's pure functions (a moved constant
  // fails vi's own gates first; same maintenance contract as
  // FAKE_DEVICE_SEGMENT). WP3 2026-10-19: those members live on the shared
  // `VoiceInboxBriefingModule` now (the local structural cast is gone), and
  // the fake renders the briefing head for the REQUESTED conversation's own
  // id — the WP3 presence gate matches own-id head lines only.
  const briefing: VoiceInboxBriefingModule = {
    CONVERSATION_BRIEFING_MIN: 200,
    buildConversationBriefing(_db, _tenantId, options) {
      return fakeBriefBlock(options.conversationId);
    },
    // REAL math (hand copy of briefingBudget + ROUTE_TEXT_MAX = 3950): the
    // generous `return 1200` fake could never reproduce the long-request
    // budget collapse the WP2 fix exists for.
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
        // Mirror of the real ledger's awaiting_input -> non-running ask cleanup
        // (projects/voice-inbox/src/ledger.ts:2193-2198): a replayed awaiting
        // task's pending asks can never be answered — the fake must expire
        // them exactly like production, or VF-A1's ask-expiry assertion reads
        // a fixture that lies about the contract.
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
        // WP-C (telegram-rehome wave, 2026-11-16): channel-aware like the REAL
        // producer (bridge-writer.ts resolveQueueTarget) — a pwa-channel
        // target's line lands in the pwa sibling file next to queuePath;
        // telegram stays on queuePath itself. The demotion arms are NOT
        // mirrored (no test here sets a channels: block). Fixtures with
        // negative chat ids / absent registry entries resolve telegram, so
        // every pre-WP-C test's landing file is unchanged.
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
        // Read `device` through a locally widened alias so this fake compiles
        // against the pre-AI-404 interface too (the RED must be behavioural,
        // not a compile error): the field is exactly the one Edit 1 adds.
        const passed = input as BuilderInput;
        recorder?.inputs.push(passed);
        const device = renderFakeDeviceSegment(passed.device);
        return `[Voice task ${input.taskId} routed from inbox — reason: ${input.reason}] ${input.conversationBriefing ?? ''}${input.requestText}.${device}`;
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
  /** WP2 2026-10-19: defaults to the task id (self-rooted, createTask's
   *  default); set it to a sibling's id to model a task that CONTINUES a
   *  conversation — the composed-entry gate keys on prior turns. */
  conversation_id?: string;
  created_at: string;
  updated_at: string;
  /** v19 device metadata (AI-404) — absent/NULL renders no device segment. */
  device_os?: string | null;
  device_install?: 'app' | 'browser' | null;
  device_timezone?: string | null;
  device_locale?: string | null;
}

// Module-level tenant sequence: telegram_user_id is UNIQUE across the whole
// tenants table, and buildFixtureLedger may be called more than once per test
// (e.g. two single-tenant calls building a killed pair + a dead pair). A
// per-call index would collide both calls on 10_000, silently dropping the
// second tenant via INSERT OR IGNORE and FK-failing its task inserts.
let tenantUserIdSeq = 10_000;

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
       (task_id, tenant_id, source, transcript, request_text, state, routed_to, created_at, updated_at, conversation_id, device_os, device_install, device_timezone, device_locale)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
        t.conversation_id ?? t.task_id, // self-rooted by default, matching createTask's default
        t.device_os ?? null,
        t.device_install ?? null,
        t.device_timezone ?? null,
        t.device_locale ?? null
      );
    }
  } finally {
    db.close();
  }
}

function writeAudioFile(taskId: string, bytes: number): void {
  const dir = join(tempDir, 'voice-inbox', 'files', taskId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'audio.webm'), Buffer.alloc(bytes, 1));
}

/** OS-truth readers canned for one test: `alivePids` answers the dead-dispatch
 *  decision's prong 1 (registry pids against the OS), `cmdlinePids` becomes
 *  prong 2's command-line scan hits. Module-scope: used by the dead-dispatch
 *  AND the stuck-placement-alert describes. Never touches the real OS. */
function cannedOsReads(alivePids: number[] = [], cmdlinePids: number[] = []) {
  return {
    areProcessesAliveFn: async (pids: number[]) =>
      new Map(pids.map((p) => [p, alivePids.includes(p)])),
    findProcessesByCommandLineFn: async (needle: string) =>
      cmdlinePids.map((pid) => ({ pid, cmdline: `python worker --dispatch ${needle}` })),
    // Observation-layer live dispatches: empty by default so a test never reads
    // the real machine's live sessions (override per test).
    liveDispatchIdsFn: async () => new Set<string>(),
  };
}

/** Kill-path doubles for t-32: records kills/removals; a "successful" kill
 *  removes the pid from the given live sets so a later areProcessesAliveFn
 *  recheck genuinely sees it dead (a static canned map would make every
 *  recheck vacuously report a survivor — the inert-check trap). */
function killRecorder(...liveSets: number[][]) {
  const killed: number[] = [];
  const removed: number[] = [];
  return {
    killProcessFn: (pid: number) => {
      killed.push(pid);
      for (const set of liveSets) {
        const i = set.indexOf(pid);
        if (i >= 0) set.splice(i, 1);
      }
    },
    removeWorkerPidFn: async (pid: number) => {
      removed.push(pid);
    },
    killed,
    removed,
  };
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

function readRouteQueueLines(): any[] {
  const path = join(tempDir, 'voice-inbox', 'route-queue.jsonl');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l));
}

/** The pwa sibling of route-queue.jsonl — where the REAL producer
 *  (bridge-writer resolveQueueTarget) writes a pwa-channel target's line
 *  (WP-C, telegram-rehome wave 2026-11-16). */
function readRouteQueuePwaLines(): any[] {
  const path = join(tempDir, 'voice-inbox', 'route-queue-pwa.jsonl');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l));
}

/** Seeds N prior task.rerouted events for one task — the replay counter the
 *  stuck-placement threshold reads. Direct-SQL seeding is this file's
 *  established idiom (claimTask/setDispatchId below do the same for columns). */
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

/** Seeds an ordered event sequence for one task — kinds in array order land
 *  with strictly ascending timestamps, so "newest" and "consecutive since the
 *  last other-kind event" assertions read a real ordering, not wall-clock
 *  luck. Same direct-SQL idiom as seedRerouteEvents. */
function seedEventSequence(
  taskId: string,
  tenantId: string,
  events: Array<{ kind: string; payload?: Record<string, unknown> }>,
  endMsAgo = 60_000
): void {
  const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
  try {
    const base = Date.now() - endMsAgo;
    const insert = db.prepare(
      `INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)
       VALUES (?, ?, ?, ?, NULL, ?, ?)`
    );
    events.forEach((e, i) => {
      insert.run(
        tenantId,
        taskId,
        `s-${randomBytes(6).toString('hex')}`,
        e.kind,
        JSON.stringify(e.payload ?? {}),
        new Date(base + i * 1000).toISOString()
      );
    });
  } finally {
    db.close();
  }
}

/** Seeds N prior NON-TERMINAL infra-attempt markers — task.failed events with
 *  payload code 'infra' on a still-transcribing task (AI-239). Same direct-SQL
 *  idiom as seedRerouteEvents. */
function seedInfraMarkerEvents(taskId: string, tenantId: string, count: number, tsMs?: number): void {
  if (count <= 0) return;
  const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
  try {
    const insert = db.prepare(
      `INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)
       VALUES (?, ?, ?, 'task.failed', NULL, ?, ?)`
    );
    for (let i = 0; i < count; i += 1) {
      insert.run(
        tenantId,
        taskId,
        `s-${randomBytes(6).toString('hex')}`,
        JSON.stringify({ reason: `transcription failed (other): attempt ${i + 1}`, code: 'infra' }),
        new Date(tsMs ?? Date.now()).toISOString()
      );
    }
  } finally {
    db.close();
  }
}

/** A notifyFn double recording every call. Typed through the job's own deps
 *  interface (notify.ts does not export NotifyOpts) so the spy's parameters
 *  stay signature-compatible under strict mode. */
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

describe('voice-inbox-fallback: pure helpers', () => {
  it('resolveTarget: keyword table wins over the default', () => {
    const cfg = { inboxTopic: INBOX_TOPIC, keywordTopics: { invoice: OTHER_TOPIC } };
    assert.equal(resolveTarget('please find my invoice from march', cfg), OTHER_TOPIC);
  });

  it('resolveTarget: falls back to <inboxChat>_0 with an empty keyword table', () => {
    const cfg = { inboxTopic: INBOX_TOPIC, keywordTopics: {} };
    assert.equal(resolveTarget('anything at all', cfg), GENERAL_KNOWLEDGE_TOPIC);
  });

  it('readFallbackAppConfig: empty/missing config.yaml yields no inbox topic and an empty table', () => {
    const cfg = readFallbackAppConfig();
    assert.deepEqual(cfg, { keywordTopics: {} });
  });
});

describe('voice-inbox-fallback: registry shape', () => {
  it('is non-destructive with no retention targets and never sheds', () => {
    assert.equal(voiceInboxFallbackJob.host, 'pa');
    assert.equal(voiceInboxFallbackJob.destructive, false);
    assert.deepEqual(voiceInboxFallbackJob.targets, []);
    assert.equal(voiceInboxFallbackJob.shedWhenDegraded, false);
  });
});

describe('voice-inbox-fallback: job run', () => {
  it('places a sub-floor transcribing task as transcribe_failed WITHOUT ever calling the transcribe seam', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-000000000001',
        tenant_id: 't-tiny',
        source: 'voice',
        transcript: null,
        request_text: '(voice recording)',
        state: 'transcribing',
        created_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 4 * 60_000, now),
        updated_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 4 * 60_000, now),
      },
    ]);
    writeAudioFile('vi-000000000001', 100); // well under the 8 KB floor

    let transcribeCalls = 0;
    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      { transcribeFn: async (): Promise<TranscribeEnvelope> => { transcribeCalls += 1; return { ok: true, text: 'unused' }; } }
    );

    assert.equal(transcribeCalls, 0, 'the size floor must short-circuit before the transcribe seam is ever invoked');
    assert.equal(result.touched, 1);
    const row = readTaskRow('vi-000000000001');
    assert.equal(row.state, 'transcribe_failed');
    const events = readEvents('vi-000000000001');
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'task.failed');
    const payload = JSON.parse(events[0].payload_json);
    assert.match(payload.reason, /8192-byte floor/);
    assert.match(payload.reason, /deterministic fallback/);
    assert.equal(payload.code, 'too_short'); // AI-223: sub-floor is coded so the PWA hides it
  });

  it('AI-223: an empty transcript is coded too_short, a genuine transcription error is NOT', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-000000000005',
        tenant_id: 't-empty',
        source: 'voice',
        transcript: null,
        request_text: '(voice recording)',
        state: 'transcribing',
        created_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 4 * 60_000, now),
        updated_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 4 * 60_000, now),
      },
      {
        task_id: 'vi-000000000006',
        tenant_id: 't-realerr',
        source: 'voice',
        transcript: null,
        request_text: '(voice recording)',
        state: 'transcribing',
        created_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 4 * 60_000, now),
        updated_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 4 * 60_000, now),
      },
    ]);
    // Both well over the 8 KB floor — the code must come from the transcribe
    // outcome, not the byte-floor branch, for this test to mean anything.
    writeAudioFile('vi-000000000005', DEFAULT_MIN_AUDIO_BYTES + 5000);
    writeAudioFile('vi-000000000006', DEFAULT_MIN_AUDIO_BYTES + 5000);

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        transcribeFn: async (audioPath): Promise<TranscribeEnvelope> => {
          if (audioPath.includes('vi-000000000005')) return { ok: true, text: '   ' }; // empty after trim
          return { ok: false, error_code: 'network_error', error: 'timeout' };
        },
      }
    );

    assert.equal(result.touched, 2);

    const emptyEvents = readEvents('vi-000000000005');
    assert.equal(emptyEvents.length, 1);
    const emptyPayload = JSON.parse(emptyEvents[0].payload_json);
    assert.match(emptyPayload.reason, /empty transcript/);
    assert.equal(emptyPayload.code, 'too_short');

    const realErrEvents = readEvents('vi-000000000006');
    assert.equal(realErrEvents.length, 1);
    const realErrPayload = JSON.parse(realErrEvents[0].payload_json);
    assert.match(realErrPayload.reason, /transcription failed/);
    // AI-239: an infra-class failure is a NON-TERMINAL marker — the event
    // carries code 'infra' (never too_short — that is the audio-unusable code)
    // and the task stays transcribing for the next tick's retry.
    assert.equal(realErrPayload.code, 'infra', 'an infra-class error is coded infra, not too_short');
    assert.equal(readTaskRow('vi-000000000006').state, 'transcribing');
  });

  it('AI-425: a blank fallback-engine transcript is retried (infra), a primary-engine blank stays terminal (too_short)', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-000000000007',
        tenant_id: 't-fallback-blank',
        source: 'voice',
        transcript: null,
        request_text: '(voice recording)',
        state: 'transcribing',
        created_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 4 * 60_000, now),
        updated_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 4 * 60_000, now),
      },
      {
        task_id: 'vi-000000000008',
        tenant_id: 't-primary-blank',
        source: 'voice',
        transcript: null,
        request_text: '(voice recording)',
        state: 'transcribing',
        created_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 4 * 60_000, now),
        updated_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 4 * 60_000, now),
      },
    ]);
    // Both well over the 8 KB floor — the code must come from the transcribe
    // outcome, not the byte-floor branch, for this test to mean anything.
    writeAudioFile('vi-000000000007', DEFAULT_MIN_AUDIO_BYTES + 5000);
    writeAudioFile('vi-000000000008', DEFAULT_MIN_AUDIO_BYTES + 5000);

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        transcribeFn: async (audioPath): Promise<TranscribeEnvelope> => {
          if (audioPath.includes('vi-000000000007')) return { ok: true, text: '   ', engine: 'deepgram', fallback_from: 'groq' };
          return { ok: true, text: '   ', engine: 'groq', fallback_from: null };
        },
      }
    );

    assert.equal(result.touched, 2);

    // Blank from a fallback engine after the primary failed is NOT evidence of
    // silence — it is an infra-class attempt: non-terminal, task stays
    // transcribing for the next tick's retry.
    const fallbackEvents = readEvents('vi-000000000007');
    assert.equal(fallbackEvents.length, 1);
    assert.equal(fallbackEvents[0].kind, 'task.failed');
    const fallbackPayload = JSON.parse(fallbackEvents[0].payload_json);
    assert.equal(fallbackPayload.code, 'infra');
    assert.match(fallbackPayload.reason, /empty transcript from fallback engine/);
    assert.equal(readTaskRow('vi-000000000007').state, 'transcribing');

    // A blank from the PRIMARY engine (no fallback_from) is genuine silence —
    // terminal too_short.
    const primaryEvents = readEvents('vi-000000000008');
    assert.equal(primaryEvents.length, 1);
    assert.equal(primaryEvents[0].kind, 'task.failed');
    const primaryPayload = JSON.parse(primaryEvents[0].payload_json);
    assert.equal(primaryPayload.code, 'too_short');
    assert.equal(readTaskRow('vi-000000000008').state, 'transcribe_failed');
  });

  it('AI-239: at the infra-attempt cap the task goes terminal transcribe_failed with code infra and the operator is paged — WITHOUT calling the transcribe seam', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-000000000008',
        tenant_id: 't-infra-cap',
        source: 'voice',
        transcript: null,
        request_text: '(voice recording)',
        state: 'transcribing',
        created_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 4 * 60_000, now),
        updated_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 4 * 60_000, now),
      },
    ]);
    writeAudioFile('vi-000000000008', DEFAULT_MIN_AUDIO_BYTES + 5000);
    seedInfraMarkerEvents('vi-000000000008', 't-infra-cap', DEFAULT_TRANSCRIBE_INFRA_MAX_ATTEMPTS);
    const { notifyFn, calls } = recordingNotifyFn();

    let transcribeCalls = 0;
    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn,
        transcribeFn: async (): Promise<TranscribeEnvelope> => {
          transcribeCalls += 1;
          return { ok: false, error_code: 'other', error: 'should never be reached' };
        },
      }
    );

    assert.equal(transcribeCalls, 0, 'the bound check runs BEFORE the transcribe seam — no API burn past the cap');
    assert.equal(result.touched, 1);
    assert.equal(readTaskRow('vi-000000000008').state, 'transcribe_failed');
    const events = readEvents('vi-000000000008');
    assert.equal(events.length, DEFAULT_TRANSCRIBE_INFRA_MAX_ATTEMPTS + 1);
    const terminal = JSON.parse(events[events.length - 1].payload_json);
    assert.equal(terminal.code, 'infra');
    assert.match(terminal.reason, /giving up/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].dedupKey, 'voice-inbox-transcribe-failed');
    assert.equal(calls[0].severity, 'warn');
  });

  it('AI-239: a task older than the infra window WITH a recorded marker goes terminal — but a virgin over-age task still gets one real attempt', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-000000000009',
        tenant_id: 't-infra-old',
        source: 'voice',
        transcript: null,
        request_text: '(voice recording)',
        state: 'transcribing',
        created_at: iso(DEFAULT_TRANSCRIBE_INFRA_WINDOW_MS + 10 * 60_000, now),
        updated_at: iso(DEFAULT_TRANSCRIBE_INFRA_WINDOW_MS + 10 * 60_000, now),
      },
      {
        task_id: 'vi-00000000000a',
        tenant_id: 't-virgin-old',
        source: 'voice',
        transcript: null,
        request_text: '(voice recording)',
        state: 'transcribing',
        created_at: iso(DEFAULT_TRANSCRIBE_INFRA_WINDOW_MS + 10 * 60_000, now),
        updated_at: iso(DEFAULT_TRANSCRIBE_INFRA_WINDOW_MS + 10 * 60_000, now),
      },
    ]);
    writeAudioFile('vi-000000000009', DEFAULT_MIN_AUDIO_BYTES + 5000);
    writeAudioFile('vi-00000000000a', DEFAULT_MIN_AUDIO_BYTES + 5000);
    // One recorded marker turns "old" into "retry saga" for the age bound;
    // the virgin task has none — it must still get its first attempt.
    seedInfraMarkerEvents('vi-000000000009', 't-infra-old', 1);
    const { notifyFn, calls } = recordingNotifyFn();

    const transcribed: string[] = [];
    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn,
        transcribeFn: async (audioPath): Promise<TranscribeEnvelope> => {
          transcribed.push(audioPath);
          return { ok: false, error_code: 'other', error: 'still down' };
        },
      }
    );

    // The aged task with a recorded marker is terminal — no seam call.
    assert.equal(readTaskRow('vi-000000000009').state, 'transcribe_failed');
    const events9 = readEvents('vi-000000000009');
    assert.equal(events9.length, 2);
    assert.equal(JSON.parse(events9[1].payload_json).code, 'infra');
    // The virgin over-age task is NOT failed outright — it got one real
    // attempt, which recorded a marker and left it transcribing for the next
    // tick's terminal bound.
    assert.equal(transcribed.length, 1);
    assert.ok(transcribed[0].includes('vi-00000000000a'), transcribed[0]);
    assert.equal(readTaskRow('vi-00000000000a').state, 'transcribing');
    const eventsA = readEvents('vi-00000000000a');
    assert.equal(eventsA.length, 1);
    assert.equal(JSON.parse(eventsA[0].payload_json).code, 'infra');
    assert.equal(result.touched, 2);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].dedupKey, 'voice-inbox-transcribe-failed');
  });

  it('AI-239: audio-side envelope codes (oversize, missing-file) stay terminal immediately — no marker, no retry', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-00000000000b',
        tenant_id: 't-oversize',
        source: 'voice',
        transcript: null,
        request_text: '(voice recording)',
        state: 'transcribing',
        created_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 4 * 60_000, now),
        updated_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 4 * 60_000, now),
      },
      {
        task_id: 'vi-00000000000c',
        tenant_id: 't-missing',
        source: 'voice',
        transcript: null,
        request_text: '(voice recording)',
        state: 'transcribing',
        created_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 4 * 60_000, now),
        updated_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 4 * 60_000, now),
      },
    ]);
    writeAudioFile('vi-00000000000b', DEFAULT_MIN_AUDIO_BYTES + 5000);
    writeAudioFile('vi-00000000000c', DEFAULT_MIN_AUDIO_BYTES + 5000);
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn,
        transcribeFn: async (audioPath): Promise<TranscribeEnvelope> => ({
          ok: false,
          error_code: audioPath.includes('vi-00000000000b') ? 'oversize' : 'missing-file',
          error: 'audio-side failure',
        }),
      }
    );

    assert.equal(result.touched, 2);
    for (const taskId of ['vi-00000000000b', 'vi-00000000000c']) {
      assert.equal(readTaskRow(taskId).state, 'transcribe_failed');
      const events = readEvents(taskId);
      assert.equal(events.length, 1);
      const payload = JSON.parse(events[0].payload_json);
      assert.match(payload.reason, /transcription failed/);
      assert.equal('code' in payload, false, 'audio-side failures carry no code — they surface like any terminal failure');
    }
    assert.equal(calls.length, 0, 'terminal audio-side failures are not paged — they were never retried');
  });

  it('AI-239: a marker that cannot be written (voice-inbox dist missing) leaves a young task transcribing but terminalizes an over-age one — the count bound can never engage', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-00000000000d',
        tenant_id: 't-nodist',
        source: 'voice',
        transcript: null,
        request_text: '(voice recording)',
        state: 'transcribing',
        created_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 4 * 60_000, now),
        updated_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 4 * 60_000, now),
      },
      {
        task_id: 'vi-00000000000e',
        tenant_id: 't-nodist-old',
        source: 'voice',
        transcript: null,
        request_text: '(voice recording)',
        state: 'transcribing',
        created_at: iso(DEFAULT_TRANSCRIBE_INFRA_WINDOW_MS + 10 * 60_000, now),
        updated_at: iso(DEFAULT_TRANSCRIBE_INFRA_WINDOW_MS + 10 * 60_000, now),
      },
    ]);
    writeAudioFile('vi-00000000000d', DEFAULT_MIN_AUDIO_BYTES + 5000);
    writeAudioFile('vi-00000000000e', DEFAULT_MIN_AUDIO_BYTES + 5000);
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        loadVoiceInboxModules: async () => {
          throw new Error('Cannot find module dist/ledger.js');
        },
        notifyFn,
        transcribeFn: async (): Promise<TranscribeEnvelope> => ({
          ok: false,
          error_code: 'no-engine',
          error: 'no transcription key configured',
        }),
      }
    );

    // Young task: nothing durable landed — the marker write failed open.
    assert.equal(readTaskRow('vi-00000000000d').state, 'transcribing');
    assert.equal(readEvents('vi-00000000000d').length, 0);
    // Over-age task: the marker channel is broken so the count bound can never
    // engage — the unwritten-and-over-age path terminalizes via the script.
    assert.equal(readTaskRow('vi-00000000000e').state, 'transcribe_failed');
    const eventsE = readEvents('vi-00000000000e');
    assert.equal(eventsE.length, 1);
    assert.equal(JSON.parse(eventsE[0].payload_json).code, 'infra');
    assert.match(JSON.parse(eventsE[0].payload_json).reason, /could not be recorded/);
    assert.equal(result.touched, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].dedupKey, 'voice-inbox-transcribe-failed');
  });

  it('places a real transcribing task as received via the mocked transcribe seam', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-000000000002',
        tenant_id: 't-real',
        source: 'voice',
        transcript: null,
        request_text: '(voice recording)',
        state: 'transcribing',
        created_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 4 * 60_000, now),
        updated_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 4 * 60_000, now),
      },
    ]);
    writeAudioFile('vi-000000000002', DEFAULT_MIN_AUDIO_BYTES + 5000);

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        transcribeFn: async (audioPath): Promise<TranscribeEnvelope> => {
          assert.match(audioPath, /vi-000000000002/);
          return { ok: true, text: 'the shop closes at nine', engine: 'groq' };
        },
      }
    );

    assert.equal(result.touched, 1);
    const row = readTaskRow('vi-000000000002');
    assert.equal(row.state, 'received');
    assert.equal(row.transcript, 'the shop closes at nine');
    assert.equal(row.request_text, 'the shop closes at nine');
    const events = readEvents('vi-000000000002');
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'task.transcribed');
    const payload = JSON.parse(events[0].payload_json);
    assert.equal(payload.engine, 'groq');
  });

  it('routes a stuck received task to the default place through the placement action', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-000000000003',
        tenant_id: 't-received',
        source: 'text',
        transcript: null,
        request_text: 'will it rain tomorrow',
        state: 'received',
        created_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 20 * 60_000, now),
        updated_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 20 * 60_000, now),
      },
    ]);

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 });

    assert.equal(result.touched, 1);
    const row = readTaskRow('vi-000000000003');
    assert.equal(row.state, 'routed');
    assert.equal(row.routed_to, GENERAL_KNOWLEDGE_TOPIC);
    const events = readEvents('vi-000000000003');
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'task.routed');
    const payload = JSON.parse(events[0].payload_json);
    assert.match(payload.reason, /^Sent to general-knowledge automatically — no routing judgment was available, so it went to the default place\. It waited \d+ minutes for a worker first\.$/);
    const queued = readRouteQueueLines().filter((l) => l.task_id === 'vi-000000000003');
    assert.equal(queued.length, 1);
    assert.equal(queued[0].thread_id, 0);
  });

  // Phase E (E-D10): the fuzzy word-overlap merge is retired — even an
  // IDENTICAL request from the same tenant a minute apart stays its own
  // conversation (the brain, not a word count, decides continuations).
  it('never merges a recent same-tenant task, even with an identical request', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    const staleTaskAgeMs = DEFAULT_TRANSCRIBING_STALE_MS + 26 * 60_000;
    await buildFixtureLedger([
      {
        task_id: 'vi-00000000000a',
        tenant_id: 't-no-merge',
        source: 'text',
        transcript: null,
        request_text: 'what time is the meeting tomorrow',
        state: 'received',
        created_at: iso(staleTaskAgeMs, now),
        updated_at: iso(staleTaskAgeMs, now),
      },
      {
        task_id: 'vi-00000000000b',
        tenant_id: 't-no-merge',
        source: 'text',
        transcript: null,
        request_text: 'what time is the meeting tomorrow',
        state: 'running',
        created_at: iso(staleTaskAgeMs - 60_000, now),
        updated_at: iso(staleTaskAgeMs - 60_000, now),
      },
    ]);

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 });

    assert.equal(result.touched, 1);
    const row = readTaskRow('vi-00000000000a');
    assert.equal(row.state, 'routed');
    assert.equal(row.conversation_id, 'vi-00000000000a');
    const payload = JSON.parse(readEvents('vi-00000000000a')[0].payload_json);
    assert.equal(payload.continues, undefined, 'route_task.py must not have received --continues');
  });

  it('does not clobber a task a live worker already routed between the scan and the write (race guard, vi-6cb5faaf1b74)', async () => {
    // Live incident this reproduces: selectStuckTasks snapshots a `received`
    // task, but the real (LLM) inbox worker routes it for real before this
    // job gets around to calling route_task.py — route_task.py's own state
    // gate would still accept the call (it allows re-routing FROM 'routed'
    // too, for the legitimate stale-routed replay), so without a live re-check
    // the fallback silently overwrites the worker's correct routing with its
    // own generic keyword-table default (observed: vi-7d9f91d0e907, routed by
    // an LLM worker to a specific topic, then re-routed by this job to
    // general-knowledge 5 seconds later).
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    const LIVE_WORKER_TOPIC = `${CHAT_ID}_10525`;
    await buildFixtureLedger([
      {
        task_id: 'vi-00000000000c',
        tenant_id: 't-race-guard',
        source: 'text',
        transcript: null,
        request_text: 'a request the fallback should not re-route',
        state: 'received',
        created_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 20 * 60_000, now),
        updated_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 20 * 60_000, now),
      },
    ]);

    // repoRootFn runs after selectStuckTasks's snapshot and before the
    // per-task actions — exactly the race window — so mutating the row here
    // simulates the live worker's write landing inside that window.
    const realRepoRoot = await repoRootFromModule(__filename);
    const repoRootFn = async (): Promise<string> => {
      const db = openFixtureLedger();
      try {
        db.prepare('UPDATE tasks SET state = ?, routed_to = ? WHERE task_id = ?')
          .run('routed', LIVE_WORKER_TOPIC, 'vi-00000000000c');
      } finally {
        db.close();
      }
      return realRepoRoot;
    };

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, { repoRootFn });

    assert.equal((result.detail as { received: number }).received, 0, 'the fallback must not count this as a placement it made');
    const row = readTaskRow('vi-00000000000c');
    assert.equal(row.state, 'routed');
    assert.equal(row.routed_to, LIVE_WORKER_TOPIC, "must keep the live worker's routing, not overwrite it");
    const events = readEvents('vi-00000000000c');
    assert.equal(events.length, 0, 'no task.routed event from the fallback — it never called route_task.py');
  });

  it('replays a stale routed task via transitionTask + appendRouteEntry, never hand-building the line', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-000000000004',
        tenant_id: 't-stale-routed',
        source: 'text',
        transcript: null,
        request_text: 'reminder about the electricity bill',
        state: 'routed',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 5 * 60_000, now),
      },
    ]);

    // Fakes for the two voice-inbox-package accessors the job dynamically
    // imports in production (see fakeVoiceInboxModules above) — this proves
    // the JOB's own orchestration (opens the real ledger fixture for write,
    // passes the right args, closes it, appends the real queue file) without
    // depending on projects/voice-inbox/dist being built. transitionTask's
    // and appendRouteEntry's actual internal behaviour is voice-inbox's own
    // test suite's responsibility (src/tests/ledger.test.ts, bridge-writer),
    // not this pa-side seam test's.
    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      { loadVoiceInboxModules: async () => fakeVoiceInboxModules() }
    );

    assert.equal(result.touched, 1);
    const row = readTaskRow('vi-000000000004');
    assert.equal(row.state, 'routed');
    assert.equal(row.routed_to, OTHER_TOPIC);
    // updated_at must have moved forward — this IS the idempotency signal for
    // the next tick (see the job's stale-routed staleness re-check).
    assert.ok(Date.parse(row.updated_at) > now - 60_000);
    const events = readEvents('vi-000000000004');
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'task.rerouted');
    const queued = readRouteQueueLines().filter((l) => l.task_id === 'vi-000000000004');
    assert.equal(queued.length, 1);
    assert.equal(queued[0].chat_id, CHAT_ID);
    assert.equal(queued[0].thread_id, 555);
    assert.match(queued[0].text, /routed from inbox — reason: No helper picked this up/);
  });

  it('leaves a fresh task completely untouched', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-000000000005',
        tenant_id: 't-fresh',
        source: 'voice',
        transcript: null,
        request_text: '(voice recording)',
        state: 'transcribing',
        created_at: iso(0, now),
        updated_at: iso(0, now),
      },
    ]);

    const before = readTaskRow('vi-000000000005');
    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      { transcribeFn: async (): Promise<TranscribeEnvelope> => { throw new Error('must not be called'); } }
    );

    assert.equal(result.touched, 0);
    const after = readTaskRow('vi-000000000005');
    assert.deepEqual(after, before);
    assert.deepEqual(readEvents('vi-000000000005'), []);
  });

  it('selectStuckTasks excludes tasks that carry a worker_resource', async () => {
    const now = Date.now();
    await buildFixtureLedger([
      {
        task_id: 'vi-000000000006',
        tenant_id: 't-claimed',
        source: 'text',
        transcript: null,
        request_text: 'in progress elsewhere',
        state: 'received',
        created_at: iso(DEFAULT_RECEIVED_STALE_MS + 60_000, now),
        updated_at: iso(DEFAULT_RECEIVED_STALE_MS + 60_000, now),
      },
    ]);
    // Claim it exactly like a real worker's task_telemetry.py progress call would.
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    db.prepare("UPDATE tasks SET worker_resource = 'topic--1_1' WHERE task_id = ?").run('vi-000000000006');
    db.close();

    const rows = selectStuckTasks(voiceInboxLedgerPath(), now, DEFAULT_TRANSCRIBING_STALE_MS, DEFAULT_ROUTED_STALE_MS, DEFAULT_RECEIVED_STALE_MS);
    assert.deepEqual(rows, []);
  });

  it('follow-ups v2: a received task the follow-up engine holds is never placed here; a released/failed one is; a stuck voice follow-up is still transcribed', async () => {
    const now = Date.now();
    const old = iso(DEFAULT_RECEIVED_STALE_MS + DEFAULT_TRANSCRIBING_STALE_MS + 60_000, now);
    const row = (task_id: string, state: 'received' | 'transcribing'): FixtureTask => ({
      task_id, tenant_id: 't-fu', source: state === 'transcribing' ? 'voice' : 'text', transcript: null,
      request_text: 'a follow-up', state, created_at: old, updated_at: old,
    });
    await buildFixtureLedger([
      row('vi-0000000000f1', 'received'),     // queued follow-up — the engine's
      row('vi-0000000000f2', 'received'),     // released to placement
      row('vi-0000000000f3', 'received'),     // the engine gave up
      row('vi-0000000000f4', 'transcribing'), // voice follow-up stuck transcribing
      row('vi-0000000000f5', 'received'),     // no follow-up row at all
    ]);
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    const ins = db.prepare(
      `INSERT INTO followups (task_id, tenant_id, conversation_id, seq, requested, state, version, attempts, created_at, updated_at)
       VALUES (?, 't-fu', ?, 1, 'auto', ?, 1, 0, ?, ?)`
    );
    ins.run('vi-0000000000f1', 'vi-0000000000f1', 'queued', old, old);
    ins.run('vi-0000000000f2', 'vi-0000000000f2', 'released', old, old);
    ins.run('vi-0000000000f3', 'vi-0000000000f3', 'failed', old, old);
    ins.run('vi-0000000000f4', 'vi-0000000000f4', 'new', old, old);
    db.close();
    const rows = selectStuckTasks(voiceInboxLedgerPath(), now, DEFAULT_TRANSCRIBING_STALE_MS, DEFAULT_ROUTED_STALE_MS, DEFAULT_RECEIVED_STALE_MS);
    assert.deepEqual(rows.map((r) => r.task_id).sort(), ['vi-0000000000f2', 'vi-0000000000f3', 'vi-0000000000f4', 'vi-0000000000f5']);
  });

  it('fails open when the voice-inbox package is not built: skips the stale-routed replay and logs one warn line naming the missing module', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-000000000008',
        tenant_id: 't-package-missing',
        source: 'text',
        transcript: null,
        request_text: 'reminder about renewing the passport',
        state: 'routed',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 5 * 60_000, now),
      },
    ]);
    const before = readTaskRow('vi-000000000008');

    // Simulates a fresh clone / CI where projects/voice-inbox has never been
    // built — the same ERR_MODULE_NOT_FOUND shape Node throws for a missing
    // dynamic import(), naming the real path so the log line's content is
    // provably "the missing module", not a synthetic label.
    const missingModulePath = join(repoRoot, 'projects', 'voice-inbox', 'dist', 'ledger.js');
    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        loadVoiceInboxModules: async () => {
          throw new Error(`Cannot find module '${missingModulePath}'`);
        },
      }
    );

    assert.equal(result.touched, 0);
    // The stuck routed row was EXAMINED and skipped on the failed module load —
    // the examined/skipped counts are the 2026-10-17 P1 detail contract.
    assert.deepEqual(result.detail, {
      transcribing: 0, received: 0, routed: 0, running: 0, awaiting: 0,
      examined: { transcribing: 0, received: 0, routed: 1, running: 0, awaiting: 0 },
      skipped: { transcribing: 0, received: 0, routed: 1, running: 0, awaiting: 0 },
      redispatched: { running: 0, awaiting: 0 },
    });
    const after = readTaskRow('vi-000000000008');
    assert.deepEqual(after, before, 'a failed module load must leave the task row completely untouched');
    assert.deepEqual(readEvents('vi-000000000008'), []);
    assert.deepEqual(readRouteQueueLines(), []);

    await flushLog();
    const appLog = await readFile(join(tempDir, 'app.log.jsonl'), 'utf8');
    const lines = appLog
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const warnLines = lines.filter(
      (l) => l.level === 'warn' && l.module === 'voice-inbox-fallback' && l.taskId === 'vi-000000000008'
    );
    assert.equal(warnLines.length, 1, 'expected exactly one warn line for the failed-import skip');
    assert.match(warnLines[0].refId, /^s-[0-9a-f]{12}$/);
    assert.match(
      String(warnLines[0].error ?? ''),
      /voice-inbox[\\/]dist[\\/]ledger\.js/,
      'the warn line must name the missing module'
    );
  });

  it('skips a transcribing task whose transcription claim is held elsewhere without calling the transcribe seam', async () => {
    const now = Date.now();
    await buildFixtureLedger([
      {
        task_id: 'vi-0000000000c3',
        tenant_id: 't-claim-busy',
        source: 'voice',
        transcript: null,
        request_text: '(voice recording)',
        state: 'transcribing',
        created_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 4 * 60_000, now),
        updated_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 4 * 60_000, now),
      },
    ]);
    writeAudioFile('vi-0000000000c3', DEFAULT_MIN_AUDIO_BYTES + 5000);

    let transcribeCalls = 0;
    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        claimFn: async () => null,
        transcribeFn: async (): Promise<TranscribeEnvelope> => {
          transcribeCalls += 1;
          return { ok: true, text: 'unused' };
        },
      }
    );

    assert.equal(transcribeCalls, 0);
    assert.equal(result.touched, 0);
    assert.equal(readTaskRow('vi-0000000000c3').state, 'transcribing');
    assert.equal(readEvents('vi-0000000000c3').length, 0);
  });

  it('does not retry an infra-marked task before its retry backoff elapses', async () => {
    const now = Date.now();
    await buildFixtureLedger([
      {
        task_id: 'vi-0000000000c7',
        tenant_id: 't-infra-backoff-wait',
        source: 'voice',
        transcript: null,
        request_text: '(voice recording)',
        state: 'transcribing',
        created_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 4 * 60_000, now),
        updated_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 4 * 60_000, now),
      },
    ]);
    writeAudioFile('vi-0000000000c7', DEFAULT_MIN_AUDIO_BYTES + 5000);
    seedInfraMarkerEvents('vi-0000000000c7', 't-infra-backoff-wait', 1);

    let transcribeCalls = 0;
    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        transcribeFn: async (): Promise<TranscribeEnvelope> => {
          transcribeCalls += 1;
          return { ok: false, error_code: 'other', error: 'still down' };
        },
      }
    );

    assert.equal(transcribeCalls, 0);
    assert.equal(result.touched, 0);
    assert.equal(readEvents('vi-0000000000c7').length, 1);
  });

  it('retries an infra-marked task once its retry backoff has elapsed', async () => {
    const now = Date.now();
    await buildFixtureLedger([
      {
        task_id: 'vi-0000000000c8',
        tenant_id: 't-infra-backoff-elapsed',
        source: 'voice',
        transcript: null,
        request_text: '(voice recording)',
        state: 'transcribing',
        created_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 4 * 60_000, now),
        updated_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 4 * 60_000, now),
      },
    ]);
    writeAudioFile('vi-0000000000c8', DEFAULT_MIN_AUDIO_BYTES + 5000);
    seedInfraMarkerEvents('vi-0000000000c8', 't-infra-backoff-elapsed', 1, now - 3 * 60_000);

    let transcribeCalls = 0;
    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        transcribeFn: async (): Promise<TranscribeEnvelope> => {
          transcribeCalls += 1;
          return { ok: false, error_code: 'other', error: 'still down' };
        },
      }
    );

    assert.equal(transcribeCalls, 1);
    assert.equal(result.touched, 1);
    const events = readEvents('vi-0000000000c8');
    assert.equal(events.length, 2);
    const newest = JSON.parse(events[events.length - 1].payload_json);
    assert.equal(newest.code, 'infra');
    assert.equal(readTaskRow('vi-0000000000c8').state, 'transcribing');
  });

  it('releases the transcription claim after the attempt', async () => {
    const now = Date.now();
    await buildFixtureLedger([
      {
        task_id: 'vi-0000000000c9',
        tenant_id: 't-claim-release',
        source: 'voice',
        transcript: null,
        request_text: '(voice recording)',
        state: 'transcribing',
        created_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 4 * 60_000, now),
        updated_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 4 * 60_000, now),
      },
    ]);
    writeAudioFile('vi-0000000000c9', DEFAULT_MIN_AUDIO_BYTES + 5000);

    const acquired: boolean[] = [];
    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        transcribeFn: async (): Promise<TranscribeEnvelope> => ({ ok: true, text: 'claim release check', engine: 'groq' }),
        claimFn: async (id: string) => {
          const c = await acquireTranscribeClaim(id);
          acquired.push(c !== null);
          return c;
        },
      }
    );

    assert.deepEqual(acquired, [true]);
    assert.equal(result.touched, 1);
    assert.equal(readTaskRow('vi-0000000000c9').state, 'received');
    const blackboardData = JSON.parse(readFileSync(join(tempDir, 'blackboard.json'), 'utf8'));
    assert.ok(
      !blackboardData.active_locks.some((l: any) => String(l.resource ?? '').startsWith('voice-inbox-transcribe:')),
      'the transcription claim must be released after the attempt'
    );
  });

  it('does not transcribe a task that left transcribing before the claimed attempt began', async () => {
    const now = Date.now();
    await buildFixtureLedger([
      {
        task_id: 'vi-0000000000d1',
        tenant_id: 't-raced-away',
        source: 'voice',
        transcript: null,
        request_text: '(voice recording)',
        state: 'transcribing',
        created_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 4 * 60_000, now),
        updated_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 4 * 60_000, now),
      },
    ]);
    writeAudioFile('vi-0000000000d1', DEFAULT_MIN_AUDIO_BYTES + 5000);

    let transcribeCalls = 0;
    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        transcribeFn: async (): Promise<TranscribeEnvelope> => {
          transcribeCalls += 1;
          return { ok: true, text: 'unused' };
        },
        claimFn: async () => {
          const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
          try {
            db.prepare(
              `UPDATE tasks SET state = 'received', transcript = 'done elsewhere', request_text = 'done elsewhere' WHERE task_id = ?`
            ).run('vi-0000000000d1');
          } finally {
            db.close();
          }
          return { release: async () => {} };
        },
      }
    );

    assert.equal(transcribeCalls, 0);
    assert.equal(result.touched, 0);
    assert.equal(readEvents('vi-0000000000d1').length, 0);
  });

  it('asserts the transcribing and received default staleness values by name', () => {
    // WP-F (2026-09-16): the transcribing arm dropped to 2 min now that
    // WP-3a and WP-4 are both live and verified; the received arm stays at
    // 6 min (A1/D6) so deterministic routing never races the LLM routing
    // worker any earlier than before.
    assert.equal(DEFAULT_TRANSCRIBING_STALE_MS, 120_000);
    assert.equal(DEFAULT_RECEIVED_STALE_MS, 360_000);
  });

  it('selectStuckTasks applies the transcribing and received thresholds independently', async () => {
    // WP-F: DEFAULT_TRANSCRIBING_STALE_MS (2 min) and DEFAULT_RECEIVED_STALE_MS
    // (6 min) now differ for real, so this test drives selectStuckTasks with
    // the actual defaults rather than injected stand-in values.
    const injectedTranscribingStaleMs = DEFAULT_TRANSCRIBING_STALE_MS;
    const injectedReceivedStaleMs = DEFAULT_RECEIVED_STALE_MS;
    const now = Date.now();
    await buildFixtureLedger([
      {
        task_id: 'vi-0000000000d2',
        tenant_id: 't-thresholds-t1',
        source: 'voice',
        transcript: null,
        request_text: '(voice recording)',
        state: 'transcribing',
        created_at: iso(3 * 60_000, now),
        updated_at: iso(3 * 60_000, now),
      },
      {
        task_id: 'vi-0000000000d3',
        tenant_id: 't-thresholds-r1',
        source: 'text',
        transcript: null,
        request_text: 'recently received',
        state: 'received',
        created_at: iso(3 * 60_000, now),
        updated_at: iso(3 * 60_000, now),
      },
      {
        task_id: 'vi-0000000000d4',
        tenant_id: 't-thresholds-r2',
        source: 'text',
        transcript: null,
        request_text: 'stale received',
        state: 'received',
        created_at: iso(7 * 60_000, now),
        updated_at: iso(7 * 60_000, now),
      },
    ]);

    const rows = selectStuckTasks(
      voiceInboxLedgerPath(),
      now,
      injectedTranscribingStaleMs,
      DEFAULT_ROUTED_STALE_MS,
      injectedReceivedStaleMs
    );
    assert.deepEqual(
      rows.map((r) => r.task_id).sort(),
      ['vi-0000000000d2', 'vi-0000000000d4'].sort()
    );
  });

  it('the drain caller writes the deterministic-transcription reason suffix, never the fallback one', async () => {
    const now = Date.now();
    await buildFixtureLedger([
      {
        task_id: 'vi-0000000000d5',
        tenant_id: 't-drain-suffix',
        source: 'voice',
        transcript: null,
        request_text: '(voice recording)',
        state: 'transcribing',
        created_at: iso(10_000, now),
        updated_at: iso(10_000, now),
      },
    ]);
    writeAudioFile('vi-0000000000d5', 100);
    const { notifyFn } = recordingNotifyFn();

    const outcome = await transcribeVoiceInboxTask(
      { task_id: 'vi-0000000000d5', tenant_id: 't-drain-suffix', created_at: iso(10_000, now) },
      {
        caller: 'voice-inbox-transcribe-drain',
        now,
        repoRoot,
        ledgerPath: voiceInboxLedgerPath(),
        infraMaxAttempts: 4,
        infraWindowMs: 45 * 60_000,
      },
      {
        runScript: defaultRunScript,
        transcribeFn: async () => {
          throw new Error('must not be called');
        },
        loadSecretsFn: async () => ({}),
        findAudioFileFn: findAudioFile,
        fileSizeFn: fileSize,
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn,
        claimFn: async () => ({ release: async () => {} }),
      }
    );

    assert.equal(outcome.kind, 'failed-terminal');
    assert.equal(outcome.acted, true);
    const events = readEvents('vi-0000000000d5');
    assert.equal(events.length, 1);
    const payload = JSON.parse(events[0].payload_json);
    assert.match(payload.reason, /deterministic transcription/);
    assert.doesNotMatch(payload.reason, /deterministic fallback/);
    assert.equal(payload.code, 'too_short');
  });
});

// 2026-09-11 double-routing incident (conversation vi-1415efecbf6b): a worker
// claims ONE task row of a conversation but works the WHOLE conversation (the
// th1 worker completed all three open tasks of that conversation at once), so
// an unclaimed sibling left in `routed` still matched the stale-routed scan's
// per-task `worker_resource IS NULL` gate and was re-routed three times in one
// hour, double-delivering into a topic the conversation's worker was already
// handling. The stale-routed scan now also requires that NO task of the same
// conversation carries a worker_resource — matching conversationWorkerResource's
// "whatever that task's state" reading (worker_resource survives completion),
// so a conversation claimed once is never re-injected by the fallback.
// Early-stage placement (transcribing/received) is deliberately NOT guarded:
// those are first placements, and suppressing them would strand a genuinely
// new note recorded into a busy conversation.
describe('voice-inbox-fallback — conversation-claim guard on the stale-routed reroute', () => {
  function setConversationId(taskId: string, conversationId: string): void {
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      db.prepare('UPDATE tasks SET conversation_id = ? WHERE task_id = ?').run(conversationId, taskId);
    } finally {
      db.close();
    }
  }

  function claimTask(taskId: string, workerResource: string): void {
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      db.prepare('UPDATE tasks SET worker_resource = ? WHERE task_id = ?').run(workerResource, taskId);
    } finally {
      db.close();
    }
  }

  // The incident shape, distilled: sibling A done+claimed (worker_resource
  // retained after completion, exactly like the real rows), sibling B routed,
  // stale, unclaimed. Fixed gate (2026-09-11): only a LIVE sibling —
  // worker_resource set AND state running/awaiting_input — blocks the
  // reroute; a sibling whose worker_resource survives past a terminal state
  // (done here) must not. The original per-task gate: B is "stuck" ->
  // reroute x3 regardless of siblings. The first conversation-claim gate
  // (b379243, superseded same day): ANY worker_resource in the conversation,
  // any state, blocks B — that is what starved conversation
  // vi-35a4487d5c04 for 2+ hours once its only sibling had finished.
  it('stale-routed replay ignores done siblings — only running/awaiting_input siblings block re-injection', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      // Conversation with a DONE sibling: worker_resource is retained after
      // completion, but the sibling is no longer live — must NOT block.
      {
        task_id: 'vi-000000000030',
        tenant_id: 't-conv-claim-done',
        source: 'text',
        transcript: null,
        request_text: 'the unclaimed routed sibling (done conversation)',
        state: 'routed',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 5 * 60_000, now),
      },
      {
        task_id: 'vi-000000000031',
        tenant_id: 't-conv-claim-done',
        source: 'text',
        transcript: null,
        request_text: 'the claimed sibling, now done',
        state: 'done',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 60 * 60_000, now),
      },
      // Conversation with a RUNNING sibling: still live — must block.
      {
        task_id: 'vi-000000000037',
        tenant_id: 't-conv-claim-running',
        source: 'text',
        transcript: null,
        request_text: 'the unclaimed routed sibling (running conversation)',
        state: 'routed',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 5 * 60_000, now),
      },
      {
        task_id: 'vi-000000000038',
        tenant_id: 't-conv-claim-running',
        source: 'text',
        transcript: null,
        request_text: 'the claimed sibling, still running',
        state: 'running',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 60 * 60_000, now),
      },
    ]);
    // Join each sibling into its routed task's conversation, then claim it
    // exactly like a real worker's task_telemetry.py progress call would.
    setConversationId('vi-000000000031', 'vi-000000000030');
    claimTask('vi-000000000031', 'topic--1009999999999_555-th1');
    setConversationId('vi-000000000038', 'vi-000000000037');
    claimTask('vi-000000000038', 'topic--1009999999999_555-th2');

    const rows = selectStuckTasks(voiceInboxLedgerPath(), now, DEFAULT_TRANSCRIBING_STALE_MS, DEFAULT_ROUTED_STALE_MS, DEFAULT_RECEIVED_STALE_MS);
    assert.ok(
      rows.some((r) => r.task_id === 'vi-000000000030'),
      'a routed task whose only same-conversation sibling is DONE must still be selected for replay'
    );
    assert.equal(
      rows.filter((r) => r.task_id === 'vi-000000000037').length,
      0,
      'a routed task whose same-conversation sibling is RUNNING must not be selected for replay'
    );

    // fakes, not the throwing variant: a wrongly-blocked or wrongly-allowed
    // row would show up as a mismatched event/queue-line count below.
    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      { loadVoiceInboxModules: async () => fakeVoiceInboxModules() }
    );
    assert.equal(result.touched, 1);

    const doneCaseEvents = readEvents('vi-000000000030');
    assert.equal(doneCaseEvents.length, 1);
    assert.equal(doneCaseEvents[0].kind, 'task.rerouted');
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-000000000030').length, 1);

    assert.deepEqual(readEvents('vi-000000000037'), []);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-000000000037').length, 0);
  });

  // Control twin: identical shape except the conversation sibling is NOT
  // claimed (and an unrelated claimed task sits in a DIFFERENT conversation)
  // — the task must still be selected and rerouted, proving the guard keys on
  // a same-conversation claim, not on the sibling's existence or on any claim
  // anywhere in the tenant.
  it('still selects and reroutes the same shaped task when no same-conversation sibling is claimed', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-000000000032',
        tenant_id: 't-conv-unclaimed',
        source: 'text',
        transcript: null,
        request_text: 'the unclaimed routed sibling',
        state: 'routed',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 5 * 60_000, now),
      },
      {
        task_id: 'vi-000000000033',
        tenant_id: 't-conv-unclaimed',
        source: 'text',
        transcript: null,
        request_text: 'the sibling, done but never claimed',
        state: 'done',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 60 * 60_000, now),
      },
      {
        task_id: 'vi-000000000034',
        tenant_id: 't-conv-unclaimed',
        source: 'text',
        transcript: null,
        request_text: 'claimed task of an unrelated conversation',
        state: 'done',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 60 * 60_000, now),
      },
    ]);
    setConversationId('vi-000000000033', 'vi-000000000032');
    // vi-000000000034 keeps its self-rooted conversation; claim it there.
    claimTask('vi-000000000034', 'topic--1009999999999_555');

    const rows = selectStuckTasks(voiceInboxLedgerPath(), now, DEFAULT_TRANSCRIBING_STALE_MS, DEFAULT_ROUTED_STALE_MS, DEFAULT_RECEIVED_STALE_MS);
    assert.ok(
      rows.some((r) => r.task_id === 'vi-000000000032'),
      'a stale routed task with no same-conversation claim must still be selected'
    );

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      { loadVoiceInboxModules: async () => fakeVoiceInboxModules() }
    );
    assert.equal(result.touched, 1);
    const events = readEvents('vi-000000000032');
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'task.rerouted');
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-000000000032').length, 1);
  });

  // Scope pin: only the reroute is guarded. A stale `received` task recorded
  // into a live conversation (a steer note) must still be routed — placement
  // of a genuinely new note never waits on the conversation's worker.
  it('still places a stale received sibling in a claimed conversation (early-stage placement is unguarded)', async () => {
    const now = Date.now();
    writeConfigYaml();
    // Phase E (§2.3 row 1): the task's conversation_id points at the claimed
    // sibling, so the placement action continues the conversation and places
    // at ITS newest routed topic (OTHER_TOPIC) — hence thread 555 must be
    // registered for route_task.py to accept the target.
    writeTopicsJsonWithOther();
    await buildFixtureLedger([
      {
        task_id: 'vi-000000000035',
        tenant_id: 't-steer-guard',
        source: 'text',
        transcript: null,
        request_text: 'new steer note awaiting routing',
        state: 'received',
        created_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 20 * 60_000, now),
        updated_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 20 * 60_000, now),
      },
      {
        task_id: 'vi-000000000036',
        tenant_id: 't-steer-guard',
        source: 'text',
        transcript: null,
        request_text: 'the claimed sibling, still running',
        state: 'running',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 25 * 60_000, now),
        updated_at: iso(DEFAULT_TRANSCRIBING_STALE_MS + 25 * 60_000, now),
      },
    ]);
    setConversationId('vi-000000000035', 'vi-000000000036');
    claimTask('vi-000000000036', 'topic--1009999999999_555-th1');

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 });

    assert.equal(result.touched, 1);
    const row = readTaskRow('vi-000000000035');
    assert.equal(row.state, 'routed');
    assert.equal(row.routed_to, OTHER_TOPIC);
  });
});

describe('voice-inbox-fallback — dead-dispatch running tasks (AI-221)', () => {
  function setDispatchId(taskId: string, dispatchId: string | null): void {
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      db.prepare('UPDATE tasks SET worker_dispatch_id = ? WHERE task_id = ?').run(dispatchId, taskId);
    } finally {
      db.close();
    }
  }

  function fakePidEntry(dispatchId: string, overrides: Partial<{ pid: number; descendants: number[] }> = {}) {
    return {
      pid: 12345,
      spawnedBy: 1,
      worker: 'agy',
      skill: 'topic--1009999999999_555',
      dispatchId,
      startedAt: new Date().toISOString(),
      ...overrides,
    };
  }

  it('replays exactly once a running task 21 minutes stale whose dispatch id is absent from listWorkerPidsFn', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-000000000010',
        tenant_id: 't-dead-dispatch',
        source: 'text',
        transcript: null,
        request_text: 'finish setting up the printer',
        state: 'running',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      },
    ]);
    setDispatchId('vi-000000000010', 'dispatch-aaaaaaaaaaaa');

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [],
        ...cannedOsReads(),
        killProcessFn: () => {},
        removeWorkerPidFn: async () => {},
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn: async () => ({ sent: true, suppressed: false }),
      }
    );

    assert.equal(result.touched, 1);
    assert.equal((result.detail as { running: number }).running, 1);
    const row = readTaskRow('vi-000000000010');
    assert.equal(row.state, 'routed');
    assert.equal(row.routed_to, OTHER_TOPIC);
    const events = readEvents('vi-000000000010');
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'task.rerouted');
    const queued = readRouteQueueLines().filter((l) => l.task_id === 'vi-000000000010');
    assert.equal(queued.length, 1);
    assert.equal(queued[0].chat_id, CHAT_ID);
    assert.equal(queued[0].thread_id, 555);
  });

  it('kills a registered, OS-alive but 20-min-silent dispatch through its registry pid, then replays (t-31 fixture, t-32 policy)', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-000000000011',
        tenant_id: 't-live-dispatch',
        source: 'text',
        transcript: null,
        request_text: 'finish setting up the printer',
        state: 'running',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      },
    ]);
    setDispatchId('vi-000000000011', 'dispatch-bbbbbbbbbbbb');
    const alive = [12345];
    const kr = killRecorder(alive); // pass the SAME array cannedOsReads sees
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [fakePidEntry('dispatch-bbbbbbbbbbbb')],
        ...cannedOsReads(alive),
        ...kr,
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn,
      }
    );

    assert.equal(result.touched, 1);
    const row = readTaskRow('vi-000000000011');
    assert.equal(row.state, 'routed');
    const events = readEvents('vi-000000000011');
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'task.rerouted');
    const queued = readRouteQueueLines().filter((l) => l.task_id === 'vi-000000000011');
    assert.equal(queued.length, 1);
    assert.equal(queued[0].chat_id, CHAT_ID);
    assert.equal(queued[0].thread_id, 555);
    assert.deepEqual(kr.killed, [12345]);
    assert.deepEqual(kr.removed, [12345]);
    // Operator directive 2026-10-15: internal recovery never posts into the thread.
    assert.equal(calls.length, 0, 'a re-dispatch must not post any message');
  });

  it('REPLAYS a registered dispatch whose pid is dead on the machine — the stale-registry lie must not keep a task unserved (t-31, the old bug)', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-000000000015',
        tenant_id: 't-stale-registry',
        source: 'text',
        transcript: null,
        request_text: 'finish setting up the printer',
        state: 'running',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      },
    ]);
    // The registry STILL carries this dispatch (e.g. a bot restart left the
    // entry behind) but the OS says its pid is gone — the pre-t-31 code
    // trusted the registry here and skipped the replay forever.
    setDispatchId('vi-000000000015', 'dispatch-aaaaaaaaaaaa');

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [fakePidEntry('dispatch-aaaaaaaaaaaa')],
        ...cannedOsReads([], []), // pid 12345 NOT alive, no cmdline hits
        killProcessFn: () => {},
        removeWorkerPidFn: async () => {},
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn: async () => ({ sent: true, suppressed: false }),
      }
    );

    assert.equal(result.touched, 1);
    assert.equal((result.detail as { running: number }).running, 1);
    const row = readTaskRow('vi-000000000015');
    assert.equal(row.state, 'routed');
    assert.equal(readEvents('vi-000000000015').length, 1);
  });

  it('kills an unregistered-but-cmdline-alive dispatch through the scan-prong pids, then replays (t-31 prong 2 fixture, t-32 policy)', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-000000000016',
        tenant_id: 't-unregistered-alive',
        source: 'text',
        transcript: null,
        request_text: 'finish setting up the printer',
        state: 'running',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      },
    ]);
    setDispatchId('vi-000000000016', 'dispatch-bbbbbbbbbbbb');
    const cmdline = [4242];
    const kr = killRecorder(cmdline);
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [],
        ...cannedOsReads([], cmdline),
        ...kr,
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn,
      }
    );

    assert.equal(result.touched, 1);
    assert.equal(readEvents('vi-000000000016').length, 1);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-000000000016').length, 1);
    assert.deepEqual(kr.killed, [4242]);
    assert.deepEqual(kr.removed, []); // no matching registry entries to remove
    assert.equal(calls.length, 0, 'a re-dispatch must not post any message');
  });

  it('kills a dispatch alive on a recorded DESCENDANT pid alone — dead wrapper pid is not killed (t-31 prong 1 fixture, t-32 policy)', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-000000000017',
        tenant_id: 't-descendant-alive',
        source: 'text',
        transcript: null,
        request_text: 'finish setting up the printer',
        state: 'running',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      },
    ]);
    setDispatchId('vi-000000000017', 'dispatch-cccccccccccc');
    const alive = [6001]; // wrapper 5000 dead, descendant 6001 alive
    const kr = killRecorder(alive);
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [
          fakePidEntry('dispatch-cccccccccccc', { pid: 5000, descendants: [6001] }),
        ],
        ...cannedOsReads(alive),
        ...kr,
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn,
      }
    );

    assert.deepEqual(kr.killed, [6001]); // NOT 5000 — a dead pid is never a kill target
    assert.deepEqual(kr.removed, [5000]); // the matched entry's pid
    assert.equal(result.touched, 1);
    assert.equal(readEvents('vi-000000000017').length, 1);
    assert.equal(calls.length, 0, 'a re-dispatch must not post any message');
  });

  it('leaves a running task with a NULL worker_dispatch_id untouched (the C4 control)', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        // worker_dispatch_id is left NULL by buildFixtureLedger's insert —
        // exactly like a standing auth-broker task created by `pa auth
        // request` without ever going through task_telemetry.py start (D3).
        // This is the assertion that fails if the selector is written as
        // BACKLOG.md:39 originally worded it (any `running` task, no
        // dispatch-id clause).
        task_id: 'vi-000000000012',
        tenant_id: 't-standing-auth',
        source: 'text',
        transcript: null,
        request_text: 'auth broker standing conversation',
        state: 'running',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      },
    ]);
    const before = readTaskRow('vi-000000000012');

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [],
        loadVoiceInboxModules: async () => {
          throw new Error('must not be called — no dispatch id means nothing to re-dispatch');
        },
      }
    );

    assert.equal(result.touched, 0);
    const after = readTaskRow('vi-000000000012');
    assert.deepEqual(after, before);
    assert.deepEqual(readEvents('vi-000000000012'), []);
  });

  it('leaves a running task 19 minutes stale untouched', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-000000000013',
        tenant_id: 't-almost-stale',
        source: 'text',
        transcript: null,
        request_text: 'finish setting up the printer',
        state: 'running',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS - 60_000, now),
      },
    ]);
    setDispatchId('vi-000000000013', 'dispatch-cccccccccccc');
    const before = readTaskRow('vi-000000000013');

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [],
        loadVoiceInboxModules: async () => {
          throw new Error('must not be called — not stale enough yet');
        },
      }
    );

    assert.equal(result.touched, 0);
    const after = readTaskRow('vi-000000000013');
    assert.deepEqual(after, before);
    assert.deepEqual(readEvents('vi-000000000013'), []);
  });

  // E34 (AI-conversation-context WP-3 follow-up): RunningDispatchRow now
  // selects conversation_id, so a dead-dispatch replay's briefing computation
  // no longer throws-and-skips on every run. Proven red-then-green: with
  // voiceInboxRunningWithDispatch's SELECT/interface reverted to omit
  // conversation_id (the pre-fix shape), this test fails because the
  // briefing-skipped path fires and the queued text carries no briefing;
  // restored, it passes.
  it('threads the conversation briefing into a dead-dispatch replay (E34)', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-000000000014',
        tenant_id: 't-dead-dispatch-briefing',
        source: 'text',
        transcript: null,
        request_text: 'reminder about renewing the passport',
        state: 'running',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      },
    ]);
    setDispatchId('vi-000000000014', 'dispatch-dddddddddddd');

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [],
        ...cannedOsReads(),
        killProcessFn: () => {},
        removeWorkerPidFn: async () => {},
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn: async () => ({ sent: true, suppressed: false }),
      }
    );

    assert.equal(result.touched, 1);
    const queued = readRouteQueueLines().filter((l) => l.task_id === 'vi-000000000014');
    assert.equal(queued.length, 1);
    const text = queued[0].text as string;
    const marker = '] ';
    const idx = text.indexOf(marker);
    assert.ok(idx >= 0, 'expected the routing header close bracket in the injection text');
    const afterHeader = text.slice(idx + marker.length);
    // WP2 2026-10-19: the fake briefing block now renders the producer's REAL
    // head shape (WP3: for the fixture's OWN conversation id) — the pin still
    // asserts placement (block immediately after the routing header), on the
    // real head marker.
    assert.ok(
      afterHeader.startsWith(fakeBriefBlock('vi-000000000014')),
      `expected the briefing immediately after "] ", got: ${afterHeader.slice(0, 40)}`
    );

    await flushLog();
    const appLog = await readFile(join(tempDir, 'app.log.jsonl'), 'utf8');
    const lines = appLog
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const skipLines = lines.filter(
      (l) => l.module === 'voice-inbox-fallback' && l.action === 'briefing-skipped' && l.taskId === 'vi-000000000014'
    );
    assert.equal(skipLines.length, 0, 'the briefing must not be skipped now that conversation_id is selected');
  });
});

// WP-2 (2026-09-22 lost-followup incident): an awaiting_input task whose
// dispatch is OS-dead is replayed to `routed` through the SAME dead-dispatch
// machinery as a running task — its pending ask can never be answered (the
// worker is gone), so the replay expires it and the fresh dispatch re-asks
// what still stands. The invariant: awaiting_input + LIVE dispatch (supervised
// or alive) is never touched.
describe('voice-inbox-fallback — awaiting dead-dispatch (WP-2)', () => {
  function setDispatchId(taskId: string, dispatchId: string | null): void {
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      db.prepare('UPDATE tasks SET worker_dispatch_id = ? WHERE task_id = ?').run(dispatchId, taskId);
    } finally {
      db.close();
    }
  }

  function fakePidEntry(dispatchId: string, overrides: Partial<{ pid: number; descendants: number[]; heartbeatAt: number }> = {}) {
    return {
      pid: 12345,
      spawnedBy: 1,
      worker: 'agy',
      skill: 'topic--1009999999999_555',
      dispatchId,
      startedAt: new Date().toISOString(),
      ...overrides,
    };
  }

  /** Direct-SQL pending ask, kind confirm — the row an awaiting task holds. */
  function seedPendingAsk(taskId: string, tenantId: string, requestId: string): void {
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      db.prepare(
        `INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt, params_json, status, created_at)
         VALUES (?, ?, ?, 'confirm', 'Proceed?', '{}', 'pending', ?)`
      ).run(requestId, taskId, tenantId, new Date().toISOString());
    } finally {
      db.close();
    }
  }

  function readAskRow(requestId: string): any {
    const db = new Database(voiceInboxLedgerPath(), { readonly: true, fileMustExist: true });
    try {
      return db.prepare('SELECT * FROM input_requests WHERE request_id = ?').get(requestId);
    } finally {
      db.close();
    }
  }

  function awaitingFixture(taskId: string, tenantId: string, now: number): FixtureTask {
    return {
      task_id: taskId,
      tenant_id: tenantId,
      source: 'text',
      transcript: null,
      request_text: 'approve the certificate renewal',
      state: 'awaiting_input',
      routed_to: OTHER_TOPIC,
      created_at: iso(DEFAULT_AWAITING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
      updated_at: iso(DEFAULT_AWAITING_DEAD_DISPATCH_STALE_MS + 60_000, now),
    };
  }

  it('VF-A1: replays a stale awaiting_input task with a dead dispatch whose newest ask is ALREADY EXPIRED — requeue proceeds', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([awaitingFixture('vi-0000000000a1', 't-await-dead', now)]);
    setDispatchId('vi-0000000000a1', 'dispatch-a1a1a1a1a1a1');
    seedPendingAsk('vi-0000000000a1', 't-await-dead', 'ir-a1a1a1a1a1a1');
    // T3 (open-bugs WP1fix, 2026-10-10): a PENDING ask is a live operator card
    // and now blocks the replay (see the ask-freshness describe below — this
    // test used to pin the old premise that a dead dispatch's ask can never be
    // answered, the mechanism that expired five live cards on
    // vi-3e9a25949d7f). The replay here is legitimate because the newest ask
    // is itself expired: nothing is waiting on a human.
    const db2 = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      db2.prepare("UPDATE input_requests SET status = 'expired', answered_at = ? WHERE request_id = ?")
        .run(new Date(now - 60_000).toISOString(), 'ir-a1a1a1a1a1a1');
    } finally {
      db2.close();
    }
    const { notifyFn } = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [],
        ...cannedOsReads(),
        killProcessFn: () => {},
        removeWorkerPidFn: async () => {},
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn,
      }
    );

    assert.equal(result.touched, 1);
    assert.equal((result.detail as { awaiting: number }).awaiting, 1);
    const row = readTaskRow('vi-0000000000a1');
    assert.equal(row.state, 'routed');
    assert.equal(row.routed_to, OTHER_TOPIC);
    const events = readEvents('vi-0000000000a1');
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'task.rerouted');
    const queued = readRouteQueueLines().filter((l) => l.task_id === 'vi-0000000000a1');
    assert.equal(queued.length, 1);
    assert.equal(queued[0].chat_id, CHAT_ID);
    assert.equal(queued[0].thread_id, 555);
    assert.equal(readAskRow('ir-a1a1a1a1a1a1').status, 'expired',
      'the already-expired ask stays expired — the requeue never resurrects it');
  });

  it('VF-A2: a live-supervised awaiting dispatch is skipped — task and ask untouched (the invariant)', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([awaitingFixture('vi-0000000000a2', 't-await-supervised', now)]);
    setDispatchId('vi-0000000000a2', 'dispatch-a2a2a2a2a2a2');
    seedPendingAsk('vi-0000000000a2', 't-await-supervised', 'ir-a2a2a2a2a2a2');

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [fakePidEntry('dispatch-a2a2a2a2a2a2', { heartbeatAt: now - 30_000 })],
        ...cannedOsReads([12345]),
        loadVoiceInboxModules: async () => {
          throw new Error('must not be called — a live-supervised dispatch is never replayed');
        },
      }
    );

    assert.equal(result.touched, 0);
    assert.equal(readTaskRow('vi-0000000000a2').state, 'awaiting_input');
    assert.equal(readAskRow('ir-a2a2a2a2a2a2').status, 'pending');
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-0000000000a2').length, 0);

    await flushLog();
    const appLog = await readFile(join(tempDir, 'app.log.jsonl'), 'utf8');
    const lines = appLog.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const skips = lines.filter(
      (l) => l.module === 'voice-inbox-fallback' && l.action === 'awaiting-skipped-supervised' && l.taskId === 'vi-0000000000a2'
    );
    assert.equal(skips.length, 1);
  });

  it('VF-A3: a task that moved off awaiting_input between the scan and the write is never replayed (universal state recheck)', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([awaitingFixture('vi-0000000000a3', 't-await-moved', now)]);
    setDispatchId('vi-0000000000a3', 'dispatch-a3a3a3a3a3a3');

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [],
        ...cannedOsReads(),
        killProcessFn: () => {},
        removeWorkerPidFn: async () => {},
        // The scan→write race, materialized: the worker's late answer moved the
        // task back to running after the awaiting sweep selected it — the
        // recheck must catch the move instead of replaying it as awaiting.
        loadVoiceInboxModules: async () => {
          const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
          try {
            db.prepare("UPDATE tasks SET state = 'running' WHERE task_id = 'vi-0000000000a3'").run();
          } finally {
            db.close();
          }
          return fakeVoiceInboxModules();
        },
        notifyFn: async () => ({ sent: true, suppressed: false }),
      }
    );

    assert.equal(result.touched, 0);
    assert.equal(readTaskRow('vi-0000000000a3').state, 'running');
    assert.equal(readEvents('vi-0000000000a3').length, 0);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-0000000000a3').length, 0);
  });

  it('VF-A4: a dead awaiting dispatch defers the replay while the whole fleet is cooling', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([awaitingFixture('vi-0000000000a4', 't-await-fleet', now)]);
    setDispatchId('vi-0000000000a4', 'dispatch-a4a4a4a4a4a4');
    seedPendingAsk('vi-0000000000a4', 't-await-fleet', 'ir-a4a4a4a4a4a4');
    // T3 (open-bugs WP1fix): a PENDING ask now short-circuits the arm BEFORE
    // the fleet gate (see the ask-freshness describe) — this test pins the
    // fleet-wall defer, so its ask is expired: the requeue-precondition holds.
    const db4 = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      db4.prepare("UPDATE input_requests SET status = 'expired', answered_at = ? WHERE request_id = ?")
        .run(new Date(now - 60_000).toISOString(), 'ir-a4a4a4a4a4a4');
    } finally {
      db4.close();
    }
    const { notifyFn } = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [],
        ...cannedOsReads(),
        killProcessFn: () => {},
        removeWorkerPidFn: async () => {},
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn,
        fleetDispatchableFn: async () => false,
      }
    );

    assert.equal(result.touched, 0);
    assert.equal((result.detail as { awaiting: number }).awaiting, 0);
    assert.equal(readTaskRow('vi-0000000000a4').state, 'awaiting_input');
    assert.equal(readAskRow('ir-a4a4a4a4a4a4').status, 'expired');
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-0000000000a4').length, 0);

    await flushLog();
    const appLog = await readFile(join(tempDir, 'app.log.jsonl'), 'utf8');
    const lines = appLog.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const defers = lines.filter(
      (l) => l.module === 'voice-inbox-fallback' && l.action === 'awaiting-replay-deferred' && l.taskId === 'vi-0000000000a4'
    );
    assert.equal(defers.length, 1);
  });

  it('VF-A5 running regression: the existing dead-dispatch replay still counts running, not awaiting', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-000000000010',
        tenant_id: 't-dead-dispatch',
        source: 'text',
        transcript: null,
        request_text: 'finish setting up the printer',
        state: 'running',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      },
    ]);
    setDispatchId('vi-000000000010', 'dispatch-aaaaaaaaaaaa');

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [],
        ...cannedOsReads(),
        killProcessFn: () => {},
        removeWorkerPidFn: async () => {},
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn: async () => ({ sent: true, suppressed: false }),
      }
    );

    assert.equal(result.touched, 1);
    assert.equal((result.detail as { running: number }).running, 1);
    assert.equal((result.detail as { awaiting: number }).awaiting, 0);
    assert.equal(readTaskRow('vi-000000000010').state, 'routed');
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-000000000010').length, 1);
  });
});

// WP-C (2026-09-25 dead-run restart wave): the 20-min dead-dispatch pre-filter
// made an OS-verifiably dead run wait ~25 min for the backstop. When the
// worker-pids registry still carries the dispatch AND the OS confirms nothing
// alive backs it, nothing is driving the task — it is replayed at the fresh
// window (PA_VOICE_INBOX_FALLBACK_DEAD_FRESH_MS, default 3 min). The 20-min
// windows now protect only live-but-quiet or unverifiable runs.
describe('voice-inbox-fallback — fresh verifiable-dead replay (WP-C)', () => {
  /** Inside the 20-min windows, past the 3-min fresh window. */
  const FRESH_MS = 5 * 60_000;

  function setDispatchId(taskId: string, dispatchId: string | null): void {
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      db.prepare('UPDATE tasks SET worker_dispatch_id = ? WHERE task_id = ?').run(dispatchId, taskId);
    } finally {
      db.close();
    }
  }

  function fakePidEntry(
    dispatchId: string,
    overrides: Partial<{ pid: number; descendants: number[]; heartbeatAt: number }> = {}
  ) {
    return {
      pid: 12345,
      spawnedBy: 1,
      worker: 'agy',
      skill: 'topic--1009999999999_555',
      dispatchId,
      startedAt: new Date().toISOString(),
      ...overrides,
    };
  }

  function runningFixture(taskId: string, tenantId: string, now: number): FixtureTask {
    return {
      task_id: taskId,
      tenant_id: tenantId,
      source: 'text',
      transcript: null,
      request_text: 'finish setting up the printer',
      state: 'running',
      routed_to: OTHER_TOPIC,
      created_at: iso(FRESH_MS + 60 * 60_000, now),
      updated_at: iso(FRESH_MS, now),
    };
  }

  async function fallbackLogLines(): Promise<Array<any>> {
    await flushLog();
    const appLog = await readFile(join(tempDir, 'app.log.jsonl'), 'utf8');
    return appLog.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  }

  it('WP-C(a): replays a ~5-min running task whose registry entry the OS confirms dead', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([runningFixture('vi-0000000000c1', 't-fresh-dead', now)]);
    setDispatchId('vi-0000000000c1', 'dispatch-c1c1c1c1c1c1');

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [fakePidEntry('dispatch-c1c1c1c1c1c1')],
        ...cannedOsReads([], []), // registry pids dead, no command-line hits
        killProcessFn: () => {},
        removeWorkerPidFn: async () => {},
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn: async () => ({ sent: true, suppressed: false }),
      }
    );

    assert.equal(result.touched, 1);
    assert.equal((result.detail as { running: number }).running, 1);
    const row = readTaskRow('vi-0000000000c1');
    assert.equal(row.state, 'routed');
    assert.equal(row.routed_to, OTHER_TOPIC);
    const events = readEvents('vi-0000000000c1');
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'task.rerouted');
    const queued = readRouteQueueLines().filter((l) => l.task_id === 'vi-0000000000c1');
    assert.equal(queued.length, 1);
    assert.equal(queued[0].chat_id, CHAT_ID);
    assert.equal(queued[0].thread_id, 555);
  });

  it('WP-C(b): does NOT replay a ~5-min running task whose death is unverifiable (no registry evidence)', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([runningFixture('vi-0000000000c2', 't-fresh-unverified', now)]);
    setDispatchId('vi-0000000000c2', 'dispatch-c2c2c2c2c2c2');
    const before = readTaskRow('vi-0000000000c2');

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        // No registry entry for the dispatch: nothing proves the run is dead,
        // so the 20-min window keeps protecting it.
        listWorkerPidsFn: async () => [],
        ...cannedOsReads(),
        killProcessFn: () => {},
        removeWorkerPidFn: async () => {},
        loadVoiceInboxModules: async () => {
          throw new Error('must not be called — an unverifiable fresh dispatch is not replayed');
        },
        notifyFn: async () => ({ sent: true, suppressed: false }),
      }
    );

    assert.equal(result.touched, 0);
    assert.deepEqual(readTaskRow('vi-0000000000c2'), before);
    assert.deepEqual(readEvents('vi-0000000000c2'), []);
    const skips = (await fallbackLogLines()).filter(
      (l) => l.module === 'voice-inbox-fallback' && l.action === 'running-skipped-fresh' && l.taskId === 'vi-0000000000c2'
    );
    assert.equal(skips.length, 1, 'the fresh-unverifiable skip must be logged');
    assert.equal(skips[0].dispatchId, 'dispatch-c2c2c2c2c2c2');
    assert.equal(skips[0].ageSeconds, 300);
    assert.equal(skips[0].livePids, 0);
  });

  it('WP-C(c): a live dispatch with a fresh heartbeat at a fresh age is still skipped without kill or replay', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([runningFixture('vi-0000000000c3', 't-fresh-supervised', now)]);
    setDispatchId('vi-0000000000c3', 'dispatch-c3c3c3c3c3c3');
    const alive = [12345];
    const kr = killRecorder(alive);
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [fakePidEntry('dispatch-c3c3c3c3c3c3', { heartbeatAt: now - 30_000 })],
        ...cannedOsReads(alive),
        ...kr,
        loadVoiceInboxModules: async () => {
          throw new Error('must not be called — a live supervised dispatch is never replayed');
        },
        notifyFn,
      }
    );

    assert.equal(result.touched, 0);
    assert.deepEqual(kr.killed, [], 'a fresh live dispatch is never killed');
    assert.deepEqual(kr.removed, []);
    assert.equal(calls.length, 0);
    assert.equal(readTaskRow('vi-0000000000c3').state, 'running', 'the supervised run keeps working');
    const skips = (await fallbackLogLines()).filter(
      (l) => l.module === 'voice-inbox-fallback' && l.action === 'running-skipped-fresh' && l.taskId === 'vi-0000000000c3'
    );
    assert.equal(skips.length, 1, 'the fresh live skip must be logged');
    assert.equal(skips[0].livePids, 1);
  });

  it('WP-C(d): an alive-but-silent dispatch at a fresh age is NOT killed — the kill path keeps its 20-min threshold', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([runningFixture('vi-0000000000c4', 't-fresh-silent', now)]);
    setDispatchId('vi-0000000000c4', 'dispatch-c4c4c4c4c4c4');
    const alive = [12345];
    const kr = killRecorder(alive);

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        // Alive pids, NO heartbeatAt (pre-change entry = stale by default):
        // alive + silent, but only ~5 min old — kill-before-replay must wait
        // for the 20-min window.
        listWorkerPidsFn: async () => [fakePidEntry('dispatch-c4c4c4c4c4c4')],
        ...cannedOsReads(alive),
        ...kr,
        loadVoiceInboxModules: async () => {
          throw new Error('must not be called — a fresh alive-but-silent dispatch is not replayed');
        },
        notifyFn: async () => ({ sent: true, suppressed: false }),
      }
    );

    assert.equal(result.touched, 0);
    assert.deepEqual(kr.killed, [], 'no kill before the 20-min window');
    assert.deepEqual(kr.removed, []);
    assert.equal(readTaskRow('vi-0000000000c4').state, 'running');
    const skips = (await fallbackLogLines()).filter(
      (l) => l.module === 'voice-inbox-fallback' && l.action === 'running-skipped-fresh' && l.taskId === 'vi-0000000000c4'
    );
    assert.equal(skips.length, 1, 'the fresh alive-but-silent skip must be logged');
    assert.equal(skips[0].livePids, 1);
  });

  it('WP-C(e) regression: a 25-min running task with dead pids still replays exactly as today', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-0000000000c5',
        tenant_id: 't-old-dead',
        source: 'text',
        transcript: null,
        request_text: 'finish setting up the printer',
        state: 'running',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 5 * 60_000 + 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 5 * 60_000, now),
      },
    ]);
    setDispatchId('vi-0000000000c5', 'dispatch-c5c5c5c5c5c5');

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [fakePidEntry('dispatch-c5c5c5c5c5c5')],
        ...cannedOsReads([], []),
        killProcessFn: () => {},
        removeWorkerPidFn: async () => {},
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn: async () => ({ sent: true, suppressed: false }),
      }
    );

    assert.equal(result.touched, 1);
    assert.equal((result.detail as { running: number }).running, 1);
    assert.equal(readTaskRow('vi-0000000000c5').state, 'routed');
    assert.equal(readEvents('vi-0000000000c5').length, 1);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-0000000000c5').length, 1);
  });

  it('WP-C(f): an awaiting_input task follows the same fresh-verifiable-dead rule', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-0000000000c6',
        tenant_id: 't-fresh-await',
        source: 'text',
        transcript: null,
        request_text: 'approve the certificate renewal',
        state: 'awaiting_input',
        routed_to: OTHER_TOPIC,
        created_at: iso(FRESH_MS + 60 * 60_000, now),
        updated_at: iso(FRESH_MS, now),
      },
    ]);
    setDispatchId('vi-0000000000c6', 'dispatch-c6c6c6c6c6c6');
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      db.prepare(
        `INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt, params_json, status, created_at)
         VALUES (?, ?, ?, 'confirm', 'Proceed?', '{}', 'pending', ?)`
      ).run('ir-c6c6c6c6c6c6', 'vi-0000000000c6', 't-fresh-await', new Date().toISOString());
    } finally {
      db.close();
    }

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [fakePidEntry('dispatch-c6c6c6c6c6c6')],
        ...cannedOsReads([], []),
        killProcessFn: () => {},
        removeWorkerPidFn: async () => {},
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn: async () => ({ sent: true, suppressed: false }),
      }
    );

    assert.equal(result.touched, 1);
    assert.equal((result.detail as { awaiting: number }).awaiting, 1);
    assert.equal(readTaskRow('vi-0000000000c6').state, 'routed');
    assert.equal(readEvents('vi-0000000000c6').length, 1);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-0000000000c6').length, 1);
    const ask = new Database(voiceInboxLedgerPath(), { readonly: true, fileMustExist: true });
    try {
      const row = ask.prepare('SELECT status FROM input_requests WHERE request_id = ?').get('ir-c6c6c6c6c6c6') as { status: string };
      assert.equal(row.status, 'expired', "a dead worker's pending ask can never be answered — the replay expires it");
    } finally {
      ask.close();
    }
  });

  it('WP-C(g): the awaiting class keeps its own 20-min bound — 10-min unverifiable skips fresh, 25-min replays', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-0000000000c7',
        tenant_id: 't-fresh-await-unverified',
        source: 'text',
        transcript: null,
        request_text: 'approve the certificate renewal',
        state: 'awaiting_input',
        routed_to: OTHER_TOPIC,
        created_at: iso(10 * 60_000 + 60 * 60_000, now),
        updated_at: iso(10 * 60_000, now),
      },
      {
        task_id: 'vi-0000000000c8',
        tenant_id: 't-old-await-unverified',
        source: 'text',
        transcript: null,
        request_text: 'approve the certificate renewal',
        state: 'awaiting_input',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_AWAITING_DEAD_DISPATCH_STALE_MS + 5 * 60_000 + 60 * 60_000, now),
        updated_at: iso(DEFAULT_AWAITING_DEAD_DISPATCH_STALE_MS + 5 * 60_000, now),
      },
    ]);
    setDispatchId('vi-0000000000c7', 'dispatch-c7c7c7c7c7c7');
    setDispatchId('vi-0000000000c8', 'dispatch-c8c8c8c8c8c8');

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        // No registry entries at all: BOTH deaths are unverifiable — only the
        // class's own staleness bound separates them.
        listWorkerPidsFn: async () => [],
        ...cannedOsReads(),
        killProcessFn: () => {},
        removeWorkerPidFn: async () => {},
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn: async () => ({ sent: true, suppressed: false }),
      }
    );

    // Only the past-bound task replays.
    assert.equal(result.touched, 1);
    assert.equal((result.detail as { awaiting: number }).awaiting, 1);
    assert.equal(readTaskRow('vi-0000000000c7').state, 'awaiting_input');
    assert.deepEqual(readEvents('vi-0000000000c7'), []);
    assert.equal(readTaskRow('vi-0000000000c8').state, 'routed');
    assert.equal(readEvents('vi-0000000000c8').length, 1);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-0000000000c8').length, 1);

    const skips = (await fallbackLogLines()).filter(
      (l) => l.module === 'voice-inbox-fallback' && l.action === 'awaiting-skipped-fresh' && l.taskId === 'vi-0000000000c7'
    );
    assert.equal(skips.length, 1, 'the fresh unverifiable awaiting skip must be logged');
    assert.equal(skips[0].ageSeconds, 600);
  });
});

describe('voice-inbox-fallback — never-routed running tasks (2026-09-16, vi-d79c09c5eb37)', () => {
  function setDispatchId(taskId: string, dispatchId: string | null): void {
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      db.prepare('UPDATE tasks SET worker_dispatch_id = ? WHERE task_id = ?').run(dispatchId, taskId);
    } finally {
      db.close();
    }
  }

  /** The live shape: an inbox routing run stamped its dispatch while moving the
   *  task to running, then settled without route_task.py (routed_to NULL). */
  function neverRoutedTask(taskId: string, requestText: string, now: number): FixtureTask {
    return {
      task_id: taskId,
      tenant_id: `t-never-routed-${taskId.slice(-2)}`,
      source: 'voice',
      transcript: requestText,
      request_text: requestText,
      state: 'running',
      routed_to: null,
      created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 25 * 60_000, now),
      updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
    };
  }

  function deadDispatchDeps(notifyFn: NonNullable<VoiceInboxFallbackDeps['notifyFn']>): VoiceInboxFallbackDeps {
    return {
      listWorkerPidsFn: async () => [],
      ...cannedOsReads(),
      killProcessFn: () => {},
      removeWorkerPidFn: async () => {},
      loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
      notifyFn,
    };
  }

  it('NR-1: places a never-routed running task with a dead dispatch in the default target once, as a first routing', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([neverRoutedTask('vi-0000000000e1', 'remind me to call the plumber on monday', now)]);
    setDispatchId('vi-0000000000e1', 'dispatch-e1e1e1e1e1e1');
    const notify = recordingNotifyFn();

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, deadDispatchDeps(notify.notifyFn));

    assert.equal(result.touched, 1);
    assert.equal((result.detail as { running: number }).running, 1);
    const row = readTaskRow('vi-0000000000e1');
    assert.equal(row.state, 'routed');
    assert.equal(row.routed_to, GENERAL_KNOWLEDGE_TOPIC);
    const events = readEvents('vi-0000000000e1');
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'task.routed', 'a first routing, never a reroute');
    const payload = JSON.parse(events[0].payload_json);
    assert.equal(payload.routed_to, GENERAL_KNOWLEDGE_TOPIC);
    assert.ok(
      payload.reason.startsWith('Nothing was passed on for '),
      `reason was: ${payload.reason}`
    );
    // Brief 01 fail-proof (d): the operator-facing placed-reason names no machinery.
    assert.doesNotMatch(payload.reason, /deterministic|fallback/i);
    const queued = readRouteQueueLines().filter((l) => l.task_id === 'vi-0000000000e1');
    assert.equal(queued.length, 1);
    assert.equal(queued[0].chat_id, CHAT_ID);
    assert.equal(queued[0].thread_id, 0);
    assert.deepEqual(notify.calls, [], 'a first placement sends no re-dispatch line and no page');
  });

  it('NR-2: a keyword match places the never-routed task in that keyword topic', async () => {
    const now = Date.now();
    writeConfigYamlWithKeywords();
    writeTopicsJsonWithOther();
    await buildFixtureLedger([neverRoutedTask('vi-0000000000e2', 'pay the electricity invoice before friday', now)]);
    setDispatchId('vi-0000000000e2', 'dispatch-e2e2e2e2e2e2');
    const notify = recordingNotifyFn();

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, deadDispatchDeps(notify.notifyFn));

    assert.equal(result.touched, 1);
    const row = readTaskRow('vi-0000000000e2');
    assert.equal(row.state, 'routed');
    assert.equal(row.routed_to, OTHER_TOPIC);
    const queued = readRouteQueueLines().filter((l) => l.task_id === 'vi-0000000000e2');
    assert.equal(queued.length, 1);
    assert.equal(queued[0].thread_id, 555);
  });

  it('NR-M1 (member gates, 2026-11-23): a MEMBER never-routed task ignores the operator keyword pins and lands in her inbox lane', async () => {
    const now = Date.now();
    writeConfigYamlWithKeywords();
    writeTopicsJsonWithOther();
    await buildFixtureLedger([neverRoutedTask('vi-0000000000f1', 'pay the electricity invoice before friday', now)]);
    setDispatchId('vi-0000000000f1', 'dispatch-f1f1f1f1f1f1');
    const notify = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      { ...deadDispatchDeps(notify.notifyFn), tenantRoleFn: () => 'member' }
    );

    assert.equal(result.touched, 1);
    const row = readTaskRow('vi-0000000000f1');
    assert.equal(row.state, 'routed');
    assert.notEqual(row.routed_to, OTHER_TOPIC, 'the operator keyword-pinned area is never her target');
    assert.equal(row.routed_to, INBOX_TOPIC, 'her inbox lane (the configured inbox topic)');
  });

  it('NR-M2 control: the same keyword task for an OPERATOR tenant still lands in the keyword topic', async () => {
    const now = Date.now();
    writeConfigYamlWithKeywords();
    writeTopicsJsonWithOther();
    await buildFixtureLedger([neverRoutedTask('vi-0000000000f2', 'pay the electricity invoice before friday', now)]);
    setDispatchId('vi-0000000000f2', 'dispatch-f2f2f2f2f2f2');
    const notify = recordingNotifyFn();

    await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      { ...deadDispatchDeps(notify.notifyFn), tenantRoleFn: () => 'operator' }
    );

    assert.equal(readTaskRow('vi-0000000000f2').routed_to, OTHER_TOPIC);
  });

  it('NR-3: a second pass never places the same task again', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([neverRoutedTask('vi-0000000000e3', 'remind me to renew the car insurance', now)]);
    setDispatchId('vi-0000000000e3', 'dispatch-e3e3e3e3e3e3');
    const notify = recordingNotifyFn();

    await runVoiceInboxFallback({ now, everyMs: 300_000 }, deadDispatchDeps(notify.notifyFn));
    const second = await runVoiceInboxFallback({ now, everyMs: 300_000 }, deadDispatchDeps(notify.notifyFn));

    assert.equal(second.touched, 0);
    assert.equal(readEvents('vi-0000000000e3').length, 1);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-0000000000e3').length, 1);
  });

  it('NR-4: with no deterministic target the never-routed task fails honestly with one page', async () => {
    const now = Date.now();
    writeFileSync(join(tempDir, 'config.yaml'), 'voice_inbox:\n  port: 8787\n', 'utf8');
    writeTopicsJson();
    await buildFixtureLedger([neverRoutedTask('vi-0000000000e4', 'remind me to water the plants', now)]);
    setDispatchId('vi-0000000000e4', 'dispatch-e4e4e4e4e4e4');
    const notify = recordingNotifyFn();
    const savedOverride = process.env.PA_VOICE_INBOX_FALLBACK_DEFAULT_TOPIC;
    delete process.env.PA_VOICE_INBOX_FALLBACK_DEFAULT_TOPIC;
    try {
      const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, deadDispatchDeps(notify.notifyFn));
      assert.equal(result.touched, 1);
    } finally {
      if (savedOverride === undefined) delete process.env.PA_VOICE_INBOX_FALLBACK_DEFAULT_TOPIC;
      else process.env.PA_VOICE_INBOX_FALLBACK_DEFAULT_TOPIC = savedOverride;
    }
    const row = readTaskRow('vi-0000000000e4');
    assert.equal(row.state, 'failed');
    const events = readEvents('vi-0000000000e4');
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'task.failed');
    assert.equal(JSON.parse(events[0].payload_json).reason, NEVER_ROUTED_FAILED_REASON);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-0000000000e4').length, 0);
    assert.equal(notify.calls.length, 1);
    assert.equal(notify.calls[0].dedupKey, 'voice-inbox-never-routed-failed');
    assert.equal(notify.calls[0].dedupInstance, 'vi-0000000000e4');
    assert.equal(notify.calls[0].severity, 'warn');
  });

  it('NR-5: a never-routed task routed by someone else between the scan and the write is left alone', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([neverRoutedTask('vi-0000000000e5', 'remind me to book the dentist', now)]);
    setDispatchId('vi-0000000000e5', 'dispatch-e5e5e5e5e5e5');
    const notify = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        ...deadDispatchDeps(notify.notifyFn),
        // The scan->write race, materialized: the operator's reroute lands after
        // the scan selected the task but before this job's write.
        loadVoiceInboxModules: async () => {
          const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
          try {
            db.prepare('UPDATE tasks SET routed_to = ? WHERE task_id = ?').run(OTHER_TOPIC, 'vi-0000000000e5');
          } finally {
            db.close();
          }
          return fakeVoiceInboxModules();
        },
      }
    );

    assert.equal(result.touched, 0);
    const row = readTaskRow('vi-0000000000e5');
    assert.equal(row.state, 'running');
    assert.equal(row.routed_to, OTHER_TOPIC, 'the other writer routing stands');
    assert.equal(readEvents('vi-0000000000e5').length, 0);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-0000000000e5').length, 0);
  });
});

describe('voice-inbox route retry (2026-09-16, vi-d79c09c5eb37)', () => {
  function setColumns(taskId: string, cols: Record<string, string | null>): void {
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      for (const [col, value] of Object.entries(cols)) {
        db.prepare(`UPDATE tasks SET ${col} = ? WHERE task_id = ?`).run(value, taskId);
      }
    } finally {
      db.close();
    }
  }

  function fixtureTask(taskId: string, state: string, now: number, extra: Partial<FixtureTask> = {}): FixtureTask {
    return {
      task_id: taskId,
      tenant_id: `t-route-retry-${taskId.slice(-2)}`,
      source: 'voice',
      transcript: 'resend the breakdown email and the six invoices to the new address',
      request_text: 'resend the breakdown email and the six invoices to the new address',
      state,
      routed_to: null,
      created_at: iso(30 * 60_000, now),
      updated_at: iso(60_000, now),
      ...extra,
    };
  }

  function retryDeps() {
    return { repoRoot, loadVoiceInboxModules: async () => fakeVoiceInboxModules() };
  }

  function placementDeps(
    notifyFn: NonNullable<VoiceInboxFallbackDeps['notifyFn']>,
    loadVoiceInboxModules: NonNullable<VoiceInboxFallbackDeps['loadVoiceInboxModules']> = async () => fakeVoiceInboxModules()
  ): VoiceInboxFallbackDeps {
    return {
      listWorkerPidsFn: async () => [],
      ...cannedOsReads(),
      killProcessFn: () => {},
      removeWorkerPidFn: async () => {},
      loadVoiceInboxModules,
      notifyFn,
    };
  }

  it('RR-1: returns a never-routed running task to the settling topic once, as a legal routing (vi-d79c09c5eb37 shape)', async () => {
    const now = Date.now();
    await buildFixtureLedger([fixtureTask('vi-0000000000f1', 'running', now)]);
    setColumns('vi-0000000000f1', { worker_resource: 'topic--1009999999999_42-th347', worker_dispatch_id: '99bab794afa0' });

    const result = await returnVoiceTaskForRouting('vi-0000000000f1', INBOX_TOPIC, retryDeps());

    assert.equal(result.outcome, 'returned');
    const row = readTaskRow('vi-0000000000f1');
    assert.equal(row.state, 'routed');
    assert.equal(row.routed_to, INBOX_TOPIC);
    assert.equal(row.routing_reason, VOICE_ROUTE_RETRY_REASON);
    const events = readEvents('vi-0000000000f1');
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'task.routed');
    assert.deepEqual(JSON.parse(events[0].payload_json), { routed_to: INBOX_TOPIC, reason: VOICE_ROUTE_RETRY_REASON });
    assert.equal(readRouteQueueLines().length, 0, 'no route-queue line: the retry rides the thread, not the queue');
    assert.ok(voiceInboxRouteRetryPendingIds(['vi-0000000000f1']).has('vi-0000000000f1'));
    assert.ok(result.outcome === 'returned');
    assert.ok(result.message.includes('vi-0000000000f1'));
    assert.ok(result.message.includes('route_task.py'));
    assert.ok(result.message.includes('Do not run task_telemetry.py'));
    assert.ok(result.message.includes('resend the breakdown email'));
    assert.ok(!/\[Voice(?: inbox)? task vi-/.test(result.message), 'never shaped like an injection header');
  });

  it('RR-2: a second call finds the task routed and changes nothing', async () => {
    const now = Date.now();
    await buildFixtureLedger([fixtureTask('vi-0000000000f2', 'running', now)]);
    await returnVoiceTaskForRouting('vi-0000000000f2', INBOX_TOPIC, retryDeps());

    const second = await returnVoiceTaskForRouting('vi-0000000000f2', INBOX_TOPIC, retryDeps());

    assert.deepEqual(second, { outcome: 'skipped', taskId: 'vi-0000000000f2', reason: 'already routed' });
    assert.equal(readEvents('vi-0000000000f2').length, 1);
  });

  it('RR-3: a never-routed received task is returned too', async () => {
    const now = Date.now();
    await buildFixtureLedger([fixtureTask('vi-0000000000f3', 'received', now)]);

    const result = await returnVoiceTaskForRouting('vi-0000000000f3', INBOX_TOPIC, retryDeps());

    assert.equal(result.outcome, 'returned');
    assert.equal(readTaskRow('vi-0000000000f3').state, 'routed');
    assert.equal(readTaskRow('vi-0000000000f3').routed_to, INBOX_TOPIC);
  });

  it('RR-4: transcribing, awaiting_input, terminal and routed-elsewhere tasks are never returned', async () => {
    const now = Date.now();
    const cases: Array<[string, string, string | null]> = [
      ['vi-0000000000f4', 'transcribing', null],
      ['vi-0000000000f5', 'awaiting_input', null],
      ['vi-0000000000f6', 'done', null],
      ['vi-0000000000f7', 'failed', null],
      ['vi-0000000000f8', 'running', OTHER_TOPIC],
    ];
    await buildFixtureLedger(cases.map(([id, state, routedTo]) => fixtureTask(id, state, now, { routed_to: routedTo })));
    for (const [id, state, routedTo] of cases) {
      const result = await returnVoiceTaskForRouting(id, INBOX_TOPIC, retryDeps());
      assert.equal(result.outcome, 'skipped', `${id} (${state})`);
      const row = readTaskRow(id);
      assert.equal(row.state, state);
      assert.equal(row.routed_to, routedTo);
      assert.equal(readEvents(id).length, 0);
    }
  });

  it('RR-5: a routing that lands between the pre-check and the write wins', async () => {
    const now = Date.now();
    await buildFixtureLedger([fixtureTask('vi-0000000000f9', 'running', now)]);

    const result = await returnVoiceTaskForRouting('vi-0000000000f9', INBOX_TOPIC, {
      repoRoot,
      // The race, materialized: a late route lands after the read-only
      // pre-check but before the write transaction.
      loadVoiceInboxModules: async () => {
        const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
        try {
          db.prepare('UPDATE tasks SET routed_to = ? WHERE task_id = ?').run(OTHER_TOPIC, 'vi-0000000000f9');
        } finally {
          db.close();
        }
        return fakeVoiceInboxModules();
      },
    });

    assert.deepEqual(result, { outcome: 'skipped', taskId: 'vi-0000000000f9', reason: 'already routed' });
    assert.equal(readTaskRow('vi-0000000000f9').routed_to, OTHER_TOPIC, 'the other routing stands');
    assert.equal(readEvents('vi-0000000000f9').length, 0);
  });

  it('RR-6: the retry message stays inside the 4000-char steer limit for any request length', () => {
    const message = buildVoiceRouteRetryMessage({
      taskId: 'vi-0000000000fa',
      topicKey: INBOX_TOPIC,
      requestText: 'x'.repeat(10_000),
      repoRoot,
      topicNamesPath: join(tempDir, 'telegram-topic-names.json'),
    });
    assert.ok(message.length <= 4000, `length ${message.length}`);
    assert.ok(message.includes(`${'x'.repeat(VOICE_ROUTE_RETRY_REQUEST_MAX_CHARS)}…`));
    assert.ok(!message.includes('x'.repeat(VOICE_ROUTE_RETRY_REQUEST_MAX_CHARS + 1)));
    assert.ok(message.includes(`default topic ${GENERAL_KNOWLEDGE_TOPIC}`), 'the default topic is thread 0 of the routing chat');
    assert.ok(message.includes('task_request.py clean'), 'the cleanup step is named so it is skipped, never a blocker');
  });

  it('RR-9: a task re-sent while still transcribing keeps its one retry, and gets it once transcribed', async () => {
    const now = Date.now();
    await buildFixtureLedger([fixtureTask('vi-0000000000ec', 'transcribing', now)]);

    const early = await returnVoiceTaskForRouting('vi-0000000000ec', INBOX_TOPIC, retryDeps());

    assert.deepEqual(early, { outcome: 'skipped', taskId: 'vi-0000000000ec', reason: 'state transcribing' });
    assert.equal(readTaskRow('vi-0000000000ec').routed_to, null, 'nothing spent: routed_to is still empty');
    assert.equal(readEvents('vi-0000000000ec').length, 0);
    assert.equal(voiceInboxRouteRetryPendingIds(['vi-0000000000ec']).size, 0);

    setColumns('vi-0000000000ec', { state: 'received' }); // the transcript landed

    const later = await returnVoiceTaskForRouting('vi-0000000000ec', INBOX_TOPIC, retryDeps());

    assert.equal(later.outcome, 'returned');
    assert.equal(readTaskRow('vi-0000000000ec').routing_reason, VOICE_ROUTE_RETRY_REASON);
    assert.equal(readEvents('vi-0000000000ec').length, 1);
  });

  it('RR-7: no ledger, a malformed task id or a malformed topic key is a silent skip', async () => {
    assert.equal((await returnVoiceTaskForRouting('vi-0000000000fb', INBOX_TOPIC, retryDeps())).outcome, 'skipped');
    assert.equal((await returnVoiceTaskForRouting('not-a-task', INBOX_TOPIC, retryDeps())).outcome, 'skipped');
    assert.equal((await returnVoiceTaskForRouting('vi-0000000000fb', 'inbox', retryDeps())).outcome, 'skipped');
  });

  it('RR-8: the retry-pending reader returns only non-terminal tasks carrying the retry reason', async () => {
    const now = Date.now();
    await buildFixtureLedger([
      fixtureTask('vi-0000000000fc', 'routed', now, { routed_to: INBOX_TOPIC }),
      fixtureTask('vi-0000000000fd', 'running', now, { routed_to: INBOX_TOPIC }),
      fixtureTask('vi-0000000000fe', 'done', now, { routed_to: INBOX_TOPIC }),
      fixtureTask('vi-0000000000ff', 'routed', now, { routed_to: INBOX_TOPIC }),
    ]);
    for (const id of ['vi-0000000000fc', 'vi-0000000000fd', 'vi-0000000000fe']) {
      setColumns(id, { routing_reason: VOICE_ROUTE_RETRY_REASON });
    }
    setColumns('vi-0000000000ff', { routing_reason: 'Accounting correspondence' });

    const pending = voiceInboxRouteRetryPendingIds([
      'vi-0000000000fc',
      'vi-0000000000fd',
      'vi-0000000000fe',
      'vi-0000000000ff',
      'vi-000000000100',
    ]);

    assert.deepEqual([...pending].sort(), ['vi-0000000000fc', 'vi-0000000000fd']);
  });

  it('RB-1: a returned task still routed to the inbox 20 minutes later is placed, never replayed into the inbox', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      fixtureTask('vi-0000000000e6', 'routed', now, {
        routed_to: INBOX_TOPIC,
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 30 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 60_000, now),
      }),
    ]);
    setColumns('vi-0000000000e6', { routing_reason: VOICE_ROUTE_RETRY_REASON });
    const notify = recordingNotifyFn();

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, placementDeps(notify.notifyFn));

    assert.equal(result.touched, 1);
    const row = readTaskRow('vi-0000000000e6');
    assert.equal(row.state, 'routed');
    assert.equal(row.routed_to, GENERAL_KNOWLEDGE_TOPIC);
    const events = readEvents('vi-0000000000e6');
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'task.rerouted');
    const payload = JSON.parse(events[0].payload_json);
    assert.equal(payload.from, INBOX_TOPIC);
    assert.equal(payload.to, GENERAL_KNOWLEDGE_TOPIC);
    assert.ok(
      payload.reason.startsWith('Nothing was passed on for '),
      `reason was: ${payload.reason}`
    );
    // Brief 01 fail-proof (d): the operator-facing placed-reason names no machinery.
    assert.doesNotMatch(payload.reason, /deterministic|fallback/i);
    const queued = readRouteQueueLines().filter((l) => l.task_id === 'vi-0000000000e6');
    assert.equal(queued.length, 1);
    assert.equal(queued[0].thread_id, 0);
    assert.deepEqual(notify.calls, []);
    assert.equal(voiceInboxRouteRetryPendingIds(['vi-0000000000e6']).size, 0, 'the placement ends the retry shape');
  });

  it('RB-2: a returned task whose retry run died mid-run is placed from the dead-dispatch arm', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      fixtureTask('vi-0000000000e7', 'running', now, {
        routed_to: INBOX_TOPIC,
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      }),
    ]);
    setColumns('vi-0000000000e7', { routing_reason: VOICE_ROUTE_RETRY_REASON, worker_dispatch_id: 'dispatch-e7e7e7e7e7e7' });
    const notify = recordingNotifyFn();

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, placementDeps(notify.notifyFn));

    assert.equal(result.touched, 1);
    const row = readTaskRow('vi-0000000000e7');
    assert.equal(row.state, 'routed');
    assert.equal(row.routed_to, GENERAL_KNOWLEDGE_TOPIC);
    const events = readEvents('vi-0000000000e7');
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'task.rerouted');
    assert.equal(JSON.parse(events[0].payload_json).from, INBOX_TOPIC);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-0000000000e7').length, 1);
    assert.deepEqual(notify.calls, [], 'a placement sends no re-dispatch line');
  });

  it('RB-3: a stale routed task with an ordinary reason still replays to its own topic', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      fixtureTask('vi-0000000000e8', 'routed', now, {
        routed_to: INBOX_TOPIC,
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 30 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 60_000, now),
      }),
    ]);
    setColumns('vi-0000000000e8', { routing_reason: 'Accounting correspondence' });
    const notify = recordingNotifyFn();

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, placementDeps(notify.notifyFn));

    assert.equal(result.touched, 1);
    assert.equal(readTaskRow('vi-0000000000e8').routed_to, INBOX_TOPIC);
    const events = readEvents('vi-0000000000e8');
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'task.rerouted');
    assert.deepEqual(
      [JSON.parse(events[0].payload_json).from, JSON.parse(events[0].payload_json).to],
      [INBOX_TOPIC, INBOX_TOPIC]
    );
    const queued = readRouteQueueLines().filter((l) => l.task_id === 'vi-0000000000e8');
    assert.equal(queued.length, 1);
    assert.equal(queued[0].thread_id, 42);
  });

  it('RB-4: a returned task with no deterministic target fails honestly with one page', async () => {
    const now = Date.now();
    writeFileSync(join(tempDir, 'config.yaml'), 'voice_inbox:\n  port: 8787\n', 'utf8');
    writeTopicsJson();
    await buildFixtureLedger([
      fixtureTask('vi-0000000000e9', 'running', now, {
        routed_to: INBOX_TOPIC,
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      }),
    ]);
    setColumns('vi-0000000000e9', { routing_reason: VOICE_ROUTE_RETRY_REASON, worker_dispatch_id: 'dispatch-e9e9e9e9e9e9' });
    const notify = recordingNotifyFn();
    const savedOverride = process.env.PA_VOICE_INBOX_FALLBACK_DEFAULT_TOPIC;
    delete process.env.PA_VOICE_INBOX_FALLBACK_DEFAULT_TOPIC;
    try {
      const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, placementDeps(notify.notifyFn));
      assert.equal(result.touched, 1);
    } finally {
      if (savedOverride === undefined) delete process.env.PA_VOICE_INBOX_FALLBACK_DEFAULT_TOPIC;
      else process.env.PA_VOICE_INBOX_FALLBACK_DEFAULT_TOPIC = savedOverride;
    }

    assert.equal(readTaskRow('vi-0000000000e9').state, 'failed');
    const events = readEvents('vi-0000000000e9');
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'task.failed');
    assert.equal(JSON.parse(events[0].payload_json).reason, NEVER_ROUTED_FAILED_REASON);
    assert.equal(notify.calls.length, 1);
    assert.equal(notify.calls[0].dedupKey, 'voice-inbox-never-routed-failed');
  });

  it('RB-5: a returned task a worker picked up since the scan is left alone', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      fixtureTask('vi-0000000000ea', 'routed', now, {
        routed_to: INBOX_TOPIC,
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 30 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 60_000, now),
      }),
    ]);
    setColumns('vi-0000000000ea', { routing_reason: VOICE_ROUTE_RETRY_REASON });
    const notify = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      placementDeps(notify.notifyFn, async () => {
        const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
        try {
          db.prepare("UPDATE tasks SET state = 'running' WHERE task_id = ?").run('vi-0000000000ea');
        } finally {
          db.close();
        }
        return fakeVoiceInboxModules();
      })
    );

    assert.equal(result.touched, 0);
    const row = readTaskRow('vi-0000000000ea');
    assert.equal(row.state, 'running');
    assert.equal(row.routed_to, INBOX_TOPIC);
    assert.equal(readEvents('vi-0000000000ea').length, 0);
  });

  it('RB-6: a returned task whose routing reason changed since the scan is left alone', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      fixtureTask('vi-0000000000eb', 'running', now, {
        routed_to: INBOX_TOPIC,
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      }),
    ]);
    setColumns('vi-0000000000eb', { routing_reason: VOICE_ROUTE_RETRY_REASON, worker_dispatch_id: 'dispatch-ebebebebebeb' });
    const notify = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      placementDeps(notify.notifyFn, async () => {
        const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
        try {
          db.prepare('UPDATE tasks SET routing_reason = ? WHERE task_id = ?').run('Accounting correspondence', 'vi-0000000000eb');
        } finally {
          db.close();
        }
        return fakeVoiceInboxModules();
      })
    );

    assert.equal(result.touched, 0);
    assert.equal(readTaskRow('vi-0000000000eb').routed_to, INBOX_TOPIC);
    assert.equal(readEvents('vi-0000000000eb').length, 0);
  });
});

describe('voice-inbox-fallback — kill-before-replay, dedupe, thread-notify (t-32)', () => {
  function setDispatchId(taskId: string, dispatchId: string | null): void {
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      db.prepare('UPDATE tasks SET worker_dispatch_id = ? WHERE task_id = ?').run(dispatchId, taskId);
    } finally {
      db.close();
    }
  }

  function fakePidEntry(dispatchId: string, overrides: Partial<{ pid: number; descendants: number[] }> = {}) {
    return {
      pid: 12345,
      spawnedBy: 1,
      worker: 'agy',
      skill: 'topic--1009999999999_555',
      dispatchId,
      startedAt: new Date().toISOString(),
      ...overrides,
    };
  }

  it('never redoes a task that reached a terminal state between the scan and the write (running-skip-terminal)', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-000000000050',
        tenant_id: 't-dedupe-terminal',
        source: 'text',
        transcript: null,
        request_text: 'finish setting up the printer',
        state: 'running',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      },
    ]);
    setDispatchId('vi-000000000050', 'dispatch-ffffffffffff');
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [],
        ...cannedOsReads(),
        killProcessFn: () => {},
        removeWorkerPidFn: async () => {},
        loadVoiceInboxModules: async () => {
          // The scan→write race, materialized: by the time handleDeadDispatch
          // opens its write handle, the task has already finished through its
          // own worker's late telemetry.
          const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
          try {
            db.prepare("UPDATE tasks SET state = 'done' WHERE task_id = 'vi-000000000050'").run();
          } finally {
            db.close();
          }
          return fakeVoiceInboxModules();
        },
        notifyFn,
      }
    );

    assert.equal(result.touched, 0);
    assert.deepEqual(readEvents('vi-000000000050'), []);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-000000000050').length, 0);
    assert.equal(calls.length, 0, 'a terminal skip sends NO thread line (D7)');

    await flushLog();
    const appLog = await readFile(join(tempDir, 'app.log.jsonl'), 'utf8');
    const lines = appLog
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const skipLines = lines.filter(
      (l) => l.module === 'voice-inbox-fallback' && l.action === 'running-skip-terminal' && l.taskId === 'vi-000000000050'
    );
    assert.equal(skipLines.length, 1);
    assert.equal(skipLines[0].state, 'done');
  });

  it('aborts the pass when a kill target survives — no replay, registry evidence kept for the next pass (kill-incomplete)', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-000000000011',
        tenant_id: 't-kill-incomplete',
        source: 'text',
        transcript: null,
        request_text: 'finish setting up the printer',
        state: 'running',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      },
    ]);
    setDispatchId('vi-000000000011', 'dispatch-bbbbbbbbbbbb');
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [fakePidEntry('dispatch-bbbbbbbbbbbb')],
        ...cannedOsReads([12345]),
        killProcessFn: () => {}, // a no-op kill — the pid stays in the alive set
        removeWorkerPidFn: async () => {
          throw new Error('must not be called on an incomplete kill');
        },
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn,
      }
    );

    assert.equal(result.touched, 0);
    assert.deepEqual(readEvents('vi-000000000011'), []);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-000000000011').length, 0);
    assert.equal(calls.length, 0, 'no thread line when the pass aborts');

    await flushLog();
    const appLog = await readFile(join(tempDir, 'app.log.jsonl'), 'utf8');
    const lines = appLog
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const killStart = lines.filter(
      (l) => l.module === 'voice-inbox-fallback' && l.action === 'kill-before-replay' && l.taskId === 'vi-000000000011'
    );
    assert.equal(killStart.length, 1);
    assert.equal(typeof killStart[0].heartbeatAgeMinutes, 'number');
    assert.ok(killStart[0].heartbeatAgeMinutes >= 21);
    assert.deepEqual(killStart[0].killTargets, [12345]);
    const incomplete = lines.filter(
      (l) => l.module === 'voice-inbox-fallback' && l.action === 'kill-incomplete' && l.taskId === 'vi-000000000011'
    );
    assert.equal(incomplete.length, 1);
    assert.deepEqual(incomplete[0].survivors, [12345]);
  });

  it('does NOT replay a dispatch the observation layer shows live, however quiet — the 2026-10-14 phantom re-dispatch of a pwa-lane worker with no registry entry', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-000000000053',
        tenant_id: 't-live-lane-dispatch',
        source: 'text',
        transcript: null,
        request_text: 'finish setting up the printer',
        state: 'running',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      },
    ]);
    setDispatchId('vi-000000000053', 'dispatch-cccccccccccc');
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [],
        ...cannedOsReads(),
        liveDispatchIdsFn: async () => new Set(['dispatch-cccccccccccc']),
        killProcessFn: () => {},
        removeWorkerPidFn: async () => {},
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn,
      }
    );

    assert.equal(result.touched, 0);
    assert.equal(readTaskRow('vi-000000000053').state, 'running');
    assert.deepEqual(readEvents('vi-000000000053'), []);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-000000000053').length, 0);
    assert.equal(calls.length, 0);
  });

  it('a live-dispatch read fault fails open to the normal replay (a broken probe never strands a dead run)', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-000000000054',
        tenant_id: 't-live-read-fault',
        source: 'text',
        transcript: null,
        request_text: 'finish setting up the printer',
        state: 'running',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      },
    ]);
    setDispatchId('vi-000000000054', 'dispatch-dddddddddddd');

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [fakePidEntry('dispatch-dddddddddddd')],
        ...cannedOsReads(),
        liveDispatchIdsFn: async () => {
          throw new Error('observation read blew up');
        },
        killProcessFn: () => {},
        removeWorkerPidFn: async () => {},
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn: async () => ({ sent: true, suppressed: false }),
      }
    );

    assert.equal(result.touched, 1);
    assert.equal(readTaskRow('vi-000000000054').state, 'routed');
  });

  it("a dead-dispatch replay posts NOTHING to the target thread (operator directive 2026-10-15) and queues exactly one injection", async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-000000000051',
        tenant_id: 't-thread-notify-dead',
        source: 'text',
        transcript: null,
        request_text: 'finish setting up the printer',
        state: 'running',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      },
    ]);
    setDispatchId('vi-000000000051', 'dispatch-aaaaaaaaaaaa');
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [],
        ...cannedOsReads(),
        killProcessFn: () => {},
        removeWorkerPidFn: async () => {},
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn,
      }
    );

    assert.equal(result.touched, 1);
    assert.equal(calls.length, 0, 'a re-dispatch must not post any message');
    // Exactly ONE route-queue line: the replay injection.
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-000000000051').length, 1);
  });

  it("one candidate's kill failure never stops the batch", async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-000000000052',
        tenant_id: 't-batch-kill-a',
        source: 'text',
        transcript: null,
        request_text: 'finish setting up the printer',
        state: 'running',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      },
      {
        task_id: 'vi-000000000053',
        tenant_id: 't-batch-kill-b',
        source: 'text',
        transcript: null,
        request_text: 'finish setting up the printer',
        state: 'running',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      },
    ]);
    setDispatchId('vi-000000000052', 'dispatch-aaaaaaaaaaaa'); // A: entry pid 9001 alive
    setDispatchId('vi-000000000053', 'dispatch-bbbbbbbbbbbb'); // B: no entries
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [fakePidEntry('dispatch-aaaaaaaaaaaa', { pid: 9001 })],
        ...cannedOsReads([9001]),
        killProcessFn: (pid: number) => {
          if (pid === 9001) throw new Error('taskkill refused');
        },
        removeWorkerPidFn: async () => {},
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn,
      }
    );

    assert.equal(result.touched, 1, 'B replays; A aborts its own pass only');
    // A: kill failed → survivor → kill-incomplete, no replay.
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-000000000052').length, 0);
    await flushLog();
    const appLog = await readFile(join(tempDir, 'app.log.jsonl'), 'utf8');
    const lines = appLog
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const incomplete = lines.filter(
      (l) => l.module === 'voice-inbox-fallback' && l.action === 'kill-incomplete' && l.taskId === 'vi-000000000052'
    );
    assert.equal(incomplete.length, 1);
    assert.deepEqual(incomplete[0].survivors, [9001]);
    // B: dead path → full replay, no thread post.
    assert.equal(readEvents('vi-000000000053').length, 1);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-000000000053').length, 1);
    assert.equal(calls.length, 0, 'a re-dispatch must not post any message');
  });

  it('a stranger dispatch sharing only the topic resource string is never killed (dispatch-id equality, D12 mirror)', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-000000000054',
        tenant_id: 't-stranger-dispatch',
        source: 'text',
        transcript: null,
        request_text: 'finish setting up the printer',
        state: 'running',
        routed_to: OTHER_TOPIC, // same resource string as the stranger's skill
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      },
    ]);
    setDispatchId('vi-000000000054', 'dispatch-aaaaaaaaaaaa');
    // The registry holds ONLY a stranger dispatch whose default skill IS
    // OTHER_TOPIC's resource string — a resource match must never kill it.
    const alive = [7777];
    const kr = killRecorder(alive);
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [fakePidEntry('dispatch-zzzzzzzzzzzz', { pid: 7777 })],
        ...cannedOsReads(alive),
        ...kr,
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn,
      }
    );

    assert.deepEqual(kr.killed, []);
    assert.deepEqual(kr.removed, []);
    assert.equal(result.touched, 1, "the task's own dispatch has no live evidence → dead path replays");
    assert.equal(calls.length, 0, 'a re-dispatch must not post any message');
  });

  it('a throwing notifyFn is never reached on the kill+replay path (no thread post)', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-000000000011',
        tenant_id: 't-notify-throw-kill',
        source: 'text',
        transcript: null,
        request_text: 'finish setting up the printer',
        state: 'running',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      },
    ]);
    setDispatchId('vi-000000000011', 'dispatch-bbbbbbbbbbbb');
    const alive = [12345];
    const kr = killRecorder(alive);

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [fakePidEntry('dispatch-bbbbbbbbbbbb')],
        ...cannedOsReads(alive),
        ...kr,
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn: async () => {
          throw new Error('synthetic notify failure');
        },
      }
    );

    assert.equal(result.touched, 1, 'a notify failure must never block the kill+replay');
    assert.equal(readEvents('vi-000000000011').length, 1);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-000000000011').length, 1);

    // The replay no longer posts to the thread, so a throwing notifyFn is never
    // even called on this path (no redispatch-notify-failed line).
    await flushLog();
    const appLog = await readFile(join(tempDir, 'app.log.jsonl'), 'utf8');
    const failed = appLog
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((l) => l.action === 'redispatch-notify-failed' && l.taskId === 'vi-000000000011');
    assert.equal(failed.length, 0, 'the dead-dispatch replay must not attempt a thread notify');

  });
});

// AI-221 (2026-09-14, task vi-7790f35108f8): a live dispatch whose executor
// heartbeat (the worker-pids entry file's mtime) is FRESH is supervised — the
// executor's own idle/no-progress/evaluator/absolute-timeout ladder owns hang
// recovery, so the fallback must neither kill nor replay it. A missing or
// stale heartbeat falls back to the pre-change kill/replay behavior, which is
// exactly why every pre-existing test above (entries without heartbeatAt)
// stays green unchanged.
describe('voice-inbox-fallback — supervised-dispatch skip (AI-221 heartbeat)', () => {
  const MINUTE = 60_000;

  function setDispatchId(taskId: string, dispatchId: string | null): void {
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      db.prepare('UPDATE tasks SET worker_dispatch_id = ? WHERE task_id = ?').run(dispatchId, taskId);
    } finally {
      db.close();
    }
  }

  function fakePidEntry(
    dispatchId: string,
    overrides: Partial<{ pid: number; descendants: number[]; heartbeatAt: number }> = {}
  ) {
    return {
      pid: 12345,
      spawnedBy: 1,
      worker: 'agy',
      skill: 'topic--1009999999999_555',
      dispatchId,
      startedAt: new Date().toISOString(),
      ...overrides,
    };
  }

  // Same 21-min-stale running fixture the dead-dispatch describes use —
  // stale enough that the pre-change job always killed/replayed it.
  async function buildStaleRunningTask(taskId: string, tenantId: string, dispatchId: string, now: number): Promise<void> {
    await buildFixtureLedger([
      {
        task_id: taskId,
        tenant_id: tenantId,
        source: 'text',
        transcript: null,
        request_text: 'finish setting up the printer',
        state: 'running',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      },
    ]);
    setDispatchId(taskId, dispatchId);
  }

  it('skips kill+replay for a live dispatch with a fresh executor heartbeat (incident shape: 21-min ledger staleness, 30-s heartbeat)', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildStaleRunningTask('vi-000000000060', 't-supervised-skip', 'dispatch-bbbbbbbbbbbb', now);
    const alive = [12345];
    const kr = killRecorder(alive);
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [fakePidEntry('dispatch-bbbbbbbbbbbb', { heartbeatAt: now - 30_000 })],
        ...cannedOsReads(alive),
        ...kr,
        loadVoiceInboxModules: async () => {
          throw new Error('must not be called — a supervised dispatch is never replayed');
        },
        notifyFn,
      }
    );

    assert.equal(result.touched, 0);
    assert.equal((result.detail as { running: number }).running, 0);
    assert.deepEqual(kr.killed, []);
    assert.deepEqual(kr.removed, []);
    assert.equal(calls.length, 0, 'a supervised skip sends no operator or thread notify');
    assert.deepEqual(readEvents('vi-000000000060'), []);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-000000000060').length, 0);
    assert.equal(readTaskRow('vi-000000000060').state, 'running', 'the supervised run keeps working');

    await flushLog();
    const appLog = await readFile(join(tempDir, 'app.log.jsonl'), 'utf8');
    const lines = appLog
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const skips = lines.filter(
      (l) => l.module === 'voice-inbox-fallback' && l.action === 'running-skipped-supervised' && l.taskId === 'vi-000000000060'
    );
    assert.equal(skips.length, 1);
    assert.equal(skips[0].dispatchId, 'dispatch-bbbbbbbbbbbb');
    assert.equal(skips[0].heartbeatAgeSeconds, 30);
    assert.equal(skips[0].livePids, 1);
  });

  it('known-bad: a stale heartbeat (20 min) does NOT block kill-before-replay — the guard can fail', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildStaleRunningTask('vi-000000000061', 't-supervised-stale', 'dispatch-bbbbbbbbbbbb', now);
    const alive = [12345];
    const kr = killRecorder(alive);
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [fakePidEntry('dispatch-bbbbbbbbbbbb', { heartbeatAt: now - 20 * MINUTE })],
        ...cannedOsReads(alive),
        ...kr,
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn,
      }
    );

    // Kill-before-replay + running-reroute fire exactly as before the change.
    assert.equal(result.touched, 1);
    assert.equal((result.detail as { running: number }).running, 1);
    assert.deepEqual(kr.killed, [12345], 'every alive target is killed');
    assert.deepEqual(kr.removed, [12345], 'the registry entry is removed after the clean kill');
    assert.equal(readEvents('vi-000000000061').length, 1);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-000000000061').length, 1);
    assert.equal(calls.length, 0, 'a re-dispatch must not post any message');
  });

  it('a pre-change registry entry with no heartbeatAt is treated stale — kill+replay unchanged (conservative default)', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildStaleRunningTask('vi-000000000062', 't-supervised-no-field', 'dispatch-bbbbbbbbbbbb', now);
    const alive = [12345];
    const kr = killRecorder(alive);

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        // fakePidEntry with no heartbeatAt override = a pre-change entry file.
        listWorkerPidsFn: async () => [fakePidEntry('dispatch-bbbbbbbbbbbb')],
        ...cannedOsReads(alive),
        ...kr,
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn: async () => ({ sent: true, suppressed: false }),
      }
    );

    assert.equal(result.touched, 1);
    assert.deepEqual(kr.killed, [12345]);
    assert.deepEqual(kr.removed, [12345]);
    assert.equal(readEvents('vi-000000000062').length, 1);
  });

  it('dead dispatch (no registry entry, nothing alive) still replays and the reroute reason says "no live helper process for its dispatch"', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildStaleRunningTask('vi-000000000063', 't-supervised-dead', 'dispatch-aaaaaaaaaaaa', now);

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [],
        ...cannedOsReads(),
        killProcessFn: () => {},
        removeWorkerPidFn: async () => {},
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn: async () => ({ sent: true, suppressed: false }),
      }
    );

    assert.equal(result.touched, 1);
    assert.equal((result.detail as { running: number }).running, 1);
    const events = readEvents('vi-000000000063');
    assert.equal(events.length, 1);
    const payload = JSON.parse(events[0].payload_json);
    assert.match(String(payload.reason), /no live helper process for its dispatch/);
  });

  it('reason strings split on the kill path: killed replays say "killed", dead replays say "no live helper process"', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildStaleRunningTask('vi-000000000064', 't-reason-killed', 'dispatch-bbbbbbbbbbbb', now);
    await buildStaleRunningTask('vi-000000000065', 't-reason-dead', 'dispatch-aaaaaaaaaaaa', now);
    const alive = [12345];
    const kr = killRecorder(alive);

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [fakePidEntry('dispatch-bbbbbbbbbbbb', { heartbeatAt: now - 20 * MINUTE })],
        ...cannedOsReads(alive),
        ...kr,
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn: async () => ({ sent: true, suppressed: false }),
      }
    );

    assert.equal(result.touched, 2, 'both tasks replay');
    const killedPayload = JSON.parse(readEvents('vi-000000000064')[0].payload_json);
    assert.match(String(killedPayload.reason), /helper processes were killed/);
    assert.match(String(killedPayload.reason), /no live helper run for its dispatch/);
    // The trailing guidance is byte-identical on both branches.
    assert.match(String(killedPayload.reason), /never gate the decision in chat$/);
    const deadPayload = JSON.parse(readEvents('vi-000000000065')[0].payload_json);
    assert.match(String(deadPayload.reason), /no live helper process for its dispatch/);
    assert.match(String(deadPayload.reason), /never gate the decision in chat$/);
  });

  it('freshestSupervisionAgeMs: freshest entry wins, other dispatch ids ignored, nothing eligible → undefined', () => {
    const now = 1_000_000_000;
    const entries = [
      fakePidEntry('dispatch-bbbbbbbbbbbb', { pid: 1, heartbeatAt: now - 10 * MINUTE }), // stale
      fakePidEntry('dispatch-bbbbbbbbbbbb', { pid: 2, heartbeatAt: now - 30_000 }), // fresh — wins
      fakePidEntry('dispatch-zzzzzzzzzzzz', { pid: 3, heartbeatAt: now - 1 }), // other dispatch — ignored
      fakePidEntry('dispatch-bbbbbbbbbbbb', { pid: 4 }), // no heartbeatAt — contributes nothing
    ];
    assert.equal(freshestSupervisionAgeMs('dispatch-bbbbbbbbbbbb', entries, now), 30_000);
    assert.equal(freshestSupervisionAgeMs('dispatch-oooooooooooo', entries, now), undefined);
    assert.equal(freshestSupervisionAgeMs('dispatch-bbbbbbbbbbbb', [], now), undefined);
  });
});

describe('voice-inbox fallback — conversation briefing reaches the replayed entry', () => {
  it('threads the conversation briefing between the routing header and the request text', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-000000000020',
        tenant_id: 't-briefing-stale',
        source: 'text',
        transcript: null,
        request_text: 'reminder about renewing the passport',
        state: 'routed',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 5 * 60_000, now),
      },
    ]);

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      { loadVoiceInboxModules: async () => fakeVoiceInboxModules() }
    );

    assert.equal(result.touched, 1);
    const queued = readRouteQueueLines().filter((l) => l.task_id === 'vi-000000000020');
    assert.equal(queued.length, 1);
    const text = queued[0].text as string;
    const marker = '] ';
    const idx = text.indexOf(marker);
    assert.ok(idx >= 0, 'expected the routing header close bracket in the injection text');
    const afterHeader = text.slice(idx + marker.length);
    // WP2 2026-10-19: same pin on the REAL head shape (WP3: the fixture's own
    // conversation id) — placement assertion unchanged.
    assert.ok(
      afterHeader.startsWith(fakeBriefBlock('vi-000000000020')),
      `expected the briefing immediately after "] ", got: ${afterHeader.slice(0, 40)}`
    );
    assert.ok(
      afterHeader.slice(fakeBriefBlock('vi-000000000020').length)
        .startsWith('reminder about renewing the passport'),
      'expected the request text immediately after the briefing'
    );
  });

  it('logs briefing-skipped and still appends the replay when buildConversationBriefing throws', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-000000000021',
        tenant_id: 't-briefing-throws',
        source: 'text',
        transcript: null,
        request_text: 'reminder about the annual checkup',
        state: 'routed',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 5 * 60_000, now),
      },
    ]);

    // WP2 2026-10-19: spread the default fake briefing (it now carries the
    // budget/floor/clamp members the fixed composer reads) and override only
    // buildConversationBriefing — the synthetic failure must stay the one the
    // pin matches on. The fixture task is self-rooted (no prior turns), so
    // the composed-entry gate stays silent and the E32 tolerance still lands
    // the delivery.
    const defaultFake = fakeVoiceInboxModules();
    const throwingModules: VoiceInboxModules = {
      ...defaultFake,
      briefing: {
        ...defaultFake.briefing,
        buildConversationBriefing() {
          throw new Error('synthetic briefing failure');
        },
      } as VoiceInboxBriefingModule,
    };

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      { loadVoiceInboxModules: async () => throwingModules }
    );

    assert.equal(result.touched, 1);
    const row = readTaskRow('vi-000000000021');
    assert.equal(row.state, 'routed');
    const queued = readRouteQueueLines().filter((l) => l.task_id === 'vi-000000000021');
    assert.equal(queued.length, 1);
    assert.doesNotMatch(queued[0].text as string, /BRIEFING/);

    await flushLog();
    const appLog = await readFile(join(tempDir, 'app.log.jsonl'), 'utf8');
    const lines = appLog
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const skipLines = lines.filter(
      (l) => l.module === 'voice-inbox-fallback' && l.action === 'briefing-skipped' && l.taskId === 'vi-000000000021'
    );
    assert.equal(skipLines.length, 1, 'expected exactly one briefing-skipped log line');
    assert.match(String(skipLines[0].error ?? ''), /synthetic briefing failure/);
  });
});

/**
 * WP2 follow-up (2026-10-19): the fallback composer keyed its briefing gate
 * on CONVERSATION_BRIEFING_MIN (200) over an UNCLAMPED
 * buildTargetInjectionText base — a long request pushed the real budget
 * under conversationBriefingFloor and the re-dispatched continuation reached
 * a fresh worker with NO conversation block (the vi-f297dc3cd5f6 incident
 * shape, on the path that fired three times on incident day). The fix keys
 * both composer sites on conversationBriefingFloor, clamps the request WP-2
 * style (truncate + task_request.py pointer), and REFUSES a composed
 * continuation re-delivery that still carries no `Conversation so far (`
 * block — no silent send, an error page (`voice-inbox-briefing-missing`,
 * dedupInstance per task) and the task left routed for the existing
 * retry/lap-cap ladder.
 *
 * Can-fail proof: FB1/FB2/FB3 were run against the UNFIXED fallback (fake
 * producer already carrying the real budget math) and failed exactly as the
 * incident predicts; FB4 is the short-request control.
 */
describe('voice-inbox fallback — a continuation re-delivery always carries its briefing block (WP2)', () => {
  /** ~4000 chars: with the fake producer's real budget math
   *  (briefingBudget = min(1200, 3950 - base.length)) the unclamped budget is
   *  deeply negative, so the pre-fix CONVERSATION_BRIEFING_MIN gate skips the
   *  briefing entirely. */
  const LONG_REQUEST = 'please finish the card reorder, specifics: ' + 'detail '.repeat(560);
  const CONV = 'vi-000000000030';

  function setDispatchId(taskId: string, dispatchId: string | null): void {
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      db.prepare('UPDATE tasks SET worker_dispatch_id = ? WHERE task_id = ?').run(dispatchId, taskId);
    } finally {
      db.close();
    }
  }

  interface Page {
    title: string;
    body: string;
    opts: { dedupKey?: string; dedupInstance?: string; severity?: string };
  }

  function recordingNotify(pages: Page[]): NonNullable<VoiceInboxFallbackDeps['notifyFn']> {
    return async (title, body, opts) => {
      pages.push({ title, body, opts: (opts ?? {}) as Page['opts'] });
      return { sent: true, suppressed: false };
    };
  }

  /** A continuation fixture pair: vi-...030 is the conversation's first turn
   *  (terminal — a done sibling must never block a replay), ...031 continues
   *  its conversation and is the stuck row. The stuck row carries a
   *  worker_dispatch_id (WP-1 reconciliation, 2026-11-14): these tests measure
   *  the WP2/WP3 briefing-composition pages, and a dispatch-less routed row
   *  would additionally page the WP-1 routed-stale page, tripling every count
   *  here. Same reconciliation the running-arm twins (FB3/FB6) already had. */
  async function buildContinuationPair(taskId: string, tenantId: string, requestText: string, now: number): Promise<void> {
    await buildFixtureLedger([
      {
        task_id: CONV,
        tenant_id: tenantId,
        source: 'text',
        transcript: null,
        request_text: 'first turn of the conversation',
        state: 'done',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 3 * 60 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 2 * 60 * 60_000, now),
      },
      {
        task_id: taskId,
        tenant_id: tenantId,
        source: 'text',
        transcript: null,
        request_text: requestText,
        state: 'routed',
        routed_to: OTHER_TOPIC,
        conversation_id: CONV,
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 5 * 60_000, now),
      },
    ]);
    setDispatchId(taskId, 'dispatch-wp2cont00001');
  }

  it('FB1 (can-fail): a long unclamped stale-routed continuation still carries the block — the clamp runs', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildContinuationPair('vi-000000000031', 't-wp2-clamp', LONG_REQUEST, now);
    const pages: Page[] = [];

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn: recordingNotify(pages),
      }
    );

    assert.equal(result.touched, 1, 'the re-delivery lands (clamped, never dropped)');
    const queued = readRouteQueueLines().filter((l) => l.task_id === 'vi-000000000031');
    assert.equal(queued.length, 1);
    const text = String(queued[0].text);
    assert.ok(
      text.includes('Conversation so far ('),
      `expected the briefing block in the clamped re-delivery, got head: ${text.slice(0, 120)}`
    );
    assert.ok(
      text.includes('task_request.py" show --task vi-000000000031'),
      'expected the WP-2 request pointer in the clamped re-delivery'
    );
    assert.equal(text.split('Conversation so far (').length - 1, 1, 'exactly one briefing block');
    assert.equal(pages.length, 0, 'no page when the clamp fits the briefing');
  });

  it('FB2 (can-fail): a continuation whose briefing cannot be built is refused and paged, never silently sent', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildContinuationPair('vi-000000000032', 't-wp2-refuse', LONG_REQUEST, now);
    const pages: Page[] = [];
    const modules = fakeVoiceInboxModules();
    // The briefing cannot be produced at all (the degenerate corner the
    // clamp cannot always fix) — the composed-entry gate must refuse.
    (modules.briefing as unknown as { buildConversationBriefing: () => string }).buildConversationBriefing =
      () => '';

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        loadVoiceInboxModules: async () => modules,
        notifyFn: recordingNotify(pages),
      }
    );

    assert.equal(result.touched, 0, 'a contextless continuation is never counted as delivered');
    const queued = readRouteQueueLines().filter((l) => l.task_id === 'vi-000000000032');
    assert.equal(queued.length, 0, 'no silent contextless append');
    const row = readTaskRow('vi-000000000032');
    assert.equal(row.state, 'routed', 'the task stays routed for the retry/lap-cap ladder');
    assert.equal(pages.length, 1, 'exactly one error page');
    assert.match(pages[0].title, /vi-000000000032/);
    assert.equal(pages[0].opts.severity, 'error');
    assert.equal(pages[0].opts.dedupKey, 'voice-inbox-briefing-missing');
    assert.equal(pages[0].opts.dedupInstance, 'vi-000000000032');
  });

  it('FB3 (can-fail): the dead-dispatch re-dispatch arm clamps a long continuation the same way', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: CONV,
        tenant_id: 't-wp2-dead',
        source: 'text',
        transcript: null,
        request_text: 'first turn of the conversation',
        state: 'done',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 3 * 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 2 * 60 * 60_000, now),
      },
      {
        task_id: 'vi-000000000033',
        tenant_id: 't-wp2-dead',
        source: 'text',
        transcript: null,
        request_text: LONG_REQUEST,
        state: 'running',
        routed_to: OTHER_TOPIC,
        conversation_id: CONV,
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      },
    ]);
    setDispatchId('vi-000000000033', 'dispatch-wp2dead0001');
    const pages: Page[] = [];

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [],
        ...cannedOsReads(),
        killProcessFn: () => {},
        removeWorkerPidFn: async () => {},
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn: recordingNotify(pages),
      }
    );

    assert.equal(result.touched, 1);
    const queued = readRouteQueueLines().filter((l) => l.task_id === 'vi-000000000033');
    assert.equal(queued.length, 1);
    const text = String(queued[0].text);
    assert.ok(
      text.includes('Conversation so far ('),
      `expected the briefing block in the dead-dispatch re-dispatch, got head: ${text.slice(0, 120)}`
    );
    assert.ok(
      text.includes('task_request.py" show --task vi-000000000033'),
      'expected the WP-2 request pointer in the clamped re-dispatch'
    );
    assert.equal(pages.length, 0, 'no page when the clamp fits the briefing');
  });

  it('FB4 (control): a short-request continuation keeps its block and is never truncated', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildContinuationPair('vi-000000000034', 't-wp2-short', 'reminder about renewing the passport', now);
    const pages: Page[] = [];

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn: recordingNotify(pages),
      }
    );

    assert.equal(result.touched, 1);
    const queued = readRouteQueueLines().filter((l) => l.task_id === 'vi-000000000034');
    assert.equal(queued.length, 1);
    const text = String(queued[0].text);
    assert.ok(text.includes('Conversation so far ('), 'the block rides a short continuation too');
    assert.ok(
      !text.includes('task_request.py" show --task'),
      'a request whose briefing fits is never truncated to the pointer'
    );
    assert.ok(text.includes('reminder about renewing the passport'), 'the verbatim request text rides');
    assert.equal(pages.length, 0);
  });
});

/**
 * WP3 (2026-10-19 spoof-hardening): the composed-entry gate's presence scan
 * is keyed to the task's OWN conversation — a full head line
 * `Conversation so far (<own id>): <N> earlier turn(s), oldest first.` —
 * never the bare `Conversation so far (` literal. A block (or request text)
 * merely QUOTING the literal, carrying a foreign conversation's id, or with a
 * wrong turn-count shape is treated as ABSENT and the continuation is
 * refused, exactly like a genuinely missing block (WP2 verifier finding 1:
 * the old `includes` scan let a quoted literal suppress the refusal).
 *
 * Can-fail proof: FB5/FB6 were run against the UNFIXED fallback and delivered
 * the foreign-id block (touched=1, no page) exactly as the spoof predicts.
 */
describe('voice-inbox fallback — the briefing presence scan is keyed to the OWN conversation (WP3)', () => {
  /** The spoof block: the REAL head shape for a DIFFERENT conversation — the
   *  2026-10-19 cross-thread misdirection shape, delivered as "context". */
  const FOREIGN_BRIEF_BLOCK =
    'Conversation so far (vi-0000000000ff): 2 earlier turn(s), oldest first.\nBRIEFING\n';
  const CONV = 'vi-000000000030';

  function setDispatchId(taskId: string, dispatchId: string | null): void {
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      db.prepare('UPDATE tasks SET worker_dispatch_id = ? WHERE task_id = ?').run(dispatchId, taskId);
    } finally {
      db.close();
    }
  }

  /** The WP2 describe's continuation fixture pair, local here: ...030 is the
   *  conversation's first turn, `taskId` continues its conversation and is the
   *  stuck row. The stuck row carries a worker_dispatch_id (WP-1
   *  reconciliation, 2026-11-14): FB5 measures the briefing-missing page, and
   *  a dispatch-less routed row would additionally page the WP-1 routed-stale
   *  page. Same reconciliation the running-arm twin (FB6) already had. */
  async function buildContinuationPair(taskId: string, tenantId: string, requestText: string, now: number): Promise<void> {
    await buildFixtureLedger([
      {
        task_id: CONV,
        tenant_id: tenantId,
        source: 'text',
        transcript: null,
        request_text: 'first turn of the conversation',
        state: 'done',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 3 * 60 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 2 * 60 * 60_000, now),
      },
      {
        task_id: taskId,
        tenant_id: tenantId,
        source: 'text',
        transcript: null,
        request_text: requestText,
        state: 'routed',
        routed_to: OTHER_TOPIC,
        conversation_id: CONV,
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 5 * 60_000, now),
      },
    ]);
    setDispatchId(taskId, 'dispatch-wp3cont00001');
  }

  function fakeWithBriefBlock(block: string): VoiceInboxModules {
    const modules = fakeVoiceInboxModules();
    (modules.briefing as unknown as { buildConversationBriefing: () => string })
      .buildConversationBriefing = () => block;
    return modules;
  }

  interface Page {
    title: string;
    body: string;
    opts: { dedupKey?: string; dedupInstance?: string; severity?: string };
  }

  function recordingNotify(pages: Page[]): NonNullable<VoiceInboxFallbackDeps['notifyFn']> {
    return async (title, body, opts) => {
      pages.push({ title, body, opts: (opts ?? {}) as Page['opts'] });
      return { sent: true, suppressed: false };
    };
  }

  it('FB5 (can-fail): a stale-routed continuation carrying only a FOREIGN conversation head line is refused, never delivered', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildContinuationPair('vi-000000000035', 't-wp3-spoof', 'short follow-up about the card', now);
    const pages: Page[] = [];

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        loadVoiceInboxModules: async () => fakeWithBriefBlock(FOREIGN_BRIEF_BLOCK),
        notifyFn: recordingNotify(pages),
      }
    );

    assert.equal(result.touched, 0, 'a foreign-id block is not context — never delivered');
    const queued = readRouteQueueLines().filter((l) => l.task_id === 'vi-000000000035');
    assert.equal(queued.length, 0, 'no append of a spoofed continuation');
    const row = readTaskRow('vi-000000000035');
    assert.equal(row.state, 'routed', 'the task stays routed for the retry/lap-cap ladder');
    assert.equal(pages.length, 1, 'exactly one error page');
    assert.equal(pages[0].opts.severity, 'error');
    assert.equal(pages[0].opts.dedupKey, 'voice-inbox-briefing-missing');
    assert.equal(pages[0].opts.dedupInstance, 'vi-000000000035');
  });

  it('FB6 (can-fail): the dead-dispatch arm refuses a foreign-id block the same way', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: CONV,
        tenant_id: 't-wp3-dead-spoof',
        source: 'text',
        transcript: null,
        request_text: 'first turn of the conversation',
        state: 'done',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 3 * 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 2 * 60 * 60_000, now),
      },
      {
        task_id: 'vi-000000000036',
        tenant_id: 't-wp3-dead-spoof',
        source: 'text',
        transcript: null,
        request_text: 'short follow-up about the card',
        state: 'running',
        routed_to: OTHER_TOPIC,
        conversation_id: CONV,
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      },
    ]);
    setDispatchId('vi-000000000036', 'dispatch-wp3spoof0001');
    const pages: Page[] = [];

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [],
        ...cannedOsReads(),
        killProcessFn: () => {},
        removeWorkerPidFn: async () => {},
        loadVoiceInboxModules: async () => fakeWithBriefBlock(FOREIGN_BRIEF_BLOCK),
        notifyFn: recordingNotify(pages),
      }
    );

    assert.equal(result.touched, 0, 'the dead-dispatch arm refuses the spoof too');
    const queued = readRouteQueueLines().filter((l) => l.task_id === 'vi-000000000036');
    assert.equal(queued.length, 0, 'no append of a spoofed continuation');
    assert.equal(readTaskRow('vi-000000000036').state, 'routed');
    assert.equal(pages.length, 1, 'exactly one error page');
    assert.equal(pages[0].opts.dedupInstance, 'vi-000000000036');
  });
});

describe('voice-inbox-fallback — stuck-placement alert (bounded-noise reroute threshold)', () => {
  /** The stuck-placement fixtures carry a worker_dispatch_id (WP-1
   *  reconciliation, 2026-11-14): this describe measures the BOUNDED-NOISE
   *  threshold alert, and a dispatch-less routed row would additionally page
   *  the WP-1 routed-stale page on every replay attempt. The dispatch-less
   *  incident shape is pinned by the WP-1 describe below, which builds its own
   *  dispatch-less fixtures. */
  async function buildStaleRoutedTask(taskId: string, tenantId: string, now: number): Promise<void> {
    await buildFixtureLedger([
      {
        task_id: taskId,
        tenant_id: tenantId,
        source: 'text',
        transcript: null,
        request_text: 'reminder about renewing the passport',
        state: 'routed',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 5 * 60_000, now),
      },
    ]);
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      db.prepare('UPDATE tasks SET worker_dispatch_id = ? WHERE task_id = ?').run('dispatch-stuckalert0001', taskId);
    } finally {
      db.close();
    }
  }

  it('below the reroute-alert threshold no notification fires and the replay still proceeds', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildStaleRoutedTask('vi-000000000040', 't-stuck-below', now);
    seedRerouteEvents('vi-000000000040', 't-stuck-below', 2); // one under the default of 3
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      { loadVoiceInboxModules: async () => fakeVoiceInboxModules(), notifyFn }
    );

    assert.equal(result.touched, 1);
    assert.equal(calls.length, 0, '2 prior re-routes are under the default threshold of 3');
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-000000000040').length, 1);
    assert.equal(readEvents('vi-000000000040').length, 3); // 2 seeded + 1 new
  });

  it('at the reroute-alert threshold the operator is notified once and the replay still proceeds', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildStaleRoutedTask('vi-000000000041', 't-stuck-at', now);
    seedRerouteEvents('vi-000000000041', 't-stuck-at', 3);
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      { loadVoiceInboxModules: async () => fakeVoiceInboxModules(), notifyFn }
    );

    assert.equal(result.touched, 1, 'the alert must never gate the replay');
    assert.equal(calls.length, 1);
    assert.equal(String(calls[0].subject), 'Voice-inbox task stuck: vi-000000000041');
    assert.equal(calls[0].dedupKey, 'voice-inbox-stuck');
    assert.equal(calls[0].dedupInstance, 'vi-000000000041');
    assert.equal(calls[0].severity, 'warn');
    const body = String(calls[0].body);
    assert.match(body, /Re-sent 3 times, still no helper picked it up — flagging for attention/);
    // Brief 01 fail-proof (d): operator-facing notice text names no machinery.
    assert.doesNotMatch(body, /deterministic|fallback/i);
    assert.match(body, /age 62 min\)\./); // created_at is DEFAULT_ROUTED_STALE_MS + 60 min ago
    assert.match(body, new RegExp(`Target topic: ${OTHER_TOPIC}`));
    assert.match(body, /Request: reminder about renewing the passport/);
    assert.match(body, /Re-injecting now; if this keeps repeating, check worker fleet health\./);
    assert.equal(readTaskRow('vi-000000000041').state, 'routed');
    assert.equal(readEvents('vi-000000000041').length, 4); // 3 seeded + 1 new
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-000000000041').length, 1);
  });

  it('a throwing notifyFn never blocks the replay', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildStaleRoutedTask('vi-000000000042', 't-stuck-throw', now);
    seedRerouteEvents('vi-000000000042', 't-stuck-throw', 3);

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn: async () => {
          throw new Error('synthetic notify failure');
        },
      }
    );

    assert.equal(result.touched, 1, 'an alert failure must not stop the placement replay');
    assert.equal(readEvents('vi-000000000042').length, 4);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-000000000042').length, 1);

    await flushLog();
    const appLog = await readFile(join(tempDir, 'app.log.jsonl'), 'utf8');
    const lines = appLog
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const warnLines = lines.filter(
      (l) => l.level === 'warn' && l.module === 'voice-inbox-fallback' && l.taskId === 'vi-000000000042'
    );
    assert.equal(warnLines.length, 1, 'expected exactly one stuck-alert-failed warn line');
    assert.equal(warnLines[0].action, 'stuck-alert-failed');
    assert.match(String(warnLines[0].error ?? ''), /synthetic notify failure/);
  });

  it('PA_VOICE_INBOX_FALLBACK_REROUTE_ALERT_AFTER=0 disables the alert entirely', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildStaleRoutedTask('vi-000000000043', 't-stuck-disabled', now);
    // 4 prior reroutes: over the alert threshold of 3 but under the
    // DEFAULT_REROUTE_MAX_LAPS cap of 5 — at 5 the lap cap parks the task and
    // this test would stop measuring the alert switch.
    seedRerouteEvents('vi-000000000043', 't-stuck-disabled', 4);
    const { notifyFn, calls } = recordingNotifyFn();
    const prev = process.env.PA_VOICE_INBOX_FALLBACK_REROUTE_ALERT_AFTER;
    process.env.PA_VOICE_INBOX_FALLBACK_REROUTE_ALERT_AFTER = '0';
    try {
      const result = await runVoiceInboxFallback(
        { now, everyMs: 300_000 },
        { loadVoiceInboxModules: async () => fakeVoiceInboxModules(), notifyFn }
      );
      assert.equal(result.touched, 1, 'the replay continues with the alert disabled');
      assert.equal(calls.length, 0);
    } finally {
      if (prev === undefined) delete process.env.PA_VOICE_INBOX_FALLBACK_REROUTE_ALERT_AFTER;
      else process.env.PA_VOICE_INBOX_FALLBACK_REROUTE_ALERT_AFTER = prev;
    }
  });

  it('the dead-dispatch replay alerts at the threshold too', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-000000000044',
        tenant_id: 't-stuck-dead-dispatch',
        source: 'text',
        transcript: null,
        request_text: 'finish setting up the printer',
        state: 'running',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      },
    ]);
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      db.prepare('UPDATE tasks SET worker_dispatch_id = ? WHERE task_id = ?').run('dispatch-eeeeeeeeeeee', 'vi-000000000044');
    } finally {
      db.close();
    }
    seedRerouteEvents('vi-000000000044', 't-stuck-dead-dispatch', 3);
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [],
        ...cannedOsReads(),
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn,
      }
    );

    assert.equal((result.detail as { running: number }).running, 1);
    // Only the stuck alert (pa-alerts) fires; the replay posts nothing to the thread.
    assert.equal(calls.length, 1);
    assert.equal(calls[0].dedupKey, 'voice-inbox-stuck');
    assert.equal(calls[0].severity, 'warn');
    assert.match(String(calls[0].body), /Re-sent 3 times, still no helper picked it up — flagging for attention/);
    assert.match(String(calls[0].body), /age \d+ min\)\./);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-000000000044').length, 1);
  });

  it('the reroute count is per task, not global', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildStaleRoutedTask('vi-000000000045', 't-stuck-pair', now);
    seedRerouteEvents('vi-000000000045', 't-stuck-pair', 3);
    await buildStaleRoutedTask('vi-000000000046', 't-stuck-pair', now); // same tenant, 0 events
    seedRerouteEvents('vi-000000000046', 't-stuck-pair', 0);
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      { loadVoiceInboxModules: async () => fakeVoiceInboxModules(), notifyFn }
    );

    assert.equal(result.touched, 2, 'both tasks replay');
    assert.equal(calls.length, 1, 'only the task past its own threshold alerts');
    assert.equal(calls[0].dedupKey, 'voice-inbox-stuck');
  });

  it('two stuck tasks share one dedup family (2026-09-28 systemic-failure spec: id-free key)', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildStaleRoutedTask('vi-00000000004a', 't-stuck-a', now);
    seedRerouteEvents('vi-00000000004a', 't-stuck-a', 3);
    await buildStaleRoutedTask('vi-00000000004b', 't-stuck-b', now);
    seedRerouteEvents('vi-00000000004b', 't-stuck-b', 3);
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      { loadVoiceInboxModules: async () => fakeVoiceInboxModules(), notifyFn }
    );

    assert.equal(result.touched, 2, 'both distinct tasks replay');
    assert.equal(calls.length, 2, 'both tasks page — the family collapse never drops an alert');
    assert.equal(calls[0].dedupKey, 'voice-inbox-stuck');
    assert.equal(calls[1].dedupKey, 'voice-inbox-stuck');
    assert.equal(calls[0].dedupKey, calls[1].dedupKey, 'the id-free key is shared across distinct tasks — the ' +
      'task id (in the message body only) is what still distinguishes them to a reader, not the dedup family');
    assert.notEqual(String(calls[0].subject), String(calls[1].subject), 'subjects still carry the distinct task ids');
  });

  it('a legacy routed row still carrying a dead worker identity is replayed (pre-fix orphan heal)', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-000000000047',
        tenant_id: 't-stuck-legacy',
        source: 'text',
        transcript: null,
        request_text: 'legacy orphan shape with stale worker identity',
        state: 'routed',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 5 * 60_000, now),
      },
    ]);
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      db.prepare('UPDATE tasks SET worker_resource = ?, worker_dispatch_id = ? WHERE task_id = ?')
        .run('topic--1_1-th1', 'dispatch-94b0d6a78296', 'vi-000000000047');
    } finally {
      db.close();
    }
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      { loadVoiceInboxModules: async () => fakeVoiceInboxModules(), notifyFn }
    );

    assert.equal(result.touched, 1, 'the legacy orphan must be selected and replayed');
    assert.equal(calls.length, 0, 'zero prior rerouted events - under the alert threshold');
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-000000000047').length, 1);
    assert.equal(readEvents('vi-000000000047').length, 1); // the replay's task.rerouted
  });
});

// ---------------------------------------------------------------------------
// WP-1 (2026-11-14 recovery-fixes wave, 00:13–00:33Z incident): a `routed`
// row whose worker_dispatch_id is NULL/'' had NO page in the stale-routed arm
// — the threshold alert above it fires only at rerouteAlertAfter re-routes,
// and during the incident a dispatch-less row sat ~20 min with nothing paging
// the operator. On a RECOVERY ATTEMPT (this replay's commit — every
// skip/deferred pass returns before the block), a row that is still
// dispatch-less AND still `routed` at page time (a fresh read on the open
// connection, not the scan snapshot) pages through the EXISTING
// `voice-inbox-stuck` family with dedup instance `<task_id>:attempt-<laps>`
// (laps read pre-increment — ONE page per recovery attempt, never once per
// 5-min pass). Never weaken the page's assertions to make an old test pass:
// an old fixture that must not page carries a worker_dispatch_id instead.
// ---------------------------------------------------------------------------

describe('voice-inbox-fallback — WP-1 routed-stale page (dispatch-less routed row pages on a recovery attempt)', () => {
  const waitingSubject = (taskId: string) => `Voice-inbox request waiting: ${taskId}`;
  const waitingPages = (
    calls: Array<{ subject: string; body: string; dedupKey?: string; dedupInstance?: string; severity?: string }>,
    taskId: string
  ) => calls.filter((c) => c.subject === waitingSubject(taskId));

  /** The incident shape: a stale `routed` row (stale by updated_at, well past
   *  DEFAULT_ROUTED_STALE_MS) with NO worker_dispatch_id — exactly what
   *  buildFixtureLedger leaves the column as (NULL). */
  async function buildDispatchLessRoutedTask(taskId: string, tenantId: string, now: number): Promise<void> {
    await buildFixtureLedger([
      {
        task_id: taskId,
        tenant_id: tenantId,
        source: 'text',
        transcript: null,
        request_text: 'reminder about renewing the passport',
        state: 'routed',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 5 * 60_000, now),
      },
    ]);
  }

  function setDispatchId(taskId: string, dispatchId: string | null): void {
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      db.prepare('UPDATE tasks SET worker_dispatch_id = ? WHERE task_id = ?').run(dispatchId, taskId);
    } finally {
      db.close();
    }
  }

  it('WP-1: a dispatch-less routed stale row pages once on the replay attempt (worker_dispatch_id NULL and \'\')', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildDispatchLessRoutedTask('vi-0000000000w1', 't-wp1-null', now);
    await buildDispatchLessRoutedTask('vi-0000000000w2', 't-wp1-empty', now);
    setDispatchId('vi-0000000000w2', ''); // the empty-string variant of the same defect
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      { loadVoiceInboxModules: async () => fakeVoiceInboxModules(), notifyFn }
    );

    assert.equal(result.touched, 2, 'both rows replay');
    for (const taskId of ['vi-0000000000w1', 'vi-0000000000w2']) {
      const pages = waitingPages(calls, taskId);
      assert.equal(pages.length, 1, `${taskId}: exactly ONE page on the recovery attempt`);
      assert.equal(pages[0].dedupKey, 'voice-inbox-stuck', 'the EXISTING id-free family, never a new one');
      assert.equal(pages[0].dedupInstance, `${taskId}:attempt-0`, 'fresh row: laps read pre-increment = 0');
      assert.equal(pages[0].severity, 'warn');
      const body = String(pages[0].body);
      // Brief 01 plain register: the body names no machinery.
      assert.doesNotMatch(body, /deterministic|fallback|dispatch|re-?route/i);
      assert.match(body, /waiting about \d+ minutes without starting/);
      assert.match(body, /nothing has picked it up yet/);
      assert.match(body, new RegExp(`Target topic: ${OTHER_TOPIC.replace(/-/g, '\\-')}`));
      assert.match(body, /It is being sent again now/);
    }
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-0000000000w1').length, 1, 'the replay proceeded (appendRouteEntry recorded)');
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-0000000000w2').length, 1);
  });

  it('WP-1: a routed row carrying a dispatch id does not page (the threshold alert is unchanged)', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildDispatchLessRoutedTask('vi-0000000000w3', 't-wp1-dispatched', now);
    setDispatchId('vi-0000000000w3', 'dispatch-w3w3w3w3w3w3');
    seedRerouteEvents('vi-0000000000w3', 't-wp1-dispatched', 3); // at the alert threshold
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      { loadVoiceInboxModules: async () => fakeVoiceInboxModules(), notifyFn }
    );

    assert.equal(result.touched, 1, 'the replay proceeds exactly as before WP-1');
    assert.equal(waitingPages(calls, 'vi-0000000000w3').length, 0, 'a dispatched row never pages the WP-1 page');
    assert.equal(calls.length, 1, 'the pre-existing threshold alert still fires, alone');
    assert.equal(String(calls[0].subject), 'Voice-inbox task stuck: vi-0000000000w3');
    assert.equal(calls[0].dedupInstance, 'vi-0000000000w3');
  });

  it('WP-1: a row that moved off routed before the page time does not page', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildDispatchLessRoutedTask('vi-0000000000w4', 't-wp1-moved', now);
    const { notifyFn, calls } = recordingNotifyFn();

    // The race the fresh re-read exists for: the scan snapshot said `routed`,
    // but by page time the row has moved (here: a worker picked it up between
    // selection and the open-ledger block — modelled by mutating the ledger
    // inside the fleetDispatchableFn seam, which the arm calls after selection
    // and BEFORE the stillRouted read).
    let mutated = false;
    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn,
        fleetDispatchableFn: async () => {
          if (!mutated) {
            mutated = true;
            const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
            try {
              db.prepare('UPDATE tasks SET state = ? WHERE task_id = ?').run('running', 'vi-0000000000w4');
            } finally {
              db.close();
            }
          }
          return true;
        },
      }
    );

    assert.equal(result.touched, 1, 'the replay itself is unaffected');
    assert.equal(waitingPages(calls, 'vi-0000000000w4').length, 0, 'a row no longer routed at page time does not page');
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-0000000000w4').length, 1);
  });

  it('WP-1: one page per recovery attempt, not per pass — consecutive attempts carry distinct attempt-N instances', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000w5';
    writeConfigYaml();
    writeTopicsJson();
    await buildDispatchLessRoutedTask(taskId, 't-wp1-laps', now);
    const { notifyFn, calls } = recordingNotifyFn();
    const deps = { loadVoiceInboxModules: async () => fakeVoiceInboxModules(), notifyFn };

    // Pass 1: fresh row, laps = 0 → attempt-0.
    await runVoiceInboxFallback({ now, everyMs: 300_000 }, deps);
    assert.equal(waitingPages(calls, taskId).length, 1);
    assert.equal(waitingPages(calls, taskId)[0].dedupInstance, `${taskId}:attempt-0`);

    // Pass 2 models the next ~20-min tick: the replay re-stamps updated_at
    // (the scan's staleness signal), so age it back to stale before re-running.
    const now2 = now + 25 * 60_000;
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      db.prepare('UPDATE tasks SET updated_at = ? WHERE task_id = ?').run(iso(DEFAULT_ROUTED_STALE_MS + 5 * 60_000, now2), taskId);
    } finally {
      db.close();
    }
    await runVoiceInboxFallback({ now: now2, everyMs: 300_000 }, deps);

    assert.equal(waitingPages(calls, taskId).length, 2, 'a second recovery attempt pages again');
    assert.equal(waitingPages(calls, taskId)[1].dedupInstance, `${taskId}:attempt-1`, 'the instance carries the lap this replay is about to add to');
    assert.notEqual(
      waitingPages(calls, taskId)[0].dedupInstance,
      waitingPages(calls, taskId)[1].dedupInstance,
      'per-instance notifyUser state means neither attempt suppresses the other'
    );
    assert.equal(calls.length, 2, 'no other page (rerouteCount stays under the alert threshold)');
  });

  it('WP-1: a parked row does not page — the lap cap returns before the page block (the park page still fires)', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000w6';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: taskId,
        tenant_id: 't-wp1-parked',
        source: 'text',
        transcript: null,
        request_text: 'reconcile the compliance export',
        state: 'routed',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 90 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 5 * 60_000, now),
      },
    ]);
    seedRerouteEvents(taskId, 't-wp1-parked', DEFAULT_REROUTE_MAX_LAPS); // at the lap cap
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      { loadVoiceInboxModules: async () => fakeVoiceInboxModules(), notifyFn }
    );

    assert.equal(result.touched, 0, 'a parked task is not re-injected');
    assert.equal(waitingPages(calls, taskId).length, 0, 'the park path returns before the page block — no waiting page');
    assert.equal(calls.length, 1, 'the park page still fires');
    assert.equal(calls[0].dedupKey, `voice-inbox-reroute-parked:${taskId}`);
  });
});

// ---------------------------------------------------------------------------
// Route-stage topic creation (operator feature, 2026-09-14): the received
// arm passes --create-topic to route_task.py when the task fit NO keyword
// bucket and the target is the generic general-knowledge bucket. The python
// side owns formation/fallback mechanics (test_worker_scripts.py); these
// tests own the pa-side DECISION — which calls carry the flag and which must
// not — driving the REAL route_task.py subprocess against a local API stub.
// ---------------------------------------------------------------------------

function writeConfigYamlWithKeywords(): void {
  writeFileSync(
    join(tempDir, 'config.yaml'),
    `voice_inbox:\n  inbox_topic: "${INBOX_TOPIC}"\n` +
      `voice_inbox_fallback:\n  keyword_topics:\n    invoice: "${OTHER_TOPIC}"\n`,
    'utf8'
  );
}

/** The shared fixture registers thread 0 only; route_task.py resolves the
 *  target topic against the registry, so tests routing to OTHER_TOPIC must
 *  register thread 555 too. */
function writeTopicsJsonWithOther(): void {
  writeFileSync(
    join(tempDir, 'telegram-topic-names.json'),
    JSON.stringify({
      [String(CHAT_ID)]: {
        '0': { name: 'general-knowledge', description: 'default topic' },
        '555': { name: 'invoices', description: 'invoice tasks' },
      },
    }),
    'utf8'
  );
}

describe('voice-inbox-fallback: route-stage topic creation wiring', () => {
  it('resolveTargetDetailed: records the target basis', () => {
    const cfg = { inboxTopic: INBOX_TOPIC, keywordTopics: { invoice: OTHER_TOPIC } };
    delete process.env.PA_VOICE_INBOX_FALLBACK_DEFAULT_TOPIC;
    assert.deepEqual(resolveTargetDetailed('please find my invoice from march', cfg), {
      topic: OTHER_TOPIC,
      basis: 'keyword',
    });
    assert.deepEqual(resolveTargetDetailed('anything at all', cfg), {
      topic: GENERAL_KNOWLEDGE_TOPIC,
      basis: 'general-knowledge',
    });
    process.env.PA_VOICE_INBOX_FALLBACK_DEFAULT_TOPIC = OTHER_TOPIC;
    try {
      assert.deepEqual(resolveTargetDetailed('anything at all', cfg), {
        topic: OTHER_TOPIC,
        basis: 'override',
      });
    } finally {
      delete process.env.PA_VOICE_INBOX_FALLBACK_DEFAULT_TOPIC;
    }
  });

});

describe('voice-inbox-fallback — fleet-wall gate (2026-09-21 NO_WORKERS_AVAILABLE fix)', () => {
  // During an all-cooling worker window the replay arms used to re-inject into
  // the route queue unconditionally — a dispatch that dies instantly, re-armed
  // every 5 min for the whole outage. The gate defers the replay (task stays
  // queued, never dropped) until a worker is dispatchable again.

  function setDispatchId(taskId: string, dispatchId: string | null): void {
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      db.prepare('UPDATE tasks SET worker_dispatch_id = ? WHERE task_id = ?').run(dispatchId, taskId);
    } finally {
      db.close();
    }
  }

  it('dead-dispatch: defers the replay when no worker is dispatchable — task stays running, nothing injected', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-0000000000d1',
        tenant_id: 't-dead-gated',
        source: 'text',
        transcript: null,
        request_text: 'finish setting up the printer',
        state: 'running',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      },
    ]);
    setDispatchId('vi-0000000000d1', 'dispatch-dddddddddddd');
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [],
        ...cannedOsReads(),
        killProcessFn: () => {},
        removeWorkerPidFn: async () => {},
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn,
        fleetDispatchableFn: async () => false, // the whole fleet is cooling
      }
    );

    assert.equal(result.touched, 0, 'a deferred replay is not a touch');
    assert.equal((result.detail as { running: number }).running, 0);
    const row = readTaskRow('vi-0000000000d1');
    assert.equal(row.state, 'running', 'the task stays queued in its current state — deferred, never dropped');
    // WP-E (2026-11-05): a collapse deferral writes ONE plain-language
    // task.progress marker (non-transitional, state unchanged) — visible
    // waiting, no rerouted event, no re-injection.
    const deferralEvents = readEvents('vi-0000000000d1');
    assert.equal(deferralEvents.length, 1, 'exactly one progress marker lands on the deferral');
    assert.equal(deferralEvents[0].kind, 'task.progress');
    assert.equal(
      JSON.parse(deferralEvents[0].payload_json).step,
      'Every helper is out of quota right now — your request keeps its place and runs the moment one frees up.',
    );
    assert.equal(
      readRouteQueueLines().filter((l) => l.task_id === 'vi-0000000000d1').length,
      0,
      'no route-queue line is written while the fleet is dead',
    );
    assert.equal(calls.length, 0, 'the per-task redispatch line does not fire on a deferral');
  });

  it('stale-routed: defers the replay when no worker is dispatchable — task stays routed', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-0000000000d2',
        tenant_id: 't-routed-gated',
        source: 'text',
        transcript: null,
        request_text: 'remind me about the invoice',
        state: 'routed',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 60_000, now),
      },
    ]);

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn: async () => ({ sent: true, suppressed: false }),
        fleetDispatchableFn: async () => false,
      }
    );

    assert.equal(result.touched, 0);
    assert.equal((result.detail as { routed: number }).routed, 0);
    const row = readTaskRow('vi-0000000000d2');
    assert.equal(row.state, 'routed');
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-0000000000d2').length, 0);
  });

  it('positive control: a dispatchable fleet still replays (gate does not block the healthy path)', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-0000000000d3',
        tenant_id: 't-dead-open',
        source: 'text',
        transcript: null,
        request_text: 'finish setting up the printer',
        state: 'running',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      },
    ]);
    setDispatchId('vi-0000000000d3', 'dispatch-eeeeeeeeeeee');

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [],
        ...cannedOsReads(),
        killProcessFn: () => {},
        removeWorkerPidFn: async () => {},
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn: async () => ({ sent: true, suppressed: false }),
        fleetDispatchableFn: async () => true,
      }
    );

    assert.equal(result.touched, 1);
    assert.equal(readTaskRow('vi-0000000000d3').state, 'routed');
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-0000000000d3').length, 1);
  });

  it('fails OPEN on a gate read error — a broken fleet probe must not strand placement', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: 'vi-0000000000d4',
        tenant_id: 't-dead-probe-err',
        source: 'text',
        transcript: null,
        request_text: 'finish setting up the printer',
        state: 'running',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      },
    ]);
    setDispatchId('vi-0000000000d4', 'dispatch-ffffffffffff');

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [],
        ...cannedOsReads(),
        killProcessFn: () => {},
        removeWorkerPidFn: async () => {},
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn: async () => ({ sent: true, suppressed: false }),
        fleetDispatchableFn: async () => { throw new Error('config read failed'); },
      }
    );

    assert.equal(result.touched, 1, 'a gate exception must not stop a replay that would otherwise land');
    assert.equal(readTaskRow('vi-0000000000d4').state, 'routed');
  });
});

// AI-221 (2026-09-23 double-delivery incident): the live-sibling guard in
// selectStuckTasks reads only the LEDGER, but the telegram-bot orchestrator
// works a conversation through a thread lane that never stamps the ledger
// task row at route time (only its inner worker dispatch stamps `running`,
// possibly long after route time) — so a LIVE destination thread is invisible
// to that guard, and task vi-4399b3419c50 was re-injected into topic
// -1000000000000_19413 twice in one morning while thread t-1 was already
// working it there. The truth source the guard was missing is the bot's own
// thread store, <paHome>/topic-threads/<chatId>_<threadId>.json: a 'running'
// or 'queued' record carrying the task id in its voiceTaskIds array means a
// live destination thread — the stale-routed replay must not re-inject into
// it (return false; the task stays routed and is re-examined next tick).
describe('voice-inbox-fallback — live destination thread guard on the stale-routed reroute (AI-221, 2026-09-23)', () => {
  const MINUTE = 60_000;

  /** Writes a topic-threads store fixture the way the telegram-bot
   *  orchestrator's ThreadRecord store lays it out: one JSON object keyed by
   *  thread id, values ThreadRecord-shaped (extra fields tolerated). */
  function writeTopicThreadsStore(topic: string, threads: Record<string, unknown>): void {
    mkdirSync(join(tempDir, 'topic-threads'), { recursive: true });
    writeFileSync(join(tempDir, 'topic-threads', `${topic}.json`), JSON.stringify(threads, null, 2), 'utf8');
  }

  /** The 2026-09-23 incident shape: a routed task stale by updated_at, whose
   *  destination topic's ledger rows show nothing live. */
  function staleRoutedFixture(taskId: string, tenantId: string, now: number, routedTo: string = OTHER_TOPIC): FixtureTask {
    return {
      task_id: taskId,
      tenant_id: tenantId,
      source: 'text',
      transcript: null,
      request_text: 'reminder about the electricity bill',
      state: 'routed',
      routed_to: routedTo,
      created_at: iso(DEFAULT_ROUTED_STALE_MS + 60 * 60_000, now),
      updated_at: iso(DEFAULT_ROUTED_STALE_MS + 5 * 60_000, now),
    };
  }

  function fallbackDeps(notifyFn?: VoiceInboxFallbackDeps['notifyFn']): VoiceInboxFallbackDeps {
    return {
      loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
      notifyFn: notifyFn ?? (async () => ({ sent: true, suppressed: false })),
    };
  }

  it('THE BAD CASE (the incident): a fresh running destination thread covering the task blocks the replay — the task stays routed, untouched', async () => {
    const now = Date.now();
    const taskId = 'vi-000000000040';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([staleRoutedFixture(taskId, 't-live-thread-bad', now)]);
    writeTopicThreadsStore(OTHER_TOPIC, {
      't-1': {
        id: 't-1',
        status: 'running',
        createdAt: iso(10 * MINUTE, now),
        updatedAt: iso(10_000, now), // fresh — the executor's ~10 s activity pump; must be < LANE_LIVENESS_GRACE_MS (60 s) or WP-7 reads the record as an orphan (strict <)
        voiceTaskIds: [taskId],
        session: { started_at: iso(8 * MINUTE, now) },
      },
    });

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, fallbackDeps());

    assert.equal(result.touched, 0, 'a live destination thread means the replay must not act');
    assert.deepEqual(readEvents(taskId), [], 'no task.rerouted event may land on a live-thread skip');
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 0, 'no route-queue line may be written');
    const row = readTaskRow(taskId);
    assert.equal(row.state, 'routed', 'the task stays routed and is re-examined next tick');
    assert.equal(row.routed_to, OTHER_TOPIC);
  });

  it('phase D: a wall-parked pwa lane record covering the task blocks the replay (unified engine root)', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000009d4';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([staleRoutedFixture(taskId, 't-live-pwa-thread', now, '0_5')]);
    mkdirSync(join(tempDir, 'voice-inbox', 'lane-threads'), { recursive: true });
    writeFileSync(join(tempDir, 'voice-inbox', 'lane-threads', '0_5.json'), JSON.stringify({
      't-3': {
        id: 't-3',
        status: 'queued',
        createdAt: iso(10 * MINUTE, now),
        updatedAt: iso(60_000, now),
        parkedUntil: iso(-5 * MINUTE, now),
        voiceTaskIds: [taskId],
      },
    }, null, 2), 'utf8');

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, fallbackDeps());

    assert.equal(result.touched, 0, 'a queued (wall-parked) pwa record still covers its task');
    assert.deepEqual(readEvents(taskId), []);
    assert.equal(readTaskRow(taskId).state, 'routed');
    assert.equal(topicThreadsStorePath('0_5'), join(tempDir, 'voice-inbox', 'lane-threads', '0_5.json'));
  });

  it('control: the same store with the thread done replays normally', async () => {
    const now = Date.now();
    const taskId = 'vi-000000000041';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([staleRoutedFixture(taskId, 't-live-thread-done', now)]);
    writeTopicThreadsStore(OTHER_TOPIC, {
      't-1': {
        id: 't-1',
        status: 'done',
        createdAt: iso(10 * MINUTE, now),
        updatedAt: iso(60_000, now),
        voiceTaskIds: [taskId],
        session: { started_at: iso(8 * MINUTE, now) },
      },
    });

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, fallbackDeps());

    assert.equal(result.touched, 1);
    const events = readEvents(taskId);
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'task.rerouted');
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 1);
  });

  it('control: a topic that never spawned a thread (store file absent) replays normally', async () => {
    const now = Date.now();
    const taskId = 'vi-000000000042';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([staleRoutedFixture(taskId, 't-live-thread-absent', now)]);
    assert.equal(existsSync(topicThreadsStorePath(OTHER_TOPIC)), false, 'fixture sanity: no store file was written');

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, fallbackDeps());

    assert.equal(result.touched, 1);
    assert.equal(readEvents(taskId).length, 1);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 1);
  });

  it('control: a live running thread covering a DIFFERENT task does not block the replay', async () => {
    const now = Date.now();
    const taskId = 'vi-000000000043';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([staleRoutedFixture(taskId, 't-live-thread-other', now)]);
    writeTopicThreadsStore(OTHER_TOPIC, {
      't-9': {
        id: 't-9',
        status: 'running',
        createdAt: iso(10 * MINUTE, now),
        updatedAt: iso(60_000, now),
        voiceTaskIds: ['vi-someoneelse'],
        session: { started_at: iso(8 * MINUTE, now) },
      },
    });

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, fallbackDeps());

    assert.equal(result.touched, 1);
    assert.equal(readEvents(taskId).length, 1);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 1);
  });

  it('control (crashed-bot staleness): a running record stale past DEFAULT_THREAD_LIVE_STALE_MS on BOTH stamps replays — a crashed bot must not starve placement forever', async () => {
    const now = Date.now();
    const taskId = 'vi-000000000044';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([staleRoutedFixture(taskId, 't-live-thread-stale', now)]);
    writeTopicThreadsStore(OTHER_TOPIC, {
      't-1': {
        id: 't-1',
        status: 'running',
        createdAt: iso(DEFAULT_THREAD_LIVE_STALE_MS + 40 * MINUTE, now),
        updatedAt: iso(DEFAULT_THREAD_LIVE_STALE_MS + 5 * MINUTE, now),
        voiceTaskIds: [taskId],
        session: { started_at: iso(DEFAULT_THREAD_LIVE_STALE_MS + 5 * MINUTE, now) },
      },
    });

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, fallbackDeps());

    assert.equal(result.touched, 1, 'the freshness bound prevents the vi-ce98d47bdfc7-style forever-starvation');
    assert.equal(readEvents(taskId).length, 1);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 1);
  });

  it('control (corrupt store): an unreadable store file fails open and replays, no throw', async () => {
    const now = Date.now();
    const taskId = 'vi-000000000045';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([staleRoutedFixture(taskId, 't-live-thread-corrupt', now)]);
    mkdirSync(join(tempDir, 'topic-threads'), { recursive: true });
    writeFileSync(join(tempDir, 'topic-threads', `${OTHER_TOPIC}.json`), 'not json{{', 'utf8');

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, fallbackDeps());

    assert.equal(result.touched, 1, 'a wedged store must never strand placement');
    assert.equal(readEvents(taskId).length, 1);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 1);
  });

  it('a queued destination thread covering the task blocks the replay too — it will claim, and a replay now would double-deliver', async () => {
    const now = Date.now();
    const taskId = 'vi-000000000046';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([staleRoutedFixture(taskId, 't-live-thread-queued', now)]);
    writeTopicThreadsStore(OTHER_TOPIC, {
      't-2': {
        id: 't-2',
        status: 'queued',
        createdAt: iso(10 * MINUTE, now),
        updatedAt: iso(DEFAULT_THREAD_LIVE_STALE_MS + 5 * MINUTE, now), // stale stamps irrelevant for queued
        voiceTaskIds: [taskId],
      },
    });

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, fallbackDeps());

    assert.equal(result.touched, 0);
    assert.deepEqual(readEvents(taskId), []);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 0);
    assert.equal(readTaskRow(taskId).state, 'routed');
  });

  it('liveThreadCoversTask freshness tie-breaks (pure)', () => {
    const now = Date.now();
    const liveStaleMs = DEFAULT_THREAD_LIVE_STALE_MS;
    const taskId = 'vi-000000000047';

    // Fresh updatedAt wins over a stale session.started_at — the max of the
    // parseable stamps is the freshness verdict.
    assert.equal(
      liveThreadCoversTask(
        [{ status: 'running', updatedAt: iso(60_000, now), session: { started_at: iso(35 * MINUTE, now) }, voiceTaskIds: [taskId] }],
        taskId,
        now,
        liveStaleMs
      ),
      true,
      'a fresh updatedAt must keep a running thread live even with a stale started_at (max wins)'
    );

    // A malformed record must never be read as safe-to-duplicate.
    assert.equal(
      liveThreadCoversTask(
        [{ status: 'running', updatedAt: 'not-a-date', session: { started_at: 'also-garbage' }, voiceTaskIds: [taskId] }],
        taskId,
        now,
        liveStaleMs
      ),
      true,
      'a running record with NO parseable stamp must read live'
    );

    // Boundary: age exactly liveStaleMs is NOT live (< is strict).
    assert.equal(
      liveThreadCoversTask(
        [{ status: 'running', updatedAt: iso(liveStaleMs, now), voiceTaskIds: [taskId] }],
        taskId,
        now,
        liveStaleMs
      ),
      false,
      'an age exactly at the staleness bound is stale (< is strict)'
    );

    // Any other status (here: absent) is not live, however fresh the stamps.
    assert.equal(
      liveThreadCoversTask(
        [{ updatedAt: iso(60_000, now), voiceTaskIds: [taskId] }],
        taskId,
        now,
        liveStaleMs
      ),
      false,
      'a record with no status must never read live'
    );
  });

  it('retry-branch coverage: a routing-retry task covered by a live running thread is not placed by the retry delegation either', async () => {
    const now = Date.now();
    const taskId = 'vi-000000000048';
    writeConfigYaml();
    writeTopicsJson();
    // Same fixture shape as the RB-* routing-retry tests: the bot returned the
    // task to its routing thread's topic (routing_reason = the retry reason),
    // and the retry also ended unrouted — so the stale-routed arm would
    // normally delegate it to the dead-dispatch placement, bypassing any
    // guard that sat below the retry branch.
    await buildFixtureLedger([
      {
        task_id: taskId,
        tenant_id: 't-live-thread-retry',
        source: 'voice',
        transcript: 'resend the breakdown email and the six invoices to the new address',
        request_text: 'resend the breakdown email and the six invoices to the new address',
        state: 'routed',
        routed_to: INBOX_TOPIC,
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 30 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 60_000, now),
      },
    ]);
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      db.prepare('UPDATE tasks SET routing_reason = ? WHERE task_id = ?').run(VOICE_ROUTE_RETRY_REASON, taskId);
    } finally {
      db.close();
    }
    // A live thread IN THE ROUTED-TO TOPIC is working this very task.
    writeTopicThreadsStore(INBOX_TOPIC, {
      't-7': {
        id: 't-7',
        status: 'running',
        createdAt: iso(10 * MINUTE, now),
        updatedAt: iso(10_000, now), // fresh: inside LANE_LIVENESS_GRACE_MS (60 s) so the lane gate leaves it to the AI-221 guard
        voiceTaskIds: [taskId],
        session: { started_at: iso(8 * MINUTE, now) },
      },
    });
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, fallbackDeps(notifyFn));

    assert.equal(result.touched, 0, 'the retry delegation must not re-place a live-thread-covered task');
    assert.equal(readTaskRow(taskId).state, 'routed');
    assert.equal(readTaskRow(taskId).routed_to, INBOX_TOPIC);
    assert.deepEqual(readEvents(taskId), []);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 0);
    assert.equal(calls.length, 0, 'no page may fire for a skip');
  });
});

// Reroute lap cap (2026-09-24 7-lap re-injection incident): a stale routed
// task nobody ever claims is re-injected every pass — each replay stamps
// task.rerouted, stays routed, goes stale again 20 min later, repeat forever
// (observed: 7+ re-injections of one Compliance task in 25 min). A "lap" is a
// task.rerouted event newer than the task's newest OTHER-kind event — a run of
// system replays with no external touch in between. At
// PA_VOICE_INBOX_FALLBACK_REROUTE_MAX_LAPS (default DEFAULT_REROUTE_MAX_LAPS)
// consecutive laps the arm parks: one parked task.rerouted + one error page,
// no re-injection. The park holds only while that parked event is the task's
// NEWEST event — any newer event lifts it, and if the task is still at cap it
// re-parks WITHOUT injecting (the manual reroute that lifted the park already
// was the one injection).
describe('voice-inbox-fallback — reroute lap cap on the stale-routed arm (2026-09-24)', () => {
  const MINUTE = 60_000;
  const REROUTED = 'task.rerouted';

  function lapFixture(taskId: string, tenantId: string, now: number): FixtureTask {
    return {
      task_id: taskId,
      tenant_id: tenantId,
      source: 'text',
      transcript: null,
      request_text: 'reconcile the compliance export',
      state: 'routed',
      routed_to: OTHER_TOPIC,
      created_at: iso(DEFAULT_ROUTED_STALE_MS + 90 * MINUTE, now),
      updated_at: iso(DEFAULT_ROUTED_STALE_MS + 5 * MINUTE, now),
    };
  }

  function lapDeps(notifyFn?: VoiceInboxFallbackDeps['notifyFn']): VoiceInboxFallbackDeps {
    return {
      loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
      notifyFn: notifyFn ?? (async () => ({ sent: true, suppressed: false })),
    };
  }

  function newestEvent(taskId: string): { kind: string; payload: Record<string, unknown> } | undefined {
    const all = readEvents(taskId);
    if (all.length === 0) return undefined;
    const last = all[all.length - 1];
    return { kind: last.kind, payload: JSON.parse(last.payload_json ?? '{}') };
  }

  it('at the lap cap the arm parks: one parked task.rerouted, one error page, NO re-injection', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000a1';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([lapFixture(taskId, 't-lap-cap', now)]);
    seedRerouteEvents(taskId, 't-lap-cap', DEFAULT_REROUTE_MAX_LAPS);
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, lapDeps(notifyFn));

    assert.equal(result.touched, 0, 'a parked task is not re-injected');
    const events = readEvents(taskId);
    assert.equal(events.length, DEFAULT_REROUTE_MAX_LAPS + 1, 'the park writes ONE real event, not a silent skip');
    const newest = newestEvent(taskId);
    assert.equal(newest?.kind, REROUTED);
    assert.equal(newest?.payload.parked, true);
    assert.equal(newest?.payload.laps, DEFAULT_REROUTE_MAX_LAPS);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 0, 'no route-queue line');
    assert.equal(readTaskRow(taskId).state, 'routed', 'the task stays routed');
    assert.equal(calls.length, 1, 'exactly one page');
    assert.equal(calls[0].dedupKey, `voice-inbox-reroute-parked:${taskId}`);
    assert.equal(calls[0].severity, 'error');
    assert.match(String(calls[0].body), new RegExp(`${DEFAULT_REROUTE_MAX_LAPS}`), 'the body names the lap count');
    assert.match(String(calls[0].body), new RegExp(OTHER_TOPIC.replace(/-/g, '\\-')), 'the body names the target topic');
    assert.match(String(calls[0].body), /manual reroute|manual re-route|operator/i, 'the body says a manual reroute un-parks');
  });

  it('one lap under the cap replays normally (control — the cap does not gate ordinary replays)', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000a2';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([lapFixture(taskId, 't-lap-under', now)]);
    seedRerouteEvents(taskId, 't-lap-under', DEFAULT_REROUTE_MAX_LAPS - 1);
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, lapDeps(notifyFn));

    assert.equal(result.touched, 1);
    const newest = newestEvent(taskId);
    assert.equal(newest?.kind, REROUTED);
    assert.equal(newest?.payload.parked, undefined, 'an ordinary replay event carries no parked flag');
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 1);
    assert.equal(calls.filter((c) => c.dedupKey === `voice-inbox-reroute-parked:${taskId}`).length, 0, 'no park page');
  });

  it('a task whose newest event is the parked task.rerouted is skipped outright — no new event, no page', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000a3';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([lapFixture(taskId, 't-lap-parked', now)]);
    seedEventSequence(taskId, 't-lap-parked', [
      ...Array.from({ length: DEFAULT_REROUTE_MAX_LAPS }, () => ({ kind: REROUTED })),
      { kind: REROUTED, payload: { parked: true, laps: DEFAULT_REROUTE_MAX_LAPS } },
    ]);
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, lapDeps(notifyFn));

    assert.equal(result.touched, 0);
    assert.equal(
      readEvents(taskId).length,
      DEFAULT_REROUTE_MAX_LAPS + 1,
      'a parked task must not accumulate further events every tick'
    );
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 0);
    assert.equal(calls.length, 0, 'the one park page already fired; a parked task stays quiet');
  });

  it('un-park rule: a manual reroute (newest task.rerouted without parked) lifts the park; still at cap it re-parks WITHOUT injecting', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000a4';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([lapFixture(taskId, 't-lap-manual', now)]);
    seedEventSequence(taskId, 't-lap-manual', [
      ...Array.from({ length: DEFAULT_REROUTE_MAX_LAPS }, () => ({ kind: REROUTED })),
      { kind: REROUTED, payload: { parked: true, laps: DEFAULT_REROUTE_MAX_LAPS } },
      // The operator's own reroute endpoint writes task.rerouted with no
      // parked flag — that write WAS the one re-injection the lift buys.
      { kind: REROUTED },
    ]);
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, lapDeps(notifyFn));

    assert.equal(result.touched, 0, 'the manual reroute already got its one re-injection — the arm re-parks silently');
    const newest = newestEvent(taskId);
    assert.equal(newest?.kind, REROUTED);
    assert.equal(newest?.payload.parked, true, 'the arm re-parks with a fresh parked event');
    assert.equal(newest?.payload.laps, DEFAULT_REROUTE_MAX_LAPS + 2, 'the parked event and the manual reroute both count as laps');
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 0, 'no re-injection beyond the manual one');
    assert.equal(
      calls.filter((c) => c.dedupKey === `voice-inbox-reroute-parked:${taskId}`).length,
      1,
      'the re-park pages again (dedup owns suppression)'
    );
  });

  it('un-park rule: an other-kind touch newer than the parked event lifts the park and drops the lap count — the arm replays normally', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000a5';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([lapFixture(taskId, 't-lap-touch', now)]);
    seedEventSequence(taskId, 't-lap-touch', [
      ...Array.from({ length: DEFAULT_REROUTE_MAX_LAPS }, () => ({ kind: REROUTED })),
      { kind: REROUTED, payload: { parked: true, laps: DEFAULT_REROUTE_MAX_LAPS } },
      // A real external touch (a worker's progress event) resets the lap run.
      { kind: 'task.progress' },
    ]);
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, lapDeps(notifyFn));

    assert.equal(result.touched, 1, 'the external touch resets the run; this replay is the first new lap');
    const newest = newestEvent(taskId);
    assert.equal(newest?.kind, REROUTED);
    assert.equal(newest?.payload.parked, undefined);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 1);
    assert.equal(calls.filter((c) => c.dedupKey === `voice-inbox-reroute-parked:${taskId}`).length, 0);
  });

  it('laps are consecutive: a reroute run OLDER than another-kind event does not count toward the cap', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000a6';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([lapFixture(taskId, 't-lap-reset', now)]);
    seedEventSequence(taskId, 't-lap-reset', [
      // Far over the cap in absolute count...
      ...Array.from({ length: DEFAULT_REROUTE_MAX_LAPS + 2 }, () => ({ kind: REROUTED })),
      // ...but an external touch newer than all of them resets the run to 0.
      { kind: 'task.progress' },
    ]);
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, lapDeps(notifyFn));

    assert.equal(result.touched, 1, 'the cap counts only the CURRENT consecutive run');
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 1);
    assert.equal(calls.filter((c) => c.dedupKey === `voice-inbox-reroute-parked:${taskId}`).length, 0);
  });

  it('PA_VOICE_INBOX_FALLBACK_REROUTE_MAX_LAPS overrides the cap', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000a7';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([lapFixture(taskId, 't-lap-env', now)]);
    seedRerouteEvents(taskId, 't-lap-env', 2);
    const { notifyFn, calls } = recordingNotifyFn();
    const prev = process.env.PA_VOICE_INBOX_FALLBACK_REROUTE_MAX_LAPS;
    process.env.PA_VOICE_INBOX_FALLBACK_REROUTE_MAX_LAPS = '2';
    try {
      const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, lapDeps(notifyFn));
      assert.equal(result.touched, 0, 'cap=2 with 2 laps parks');
      const newest = newestEvent(taskId);
      assert.equal(newest?.payload.parked, true);
      assert.equal(calls.filter((c) => c.dedupKey === `voice-inbox-reroute-parked:${taskId}`).length, 1);
    } finally {
      if (prev === undefined) delete process.env.PA_VOICE_INBOX_FALLBACK_REROUTE_MAX_LAPS;
      else process.env.PA_VOICE_INBOX_FALLBACK_REROUTE_MAX_LAPS = prev;
    }
  });

  it('PA_VOICE_INBOX_FALLBACK_REROUTE_MAX_LAPS=0 disables the cap — the parked check never fires and the task re-injects past any lap count', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000a8';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([lapFixture(taskId, 't-lap-env-zero', now)]);
    // Far past the default cap — with 0 the run length must not matter.
    seedRerouteEvents(taskId, 't-lap-env-zero', DEFAULT_REROUTE_MAX_LAPS + 2);
    const { notifyFn, calls } = recordingNotifyFn();
    const prev = process.env.PA_VOICE_INBOX_FALLBACK_REROUTE_MAX_LAPS;
    process.env.PA_VOICE_INBOX_FALLBACK_REROUTE_MAX_LAPS = '0';
    try {
      const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, lapDeps(notifyFn));
      assert.equal(result.touched, 1, 'cap=0 re-injects regardless of the lap run');
      assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 1, 'the route queue got the replay');
      const newest = newestEvent(taskId);
      assert.equal(newest?.kind, REROUTED);
      assert.equal(newest?.payload.parked, undefined, 'no parked event is ever written');
      assert.equal(calls.filter((c) => c.dedupKey === `voice-inbox-reroute-parked:${taskId}`).length, 0, 'no park page');
    } finally {
      if (prev === undefined) delete process.env.PA_VOICE_INBOX_FALLBACK_REROUTE_MAX_LAPS;
      else process.env.PA_VOICE_INBOX_FALLBACK_REROUTE_MAX_LAPS = prev;
    }
  });
});

describe('voice-inbox-fallback — lane-stall gate (2026-09-27 topic-lane wedge)', () => {
  // The bot's lane watchdog (projects/telegram-bot/src/lane-watchdog.ts) marks
  // ~/.pa/topic-lane-health.json when a topic lane is abandoned. Before either
  // replay arm re-injects into that destination topic, it must defer while
  // the mark is still within its hold window — no re-injection, no
  // task.rerouted event, no reroute lap spent (spec §3.9).

  beforeEach(() => {
    _resetTopicLaneHealthForTest();
  });

  function setDispatchId(taskId: string, dispatchId: string | null): void {
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      db.prepare('UPDATE tasks SET worker_dispatch_id = ? WHERE task_id = ?').run(dispatchId, taskId);
    } finally {
      db.close();
    }
  }

  function laneGateFixture(taskId: string, tenantId: string, now: number): FixtureTask {
    return {
      task_id: taskId,
      tenant_id: tenantId,
      source: 'text',
      transcript: null,
      request_text: 'reminder about the electricity bill',
      state: 'routed',
      routed_to: OTHER_TOPIC,
      created_at: iso(DEFAULT_ROUTED_STALE_MS + 60 * 60_000, now),
      updated_at: iso(DEFAULT_ROUTED_STALE_MS + 5 * 60_000, now),
    };
  }

  it('F1: stale-routed replay is deferred while the destination lane is actively stalled', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000f1';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([laneGateFixture(taskId, 't-lane-f1', now)]);
    await markTopicLaneStalled(OTHER_TOPIC, { stage: 'attachment:download', updateId: 7 });

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn: async () => ({ sent: true, suppressed: false }),
        fleetDispatchableFn: async () => true,
      }
    );

    assert.equal(result.touched, 0, 'a deferred replay is not a touch');
    assert.equal((result.detail as { routed: number }).routed, 0);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 0, 'no route-queue line for the task');
    assert.equal(readEvents(taskId).length, 0, 'no events land on a deferral');

    await flushLog();
    const appLog = await readFile(join(tempDir, 'app.log.jsonl'), 'utf8');
    const lines = appLog.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const rows = lines.filter(
      (l) => l.module === 'voice-inbox-fallback' && l.action === 'reroute-deferred-lane-stalled' && l.taskId === taskId
    );
    assert.equal(rows.length, 1, 'exactly one deferral log row');
    assert.equal(rows[0].topic, OTHER_TOPIC);
    assert.equal(rows[0].laneStage, 'attachment:download');
  });

  it('F2: lap-burn — a stalled destination spends no lap and pages nothing', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000f2';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([laneGateFixture(taskId, 't-lane-f2', now)]);
    seedRerouteEvents(taskId, 't-lane-f2', DEFAULT_REROUTE_MAX_LAPS - 1);
    await markTopicLaneStalled(OTHER_TOPIC, { stage: 'attachment:download', updateId: 7 });
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn,
        fleetDispatchableFn: async () => true,
      }
    );

    assert.equal(result.touched, 0);
    const events = readEvents(taskId);
    assert.equal(events.length, DEFAULT_REROUTE_MAX_LAPS - 1, 'no 5th event lands');
    const newest = events[events.length - 1];
    const payload = JSON.parse(newest.payload_json ?? '{}');
    assert.equal(payload.parked, undefined, 'no parked event is written by the lane-stall gate');
    assert.equal(calls.length, 0, 'the lane-stall gate never pages');
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 0, 'no route-queue line');
  });

  it('F3: control — hold expiry lets the replay proceed (30-min default, format pin)', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000f3';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([laneGateFixture(taskId, 't-lane-f3', now)]);
    writeFileSync(
      join(tempDir, 'topic-lane-health.json'),
      JSON.stringify({
        version: 1,
        lanes: {
          [OTHER_TOPIC]: {
            stalledAt: iso(31 * 60_000, now),
            stage: 'attachment:download',
            updateId: 1,
            abandonments: 1,
          },
        },
      }),
      'utf8'
    );

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn: async () => ({ sent: true, suppressed: false }),
        fleetDispatchableFn: async () => true,
      }
    );

    assert.equal(result.touched, 1, 'a stall past its 30-min hold no longer defers the replay');
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 1);
  });

  it('F4: control — mark then clear (both awaited) leaves no active stall; the replay proceeds', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000f4';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([laneGateFixture(taskId, 't-lane-f4', now)]);
    await markTopicLaneStalled(OTHER_TOPIC, { stage: 'attachment:download', updateId: 7 });
    await clearTopicLaneStall(OTHER_TOPIC);

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn: async () => ({ sent: true, suppressed: false }),
        fleetDispatchableFn: async () => true,
      }
    );

    assert.equal(result.touched, 1);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 1);
  });

  it('F5: control — a corrupt lane-health file fails open to the replay, with one warn logged', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000f5';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([laneGateFixture(taskId, 't-lane-f5', now)]);
    writeFileSync(join(tempDir, 'topic-lane-health.json'), '{not json', 'utf8');

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn: async () => ({ sent: true, suppressed: false }),
        fleetDispatchableFn: async () => true,
      }
    );

    assert.equal(result.touched, 1, 'a corrupt file must not strand the replay');
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 1);

    await flushLog();
    const appLog = await readFile(join(tempDir, 'app.log.jsonl'), 'utf8');
    const lines = appLog.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const warnRows = lines.filter((l) => l.level === 'warn' && l.module === 'topic-lane-health');
    assert.equal(warnRows.length, 1, 'exactly one warn row for the unreadable file');
  });

  it('F6: dead-dispatch replay is deferred while the destination lane is actively stalled', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000f6';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: taskId,
        tenant_id: 't-lane-f6',
        source: 'text',
        transcript: null,
        request_text: 'finish setting up the printer',
        state: 'running',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      },
    ]);
    setDispatchId(taskId, 'dispatch-lanef600001');
    await markTopicLaneStalled(OTHER_TOPIC, { stage: 'attachment:download', updateId: 7 });

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [],
        ...cannedOsReads(),
        killProcessFn: () => {},
        removeWorkerPidFn: async () => {},
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn: async () => ({ sent: true, suppressed: false }),
        fleetDispatchableFn: async () => true,
      }
    );

    assert.equal(result.touched, 0);
    assert.equal(readTaskRow(taskId).state, 'running', 'the task stays queued in its current state');
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 0);

    await flushLog();
    const appLog = await readFile(join(tempDir, 'app.log.jsonl'), 'utf8');
    const lines = appLog.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const rows = lines.filter(
      (l) => l.module === 'voice-inbox-fallback' && l.action === 'running-replay-deferred-lane-stalled' && l.taskId === taskId
    );
    assert.equal(rows.length, 1);
  });

  it('F7: control — PA_VOICE_INBOX_FALLBACK_LANE_STALL_HOLD_MS=0 disables the gate even with an active stall', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000f7';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([laneGateFixture(taskId, 't-lane-f7', now)]);
    await markTopicLaneStalled(OTHER_TOPIC, { stage: 'attachment:download', updateId: 7 });
    const prev = process.env.PA_VOICE_INBOX_FALLBACK_LANE_STALL_HOLD_MS;
    process.env.PA_VOICE_INBOX_FALLBACK_LANE_STALL_HOLD_MS = '0';
    try {
      const result = await runVoiceInboxFallback(
        { now, everyMs: 300_000 },
        {
          loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
          notifyFn: async () => ({ sent: true, suppressed: false }),
          fleetDispatchableFn: async () => true,
        }
      );
      assert.equal(result.touched, 1, 'the kill switch disables the gate regardless of the mark');
      assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 1);
    } finally {
      if (prev === undefined) delete process.env.PA_VOICE_INBOX_FALLBACK_LANE_STALL_HOLD_MS;
      else process.env.PA_VOICE_INBOX_FALLBACK_LANE_STALL_HOLD_MS = prev;
    }
  });

  it('F8: control — a stall on a different topic does not block this replay', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000f8';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([laneGateFixture(taskId, 't-lane-f8', now)]);
    await markTopicLaneStalled(`${CHAT_ID}_777`, { stage: 'attachment:download', updateId: 7 });

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn: async () => ({ sent: true, suppressed: false }),
        fleetDispatchableFn: async () => true,
      }
    );

    assert.equal(result.touched, 1);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 1);
  });
});

// ---------------------------------------------------------------------------
// AI-404 (2026-10-03): the fallback's four buildTargetInjectionText calls must
// carry the task row's v19 device_* columns, the way route_task.py's
// TARGET_INJECTION_TEMPLATE render already does — otherwise a REPLAYED voice
// task silently loses the "Asked from the operator's device: …" segment its
// first injection carried (the gap voice-inbox's CLAUDE.md recorded under
// "Device metadata … NOT covered: pa's voice-inbox-fallback re-injection").
// Both replay arms are pinned: the stale-routed arm (handleStaleRouted) and
// the dead-dispatch arm (handleDeadDispatch — also the never-routed and the
// route-retry placement path). The control (DF3) pins the legacy bytes: a
// metadata-less task passes NO device field at all, so its text is unchanged.
// ---------------------------------------------------------------------------
describe('voice-inbox-fallback — device metadata rides the replayed injection text (AI-404)', () => {
  function setDispatchId(taskId: string, dispatchId: string | null): void {
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      db.prepare('UPDATE tasks SET worker_dispatch_id = ? WHERE task_id = ?').run(dispatchId, taskId);
    } finally {
      db.close();
    }
  }

  function staleRoutedFixture(taskId: string, tenantId: string, now: number, device: Partial<typeof DEVICE> | null) {
    return {
      task_id: taskId,
      tenant_id: tenantId,
      source: 'text' as const,
      transcript: null,
      request_text: 'reminder about the electricity bill',
      state: 'routed',
      routed_to: OTHER_TOPIC,
      created_at: iso(DEFAULT_ROUTED_STALE_MS + 60 * 60_000, now),
      updated_at: iso(DEFAULT_ROUTED_STALE_MS + 5 * 60_000, now),
      ...(device ?? {}),
    };
  }

  function deadDispatchFixture(taskId: string, tenantId: string, now: number, device: Partial<typeof DEVICE> | null) {
    return {
      task_id: taskId,
      tenant_id: tenantId,
      source: 'text' as const,
      transcript: null,
      request_text: 'finish setting up the printer',
      state: 'running',
      routed_to: OTHER_TOPIC,
      created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
      updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      ...(device ?? {}),
    };
  }

  /** Dead-dispatch deps: no live worker for the dispatch id, so the replay
   *  runs (same shape the AI-221 describe uses). */
  function deadDispatchDeps(recorder: { inputs: BuilderInput[] }): VoiceInboxFallbackDeps {
    return {
      listWorkerPidsFn: async () => [],
      ...cannedOsReads(),
      killProcessFn: () => {},
      removeWorkerPidFn: async () => {},
      loadVoiceInboxModules: async () => fakeVoiceInboxModules(recorder),
      notifyFn: async () => ({ sent: true, suppressed: false }),
    };
  }

  it('DF1: the stale-routed replay threads the row device columns into BOTH builder calls', async () => {
    const now = Date.now();
    const recorder = { inputs: [] as BuilderInput[] };
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([staleRoutedFixture('vi-0000000000a4', 't-device-stale', now, DEVICE)]);

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      { loadVoiceInboxModules: async () => fakeVoiceInboxModules(recorder) }
    );

    assert.equal(result.touched, 1);
    // Both call sites of handleStaleRouted (the budget base render and the
    // briefing-carrying append) must carry it — one call site threading it
    // would still drop the segment from half the renders.
    assert.equal(recorder.inputs.length, 2, 'expected the base + briefing-carrying renders');
    for (const input of recorder.inputs) {
      assert.deepEqual(
        input.device,
        DEVICE,
        `stale-routed render for ${input.taskId} must carry the row's device_* columns verbatim`
      );
    }
    const queued = readRouteQueueLines().filter((l) => l.task_id === 'vi-0000000000a4');
    assert.equal(queued.length, 1);
    assert.ok(
      String(queued[0].text).includes(FAKE_DEVICE_SEGMENT),
      `expected the device segment in the queued injection text, got: ${String(queued[0].text).slice(0, 160)}`
    );
  });

  it('DF2: the dead-dispatch replay threads the row device columns into BOTH builder calls', async () => {
    const now = Date.now();
    const recorder = { inputs: [] as BuilderInput[] };
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([deadDispatchFixture('vi-0000000000a5', 't-device-dead', now, DEVICE)]);
    setDispatchId('vi-0000000000a5', 'dispatch-aaaaaaaaaaaa');

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, deadDispatchDeps(recorder));

    assert.equal(result.touched, 1);
    assert.equal(recorder.inputs.length, 2, 'expected the base + briefing-carrying renders');
    for (const input of recorder.inputs) {
      assert.deepEqual(
        input.device,
        DEVICE,
        `dead-dispatch render for ${input.taskId} must carry the row's device_* columns verbatim`
      );
    }
    const queued = readRouteQueueLines().filter((l) => l.task_id === 'vi-0000000000a5');
    assert.equal(queued.length, 1);
    assert.ok(
      String(queued[0].text).includes(FAKE_DEVICE_SEGMENT),
      `expected the device segment in the queued injection text, got: ${String(queued[0].text).slice(0, 160)}`
    );
  });

  it('DF3: control — a device-less task passes NO device field and renders no segment', async () => {
    const now = Date.now();
    const recorder = { inputs: [] as BuilderInput[] };
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      staleRoutedFixture('vi-0000000000a6', 't-nodevice-stale', now, null),
      deadDispatchFixture('vi-0000000000a7', 't-nodevice-dead', now, null),
    ]);
    setDispatchId('vi-0000000000a7', 'dispatch-bbbbbbbbbbbb');

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, deadDispatchDeps(recorder));

    assert.equal(result.touched, 2);
    assert.equal(recorder.inputs.length, 4, 'both arms render twice');
    for (const input of recorder.inputs) {
      assert.equal(
        input.device,
        undefined,
        `a metadata-less task must omit the field entirely (task ${input.taskId}) — never pass an empty device`
      );
    }
    const texts = readRouteQueueLines().map((l) => String(l.text));
    assert.equal(texts.length, 2);
    for (const text of texts) {
      assert.equal(
        text.includes('Asked from the operator'),
        false,
        `no device segment expected: ${text.slice(0, 160)}`
      );
    }
  });

  it('DF4: the four column names pa threads are the ones the producer renders (sync-twins-style pin)', () => {
    const producerPath = join(
      __dirname, '..', '..', '..',
      'projects', 'voice-inbox', 'src', 'bridge-writer.ts'
    );
    const src = readFileSync(producerPath, 'utf8');
    const fn = /export function buildDeviceSegment\([\s\S]*?\): string \{([\s\S]*?)\n\}/.exec(src);
    assert.ok(fn, `could not extract buildDeviceSegment from ${producerPath}`);
    const read = [...fn[1].matchAll(/\bd\.(device_\w+)/g)].map((m) => m[1]);
    assert.deepEqual(
      sortedUnique(read),
      ['device_install', 'device_locale', 'device_os', 'device_timezone'],
      'the producer renders exactly these four task-row columns — if a v19 column is added, ' +
        'pa/src/lib/voice-inbox-transcribe.ts + the fallback SELECTs must thread it here too'
    );
    // ...and the producer's own input interface declares them under those names.
    const iface = /export interface DeviceMetaInput \{([\s\S]*?)\n\}/.exec(src);
    assert.ok(iface, 'could not extract DeviceMetaInput');
    assert.deepEqual(
      [...iface[1].matchAll(/^\s*(device_\w+):/gm)].map((m) => m[1]).sort(),
      ['device_install', 'device_locale', 'device_os', 'device_timezone']
    );
  });
});

// ---------------------------------------------------------------------------
// AI-405 guard (2026-10-03): FIXTURE_SCHEMA_SQL is a HAND-COPY of
// projects/voice-inbox/src/ledger.ts's LEDGER_SCHEMA_SQL (read raw, never
// imported — see the AI-214 note above). It has drifted twice with the same
// signature (route_task.py SELECT *s then indexes the new column, so every
// test routing through the real script dies with scriptExit 1). This guard
// compares the two schemas STRUCTURALLY — table names, per-table column
// names, index names, as SETS after stripping line comments and whitespace.
// Constraints/types/comment annotations legitimately differ between the
// copies and are deliberately not compared; names are, because a drifted
// copy silently mis-executes every fixture-backed test in this file.
// Can-fail proven 2026-10-03: dropping a column from the fixture copy (or
// from the producer) turns this red naming the missing column.
// ---------------------------------------------------------------------------

/** Extracts table→column-name-list and index-name list from a CREATE TABLE
 *  SQL script, ignoring `-- …` comments and whitespace. Column names are the
 *  first token of each non-empty body line that is not a table-level
 *  constraint keyword or a multi-line CHECK enumeration continuation. */
function parseSchemaShape(sql: string): {
  tables: Record<string, string[]>;
  indexes: string[];
} {
  const noComments = sql.replace(/--[^\n]*/g, '');
  const indexes: string[] = [];
  const indexRe = /CREATE INDEX IF NOT EXISTS (\w+)/g;
  let m: RegExpExecArray | null;
  while ((m = indexRe.exec(noComments)) !== null) indexes.push(m[1]);

  const tables: Record<string, string[]> = {};
  const tableRe = /CREATE TABLE IF NOT EXISTS (\w+)\s*\(/g;
  while ((m = tableRe.exec(noComments)) !== null) {
    const name = m[1];
    let depth = 1;
    let i = tableRe.lastIndex;
    const bodyStart = i;
    while (depth > 0 && i < noComments.length) {
      const ch = noComments[i];
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      i++;
    }
    const body = noComments.slice(bodyStart, i - 1);
    const cols: string[] = [];
    for (const rawLine of body.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('(')) continue;
      const first = line.split(/\s+/)[0].replace(/,$/, '');
      if (/^(PRIMARY|UNIQUE|FOREIGN|CONSTRAINT|CHECK)$/i.test(first)) continue;
      cols.push(first);
    }
    tables[name] = cols;
  }
  return { tables, indexes };
}

function sortedUnique(values: string[]): string[] {
  return [...new Set(values)].sort();
}

describe('voice-inbox-fallback — FIXTURE_SCHEMA_SQL tracks the producer schema (AI-405 guard)', () => {
  const producerLedgerPath = join(
    __dirname, '..', '..', '..',
    'projects', 'voice-inbox', 'src', 'ledger.ts'
  );

  function readProducerSchemaSql(): string {
    const src = readFileSync(producerLedgerPath, 'utf8');
    const m = src.match(/export const LEDGER_SCHEMA_SQL = `([\s\S]*?)`;/);
    assert.ok(m, `could not extract LEDGER_SCHEMA_SQL from ${producerLedgerPath}`);
    return m[1];
  }

  it('fixture tables/columns/indexes match projects/voice-inbox ledger.ts exactly', () => {
    const fixture = parseSchemaShape(FIXTURE_SCHEMA_SQL);
    const producer = parseSchemaShape(readProducerSchemaSql());

    const fixtureTables = sortedUnique(Object.keys(fixture.tables));
    const producerTables = sortedUnique(Object.keys(producer.tables));
    assert.deepEqual(
      fixtureTables,
      producerTables,
      'FIXTURE_SCHEMA_SQL table set drifted from LEDGER_SCHEMA_SQL (AI-405): ' +
        `fixture-only=[${fixtureTables.filter((t) => !producerTables.includes(t)).join(', ')}] ` +
        `producer-only=[${producerTables.filter((t) => !fixtureTables.includes(t)).join(', ')}]`
    );

    for (const table of producerTables) {
      const fixtureCols = sortedUnique(fixture.tables[table]);
      const producerCols = sortedUnique(producer.tables[table]);
      assert.deepEqual(
        fixtureCols,
        producerCols,
        `FIXTURE_SCHEMA_SQL table '${table}' column set drifted from LEDGER_SCHEMA_SQL ` +
          `(AI-405): fixture-only=[${fixtureCols.filter((c) => !producerCols.includes(c)).join(', ')}] ` +
          `producer-only=[${producerCols.filter((c) => !fixtureCols.includes(c)).join(', ')}] — ` +
          'update the hand-copy in the same wave as the producer schema change'
      );
    }

    assert.deepEqual(
      sortedUnique(fixture.indexes),
      sortedUnique(producer.indexes),
      'FIXTURE_SCHEMA_SQL index set drifted from LEDGER_SCHEMA_SQL (AI-405)'
    );
  });
});

// ---------------------------------------------------------------------------
// T1 (open-bugs WP1fix, 2026-10-10; RCA-dispatch-lane Mechanism A1, primary;
// REDESIGNED same day after the verifier's F1): the stale-routed arm was blind
// to the DESTINATION QUEUES — a turn queued in the bot's pending-dispatches
// store or the pwa channel engine's lane queue has NO ledger row and NO thread
// record, so the arm read it as a lost route and re-injected duplicates on a
// ~20-min clock (vi-4e5f6a7b8c9d: 8 laps, 3 h 20 m to pickup). The FIRST cut
// bounded the covering record's age by the routed-stale window — structurally
// inert, because the record anchors within seconds of the task's updated_at
// (bot drains every poll; pwa sweep ticks 5 s; neither timestamp refreshes),
// so at every acting lap the record was already "stale" and the guard never
// fired. The guard now anchors freshness on LANE ACTIVITY: a covering record
// blocks ONLY while the destination lane is alive (bot leg: the topic
// blackboard lock held with a heartbeat fresher than
// PA_VOICE_INBOX_FALLBACK_LANE_ACTIVE_MS, default 5 min; pwa lanes are not
// read by this guard — their turns live in the thread store).
// The record's own age is bounded only by the store's 24 h TTL — the crashed-
// leftover bound its writer already enforces. Fixtures use the REAL timing
// band (record anchored ~5 s after the task's updated_at, ~25 min old at the
// acting lap) — the band the first cut's guard could never fire in.
// ---------------------------------------------------------------------------

function writePendingDispatchesStore(records: Record<string, unknown>): void {
  writeFileSync(join(tempDir, 'telegram-pending-dispatches.json'), JSON.stringify(records, null, 2), 'utf8');
}

function writeBlackboardLocks(locks: Array<Record<string, unknown>>): void {
  writeFileSync(join(tempDir, 'blackboard.json'), JSON.stringify({ active_locks: locks }, null, 2), 'utf8');
}

describe('voice-inbox-fallback — destination-queue awareness on the stale-routed replay (T1, open-bugs WP1fix)', () => {
  const MINUTE = 60_000;

  /** The acting-lap shape: updated_at 25 min stale (past the 20-min window —
   *  the arm acts), while the covering record anchored 5 s AFTER that
   *  updated_at (the bot drains every poll iteration), i.e. the record is
   *  ~25 min OLD — outside the first cut's fresh window, inside the new
   *  24 h TTL bound. */
  const TASK_STALE_AGO_MS = DEFAULT_ROUTED_STALE_MS + 5 * MINUTE;

  function staleRoutedFixture(taskId: string, tenantId: string, now: number, routedTo: string = OTHER_TOPIC): FixtureTask {
    return {
      task_id: taskId,
      tenant_id: tenantId,
      source: 'text',
      transcript: null,
      request_text: 'reminder about the electricity bill',
      state: 'routed',
      routed_to: routedTo,
      created_at: iso(TASK_STALE_AGO_MS + 60 * 60_000, now),
      updated_at: iso(TASK_STALE_AGO_MS, now),
    };
  }

  function fallbackDeps(): VoiceInboxFallbackDeps {
    return {
      loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
      notifyFn: async () => ({ sent: true, suppressed: false }),
    };
  }

  /** The destination-side record the bot writes when a route turn is queued
   *  behind a busy lane: messageId 0, bracketed system injection text naming
   *  the task id, `startedAt` anchored secondsAfterUpdate AFTER the task's
   *  updated_at (the drain→enqueue lag is seconds). */
  function queuedRecordFixture(taskId: string, now: number, secondsAfterUpdate: number): Record<string, unknown> {
    return {
      'c1:555:9001': {
        updateId: 9001,
        chatId: -1009999999999,
        threadId: 555,
        messageId: 0,
        userText: '[Voice task ' + taskId + ' routed from inbox — reason: test queue]',
        startedAt: iso(TASK_STALE_AGO_MS - secondsAfterUpdate, now),
      },
    };
  }

  /** The bot's lock row for the destination topic, heartbeat msAgo old. */
  function topicLockFixture(now: number, heartbeatMsAgo: number): Array<Record<string, unknown>> {
    return [
      {
        resource: 'topic--1009999999999_555',
        agent: 'telegram-bot',
        pid: 424242,
        heartbeat: iso(heartbeatMsAgo, now),
        contextId: 'ctx-fixture',
      },
    ];
  }

  async function fallbackLogActions(action: string, taskId: string): Promise<Array<any>> {
    await flushLog();
    const appLog = await readFile(join(tempDir, 'app.log.jsonl'), 'utf8');
    return appLog.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter(
      (l) => l.module === 'voice-inbox-fallback' && l.action === action && l.taskId === taskId
    );
  }

  it('T1a: covering record + LIVE lane lock blocks the replay at the REAL acting-lap timing (record ~25 min old, heartbeat 30 s)', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000e1';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([staleRoutedFixture(taskId, 't-queue-bad', now)]);
    writePendingDispatchesStore(queuedRecordFixture(taskId, now, 5_000));
    writeBlackboardLocks(topicLockFixture(now, 30_000));

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, fallbackDeps());

    assert.equal(result.touched, 0, 'a covering record under a LIVE lane lock means the replay must not act (the first cut was inert at exactly this timing)');
    assert.deepEqual(readEvents(taskId), [], 'no task.rerouted event may land on a queued-record skip');
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 0, 'no route-queue line may be written');
    assert.equal(readTaskRow(taskId).state, 'routed', 'the task stays routed and is re-examined next tick');
    const skips = await fallbackLogActions('routed-replay-skipped-queued-record', taskId);
    assert.equal(skips.length, 1, 'the queued-record skip must be logged');
  });

  it('T1b: the same covering record under a STALE lock (heartbeat 10 min — crashed holder) replays', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000e6';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([staleRoutedFixture(taskId, 't-queue-stale-lock', now)]);
    writePendingDispatchesStore(queuedRecordFixture(taskId, now, 5_000));
    writeBlackboardLocks(topicLockFixture(now, 10 * MINUTE));

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, fallbackDeps());

    assert.equal(result.touched, 1, 'a dead lane with a leftover record is a genuine lost route — replay converges it');
    assert.equal(readEvents(taskId).length, 1);
  });

  it('T1c control: a covering record with NO lock file at all replays (lane idle — nothing is draining the queue)', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000e2';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([staleRoutedFixture(taskId, 't-queue-gone', now)]);
    writePendingDispatchesStore(queuedRecordFixture(taskId, now, 5_000));
    assert.equal(existsSync(join(tempDir, 'blackboard.json')), false, 'fixture sanity: no blackboard file was written');

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, fallbackDeps());

    assert.equal(result.touched, 1);
    const events = readEvents(taskId);
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'task.rerouted');
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 1);
  });

  it('T1d: a covering record older than the store\'s own 24 h TTL does NOT block even under a live lock — the record is dead to its writer', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000e3';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([staleRoutedFixture(taskId, 't-queue-ttl', now)]);
    writePendingDispatchesStore({
      'c1:555:9001': {
        updateId: 9001,
        chatId: -1009999999999,
        threadId: 555,
        messageId: 0,
        userText: '[Voice task ' + taskId + ' routed from inbox — reason: test queue]',
        startedAt: iso(25 * 60 * MINUTE, now), // past the 24 h store TTL
      },
    });
    writeBlackboardLocks(topicLockFixture(now, 30_000));

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, fallbackDeps());

    assert.equal(result.touched, 1, 'the bot itself drops records past 24 h — such a record must never suppress the replay');
    assert.equal(readEvents(taskId).length, 1);
  });

  it('T1h control: a pwa-lane routed task replays normally — the queue guard does not read lane stores', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000e5';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([staleRoutedFixture(taskId, 't-pwa-queue-empty', now, '0_5')]);

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, fallbackDeps());

    assert.equal(result.touched, 1);
    assert.equal(readEvents(taskId).length, 1);
  });
});

// ---------------------------------------------------------------------------
// T3 (open-bugs WP1fix, 2026-10-10; RCA-dispatch-lane Mechanism A2): the
// awaiting dead-dispatch arm structurally misread healthy ask-flows — a worker
// that raises a decision card and ends its turn ALWAYS leaves "no live worker
// process", so the arm expired the operator's open ask and re-dispatched every
// ~20 min until the lap cap parked the task (vi-3e9a25949d7f: five cards
// expired, none answered, parked 11 days). The discriminator is the ask's own
// status: an input_request with status='pending' is a LIVE operator card and
// must NEVER be expired by the fallback. Expire-and-requeue only when the
// newest ask is itself expired/absent, or when live processes exist (the true
// hang class — unchanged, WP-C's fast path stays open).
// ---------------------------------------------------------------------------

describe('voice-inbox-fallback — ask-freshness discriminator on the awaiting arm (T3, open-bugs WP1fix)', () => {
  const MINUTE = 60_000;

  function setDispatchId(taskId: string, dispatchId: string | null): void {
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      db.prepare('UPDATE tasks SET worker_dispatch_id = ? WHERE task_id = ?').run(dispatchId, taskId);
    } finally {
      db.close();
    }
  }

  function fakePidEntry(dispatchId: string, overrides: Partial<{ pid: number; descendants: number[]; heartbeatAt: number }> = {}) {
    return {
      pid: 12345,
      spawnedBy: 1,
      worker: 'agy',
      skill: 'topic--1009999999999_555',
      dispatchId,
      startedAt: new Date().toISOString(),
      ...overrides,
    };
  }

  function seedAsk(taskId: string, tenantId: string, requestId: string, status: 'pending' | 'expired', now: number): void {
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      db.prepare(
        "INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt, params_json, status, created_at, answered_at)" +
        " VALUES (?, ?, ?, 'confirm', 'Proceed?', '{}', ?, ?, ?)"
      ).run(
        requestId, taskId, tenantId, status,
        new Date(now - 5 * MINUTE).toISOString(),
        status === 'expired' ? new Date(now - 60_000).toISOString() : null,
      );
    } finally {
      db.close();
    }
  }

  function awaitingFixture(taskId: string, tenantId: string, now: number): FixtureTask {
    return {
      task_id: taskId,
      tenant_id: tenantId,
      source: 'text',
      transcript: null,
      request_text: 'approve the certificate renewal',
      state: 'awaiting_input',
      routed_to: OTHER_TOPIC,
      created_at: iso(DEFAULT_AWAITING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
      updated_at: iso(DEFAULT_AWAITING_DEAD_DISPATCH_STALE_MS + 60_000, now),
    };
  }

  function deadDispatchDeps(overrides: Partial<VoiceInboxFallbackDeps> = {}): VoiceInboxFallbackDeps {
    return {
      listWorkerPidsFn: async () => [],
      ...cannedOsReads(),
      killProcessFn: () => {},
      removeWorkerPidFn: async () => {},
      loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
      notifyFn: async () => ({ sent: true, suppressed: false }),
      ...overrides,
    };
  }

  async function fallbackLogActions(action: string, taskId: string): Promise<Array<any>> {
    await flushLog();
    const appLog = await readFile(join(tempDir, 'app.log.jsonl'), 'utf8');
    return appLog.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter(
      (l) => l.module === 'voice-inbox-fallback' && l.action === action && l.taskId === taskId
    );
  }

  it('T3a: an OPEN ask (pending, 5 min old) on a dispatch-less awaiting task blocks the requeue — the card is never expired', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([awaitingFixture('vi-0000000000f1', 't-ask-open', now)]);
    setDispatchId('vi-0000000000f1', 'dispatch-f1f1f1f1f1f1');
    seedAsk('vi-0000000000f1', 't-ask-open', 'ir-f1f1f1f1f1f1', 'pending', now);

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, deadDispatchDeps());

    assert.equal(result.touched, 0, 'a live operator card must never be expired by the fallback (red on HEAD: the arm requeued and expired it)');
    assert.equal((result.detail as { awaiting: number }).awaiting, 0);
    assert.equal(readTaskRow('vi-0000000000f1').state, 'awaiting_input');
    const ask = new Database(voiceInboxLedgerPath(), { readonly: true, fileMustExist: true });
    try {
      assert.equal(
        (ask.prepare('SELECT status FROM input_requests WHERE request_id = ?').get('ir-f1f1f1f1f1f1') as { status: string }).status,
        'pending',
        'the open ask stays pending — the operator is still deciding',
      );
    } finally {
      ask.close();
    }
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-0000000000f1').length, 0);
    const skips = await fallbackLogActions('awaiting-skipped-open-ask', 'vi-0000000000f1');
    assert.equal(skips.length, 1, 'the open-ask skip must be logged');
  });

  it('T3b control: the same fixture with the newest ask EXPIRED still requeues — the ask stays expired', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([awaitingFixture('vi-0000000000f2', 't-ask-expired', now)]);
    setDispatchId('vi-0000000000f2', 'dispatch-f2f2f2f2f2f2');
    seedAsk('vi-0000000000f2', 't-ask-expired', 'ir-f2f2f2f2f2f2', 'expired', now);

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, deadDispatchDeps());

    assert.equal(result.touched, 1);
    assert.equal((result.detail as { awaiting: number }).awaiting, 1);
    assert.equal(readTaskRow('vi-0000000000f2').state, 'routed');
    const ask = new Database(voiceInboxLedgerPath(), { readonly: true, fileMustExist: true });
    try {
      assert.equal(
        (ask.prepare('SELECT status FROM input_requests WHERE request_id = ?').get('ir-f2f2f2f2f2f2') as { status: string }).status,
        'expired',
      );
    } finally {
      ask.close();
    }
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-0000000000f2').length, 1);
  });

  it('T3c control: a task with NO ask at all still requeues (the absent-ask class is unchanged)', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([awaitingFixture('vi-0000000000f3', 't-ask-absent', now)]);
    setDispatchId('vi-0000000000f3', 'dispatch-f3f3f3f3f3f3');

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, deadDispatchDeps());

    assert.equal(result.touched, 1);
    assert.equal(readTaskRow('vi-0000000000f3').state, 'routed');
  });

  it('T3d (WP-C pairing invariant): live-but-silent processes are still supervised into kill-before-replay even with an open ask — the fast path is not over-gated', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([awaitingFixture('vi-0000000000f4', 't-ask-live-silent', now)]);
    setDispatchId('vi-0000000000f4', 'dispatch-f4f4f4f4f4f4');
    seedAsk('vi-0000000000f4', 't-ask-live-silent', 'ir-f4f4f4f4f4f4', 'pending', now);
    const alive = [12345];
    const kr = killRecorder(alive);

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        // Registry entry present, OS confirms the pid ALIVE, but its executor
        // heartbeat is 10 min stale (> the 5-min supervision window) — the
        // true hang class. The open ask must NOT gate this path.
        listWorkerPidsFn: async () => [fakePidEntry('dispatch-f4f4f4f4f4f4', { heartbeatAt: now - 10 * MINUTE })],
        ...cannedOsReads(alive),
        ...kr,
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn: async () => ({ sent: true, suppressed: false }),
      }
    );

    assert.deepEqual(kr.killed, [12345], 'the silent live process must still be killed');
    assert.equal(result.touched, 1, 'after a confirmed-clean kill the replay proceeds despite the open ask');
    assert.equal(readTaskRow('vi-0000000000f4').state, 'routed');
  });

  it('T3e: the newest ask wins — an old expired ask followed by a fresh pending ask still blocks', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([awaitingFixture('vi-0000000000f5', 't-ask-newest', now)]);
    setDispatchId('vi-0000000000f5', 'dispatch-f5f5f5f5f5f5');
    seedAsk('vi-0000000000f5', 't-ask-newest', 'ir-f5f5f5f5f5f0', 'expired', now);
    // The re-dispatch re-raised the card 30 s ago — this is the newest row.
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      db.prepare(
        "INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt, params_json, status, created_at)" +
        " VALUES (?, ?, ?, 'confirm', 'Proceed?', '{}', 'pending', ?)"
      ).run('ir-f5f5f5f5f5f1', 'vi-0000000000f5', 't-ask-newest', new Date(now - 30_000).toISOString());
    } finally {
      db.close();
    }

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, deadDispatchDeps());

    assert.equal(result.touched, 0, 'the newest ask being pending means the operator still has a live card');
    assert.equal(readTaskRow('vi-0000000000f5').state, 'awaiting_input');
    const skips = await fallbackLogActions('awaiting-skipped-open-ask', 'vi-0000000000f5');
    assert.equal(skips.length, 1);
  });

  it('T3f: a pending ask past its OWN card TTL (7 days) no longer blocks — the arm converges the normal way (verifier F2)', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([awaitingFixture('vi-0000000000f6', 't-ask-ttl', now)]);
    setDispatchId('vi-0000000000f6', 'dispatch-f6f6f6f6f6f6');
    // Pending, but raised 8 days ago — past DEFAULT_OPEN_ASK_TTL_MS. The card
    // is dead in practice; the skip must not hold forever (the F2
    // unanswerable-card corner: no machine backstop at all).
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      db.prepare(
        "INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt, params_json, status, created_at)" +
        " VALUES (?, ?, ?, 'confirm', 'Proceed?', '{}', 'pending', ?)"
      ).run('ir-f6f6f6f6f6f6', 'vi-0000000000f6', 't-ask-ttl', new Date(now - 8 * 24 * 60 * 60_000).toISOString());
    } finally {
      db.close();
    }

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, deadDispatchDeps());

    assert.equal(result.touched, 1, 'an ask past its own TTL no longer blocks the requeue');
    assert.equal((result.detail as { awaiting: number }).awaiting, 1);
    assert.equal(readTaskRow('vi-0000000000f6').state, 'routed');
    const ask = new Database(voiceInboxLedgerPath(), { readonly: true, fileMustExist: true });
    try {
      assert.equal(
        (ask.prepare('SELECT status FROM input_requests WHERE request_id = ?').get('ir-f6f6f6f6f6f6') as { status: string }).status,
        'expired',
        'the dead card is expired by the replay — the machine backstop is restored past the TTL',
      );
    } finally {
      ask.close();
    }
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === 'vi-0000000000f6').length, 1);
  });

  it('T3g: PA_VOICE_INBOX_FALLBACK_OPEN_ASK_TTL_MS=0 disables the TTL bound — a pending ask of ANY age blocks (pure never-expire)', async () => {
    const now = Date.now();
    process.env.PA_VOICE_INBOX_FALLBACK_OPEN_ASK_TTL_MS = '0';
    try {
      writeConfigYaml();
      writeTopicsJson();
      await buildFixtureLedger([awaitingFixture('vi-0000000000f7', 't-ask-ttl-off', now)]);
      setDispatchId('vi-0000000000f7', 'dispatch-f7f7f7f7f7f7');
      const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
      try {
        db.prepare(
          "INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt, params_json, status, created_at)" +
          " VALUES (?, ?, ?, 'confirm', 'Proceed?', '{}', 'pending', ?)"
        ).run('ir-f7f7f7f7f7f7', 'vi-0000000000f7', 't-ask-ttl-off', new Date(now - 30 * 24 * 60 * 60_000).toISOString());
      } finally {
        db.close();
      }

      const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, deadDispatchDeps());

      assert.equal(result.touched, 0, 'the knob off means the arm never expires a pending ask, whatever its age');
      assert.equal(readTaskRow('vi-0000000000f7').state, 'awaiting_input');
      const skips = await fallbackLogActions('awaiting-skipped-open-ask', 'vi-0000000000f7');
      assert.equal(skips.length, 1);
    } finally {
      delete process.env.PA_VOICE_INBOX_FALLBACK_OPEN_ASK_TTL_MS;
    }
  });
});

// 2026-10-17 P1 (backlog "Fallback sweep: stuck running rows with
// provably-dead workers are skipped silently", evidence vi-1932eb9b4919):
// three gaps in one path — (1) no per-task skip/act line naming the branch
// taken, (2) no lastDetail counts reaching the maintenance state, (3) a
// running row whose worker_dispatch_id is NULL (excluded from the C4
// candidate scan that protects the auth broker's standing tasks) is never
// re-dispatched even when the destination lane's own record shows the turn
// closed hours ago.
describe('voice-inbox-fallback — sweep verdicts, detail counts, orphaned running rows (2026-10-17 P1)', () => {
  function setDispatchId(taskId: string, dispatchId: string | null): void {
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      db.prepare('UPDATE tasks SET worker_dispatch_id = ? WHERE task_id = ?').run(dispatchId, taskId);
    } finally {
      db.close();
    }
  }

  /** Writes a lane-threads store for one topic key (the path topicThreadsStorePath
   *  resolves under the temp PA_HOME — the pwa `0_*` keys live in the
   *  voice-inbox engine's own lane-threads dir). */
  function writeLaneThreadsStore(topic: string, records: Record<string, unknown>): void {
    const path = topicThreadsStorePath(topic);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(records), 'utf8');
  }

  /** A running row with NO worker_dispatch_id — buildFixtureLedger leaves the
   *  column NULL (it is not in the insert list), the vi-1932eb9b4919 shape. */
  function orphanFixture(taskId: string, tenantId: string, now: number, routedTo: string): FixtureTask {
    return {
      task_id: taskId,
      tenant_id: tenantId,
      source: 'text',
      transcript: null,
      request_text: 'finish setting up the printer',
      state: 'running',
      routed_to: routedTo,
      created_at: iso(4 * 60 * 60_000, now),
      updated_at: iso(4 * 60 * 60_000, now),
    };
  }

  async function verdictLines(taskId: string): Promise<Array<Record<string, unknown>>> {
    await flushLog();
    const appLog = await readFile(join(tempDir, 'app.log.jsonl'), 'utf8');
    return appLog.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter(
      (l: any) => l.module === 'voice-inbox-fallback' && l.action === 'running-verdict' && l.taskId === taskId
    );
  }

  function sweepDeps(): VoiceInboxFallbackDeps {
    return {
      listWorkerPidsFn: async () => [],
      ...cannedOsReads(),
      killProcessFn: () => {},
      removeWorkerPidFn: async () => {},
      loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
      notifyFn: async () => ({ sent: true, suppressed: false }),
    };
  }

  it('P1-1: an orphaned running row (NULL dispatch id) whose lane record is CLOSED re-dispatches through the converge arm with a redispatched verdict line', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000o1';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([orphanFixture(taskId, 't-orphan-dead', now, '0_0')]);
    // The engine's own record of the turn: CLOSED (cancelled) hours ago, while
    // the ledger row stayed `running` — the vi-1932eb9b4919 shape. A cancelled
    // record is never live (liveThreadCoversTask), so the row is provably
    // undriven and must re-dispatch.
    writeLaneThreadsStore('0_0', {
      't-1': { id: 't-1', status: 'cancelled', voiceTaskIds: [taskId], updatedAt: iso(4 * 60 * 60_000, now) },
    });

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, sweepDeps());

    assert.equal(result.touched, 1);
    assert.equal((result.detail as { running: number }).running, 1);
    const row = readTaskRow(taskId);
    assert.equal(row.state, 'routed', 'the orphaned running row must be re-dispatched to routed');
    const events = readEvents(taskId);
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'task.rerouted');
    // Re-anchored WP-C (telegram-rehome wave, 2026-11-16): the fake
    // appendRouteEntry is channel-aware like the real producer
    // (bridge-writer resolveQueueTarget), so a `0_0` (pwa) target's line
    // lands in route-queue-pwa.jsonl. The old assertion pinned the FAKE's
    // non-demuxing behavior, not the producer's file split.
    const queued = readRouteQueuePwaLines().filter((l) => l.task_id === taskId);
    assert.equal(queued.length, 1, 'the re-dispatch rides the converge arm (route-queue injection)');
    assert.equal(queued[0].chat_id, 0);
    assert.equal(queued[0].thread_id, 0);
    const verdicts = await verdictLines(taskId);
    assert.equal(verdicts.length, 1, 'exactly ONE verdict line per evaluated row');
    assert.equal(verdicts[0].branch, 'redispatched');
    assert.equal(verdicts[0].state, 'running');
    assert.ok((verdicts[0].dispatchAgeSeconds as number) >= 4 * 60 * 60, 'the verdict carries the dispatch age');
  });

  it('P1-2: a young dispatch (existing class, inside the staleness window) gets a young-grace verdict line and is not redispatched', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000o2';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: taskId,
        tenant_id: 't-young-grace',
        source: 'text',
        transcript: null,
        request_text: 'finish setting up the printer',
        state: 'running',
        routed_to: OTHER_TOPIC,
        created_at: iso(30 * 60_000, now),
        // Selected by the fresh-window scan (past 3 min) but inside the
        // 20-min staleness window, with no registry evidence → young-grace.
        updated_at: iso(10 * 60_000, now),
      },
    ]);
    setDispatchId(taskId, 'dispatch-cccccccccccc');

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, sweepDeps());

    assert.equal(result.touched, 0, 'a young dispatch is never re-dispatched');
    assert.equal(readTaskRow(taskId).state, 'running');
    const verdicts = await verdictLines(taskId);
    assert.equal(verdicts.length, 1);
    assert.equal(verdicts[0].branch, 'young-grace');
    const detail = result.detail as { examined: Record<string, number>; skipped: Record<string, number> };
    assert.equal(detail.examined.running, 1);
    assert.equal(detail.skipped.running, 1);
    assert.equal((detail as any).redispatched.running, 0);
  });

  it('P1-3: an orphaned running row with NO covering lane record is cannot-verify-death — skipped with a line, never redispatched (auth-broker standing tasks stay protected)', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000o3';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([orphanFixture(taskId, 't-orphan-unverifiable', now, OTHER_TOPIC)]);
    // No lane-threads store at all for OTHER_TOPIC: nothing in the engine's
    // own records vouches for or against this run — death cannot be verified,
    // so the row is skipped (the standing auth task class).

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, sweepDeps());

    assert.equal(result.touched, 0, 'cannot-verify-death must not redispatch');
    assert.equal(readTaskRow(taskId).state, 'running');
    assert.equal(readEvents(taskId).length, 0);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 0);
    const verdicts = await verdictLines(taskId);
    assert.equal(verdicts.length, 1);
    assert.equal(verdicts[0].branch, 'cannot-verify-death');
  });

  it('P1-3b: an orphaned running row covered by a LIVE lane record is quiet, not dead — skipped with a line, never redispatched', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000o4';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([orphanFixture(taskId, 't-orphan-live', now, '0_0')]);
    writeLaneThreadsStore('0_0', {
      't-2': { id: 't-2', status: 'running', voiceTaskIds: [taskId], updatedAt: iso(30_000, now) },
    });

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, sweepDeps());

    assert.equal(result.touched, 0);
    assert.equal(readTaskRow(taskId).state, 'running');
    const verdicts = await verdictLines(taskId);
    assert.equal(verdicts.length, 1);
    assert.equal(verdicts[0].branch, 'other', 'a live lane record is not a death verdict — branch other');
  });

  it('P1-4: result.detail carries examined/skipped/redispatched counts per state across a mixed pass', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    const orphanId = 'vi-0000000000o5';
    const youngId = 'vi-0000000000o6';
    await buildFixtureLedger([
      orphanFixture(orphanId, 't-mix-orphan', now, '0_0'),
      {
        task_id: youngId,
        tenant_id: 't-mix-young',
        source: 'text',
        transcript: null,
        request_text: 'finish setting up the printer',
        state: 'running',
        routed_to: OTHER_TOPIC,
        created_at: iso(30 * 60_000, now),
        updated_at: iso(10 * 60_000, now),
      },
    ]);
    writeLaneThreadsStore('0_0', {
      't-3': { id: 't-3', status: 'done', voiceTaskIds: [orphanId], updatedAt: iso(4 * 60 * 60_000, now) },
    });
    setDispatchId(youngId, 'dispatch-dddddddddddd');

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, sweepDeps());

    assert.equal(result.touched, 1);
    const detail = result.detail as {
      examined: Record<string, number>;
      skipped: Record<string, number>;
      redispatched: Record<string, number>;
    };
    assert.equal(detail.examined.running, 2, 'both running candidates were examined');
    assert.equal(detail.skipped.running, 1, 'the young dispatch was skipped');
    assert.equal(detail.redispatched.running, 1, 'the orphan was redispatched');
    assert.equal(readTaskRow(orphanId).state, 'routed');
    assert.equal(readTaskRow(youngId).state, 'running');
  });
});

// WP-E (2026-11-05 silent-park-page briefs), two live incidents from
// 2026-11-04:
//  1. vi-b5c19b8d086e sat `routed` 09:49Z–15:28Z through a total fleet
//     collapse — a deferral never stamps task.rerouted, so the calendar lap
//     cap could never park it and the operator saw nothing. Now: ONE
//     plain-language task.progress marker per collapse episode, and the
//     PARK+PAGE cap tightens to DEFAULT_COLLAPSE_LAP_CAP (env
//     PA_VOICE_INBOX_FALLBACK_COLLAPSE_LAP_CAP, default 2, 0 = standard cap)
//     consecutive collapse deferrals.
//  2. vi-55ef53e3e256 ran on a spawn-failed devin dispatch for 2h17m while a
//     QUEUED lane record covered it — laneCoverDecision's queued branch is
//     evidence-free and vetoed the dead-dispatch arm every pass. Now: OS
//     truth (nothing alive backs the dispatch, observation layer does not
//     list it) overrides the queued-cover veto; running-record covers keep
//     their veto.
describe('voice-inbox-fallback — fleet collapse visibility + dead-dispatch lane-live override (WP-E, 2026-11-05)', () => {
  const MINUTE = 60_000;
  const COLLAPSE_STEP =
    'Every helper is out of quota right now — your request keeps its place and runs the moment one frees up.';

  function writeTopicThreadsStore(topic: string, threads: Record<string, unknown>): void {
    mkdirSync(join(tempDir, 'topic-threads'), { recursive: true });
    writeFileSync(join(tempDir, 'topic-threads', `${topic}.json`), JSON.stringify(threads, null, 2), 'utf8');
  }

  function setDispatchId(taskId: string, dispatchId: string | null): void {
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      db.prepare('UPDATE tasks SET worker_dispatch_id = ? WHERE task_id = ?').run(dispatchId, taskId);
    } finally {
      db.close();
    }
  }

  function routedFixture(taskId: string, tenantId: string, now: number): FixtureTask {
    return {
      task_id: taskId,
      tenant_id: tenantId,
      source: 'text',
      transcript: null,
      request_text: 'remind me about the invoice',
      state: 'routed',
      routed_to: OTHER_TOPIC,
      created_at: iso(DEFAULT_ROUTED_STALE_MS + 60 * MINUTE, now),
      updated_at: iso(DEFAULT_ROUTED_STALE_MS + MINUTE, now),
    };
  }

  /** The 2026-11-04 fixture-2 shape: running on a dispatch that spawn-failed
   *  (no registry entry, nothing alive on the OS), updated_at past the 20-min
   *  backstop, no events after the dispatch stamp. */
  function runningFixture(taskId: string, tenantId: string, now: number): FixtureTask {
    return {
      task_id: taskId,
      tenant_id: tenantId,
      source: 'text',
      transcript: null,
      request_text: 'finish setting up the printer',
      state: 'running',
      routed_to: OTHER_TOPIC,
      created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * MINUTE, now),
      updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + MINUTE, now),
    };
  }

  function collapseDeps(
    fleetUp: boolean,
    notifyFn?: VoiceInboxFallbackDeps['notifyFn']
  ): VoiceInboxFallbackDeps {
    return {
      loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
      notifyFn: notifyFn ?? (async () => ({ sent: true, suppressed: false })),
      fleetDispatchableFn: async () => fleetUp,
    };
  }

  function progressEvents(taskId: string): any[] {
    return readEvents(taskId).filter((e) => e.kind === 'task.progress');
  }

  it('collapse: the first deferral writes the plain-language marker once; the second parks+pages (cap 2); a parked task stays quiet', async () => {
    const now = Date.now();
    // The fake transitionTask stamps updated_at with REAL wall-clock time, so
    // each tick advances the job clock one cadence past the last write — the
    // 2026-09-24 lap-cap describes use seeded events instead; this describe
    // drives REAL transitions, so it must keep the task stale per tick.
    let tickNow = now;
    const nextTick = () => {
      tickNow += 5 * MINUTE;
      return tickNow;
    };
    const taskId = 'vi-0000000000e1';
    const tenantId = 't-collapse-cap';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([routedFixture(taskId, tenantId, now)]);
    const { notifyFn, calls } = recordingNotifyFn();

    // Tick 1: the collapse begins — one progress marker, task stays routed.
    const r1 = await runVoiceInboxFallback({ now: tickNow, everyMs: 300_000 }, collapseDeps(false, notifyFn));
    assert.equal(r1.touched, 0, 'a deferral is not a touch');
    const marker = progressEvents(taskId);
    assert.equal(marker.length, 1, 'exactly one progress marker on the first collapse deferral');
    assert.equal(JSON.parse(marker[0].payload_json).step, COLLAPSE_STEP);
    assert.equal(readTaskRow(taskId).state, 'routed', 'the marker never changes state');
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 0);
    assert.equal(calls.length, 0, 'the marker is a progress line, NOT a page');

    // Tick 2: second consecutive collapse lap — park + ONE page, no injection.
    const r2 = await runVoiceInboxFallback({ now: nextTick(), everyMs: 300_000 }, collapseDeps(false, notifyFn));
    assert.equal(r2.touched, 0);
    assert.equal(readTaskRow(taskId).state, 'routed', 'park leaves the task routed');
    const events = readEvents(taskId);
    assert.equal(events.filter((e) => e.kind === 'task.progress').length, 1, 'the marker stays once per episode');
    const newest = events[events.length - 1];
    assert.equal(newest.kind, 'task.rerouted');
    assert.equal(JSON.parse(newest.payload_json).parked, true);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 0, 'no re-injection on park');
    assert.equal(calls.length, 1, 'exactly one park page');
    assert.equal(calls[0].dedupKey, `voice-inbox-reroute-parked:${taskId}`);
    assert.equal(calls[0].severity, 'error');
    assert.ok(!String(calls[0].body).includes('re-sent'), 'a collapse park page never claims re-sends (deferrals are silent)');
    assert.match(String(calls[0].body), /manual reroute|operator/i, 'the body says a manual reroute un-parks');

    // Tick 3: the park holds — no further events, no further pages.
    const { notifyFn: notify3, calls: calls3 } = recordingNotifyFn();
    const r3 = await runVoiceInboxFallback({ now: nextTick(), everyMs: 300_000 }, collapseDeps(false, notify3));
    assert.equal(r3.touched, 0);
    assert.equal(readEvents(taskId).length, events.length, 'a parked task accumulates no further events');
    assert.equal(calls3.length, 0, 'the park dedup owns repeats — no second page');
  });

  it('collapse: a dispatchable tick ends the episode — the next collapse writes a FRESH marker', async () => {
    const now = Date.now();
    let tickNow = now;
    const nextTick = () => {
      tickNow += 5 * MINUTE;
      return tickNow;
    };
    const taskId = 'vi-0000000000e2';
    const tenantId = 't-collapse-episode';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([routedFixture(taskId, tenantId, now)]);

    // Tick 1 (fleet down): episode 1 opens, marker written.
    await runVoiceInboxFallback({ now: tickNow, everyMs: 300_000 }, collapseDeps(false));
    assert.equal(progressEvents(taskId).length, 1);
    // Tick 2 (fleet up): the task replays normally AND the episode resets.
    const up = await runVoiceInboxFallback({ now: nextTick(), everyMs: 300_000 }, collapseDeps(true));
    assert.equal(up.touched, 1);
    assert.equal(progressEvents(taskId).length, 1, 'a dispatchable tick writes no marker');
    // Tick 3 (fleet down again): a NEW episode — one fresh marker per task.
    await runVoiceInboxFallback({ now: nextTick(), everyMs: 300_000 }, collapseDeps(false));
    assert.equal(progressEvents(taskId).length, 2, 'each collapse episode gets its own marker');
  });

  it('collapse: PA_VOICE_INBOX_FALLBACK_COLLAPSE_LAP_CAP=0 keeps parking off during a collapse (standard cap governs)', async () => {
    const prev = process.env.PA_VOICE_INBOX_FALLBACK_COLLAPSE_LAP_CAP;
    process.env.PA_VOICE_INBOX_FALLBACK_COLLAPSE_LAP_CAP = '0';
    try {
      const now = Date.now();
      let tickNow = now;
      const taskId = 'vi-0000000000e3';
      const tenantId = 't-collapse-off';
      writeConfigYaml();
      writeTopicsJson();
      await buildFixtureLedger([routedFixture(taskId, tenantId, now)]);
      const { notifyFn, calls } = recordingNotifyFn();

      for (let tick = 0; tick < 3; tick += 1) {
        await runVoiceInboxFallback({ now: tickNow + tick * 5 * MINUTE, everyMs: 300_000 }, collapseDeps(false, notifyFn));
      }
      assert.equal(readEvents(taskId).filter((e) => e.kind === 'task.rerouted').length, 0, 'no rerouted event, so no parked event');
      assert.equal(readTaskRow(taskId).state, 'routed', 'never parked with the collapse cap off');
      assert.equal(progressEvents(taskId).length, 1, 'the episode marker still fires (visibility is independent of the cap)');
      assert.equal(calls.length, 0, 'no park page without the cap');
    } finally {
      if (prev === undefined) delete process.env.PA_VOICE_INBOX_FALLBACK_COLLAPSE_LAP_CAP;
      else process.env.PA_VOICE_INBOX_FALLBACK_COLLAPSE_LAP_CAP = prev;
    }
  });

  it('collapse: the dead-dispatch arm also writes the marker once per episode when it defers', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000e4';
    const tenantId = 't-collapse-dead';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([runningFixture(taskId, tenantId, now)]);
    setDispatchId(taskId, 'dispatch-e4e4e4e4e4e4');

    const tickDeps = (): VoiceInboxFallbackDeps => ({
      listWorkerPidsFn: async () => [],
      ...cannedOsReads(),
      killProcessFn: () => {},
      removeWorkerPidFn: async () => {},
      ...collapseDeps(false),
    });
    await runVoiceInboxFallback({ now, everyMs: 300_000 }, tickDeps());
    assert.equal(progressEvents(taskId).length, 1, 'the dead-dispatch deferral writes the marker');
    assert.equal(readTaskRow(taskId).state, 'running', 'the task stays running — deferred, never dropped');
    await runVoiceInboxFallback({ now, everyMs: 300_000 }, tickDeps());
    assert.equal(progressEvents(taskId).length, 1, 'still one marker per episode');
    assert.equal(readEvents(taskId).filter((e) => e.kind === 'task.rerouted').length, 0);
  });

  it('WP-E incident 2: a spawn-failed dispatch behind a QUEUED lane record is recovered — OS truth overrides the lane-live veto', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000e5';
    const tenantId = 't-lane-override';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([runningFixture(taskId, tenantId, now)]);
    setDispatchId(taskId, 'dispatch-4b0f2cf824a3');
    // The vi-55ef53e3e256 shape: a QUEUED record in the destination topic's
    // thread store still carries the task id (verdict=None on the old
    // running-skipped-lane-live line — the evidence-free branch). WP-E2: the
    // record's enqueue anchor (updatedAt) strictly PREDATES the ledger row's
    // dispatch stamp (updated_at = stale backstop + 1 min ago) — it is stale
    // evidence of an already-consumed claim, which is what lets the override
    // fire (a fresher anchor is the fresh-requeue case below).
    writeTopicThreadsStore(OTHER_TOPIC, {
      't-175': {
        id: 't-175',
        n: 175,
        status: 'queued',
        createdAt: iso(30 * MINUTE, now),
        updatedAt: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 5 * MINUTE, now),
        parkedUntil: iso(-5 * MINUTE, now),
        voiceTaskIds: [taskId],
      },
    });
    const { notifyFn } = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [],
        ...cannedOsReads(),
        getProcessSnapshotFn: async () => new Map(),
        killProcessFn: () => {},
        removeWorkerPidFn: async () => {},
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn,
        fleetDispatchableFn: async () => true,
      }
    );

    assert.equal(result.touched, 1, 'the arm recovers the task within one pass');
    assert.equal(readTaskRow(taskId).state, 'routed', 'the dead-dispatch replay moves the task to routed');
    const events = readEvents(taskId);
    assert.equal(events.filter((e) => e.kind === 'task.rerouted').length, 1);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 1, 'the replay injects through the route queue');
    await flushLog();
    const appLog = await readFile(join(tempDir, 'app.log.jsonl'), 'utf8');
    const verdicts = appLog.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter(
      (l: any) => l.module === 'voice-inbox-fallback' && l.action === 'running-verdict' && l.taskId === taskId
    );
    assert.equal(verdicts.length, 1);
    assert.equal(verdicts[0].branch, 'redispatched');
  });

  it('control: a queued lane record still vetoes when OS evidence shows the dispatch ALIVE (the override cannot over-fire)', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000e6';
    const tenantId = 't-lane-override-alive';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([runningFixture(taskId, tenantId, now)]);
    setDispatchId(taskId, 'dispatch-e6e6e6e6e6e6');
    writeTopicThreadsStore(OTHER_TOPIC, {
      't-9': {
        id: 't-9',
        n: 9,
        status: 'queued',
        createdAt: iso(30 * MINUTE, now),
        updatedAt: iso(MINUTE, now),
        voiceTaskIds: [taskId],
      },
    });
    // The dispatch's registry entry is alive on the OS: the queued-cover veto
    // must stand.
    const livePids = [4242];

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [
          { pid: 4242, dispatchId: 'dispatch-e6e6e6e6e6e6', startedAt: new Date(now - 30 * MINUTE).toISOString() } as any,
        ],
        ...cannedOsReads(livePids),
        getProcessSnapshotFn: async () => new Map(),
        killProcessFn: () => {},
        removeWorkerPidFn: async () => {},
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn: async () => ({ sent: true, suppressed: false }),
        fleetDispatchableFn: async () => true,
      }
    );

    assert.equal(result.touched, 0, 'a live dispatch behind a queued record is NOT overridden');
    assert.equal(readTaskRow(taskId).state, 'running');
    assert.equal(readEvents(taskId).length, 0);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 0);
  });

  it('WP-E2: a FRESH lane-watchdog re-queued turn (queued record anchored AFTER the dispatch stamp, dispatch OS-dead) keeps its veto — no double delivery', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000f1';
    const tenantId = 't-lane-fresh-requeue';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([runningFixture(taskId, tenantId, now)]);
    setDispatchId(taskId, 'dispatch-f1f1f1f1f1f1');
    // The wave-recheck finding (issue 1): the lane watchdog abandoned a run
    // and re-queued the safe turn AFTER the old dispatch died. The NEW queued
    // record's anchor (updatedAt, 1 min ago) is fresher than the ledger row's
    // dispatch stamp (updated_at = stale backstop + 1 min ago) and will
    // itself deliver when the lane drains — a replay beside it would
    // double-deliver, so the OS-dead override must NOT fire.
    writeTopicThreadsStore(OTHER_TOPIC, {
      't-201': {
        id: 't-201',
        n: 201,
        status: 'queued',
        createdAt: iso(2 * MINUTE, now),
        updatedAt: iso(MINUTE, now),
        voiceTaskIds: [taskId],
      },
    });

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [],
        ...cannedOsReads(), // nothing alive backs the OLD dispatch on the OS
        getProcessSnapshotFn: async () => new Map(),
        killProcessFn: () => {},
        removeWorkerPidFn: async () => {},
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn: async () => ({ sent: true, suppressed: false }),
        fleetDispatchableFn: async () => true,
      }
    );

    assert.equal(result.touched, 0, 'a fresh re-queued record is NOT overridden');
    assert.equal(readTaskRow(taskId).state, 'running');
    assert.equal(readEvents(taskId).length, 0, 'no replay events beside a queued record that will deliver');
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 0);
    await flushLog();
    const appLog = await readFile(join(tempDir, 'app.log.jsonl'), 'utf8');
    const skipped = appLog
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter(
        (l: any) =>
          l.module === 'voice-inbox-fallback' && l.action === 'running-skipped-lane-live' && l.taskId === taskId
      );
    assert.equal(skipped.length, 1, 'the queued-cover veto holds (verdict None — the evidence-free branch)');
  });

  it('WP-E2 fail-safe: a queued record anchored EXACTLY at the dispatch stamp keeps its veto (and a missing anchor never overrides)', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000f2';
    const tenantId = 't-lane-anchor-equal';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([runningFixture(taskId, tenantId, now)]);
    setDispatchId(taskId, 'dispatch-f2f2f2f2f2f2');
    // Equal stamps fail SAFE: the record's anchor is byte-equal to the
    // ledger row's dispatch stamp (updated_at = stale backstop + 1 min ago) —
    // strictly-predates cannot be proven, so the veto stands.
    const anchorIso = iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + MINUTE, now);
    writeTopicThreadsStore(OTHER_TOPIC, {
      't-202': {
        id: 't-202',
        n: 202,
        status: 'queued',
        createdAt: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 30 * MINUTE, now),
        updatedAt: anchorIso,
        voiceTaskIds: [taskId],
      },
    });

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [],
        ...cannedOsReads(),
        getProcessSnapshotFn: async () => new Map(),
        killProcessFn: () => {},
        removeWorkerPidFn: async () => {},
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn: async () => ({ sent: true, suppressed: false }),
        fleetDispatchableFn: async () => true,
      }
    );

    assert.equal(result.touched, 0, 'an equal anchor is FRESH evidence — the veto stands');
    assert.equal(readTaskRow(taskId).state, 'running');
    assert.equal(readEvents(taskId).length, 0);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 0);
    // The missing-anchor arm of the same guard, asserted directly: an
    // unparseable anchor can never prove strictly-predates, so it never
    // overrides.
    assert.equal(fallbackJob.queuedCoverPredatesDispatch(undefined, anchorIso), false);
    assert.equal(fallbackJob.queuedCoverPredatesDispatch('not a timestamp', anchorIso), false);
  });
});

describe('voice-inbox-fallback — live tracked-run guard (WP-N, 2026-11-06 AI-221 false reroute)', () => {
  const MINUTE = 60_000;

  function setDispatchId(taskId: string, dispatchId: string | null): void {
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      db.prepare('UPDATE tasks SET worker_dispatch_id = ? WHERE task_id = ?').run(dispatchId, taskId);
    } finally {
      db.close();
    }
  }

  /** The 2026-11-06 morning fixture shape, from the live ledger + worker-pids
   *  evidence: a running task on a helper dispatch that legitimately ENDED
   *  (done() removed its worker-pids entry — no registry evidence; nothing
   *  alive on the OS; the observation layer does not list it) while a
   *  detached lane run keeps serving the task. updated_at sits past the
   *  20-min window because the detached run only posts turn progress at
   *  lane-stage boundaries. vi-f3f855d81f78 lived exactly this shape through
   *  the 03:06/03:40/04:18Z reroutes; vi-1f4eeca9b85b through the 04:24Z one. */
  async function buildEndedDispatchFixture(
    taskId: string,
    tenantId: string,
    dispatchId: string,
    now: number
  ): Promise<void> {
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: taskId,
        tenant_id: tenantId,
        source: 'text',
        transcript: null,
        request_text: 'finish setting up the printer',
        state: 'running',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * MINUTE, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 5 * MINUTE, now),
      },
    ]);
    setDispatchId(taskId, dispatchId);
  }

  /** OS truth for the ended-dispatch shape: the probe's registry prong finds
   *  no entry (done() cleaned it), prong 1 resolves nothing alive, prong 2's
   *  command-line scan is inert (Windows, dispatch id env-only), and the
   *  observation layer does not list the dispatch. */
  function endedDispatchOsReads(): VoiceInboxFallbackDeps {
    return {
      listWorkerPidsFn: async () => [],
      ...cannedOsReads(),
      killProcessFn: () => {},
      removeWorkerPidFn: async () => {},
      loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
      notifyFn: async () => ({ sent: true, suppressed: false }),
      fleetDispatchableFn: async () => true,
    };
  }

  it('WP-N: never declares a task dead while a live detached run serves it (the vi-f3f855d81f78 / vi-1f4eeca9b85b shape)', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000n1';
    const tenantId = 't-tracked-live';
    await buildEndedDispatchFixture(taskId, tenantId, 'dispatch-aaaaaaaaaaaa', now);

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        ...endedDispatchOsReads(),
        // The live detached run: `running:vi-…:WP-…` in the async-work
        // registry, pid alive (lane-lane-logs at 04:05Z carried exactly this
        // through the 04:24:01Z reroute).
        liveTrackedTaskIdsFn: async () => new Set([taskId]),
      }
    );

    assert.equal(result.touched, 0, 'a live tracked run is not a dead dispatch');
    assert.equal(readTaskRow(taskId).state, 'running', 'the task stays running under its live detached run');
    assert.equal(readEvents(taskId).length, 0, 'no reroute event while the work is alive');
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 0, 'no re-injection');
    await flushLog();
    const appLog = await readFile(join(tempDir, 'app.log.jsonl'), 'utf8');
    const skipped = appLog
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter(
        (l: any) =>
          l.module === 'voice-inbox-fallback' && l.action === 'running-skipped-live-tracked-run' && l.taskId === taskId
      );
    assert.equal(skipped.length, 1, 'exactly one skip line naming the live tracked run');
  });

  it('WP-N control: the same shape with NO tracked run still reroutes (genuinely-dead detection intact — the vi-55ef53e3e256 class)', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000n2';
    const tenantId = 't-tracked-dead';
    await buildEndedDispatchFixture(taskId, tenantId, 'dispatch-bbbbbbbbbbbb', now);

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        ...endedDispatchOsReads(),
        liveTrackedTaskIdsFn: async () => new Set<string>(),
      }
    );

    assert.equal(result.touched, 1, 'a genuinely dead dispatch still replays');
    assert.equal(readTaskRow(taskId).state, 'routed');
    const events = readEvents(taskId);
    assert.equal(events.filter((e) => e.kind === 'task.rerouted').length, 1);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 1);
  });

  it('WP-N: a live detached run keeps the WP-E2 queued-cover veto standing (the OS override cannot fire past live work)', async () => {
    const now = Date.now();
    const taskId = 'vi-0000000000n3';
    const tenantId = 't-tracked-queued-cover';
    await buildEndedDispatchFixture(taskId, tenantId, 'dispatch-cccccccccccc', now);
    // A QUEUED covering record whose enqueue anchor strictly predates the
    // dispatch stamp — the WP-E2 shape where the override WOULD fire (the
    // pre-existing override test asserts exactly this fixture reroutes when
    // nothing is driving the dispatch). With a live detached run serving the
    // task, something IS driving it, so the veto must stand.
    mkdirSync(join(tempDir, 'topic-threads'), { recursive: true });
    writeFileSync(
      join(tempDir, 'topic-threads', `${OTHER_TOPIC}.json`),
      JSON.stringify(
        {
          't-305': {
            id: 't-305',
            n: 305,
            status: 'queued',
            createdAt: iso(30 * MINUTE, now),
            updatedAt: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 10 * MINUTE, now),
            parkedUntil: iso(-5 * MINUTE, now),
            voiceTaskIds: [taskId],
          },
        },
        null,
        2
      ),
      'utf8'
    );

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        ...endedDispatchOsReads(),
        getProcessSnapshotFn: async () => new Map(),
        liveTrackedTaskIdsFn: async () => new Set([taskId]),
      }
    );

    assert.equal(result.touched, 0, 'a live tracked run is driving the task — the queued-cover veto stands');
    assert.equal(readTaskRow(taskId).state, 'running');
    assert.equal(readEvents(taskId).length, 0);
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 0);
  });

  it('liveTrackedTaskIdsOf: filters to live rows with an in-flight state token that name a task', () => {
    const row = (over: Partial<Record<string, unknown>>): any => ({
      laneId: 'lane-x',
      taskId: 'vi-0000000000n4',
      state: 'running',
      live: true,
      note: 'running:vi-0000000000n4:WP-1',
      ...over,
    });
    const ids = fallbackJob.liveTrackedTaskIdsOf([
      row({}), // live + running + task named — qualifies
      row({ live: false }), // dead lane shell — not serving anything
      row({ state: 'done' }), // terminal token — the run is over
      row({ taskId: null }), // bare run, no task named
      row({ state: 'started' }), // in-flight
      row({ state: 'blocked' }), // in-flight
    ]);
    assert.deepEqual([...ids].sort(), ['vi-0000000000n4'], 'only live + in-flight + task-named rows qualify');
    assert.equal(fallbackJob.liveTrackedTaskIdsOf([]).size, 0);
  });

  it('default liveTrackedTaskIdsFn: a real async-work registry line with a live pid reaches the arm (producer→reader→consumer seam)', async () => {
    const now = Date.now();
    // Hex-only id: the registry note grammar parses task ids as
    // `vi-[0-9a-f]+` — a non-hex id parses as a bare run and the guard
    // (correctly) never sees it.
    const taskId = 'vi-0000000000be5';
    const tenantId = 't-tracked-default';
    await buildEndedDispatchFixture(taskId, tenantId, 'dispatch-dddddddddddd', now);
    // The REAL producer shape (lane.sh async_emit → observations append):
    // a lane row naming the task, pid = this test process (alive), fresh file.
    const obsDir = join(tempDir, 'observations');
    mkdirSync(obsDir, { recursive: true });
    const line = {
      ts: new Date(now - MINUTE).toISOString(),
      kind: 'observed',
      source: 'window',
      provider: 'lane',
      session: 'lane:lane-logs-fixture',
      // `readObserved` drops records whose `repo` differs from this checkout's
      // slug — hardcoding a fixed slug broke the test in any worktree
      // whose basename differs. Derive it the way the real producer does.
      repo: busRepoSlug(await repoRootFromModule(__filename)),
      pid: process.pid,
      dispatchId: 'lane-lane-logs-fixture',
      note: `running:${taskId}:WP-1`,
      paths: ['@dispatch:lane-lane-logs-fixture'],
    };
    writeFileSync(join(obsDir, 'dispatch-lane-lane-logs-fixture.jsonl'), JSON.stringify(line) + '\n', 'utf8');

    // NO liveTrackedTaskIdsFn injection: the default (readLiveAsyncWork) must
    // produce the guard. The reroute that fired every ~25 min in production
    // must not fire here.
    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, endedDispatchOsReads());

    assert.equal(result.touched, 0, 'the default registry read guards the task');
    assert.equal(readTaskRow(taskId).state, 'running');
    assert.equal(readRouteQueueLines().filter((l) => l.task_id === taskId).length, 0);
  });
});

// 2026-11-09 (vi-7122501dee84): a `pa bot restart` is graceful (sentinel; the
// bot detaches its in-flight dispatches), so the detached worker SURVIVES the
// restart. The kill came afterwards from THIS job: the new bot's thread-reaper
// only watched the orphan, while the "supervised" proof the job honours is the
// registry entry file's mtime, last written by the DEAD bot's executor. 5 min
// later the live worker read as alive-and-unsupervised and, with the task row
// 20+ min stale, was killed and its task re-sent. Real processes throughout:
// the dummy worker is a detached node child (the way worker-exec spawns on
// Windows), the "old bot" is a node child that exits (the graceful restart),
// the registry is the real file registry in the temp PA_HOME, and the kill
// path is the job's real default (taskkill of the captured dummy pid only).
describe('voice-inbox-fallback — a worker orphaned by a bot restart is not killed (restart adoption)', () => {
  const MINUTE = 60_000;
  const spawned: number[] = [];

  afterEach(() => {
    for (const pid of spawned.splice(0)) {
      try {
        process.kill(pid);
      } catch {
        /* already gone */
      }
    }
  });

  function isAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  async function waitDead(pid: number, ms: number): Promise<boolean> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (!isAlive(pid)) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return !isAlive(pid);
  }

  function spawnDummyWorker(): number {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    spawned.push(child.pid!);
    return child.pid!;
  }

  /** The "old bot": a process that is gone by the time the new bot boots. */
  async function deadOldBotPid(): Promise<number> {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore', windowsHide: true });
    const pid = child.pid!;
    await new Promise((r) => child.once('exit', r));
    return pid;
  }

  function setDispatchId(taskId: string, dispatchId: string): void {
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      db.prepare('UPDATE tasks SET worker_dispatch_id = ? WHERE task_id = ?').run(dispatchId, taskId);
    } finally {
      db.close();
    }
  }

  const RESOURCE = `topic-${OTHER_TOPIC}-th7`;

  /** Seed the post-restart state: dummy worker alive, registry entry written
   *  by the dead old bot, its last executor heartbeat (mtime) 10 min ago, the
   *  running task row 21 min stale. */
  async function seedOrphan(taskId: string, tenantId: string, dispatchId: string, now: number) {
    const workerPid = spawnDummyWorker();
    const oldBotPid = await deadOldBotPid();
    await buildFixtureLedger([
      {
        task_id: taskId,
        tenant_id: tenantId,
        source: 'text',
        transcript: null,
        request_text: 'finish setting up the printer',
        state: 'running',
        routed_to: OTHER_TOPIC,
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * MINUTE, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + MINUTE, now),
      },
    ]);
    setDispatchId(taskId, dispatchId);
    await addWorkerPid({
      pid: workerPid,
      spawnedBy: oldBotPid,
      worker: 'claude',
      skill: RESOURCE,
      dispatchId,
      // ~the dummy's real creation time (adoption refuses a wrapper pid created
      // long after startedAt - a recycled pid); the stale part is the file mtime.
      startedAt: new Date(Date.now() - 2_000).toISOString(),
      harvestUntil: new Date(now + 35 * MINUTE).toISOString(),
    });
    const entryFile = join(tempDir, 'worker-pids', `${workerPid}.json`);
    const tenMinAgo = new Date(now - 10 * MINUTE);
    utimesSync(entryFile, tenMinAgo, tenMinAgo);
    assert.equal(isAlive(workerPid), true, 'precondition: the worker survived the old bot exiting');
    assert.equal(isAlive(oldBotPid), false, 'precondition: the old bot is gone');
    return { workerPid, oldBotPid };
  }

  async function runTick(now: number, killed: number[]) {
    _resetSnapshotCacheForTest(); // the win32 liveness read is a short-TTL snapshot cache — never serve a pre-spawn one
    return runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        // Real registry (temp PA_HOME), real OS liveness, real kill path — only
        // the observation-layer live-dispatch read is pinned empty so the test
        // never reads this machine's live sessions.
        liveDispatchIdsFn: async () => new Set<string>(),
        killProcessFn: (pid: number) => {
          killed.push(pid);
          killProcessTree(pid);
        },
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn: async () => ({ sent: true, suppressed: false }),
      }
    );
  }

  it('known-bad control: with NO re-adoption the orphaned worker reads unsupervised and IS killed + its task re-sent (the 2026-11-09 shape)', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    const { workerPid } = await seedOrphan('vi-0000000a0001', 't-adopt-control', 'dispatch-adopt0000a1', now);
    const killed: number[] = [];

    // taskkill is fire-and-forget: tick 1 kills, rechecks, sees the survivor
    // (kill-incomplete) and defers the replay; tick 2 sees the corpse and re-sends.
    await runTick(now, killed);
    assert.deepEqual(killed, [workerPid], 'the stale heartbeat lets kill-before-replay fire');
    assert.equal(await waitDead(workerPid, 10_000), true, 'the live worker was actually killed');
    const result = await runTick(now, killed);

    assert.equal(result.touched, 1);
    assert.equal(readTaskRow('vi-0000000a0001').state, 'routed', 'the task was re-sent');
  });

  it('after the new bot re-adopts the orphan, the same tick leaves the worker alive and its task running', async () => {
    const now = Date.now();
    writeConfigYaml();
    writeTopicsJson();
    const { workerPid } = await seedOrphan('vi-0000000a0002', 't-adopt-fix', 'dispatch-adopt0000a2', now);

    // The new bot's thread-reaper step (resource = the thread's lane resource).
    const adopted = await adoptOrphanedWorkers(RESOURCE, { adopterPid: process.pid, dispatchId: 'dispatch-adopt0000a2' });
    assert.equal(adopted, 1, 'exactly the one live registry entry is adopted');

    const killed: number[] = [];
    const result = await runTick(now, killed);

    assert.deepEqual(killed, [], 'a re-adopted (supervised) worker is never killed');
    assert.equal(isAlive(workerPid), true, 'the worker keeps running');
    assert.equal(result.touched, 0);
    assert.equal(readTaskRow('vi-0000000a0002').state, 'running', 'the task is not re-sent');
    assert.deepEqual(readEvents('vi-0000000a0002'), []);
  });

  it('adoption is scoped: another dispatch, a dead worker, and a live foreign supervisor are all left alone', async () => {
    const now = Date.now();
    const live = spawnDummyWorker();
    const oldBotPid = await deadOldBotPid();
    const entry = (pid: number, over: Record<string, unknown>) => ({
      pid,
      spawnedBy: oldBotPid,
      worker: 'claude',
      skill: RESOURCE,
      dispatchId: 'dispatch-adopt0000b1',
      startedAt: new Date(now - MINUTE).toISOString(),
      ...over,
    });
    await addWorkerPid(entry(live, { dispatchId: 'dispatch-someoneelse' }));
    const deadPid = await deadOldBotPid(); // a pid that is not alive
    await addWorkerPid(entry(deadPid, {}));
    const foreign = spawnDummyWorker();
    await addWorkerPid(entry(foreign, { spawnedBy: live })); // supervised by a LIVE other process

    const n = await adoptOrphanedWorkers(RESOURCE, { adopterPid: process.pid, dispatchId: 'dispatch-adopt0000b1' });
    assert.equal(n, 0);
    const spawnedBy = (pid: number) => JSON.parse(readFileSync(join(tempDir, 'worker-pids', `${pid}.json`), 'utf8')).spawnedBy;
    assert.equal(spawnedBy(live), oldBotPid);
    assert.equal(spawnedBy(deadPid), oldBotPid);
    assert.equal(spawnedBy(foreign), live);
  });
});

// --- WP-C: dead-target guard (telegram-rehome wave, 2026-11-16) -------------
// Incident vi-51d188bc3d73: a task routed 10:30:28Z to `-1000000000000_20670`
// — a `channel: "telegram"`-stamped registry row. The stamp sent every
// re-place line to route-queue.jsonl, a transport with no consumer since the
// bot excision (WP-12, 2026-11-15), and the fallback re-placed into the same
// dead topic every 5 min until the lap cap parked it. The guard remaps every
// replay/placement seam's target to the live pwa successor (SPEC §1 lookup
// order, byte-consistent with WP-B's remap_dead_destination), or — with no
// successor — parks+pages immediately instead of burning doomed laps.
describe('voice-inbox-fallback — dead-target guard (telegram-rehome wave, WP-C 2026-11-16)', () => {
  // The incident shape: SPEC §1 / WP-B T2 use the same dead key + successor.
  const DEAD_TOPIC = '-1000000000000_20670';
  const DEAD_CHAT = -1000000000000;
  const SUCCESSOR_TOPIC = '0_5';

  function setDispatchId(taskId: string, dispatchId: string | null): void {
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      db.prepare('UPDATE tasks SET worker_dispatch_id = ? WHERE task_id = ?').run(dispatchId, taskId);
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

  /** The §1 successor-row shape, written the way WP-A's re-home script writes
   *  it — field-for-field the SPEC's pinned literal (the integration gate G4
   *  diffs this against test_rehome_telegram_topics.py's writer fixture). */
  function writeRehomeRegistry(opts: { withSuccessor?: boolean } = {}): void {
    const successor = {
      name: 'Architects',
      description: 'Architect discussions (re-homed from telegram thread 20670, telegram-rehome wave 2026-11-16)',
      channel: 'pwa',
      kind: 'standing',
      seed_id: 'seed-architects',
      tokens: ['architect'],
      area_id: DEAD_TOPIC,
      lineage: { parent: DEAD_TOPIC, splitAt: '2026-11-16T10:00:00.000Z' },
    };
    writeFileSync(
      join(tempDir, 'telegram-topic-names.json'),
      JSON.stringify({
        '0': {
          ...(opts.withSuccessor !== false ? { '5': successor } : {}),
          '0': { name: 'Inbox', channel: 'pwa', kind: 'ops', seed_id: 'pwa-inbox', tokens: [], hidden: false },
        },
        [String(DEAD_CHAT)]: {
          '20670': {
            name: 'Architects',
            description: 'Architect discussions',
            channel: 'telegram',
            kind: 'standing',
            seed_id: 'seed-architects',
            tokens: ['architect'],
          },
        },
      }),
      'utf8'
    );
  }

  function routedStaleFixture(taskId: string, tenantId: string, now: number): FixtureTask {
    return {
      task_id: taskId,
      tenant_id: tenantId,
      source: 'text',
      transcript: null,
      request_text: 'question about architects',
      state: 'routed',
      routed_to: DEAD_TOPIC,
      created_at: iso(DEFAULT_ROUTED_STALE_MS + 60 * 60_000, now),
      updated_at: iso(DEFAULT_ROUTED_STALE_MS + 5 * 60_000, now),
    };
  }

  it('T1 (incident shape): the stale-routed arm re-places a dead topic into its live pwa successor — the append lands in route-queue-pwa.jsonl, the ledger carries the successor key, nothing lands in the telegram queue', async () => {
    const now = Date.now();
    const taskId = 'vi-dtg000000001';
    writeConfigYaml();
    writeRehomeRegistry();
    await buildFixtureLedger([routedStaleFixture(taskId, 't-dtg-1', now)]);
    const { notifyFn } = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      { loadVoiceInboxModules: async () => fakeVoiceInboxModules(), notifyFn }
    );

    assert.equal(result.touched, 1);
    const row = readTaskRow(taskId);
    assert.equal(row.state, 'routed');
    assert.equal(row.routed_to, SUCCESSOR_TOPIC, 'the ledger routed_to must carry the successor key');
    const events = readEvents(taskId);
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'task.rerouted');
    const payload = JSON.parse(events[0].payload_json);
    assert.equal(payload.from, DEAD_TOPIC, 'the rerouted payload stamps from: the dead key');
    assert.equal(payload.to, SUCCESSOR_TOPIC, 'the rerouted payload stamps to: the successor key');
    const pwa = readRouteQueuePwaLines().filter((l) => l.task_id === taskId);
    assert.equal(pwa.length, 1, 'exactly one queue line, in the pwa file');
    assert.equal(pwa[0].chat_id, 0);
    assert.equal(pwa[0].thread_id, 5);
    const telegram = readRouteQueueLines().filter((l) => l.task_id === taskId);
    assert.deepEqual(telegram, [], 'nothing may land in route-queue.jsonl — that transport has no consumer');

    await flushLog();
    const appLog = await readFile(join(tempDir, 'app.log.jsonl'), 'utf8');
    const rerouteLines = appLog
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((l: any) => l.module === 'voice-inbox-fallback' && l.action === 'reroute' && l.taskId === taskId);
    assert.equal(rerouteLines.length, 1);
    assert.equal(rerouteLines[0].rePlacedFrom, DEAD_TOPIC, 'the reroute log line carries the log-only rePlacedFrom field');
  });

  it('T2: a dead topic with NO successor parks+pages immediately — no append, no doomed replay lap', async () => {
    const now = Date.now();
    const taskId = 'vi-dtg000000002';
    writeConfigYaml();
    writeRehomeRegistry({ withSuccessor: false });
    await buildFixtureLedger([routedStaleFixture(taskId, 't-dtg-2', now)]);
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      { loadVoiceInboxModules: async () => fakeVoiceInboxModules(), notifyFn }
    );

    assert.equal(result.touched, 0, 'a dead-target park is accounted as skipped, like the lap-cap parks');
    const row = readTaskRow(taskId);
    assert.equal(row.state, 'routed');
    assert.equal(row.routed_to, DEAD_TOPIC, 'no successor exists — the dead key is all there is');
    const events = readEvents(taskId);
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'task.rerouted');
    const payload = JSON.parse(events[0].payload_json);
    assert.equal(payload.parked, true, 'the one park event carries {parked: true}');
    assert.equal(calls.length, 1, 'exactly ONE page — the reroute-parked family, per-task dedup');
    assert.equal(calls[0].dedupKey, `voice-inbox-reroute-parked:${taskId}`);
    assert.deepEqual(readRouteQueueLines(), [], 'no append — the replay never burns a lap into the dead transport');
    assert.deepEqual(readRouteQueuePwaLines(), []);
  });

  it('T3: a registry-read throw fails OPEN — the normal replay into the dead topic runs, no remap, no park', async () => {
    const now = Date.now();
    const taskId = 'vi-dtg000000003';
    writeConfigYaml();
    // The registry HAS the successor — proving the throw, not absence, is
    // what disables the guard (an empty/corrupt tolerant read behaves the
    // same way by construction).
    writeRehomeRegistry();
    await buildFixtureLedger([routedStaleFixture(taskId, 't-dtg-3', now)]);
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn,
        topicEntriesFn: () => {
          throw new Error('registry read exploded');
        },
      }
    );

    assert.equal(result.touched, 1, 'fail-open: today\'s replay behavior stands');
    const row = readTaskRow(taskId);
    assert.equal(row.state, 'routed');
    assert.equal(row.routed_to, DEAD_TOPIC, 'no remap on a failed read');
    const events = readEvents(taskId);
    assert.equal(events.length, 1);
    const payload = JSON.parse(events[0].payload_json);
    assert.equal(payload.parked, undefined, 'no park on a failed read — a registry glitch must not park deliverable tasks');
    assert.equal(payload.from, DEAD_TOPIC);
    assert.equal(payload.to, DEAD_TOPIC);
    assert.equal(
      calls.filter((c) => c.dedupKey === `voice-inbox-reroute-parked:${taskId}`).length,
      0,
      'no reroute-parked page — a registry glitch must not park deliverable tasks (the dispatch-less recovery page may still fire)'
    );
    // The replay goes to the DEAD topic — the telegram queue file — exactly
    // the pre-guard behavior.
    const telegram = readRouteQueueLines().filter((l) => l.task_id === taskId);
    assert.equal(telegram.length, 1);
    assert.equal(telegram[0].chat_id, DEAD_CHAT);
    assert.equal(telegram[0].thread_id, 20670);
    assert.deepEqual(readRouteQueuePwaLines(), []);
  });

  it('T4a: the dead-dispatch arm re-places its replay into the successor (running row, dead dispatch)', async () => {
    const now = Date.now();
    const taskId = 'vi-dtg000000004a';
    writeConfigYaml();
    writeRehomeRegistry();
    await buildFixtureLedger([
      {
        task_id: taskId,
        tenant_id: 't-dtg-4a',
        source: 'text',
        transcript: null,
        request_text: 'question about architects',
        state: 'running',
        routed_to: DEAD_TOPIC,
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      },
    ]);
    setDispatchId(taskId, 'dispatch-dtg000004a');

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [],
        ...cannedOsReads(),
        killProcessFn: () => {},
        removeWorkerPidFn: async () => {},
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn: async () => ({ sent: true, suppressed: false }),
      }
    );

    assert.equal(result.touched, 1);
    assert.equal((result.detail as { running: number }).running, 1);
    const row = readTaskRow(taskId);
    assert.equal(row.state, 'routed');
    assert.equal(row.routed_to, SUCCESSOR_TOPIC);
    const events = readEvents(taskId);
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'task.rerouted');
    const payload = JSON.parse(events[0].payload_json);
    assert.equal(payload.from, DEAD_TOPIC);
    assert.equal(payload.to, SUCCESSOR_TOPIC);
    const pwa = readRouteQueuePwaLines().filter((l) => l.task_id === taskId);
    assert.equal(pwa.length, 1);
    assert.equal(pwa[0].chat_id, 0);
    assert.equal(pwa[0].thread_id, 5);
    assert.deepEqual(readRouteQueueLines().filter((l) => l.task_id === taskId), []);
  });

  it('T4b: the never-routed placement arm never lands new work on a dead key — a dead deterministic target with no successor parks immediately', async () => {
    const now = Date.now();
    const taskId = 'vi-dtg000000004b';
    writeConfigYaml();
    writeRehomeRegistry({ withSuccessor: false });
    await buildFixtureLedger([
      {
        task_id: taskId,
        tenant_id: 't-dtg-4b',
        source: 'text',
        transcript: null,
        request_text: 'question about architects',
        state: 'running',
        routed_to: null,
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      },
    ]);
    setDispatchId(taskId, 'dispatch-dtg000004b');
    const { notifyFn, calls } = recordingNotifyFn();

    const result = await runVoiceInboxFallback(
      { now, everyMs: 300_000 },
      {
        listWorkerPidsFn: async () => [],
        ...cannedOsReads(),
        killProcessFn: () => {},
        removeWorkerPidFn: async () => {},
        loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
        notifyFn,
        readConfigFn: () => ({ keywordTopics: { architects: DEAD_TOPIC } }),
      }
    );

    assert.equal(result.touched, 0, 'the dead-target park is a park, not a placement');
    const row = readTaskRow(taskId);
    assert.equal(row.state, 'routed');
    const events = readEvents(taskId);
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'task.rerouted');
    const payload = JSON.parse(events[0].payload_json);
    assert.equal(payload.parked, true, 'a deterministic target that classifies dead with no successor parks — it never places onto the dead key');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].dedupKey, `voice-inbox-reroute-parked:${taskId}`);
    assert.deepEqual(readRouteQueueLines(), [], 'no placement line ever reaches either queue');
    assert.deepEqual(readRouteQueuePwaLines(), []);
  });
});

// WP-2 (member-tenant leak-fence wave, 2026-11-18; spec
// plans/2026-11-18-member-tenant-leak-SPEC.md §6 WP-2 + can-fail 13): a
// member-class task's fallback gates must derive the lane STORE key from
// (routed_to, tenant_id, role) — her covering records live in
// lane-threads/<routed_to>.t-<tenantId>.json, and a gate that reads the bare
// routed_to consults the OPERATOR's 0_0.json where her records are invisible
// (fallback replay loop + double-delivery risk). The role comes from the
// pa-side fail-closed reader over the REAL fixture ledger's tenants.role
// column (v25 schema) — no injected reader, so these pins drive the real
// producer end to end. Fixture tenant ids are numeric (`t-<digits>`) so the
// suffixed store key matches the member grammar; ids are unique per test
// because the role reader's in-process cache is keyed by tenant id alone
// (roles are mint-time stable).
describe('voice-inbox-fallback — member lane-store derivation (WP-2, 2026-11-18)', () => {
  const MINUTE = 60_000;

  function setTenantRole(tenantId: string, role: 'operator' | 'member'): void {
    const db = new Database(voiceInboxLedgerPath(), { fileMustExist: true });
    try {
      db.prepare('UPDATE tenants SET role = ? WHERE tenant_id = ?').run(role, tenantId);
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

  /** Writes a lane-threads store for a (possibly suffixed) pwa store key —
   *  the path the widened store-path helper resolves under the temp PA_HOME. */
  function writeLaneStore(storeKey: string, records: Record<string, unknown>): void {
    const path = join(tempDir, 'voice-inbox', 'lane-threads', `${storeKey}.json`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(records), 'utf8');
  }

  /** Fleet gate pinned ON so the replay arm's post-gate behavior is
   *  deterministic (the lane gates under test fire BEFORE it). */
  function wp2Deps(): VoiceInboxFallbackDeps {
    return {
      loadVoiceInboxModules: async () => fakeVoiceInboxModules(),
      notifyFn: async () => ({ sent: true, suppressed: false }),
      fleetDispatchableFn: async () => true,
      listWorkerPidsFn: async () => [],
      ...cannedOsReads(),
      killProcessFn: () => {},
      removeWorkerPidFn: async () => {},
    };
  }

  async function fallbackLogLines(action: string, taskId: string): Promise<Array<any>> {
    await flushLog();
    const appLog = await readFile(join(tempDir, 'app.log.jsonl'), 'utf8');
    return appLog
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((l: any) => l.module === 'voice-inbox-fallback' && l.action === action && l.taskId === taskId);
  }

  it('WP2-1: a member task\'s stale-routed lane gate reads HER suffixed store — a covering queued record yields lane-owned/skip and the operator\'s 0_0.json is never consulted', async () => {
    const now = Date.now();
    const taskId = 'vi-00000000b2a1';
    const tenantId = 't-1700000000001';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: taskId,
        tenant_id: tenantId,
        source: 'text',
        transcript: null,
        request_text: 'reminder about the electricity bill',
        state: 'routed',
        routed_to: '0_0',
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 5 * 60_000, now),
      },
    ]);
    setTenantRole(tenantId, 'member');
    // Her store carries the covering queued record; the operator's 0_0.json
    // does NOT exist — a gate reading the bare routed_to finds nothing and
    // replays (the pre-fix defect this pin fences).
    writeLaneStore(`0_0.${tenantId}`, {
      't-1': {
        id: 't-1',
        status: 'queued',
        createdAt: iso(10 * MINUTE, now),
        updatedAt: iso(60_000, now),
        voiceTaskIds: [taskId],
      },
    });

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, wp2Deps());

    assert.equal(result.touched, 0, 'her covering record is lane-owned — the replay must not act');
    const skips = await fallbackLogLines('routed-skipped-lane-owned', taskId);
    assert.equal(skips.length, 1, 'the lane gate must classify the covering record lane-owned');
    assert.equal(readTaskRow(taskId).state, 'routed', 'the task stays routed, untouched');
    assert.deepEqual(readEvents(taskId), [], 'no task.rerouted event may land');
    assert.deepEqual(
      readRouteQueuePwaLines().filter((l) => l.task_id === taskId),
      [],
      'no replay line — her covering record in HER store made it lane-owned'
    );
    assert.deepEqual(readRouteQueueLines().filter((l) => l.task_id === taskId), []);
  });

  it('account-isolation re-anchor (WP-8): WP2-2 an orphaned member running row\'s coverage check reads HER store — a closed record there proves the turn ended and converges', async () => {
    const now = Date.now();
    const taskId = 'vi-00000000b2b2';
    const tenantId = 't-1650000001449';
    writeConfigYaml();
    writeTopicsJson();
    // account-isolation re-anchor (WP-8): the replay write is now
    // ownership-checked (§3.9.6 — an unregistered key is operator-only), and
    // this row's routed_to '0_0' must BE the inbox key to stay allowed for a
    // member task (the file's default fixture inbox is the telegram chat's
    // thread 42). Pointing the fixture inbox at '0_0' leaves the store key
    // (`0_0.<tenant>`), the pwa queue file and every assertion unchanged.
    writeFileSync(join(tempDir, 'config.yaml'), `voice_inbox:\n  inbox_topic: "0_0"\n`, 'utf8');
    await buildFixtureLedger([
      {
        task_id: taskId,
        tenant_id: tenantId,
        source: 'text',
        transcript: null,
        request_text: 'finish setting up the printer',
        state: 'running',
        routed_to: '0_0',
        created_at: iso(4 * 60 * 60_000, now),
        updated_at: iso(4 * 60 * 60_000, now),
      },
    ]);
    setTenantRole(tenantId, 'member');
    // The engine's record of HER turn: CLOSED hours ago, in HER store only.
    writeLaneStore(`0_0.${tenantId}`, {
      't-1': {
        id: 't-1',
        status: 'cancelled',
        voiceTaskIds: [taskId],
        updatedAt: iso(4 * 60 * 60_000, now),
      },
    });

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, wp2Deps());

    assert.equal(result.touched, 1, 'a member row whose closed record sits in HER store must converge');
    assert.equal((result.detail as { running: number }).running, 1);
    assert.equal(readTaskRow(taskId).state, 'routed', 'the orphaned member running row is re-dispatched to routed');
    const verdicts = await fallbackLogLines('running-verdict', taskId);
    assert.equal(verdicts.length, 1);
    assert.equal(verdicts[0].branch, 'redispatched');
    assert.equal(readRouteQueuePwaLines().filter((l) => l.task_id === taskId).length, 1);
  });

  it('WP2-3: a member running row\'s dead-dispatch lane gate reads HER store — a covering queued record yields lane-owned/skip', async () => {
    const now = Date.now();
    const taskId = 'vi-00000000b2c3';
    const tenantId = 't-1650000001450';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: taskId,
        tenant_id: tenantId,
        source: 'text',
        transcript: null,
        request_text: 'summarize the meeting notes',
        state: 'running',
        routed_to: '0_0',
        created_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_RUNNING_DEAD_DISPATCH_STALE_MS + 60_000, now),
      },
    ]);
    setTenantRole(tenantId, 'member');
    setDispatchId(taskId, 'dispatch-b2c3000000');
    writeLaneStore(`0_0.${tenantId}`, {
      't-1': {
        id: 't-1',
        status: 'queued',
        createdAt: iso(10 * MINUTE, now),
        updatedAt: iso(60_000, now),
        voiceTaskIds: [taskId],
      },
    });

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, wp2Deps());

    assert.equal(result.touched, 0, 'her covering record is lane-owned — the dead-dispatch arm must not act');
    const skips = await fallbackLogLines('running-skipped-lane-owned', taskId);
    assert.equal(skips.length, 1, 'the dead-dispatch lane gate must classify the covering record lane-owned');
    assert.equal(readTaskRow(taskId).state, 'running', 'the task stays running, untouched');
    assert.deepEqual(readRouteQueuePwaLines().filter((l) => l.task_id === taskId), []);
    assert.deepEqual(readRouteQueueLines().filter((l) => l.task_id === taskId), []);
  });

  it('WP2-4 control: an OPERATOR task is NOT covered by a record sitting in a suffixed store — the replay proceeds exactly as before (byte-identity)', async () => {
    const now = Date.now();
    const taskId = 'vi-00000000b2d4';
    const tenantId = 't-1650000001451';
    writeConfigYaml();
    writeTopicsJson();
    await buildFixtureLedger([
      {
        task_id: taskId,
        tenant_id: tenantId,
        source: 'text',
        transcript: null,
        request_text: 'reminder about the electricity bill',
        state: 'routed',
        routed_to: '0_0',
        created_at: iso(DEFAULT_ROUTED_STALE_MS + 60 * 60_000, now),
        updated_at: iso(DEFAULT_ROUTED_STALE_MS + 5 * 60_000, now),
      },
    ]);
    setTenantRole(tenantId, 'operator');
    // Only a SUFFIXED store exists (a member's), carrying a covering record —
    // an operator task must never read it.
    writeLaneStore('0_0.t-1650000001449', {
      't-1': {
        id: 't-1',
        status: 'queued',
        createdAt: iso(10 * MINUTE, now),
        updatedAt: iso(60_000, now),
        voiceTaskIds: [taskId],
      },
    });

    const result = await runVoiceInboxFallback({ now, everyMs: 300_000 }, wp2Deps());

    const skips = await fallbackLogLines('routed-skipped-lane-owned', taskId);
    assert.equal(skips.length, 0, 'the operator gate must not read a member store');
    assert.equal(result.touched, 1, 'the operator replay proceeds (no covering record in 0_0.json)');
    assert.equal(readRouteQueuePwaLines().filter((l) => l.task_id === taskId).length, 1);
  });
});

// --- lane librarian wave (libn WP-L1, 2026-11-18): successor arm order -------
// libn SPEC §2.1: the arm order all three twins pin is (0) merged-into →
// (a) area_id → (b) lineage.parent → (c) name. Arm 0 fires on the dead row's
// OWN merged_into (a string matching ^0_\d+$ naming an EXISTING chat-0 row
// that is NOT hidden and is not the dead key itself); malformed, self- or
// dead-targeting values fall through to the mechanical arms, never raise.
// Red-first recipe (Fix B): successorForDeadTopicDetailed is read through a
// namespace cast, so the pre-fix red run fails on behavior (export missing),
// not on a build error.
describe('voice-inbox-fallback — dead-successor arm order (lane librarian libn SPEC §2.1)', () => {
  type LibnDetailedFn = (topic: string, entries: TopicRegistryEntry[]) =>
    { key: string; how: 'merged-into' | 'link' | 'name' } | undefined;
  const libnDetailed = (fallbackJob as unknown as { successorForDeadTopicDetailed?: LibnDetailedFn }).successorForDeadTopicDetailed;

  // The param carries `& { mergedInto?: string }` so the pre-fix red build
  // compiles (Fix B): the literal-argument excess-property check would
  // otherwise TS2353 on the not-yet-parsed field.
  function libnEntry(partial: Partial<TopicRegistryEntry> & { chatId: string; threadId: number; name: string; mergedInto?: string }): TopicRegistryEntry {
    return { key: `${partial.chatId}_${partial.threadId}`, legacyString: false, ...partial } as TopicRegistryEntry;
  }

  it('successorForDeadTopicDetailed resolves the merged-into arm first', () => {
    assert.equal(typeof libnDetailed, 'function', 'the successorForDeadTopicDetailed export exists');
    const dead = libnEntry({ chatId: '-100', threadId: 29, name: 'Travel', hidden: true, mergedInto: '0_71' });
    const entries = [
      dead,
      libnEntry({ chatId: '0', threadId: 5, name: 'Travel', areaId: '-100_29' }),   // mechanical arm present too
      libnEntry({ chatId: '0', threadId: 71, name: 'Travel & Local' }),
    ];
    assert.deepEqual(libnDetailed?.('-100_29', entries), { key: '0_71', how: 'merged-into' });
    assert.equal(fallbackJob.successorForDeadTopic('-100_29', entries), '0_71', 'the simple export agrees');
  });

  it('a merged_into naming a hidden or non-chat-0 target falls through to the mechanical arms', () => {
    const hiddenTarget = [
      libnEntry({ chatId: '-100', threadId: 29, name: 'Travel', hidden: true, mergedInto: '0_9' }),
      libnEntry({ chatId: '0', threadId: 9, name: 'Hidden', hidden: true }),        // arm-0 target is hidden
      libnEntry({ chatId: '0', threadId: 7, name: 'Travel & Local', areaId: '-100_29' }),
    ];
    assert.deepEqual(libnDetailed?.('-100_29', hiddenTarget), { key: '0_7', how: 'link' });
    const nonChat0Target = [
      libnEntry({ chatId: '-100', threadId: 29, name: 'Travel', hidden: true, mergedInto: '-100_5' }),
      libnEntry({ chatId: '-100', threadId: 5, name: 'Old Travel', hidden: true }),
      libnEntry({ chatId: '0', threadId: 3, name: 'Travel' }),
    ];
    assert.deepEqual(libnDetailed?.('-100_29', nonChat0Target), { key: '0_3', how: 'name' });
  });

  it('a malformed, nonexistent or blank merged_into falls through, never raises', () => {
    const malformed = [
      libnEntry({ chatId: '-100', threadId: 29, name: 'Travel', hidden: true, mergedInto: 'garbage' }),
      libnEntry({ chatId: '0', threadId: 7, name: 'Travel & Local', areaId: '-100_29' }),
    ];
    assert.deepEqual(libnDetailed?.('-100_29', malformed), { key: '0_7', how: 'link' });
    const nonexistent = [
      libnEntry({ chatId: '-100', threadId: 29, name: 'Travel', hidden: true, mergedInto: '0_999' }),
      libnEntry({ chatId: '0', threadId: 7, name: 'Travel & Local', areaId: '-100_29' }),
    ];
    assert.deepEqual(libnDetailed?.('-100_29', nonexistent), { key: '0_7', how: 'link' });
    const blank = [
      libnEntry({ chatId: '-100', threadId: 29, name: 'Travel', hidden: true }),
    ];
    assert.equal(libnDetailed?.('-100_29', blank), undefined);
  });

  it('regression pins: the mechanical arms (a)/(b)/(c) are unchanged via the simple export', () => {
    const areaIdEntries = [
      libnEntry({ chatId: '-100', threadId: 29, name: 'Old Name', hidden: true }),
      libnEntry({ chatId: '0', threadId: 7, name: 'New', areaId: '-100_29' }),
    ];
    assert.equal(fallbackJob.successorForDeadTopic('-100_29', areaIdEntries), '0_7');
    const lineageEntries = [
      libnEntry({ chatId: '-100', threadId: 29, name: 'Old Name', hidden: true }),
      libnEntry({ chatId: '0', threadId: 1, name: 'Split A', lineage: { parent: '-100_29', splitAt: '2026-01-01T00:00:00Z' } }),
      libnEntry({ chatId: '0', threadId: 2, name: 'Split B', lineage: { parent: '-100_29', splitAt: '2026-02-01T00:00:00Z' } }),
    ];
    assert.equal(fallbackJob.successorForDeadTopic('-100_29', lineageEntries), '0_2', 'newest splitAt wins');
    const nameEntries = [
      libnEntry({ chatId: '-100', threadId: 29, name: 'Travel', hidden: true }),
      libnEntry({ chatId: '0', threadId: 3, name: 'travel' }),                      // case-insensitive match
    ];
    assert.equal(fallbackJob.successorForDeadTopic('-100_29', nameEntries), '0_3');
  });
});
