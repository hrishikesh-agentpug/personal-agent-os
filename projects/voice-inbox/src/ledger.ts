/**
 * Voice-inbox tenant-scoped task ledger (AI-201).
 *
 * better-sqlite3, WAL + busy_timeout 3000 — the decisions.sqlite precedent.
 * The SQL block below IS the schema contract: the python worker scripts open
 * this same file and their sync test pins them byte-for-byte to THIS text —
 * edit only with that in mind. Schema v2 (AI-213) added the transcribing /
 * transcribe_failed states and the task.transcribed event kind; SQLite
 * cannot ALTER a CHECK, so openLedger rebuilds the two CHECK-bearing tables
 * inside ONE transaction when a v1 file is opened (migrateLegacyChecks below
 * — gated on `user_version` and a sqlite_master marker, so it is idempotent
 * and a torn migration cannot exist), and the `user_version` write is
 * CONDITIONAL: it fires only when the current value is lower, because an
 * unconditional write would demote a future v3 database back to v2 on every
 * open. Schema v3 adds `conversation_id` and `worker_resource` — two plain
 * additive columns that touch no CHECK constraint, so a straight `ALTER
 * TABLE ADD COLUMN` (migrateAddV3Columns below) is the whole migration; the
 * heavy v1→v2 CHECK-rebuild pattern above is deliberately NOT the model for
 * an additive change like this one. A future additive column repeats v3's
 * pattern; a future CHECK-list change repeats v2's rebuild-and-conditional-
 * bump pattern instead. Schema v4 adds steer_mode and worker_dispatch_id by
 * exactly that pattern. Schema v5 (AI-222) adds a third migration pattern: a
 * NEW table (`conversation_meta`), which `CREATE TABLE IF NOT EXISTS` inside
 * openLedger's existing double `db.exec(LEDGER_SCHEMA_SQL)` call applies with
 * no migration function at all — unlike v2's CHECK rebuild and v3/v4's
 * additive columns, a new table needs neither a rebuild nor an ALTER. Schema
 * v6 (AI-227) repeats v5's new-table pattern exactly: `conversation_shares`.
*  Schema v7 (feedback long-press, 2026-09-13) repeats v4's additive-column
 *  pattern exactly: `tasks.feedback_about`. Schema v14 (thread lifecycle,
 *  2026-09-17) repeats it for `tasks.retried_by` and
 *  `conversation_meta.viewed_at`, plus one data step: stampPreV14Views.
 *  Schema v15 (answer provenance, 2026-09-18) repeats the additive pattern
 *  exactly for `tasks.worker_cli`, `tasks.worker_model` and
 *  `tasks.worker_effort` — the provenance a dispatching session stamps into
 *  the worker's env at spawn, written by the worker at each task.progress;
 *  NULL on every pre-v15 row and on any task whose runs never stamped.
 *  Schema v17 (skill deliverables, 2026-09-21) is the v1→v2/v8→v9 rebuild
 *  pattern again: the `tasks.source` CHECK gains 'skill' and the table gains
 *  `skill` in the same rebuild (migrateV17TasksSource, marker-gated on
 *  'skill' in sqlite_master.sql).
 *  Schema v23 (audit-fix wave, 2026-11-10) repeats v5's new-table pattern:
 *  `task_client_requests` plus its unique index, both created by the schema
 *  text itself. The index follows its NEW table in that text, so it never
 *  names a column an older file lacks. It backs POST /tasks create
 *  idempotency: one row per send that carried a client_request_id.
 *  Schema v26 (follow-ups v2, 2026-11-15) repeats v5's new-table pattern:
 *  `followups` (one row per message sent into a busy conversation — its
 *  decided kind and compare-and-set state) and `followup_actions` (the
 *  idempotency log of operator taps). Both are created by the schema text.
 *  Schema v27 (server-side to-dos, 2026-11-25) repeats v5's new-table
 *  pattern: `todos` + `todos_tenant`, created by the schema text.
 *  Schema v28 (conversation notes + Ask side thread, 2026-11-30) repeats v5's
 *  new-table pattern: conversation_notes, conversation_asks and
 *  conversation_notes_state, created by the schema text.
 *  Schema v29 (pinned conversations, 2026-11-30) repeats v3's additive-column
 *  pattern: conversation_meta.pinned_at (migrateAddV29PinnedAt).
 *  Schema v32 (conversation forks + title rename, 2026-12-07; built on Windows as v30) repeats v3's additive-column pattern: conversation_meta.forked_from and conversation_meta.recap_refresh_at (migrateAddV32ForkColumns).
 *
 * Two invariants this module owns:
 *  1. The task state machine — the transition table below is the ONLY gate a
 *     state change passes; illegal transitions throw and leave state
 *     untouched (checked inside the same transaction as the write).
 *  2. Tenant scoping — every query that touches tenant data takes tenant_id
 *     as a parameter and filters on it. There is no un-scoped accessor for
 *     tasks/input_requests/events. (The sessions and pairing_codes tables
 *     have no tenant_id column by design — their lookup keys are hashes; the
 *     identity layer that reads them is a later work package.)
 */

import type Database from 'better-sqlite3';
import { openSqliteDb } from './sqlite-driver.js';
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  EVENT_SUMMARY_MAX,
  INPUT_KINDS,
  isSteerMarker,
  isTaskEventKind,
  isWaitingMarker,
  isWaitingTaskState,
  newestSteerMarker,
  sqlStateList,
  STEER_MARKER_PREFILTER_SQL,
  validateInputRequest,
  type InputKind,
  type TaskEventKind,
} from './contracts.js';
import {
  deriveThreadStatus,
  isUnresolvedFailure,
  LIVE_MEMBER_STATES,
  NEEDS_YOU_STALE_MS,
  RECENT_WINDOW_MS,
  VIEWED_WINDOW_MS,
  type ThreadBand,
  type ThreadStatusToken,
} from './thread-status.js';
import { readScheduledArms } from './scheduled-arms.js';
import { FOLLOWUP_TERMINAL_STATES } from './followups.js';

export const LEDGER_SCHEMA_VERSION = 32;

// --- Device metadata validation patterns (schema v19, 2026-09-30) ------------
// Live in ONE place: routes.ts imports them for its validate-and-degrade path
// and createTask re-validates with the same patterns (defense in depth for
// non-route callers). The charsets double as the injection-smuggling floor —
// only plain label characters ever reach the worker prompt.
export const DEVICE_OS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 .\-_/()]{0,31}$/;
export const DEVICE_TIMEZONE_PATTERN = /^[A-Za-z0-9_+\-/]{1,64}$/;
export const DEVICE_LOCALE_PATTERN = /^[A-Za-z0-9\-]{1,35}$/;

/** v23 create idempotency (audit-fix wave): the client_request_id a client
 *  sends with POST /tasks. routes.ts validates-and-degrades with it (an
 *  invalid value is ignored, never a 400); createTask re-validates. */
export const CLIENT_REQUEST_ID_PATTERN = /^[A-Za-z0-9-]{16,64}$/;

// --- Schema v3 — the contract; byte-synced by the python worker tests --------
// Do not reformat, re-indent, or "clean up" the SQL below: its exact text is
// an assertion target.

export const LEDGER_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS tenants (
  tenant_id        TEXT PRIMARY KEY,           -- 't-<telegram_user_id>'
  telegram_user_id INTEGER NOT NULL UNIQUE,
  telegram_chat_id INTEGER NOT NULL,
  display_name     TEXT,
  created_at       TEXT NOT NULL,              -- ISO-8601 Z
  google_sub       TEXT,                       -- v25 (SSO login, 2026-11-14): the bound Google account's subject id ('sub' claim); NULL = paired-only tenant
  google_email     TEXT,                       -- v25 (SSO login, 2026-11-14): the bound account's verified email (the allowlist match); NULL = paired-only tenant
  role             TEXT NOT NULL DEFAULT 'operator'  -- v25 (SSO login, 2026-11-14): 'operator' | 'member' — member-role tenants get 403 on the operator surfaces
);
CREATE UNIQUE INDEX IF NOT EXISTS tenants_google_sub ON tenants(google_sub) WHERE google_sub IS NOT NULL;
CREATE TABLE IF NOT EXISTS tasks (
  task_id        TEXT PRIMARY KEY,             -- 'vi-<12 hex>'
  tenant_id      TEXT NOT NULL REFERENCES tenants(tenant_id),
  source         TEXT NOT NULL CHECK (source IN ('voice','text','skill')),
  transcript     TEXT,                         -- voice only; text tasks NULL
  request_text   TEXT NOT NULL,                -- what the operator asked (text or transcript)
  state          TEXT NOT NULL CHECK (state IN
                   ('received','transcribing','routed','running','awaiting_input','transcribe_failed','done','failed','cancelled')),
  routed_to      TEXT,                         -- '<chatId>_<threadId>' topic key
  routing_reason TEXT,
  result_summary TEXT,                         -- filled by task_complete.py
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  conversation_id TEXT NOT NULL DEFAULT '', -- v3: the conversation's root task_id; createTask always sets it
  worker_resource TEXT,                     -- v3: PA_WORKER_RESOURCE of the worker executing this task
  worker_dispatch_id TEXT,                  -- v4: PA_WORKER_DISPATCH_ID — identifies the DISPATCH, not the lane
  steer_mode      TEXT,                     -- v4: 'queue' | 'interrupt' when this task was recorded as a steer
  feedback_about  TEXT,                     -- v7: 'vi-<12 hex>' conversation or task this feedback is about; set only via POST /tasks, NULL otherwise
  result_short    TEXT,                     -- v8: worker-written standalone short summary (the card's IN SHORT lead); NEVER capped or trimmed
  suggested_items TEXT,                     -- v10: AI-234 worker-written quick-reply chip labels (JSON array); plain product language only
  tg_message_id   INTEGER,                  -- v11: AI-218 Telegram message_id of the FYI reply the bot posted to the topic; the deep-link anchor (NULL until the bot captures it post-send)
  result_structured TEXT,                    -- v12: worker-written structured answer data (JSON); NULL when absent, falls back to markdown
  surface        TEXT,                       -- v13: 'phone' | 'desktop' — the viewport class the question was asked FROM, captured once at creation; NULL on every pre-v13 row and on any client that omits it. A layout preference only, never a content gate
  retried_by     TEXT,                       -- v14: the retry task created from this failed task (Retry in the app); NULL while unresolved. Set only by createTask in the same transaction that creates the retry
  worker_cli      TEXT,                      -- v15: the worker CLI that ran this task (e.g. 'zclaude'); NULL on pre-v15 rows and runs that never stamped progress
  worker_model    TEXT,                      -- v15: the resolved model string for that run; NULL until the worker stamps identity
  worker_effort   TEXT,                      -- v15: the resolved effort tier for that run; NULL when unset or uninstrumented
  router_decision TEXT,                      -- v16: PA_ROUTING_DECISION ('router' | 'rung2' | 'floor' | 'rule' | 'command' | 'origin'; rows written before phase A may hold 'ladder') — who picked the serving turn's worker; NULL when uninstrumented
  router_placement TEXT,                     -- v16: PA_ROUTING_PLACEMENT ('continued-here' | 'diverted' | 'new-conversation' | 'split'); NULL = no placement fact for the serving turn
  router_target   TEXT,                      -- v16: PA_ROUTING_TARGET — the ORIGIN conversation id ('vi-<12 hex>') on a placed turn's destination leg; ids only, never turn text
  router_steer    TEXT,                      -- v16: PA_ROUTING_STEER ('steer' | 'wait'); NULL when the turn did not interact with a running task
  router_steer_by TEXT,                      -- v16: PA_ROUTING_STEER_BY ('router' | 'operator') — who made the steer/wait call; stamped only alongside router_steer
  router_effort_proj TEXT,                   -- v16: PA_ROUTING_EFFORT_PROJ ('applied' | 'nearest' | 'recategorize'); NULL when no effort projection applied
  router_failovers INTEGER,                   -- v16: PA_ROUTING_FAILOVERS — dispatches that failed before the serving hop; NULL when absent (uninstrumented, or first attempt served)
  skill          TEXT,                        -- v17: the skill that produced a source='skill' deliverable row; NULL on every non-skill row
  device_os      TEXT,                        -- v19: coarse OS label the CREATING client reported ('iOS' | 'Android' | 'Windows' | 'macOS' | 'ChromeOS' | 'Linux' | other short label, 1..32 chars); NULL on pre-v19 rows and when absent or degraded. Worker-facing context only, never a content gate
  device_install TEXT,                        -- v19: 'app' | 'browser' — installed standalone app vs browser tab at creation time; NULL otherwise
  device_timezone TEXT,                       -- v19: IANA timezone (Intl resolvedOptions().timeZone, e.g. 'Europe/Paris'); NULL otherwise
  device_locale  TEXT,                        -- v19: BCP-47 locale (navigator.language, e.g. 'en-IN'); NULL otherwise
  router_confidence TEXT,                    -- v20: PA_ROUTING_CONFIDENCE ('high' | 'low') — the routing brain's placement-confidence label for the serving turn; NULL when no placement question was asked or uninstrumented
  router_decline  TEXT,                      -- v21: the decline cause when the routing brain produced NO judgment and the floor placed the task ('timeout' | 'schema-reject' | 'below-confidence' | 'unavailable') — a PLACEMENT-time fact written by route_task.py --router-decline; NULL when a judgment was made
  router_resume   TEXT,                      -- v22: how the resume/fresh decision was made ('router-resume' | 'router-fresh' | 'floor-resume' | 'floor-fresh' | 'premise-failed'); NULL when uninstrumented
  router_operator_select TEXT,               -- v24 (operator model select, 2026-11-13): PA_ROUTING_OPERATOR_SELECT ('operator' | 'overridden') — whether the serving turn honored the conversation's operator pick; NULL when uninstrumented
  manual_select   TEXT,   -- v24 (operator model select, 2026-11-13): the conversation's pick, snapshotted RAW (JSON-TEXT) from conversation_meta at createTask; NULL = Auto, no meta row, or a pre-v24 row
  last_heartbeat_at TEXT,                    -- v30: ISO Z time of the last proof of life from this task's run; written by task_telemetry.py; NULL = none
  router_model_source TEXT                    -- v31 (prompt-model-steering, 2026-12-06): PA_ROUTING_MODEL_SOURCE ('prefs-row' | 'worker-default') — WHY a bare pick's model serves; NULL on named picks (the model is its own source) and uninstrumented rows. DECLARED LAST deliberately: ALTER TABLE always appends, so the migrated v30 tail matches this fresh tail exactly
);
CREATE INDEX IF NOT EXISTS tasks_tenant_created ON tasks(tenant_id, created_at DESC);
CREATE TABLE IF NOT EXISTS input_requests (
  request_id     TEXT PRIMARY KEY,             -- 'ir-<12 hex>'
  task_id        TEXT NOT NULL REFERENCES tasks(task_id),
  tenant_id      TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN
                   ('secret','text','choice','oauth','file','confirm','form')),
  prompt         TEXT NOT NULL,                -- model-written copy, 1..500 chars
  params_json    TEXT NOT NULL DEFAULT '{}',   -- per-kind params (§4); NEVER an answer value
  status         TEXT NOT NULL CHECK (status IN
                   ('pending','answered','expired','cancelled')),
  answer_pointer TEXT,                         -- path under ~/.pa/voice-inbox/ ; never the value
  created_at     TEXT NOT NULL,
  answered_at    TEXT
);
CREATE INDEX IF NOT EXISTS inputs_task_status ON input_requests(task_id, status);
CREATE TABLE IF NOT EXISTS events (
  event_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    TEXT NOT NULL,
  task_id      TEXT NOT NULL,
  ref_id       TEXT NOT NULL,                  -- 's-<12 hex>', minted by the writer
  kind         TEXT NOT NULL CHECK (kind IN
                 ('task.received','task.routed','task.progress','task.input_needed',
                  'task.input_received','task.result_ready','task.completed',
                  'task.failed','task.cancelled','task.rerouted','task.transcribed')),
  summary      TEXT,                           -- model-phrased plain language, ≤200 chars
  payload_json TEXT NOT NULL DEFAULT '{}',     -- structured facts, redacted, never secrets
  ts           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_task_ts ON events(task_id, event_id);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash   TEXT PRIMARY KEY,               -- sha256 hex of the bearer token
  tenant_id    TEXT NOT NULL REFERENCES tenants(tenant_id),
  created_at   TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  last_seen_at TEXT
);
CREATE TABLE IF NOT EXISTS pairing_codes (
  code_hash        TEXT PRIMARY KEY,           -- sha256 hex of the 8-char code
  telegram_user_id INTEGER NOT NULL,
  telegram_chat_id INTEGER NOT NULL,
  first_name       TEXT,
  created_at       TEXT NOT NULL,
  expires_at       TEXT NOT NULL,              -- +10 min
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
  recap_updated_at TEXT,                       -- sticky summary lines: ISO Z time the stored recap last actually changed (setConversationMeta's gates); NULL = never rewritten
  manual_select   TEXT,                        -- v24 (operator model select, 2026-11-13): the operator's model pick for the conversation — raw JSON-TEXT as validated by the PUT endpoint; NULL = Auto
  pinned_at       TEXT,                        -- v29 (pinned conversations, 2026-11-30): ISO Z time the operator pinned the conversation; NULL = not pinned. Written only by POST /conversations/:id/pin
  forked_from     TEXT,                        -- v32 (conversation forks, 2026-12-07): 'vi-<12 hex>' id of the conversation this one was forked from; NULL = not a fork. Written once, at fork creation
  recap_refresh_at TEXT                        -- v32 (title rename, 2026-12-07): ISO Z time the recap became due for a refresh to match the current title; NULL = none. Set by a rename or a fork; cleared by the summary-refresh job
);
CREATE INDEX IF NOT EXISTS conversation_meta_tenant ON conversation_meta(tenant_id);
CREATE TABLE IF NOT EXISTS conversation_shares (
  token           TEXT PRIMARY KEY,           -- base64url(randomBytes(32)); stored raw by deliberate design (read-only passive grant, not account auth)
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
  state           TEXT NOT NULL,           -- new | deciding | decided | queued | redirect_waiting | redirecting | redirected | picked_up | answering | answered | answered_input | covered | released | removed | failed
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

// --- LIKE search helpers (archive `q` filter, 2026-09-15) ----------------------

/** Escapes LIKE wildcard characters for use with ESCAPE '!'.
 *  `%` → `!%`, `_` → `!_`, `!` → `!!`. */
function escapeLike(s: string): string {
  return s.replace(/[%_!]/g, '!$&');
}

/** Wraps an escaped term as a LIKE contains-pattern: `%term%`. */
function likeTerm(term: string): string {
  return '%' + escapeLike(term) + '%';
}

/** The ONE search tokenizer (archive search and notes search, 2026-12-02):
 *  whitespace-split terms, each an escaped `%term%` contains-pattern for
 *  `LIKE ? ESCAPE '!'`. Callers AND the terms; [] means no search. */
export function likeSearchTerms(q: string | null | undefined): string[] {
  return String(q ?? '').split(/\s+/).filter((t) => t.length > 0).map(likeTerm);
}

// --- Ids and timestamps ------------------------------------------------------

/** `vi-<12 hex>` — minted by the TS writer (API task creation). */
export function mintTaskId(): string {
  return `vi-${randomBytes(6).toString('hex')}`;
}

/** `ir-<12 hex>` — input request id. */
export function mintRequestId(): string {
  return `ir-${randomBytes(6).toString('hex')}`;
}

/** `s-<12 hex>` — the ref-ID every event carries (minted by its writer). */
export function makeRefId(): string {
  return `s-${randomBytes(6).toString('hex')}`;
}

/** Tenant id derived from the Telegram user id: `t-<telegram_user_id>`. */
export function tenantIdForTelegramUser(telegramUserId: number | string): string {
  return `t-${telegramUserId}`;
}

function nowIso(): string {
  return new Date().toISOString();
}

// --- Errors ------------------------------------------------------------------

export type LedgerErrorCode =
  | 'tenant-not-found'
  | 'task-not-found'
  | 'request-not-found'
  | 'request-already-answered'
  | 'illegal-transition'
  | 'invalid-input';

export class LedgerError extends Error {
  readonly code: LedgerErrorCode;

  constructor(code: LedgerErrorCode, message: string) {
    super(message);
    this.name = 'LedgerError';
    this.code = code;
  }
}

// --- Task state machine (§3) --------------------------------------------------

export const TASK_STATES = [
  'received',
  'transcribing',
  'routed',
  'running',
  'awaiting_input',
  'transcribe_failed',
  'done',
  'failed',
  'cancelled',
] as const;

export type TaskState = (typeof TASK_STATES)[number];

/**
 * Legal task-state transitions. The spec pins the sources it pins ("from
 * routed", "from running"); the unpinned rows are encoded as: `→routed`
 * (reroute) from every non-terminal state — the reroute-while-in-flight case
 * the spec's risk register describes; `→failed`/`→cancelled` from every other
 * non-terminal state and `→done` from routed and running — a worker may finish
 * or fail from an active stage and the operator may cancel any live task.
 *
 * v14 (thread lifecycle, 2026-09-17): `awaiting_input → done` is gone — closing
 * an asking task dropped the operator's question. A worker withdraws the ask
 * (task_input.py cancel → running) or waits for the answer, then completes.
 * done and cancelled are terminal. failed and transcribe_failed have exactly
 * one outgoing edge, `→cancelled`: the operator's dismissal through the API
 * (no worker script writes `cancelled`), so nothing ever resumes a failure — a
 * Retry creates a NEW task (createTask `retryOf`) and the failure stays history.
 *
 * The transcribing stage is the deliberate exception set: it has exactly two
 * outcomes plus operator cancel — transcript written (`→received`) or
 * transcription failed (`→transcribe_failed`, the failure state of THIS
 * stage). `→routed` is excluded (route_task.py refuses it anyway; a reroute
 * mid-transcription would desync audio + queue), `→done`/`→failed` are
 * excluded (a task cannot finish or fail generically before its request text
 * exists). A `transcribe_failed` recording never resumes either: its Retry is a
 * new `transcribing` task carrying the same audio.
 *
 * Conditional edges (done → cancelled, received → done, failed → done) are
 * NOT in this table: they open only on a proven condition and are declared in
 * TASK_CONDITIONAL_TRANSITIONS below. The python mirrors carry each as an
 * opt-in flag on their shared transition_task helper; the six gates move as one.
 */
export const TASK_TRANSITIONS: Readonly<Record<TaskState, readonly TaskState[]>> = {
  // 'running' is the transcribed-while-worker-already-progressing shortcut:
  // a task.progress event can move a `received` task straight to `running`.
  received: ['routed', 'running', 'failed', 'cancelled'],
  transcribing: ['received', 'transcribe_failed', 'cancelled'],
  routed: ['routed', 'running', 'done', 'failed', 'cancelled'],
  running: ['routed', 'awaiting_input', 'done', 'failed', 'cancelled'],
  awaiting_input: ['routed', 'running', 'failed', 'cancelled'],
  transcribe_failed: ['cancelled'],
  done: [],
  failed: ['cancelled'],
  cancelled: [],
};

/**
 * Conditional edges: moves the code accepts ONLY when the caller proves a
 * named condition, so they are not in TASK_TRANSITIONS. The TS gate proves
 * `live_run` (routes.ts' stop control passes `allowDoneWithLiveRun` after a
 * live async-work registry row names the task) and the `dispatch_suspended`
 * pair (routes.ts' member-dispatch suspension gate passes
 * `allowDispatchSuspended` when `PA_MEMBER_DISPATCH_SUSPENDED=1` pauses a
 * member tenant's task at ingress); `glance`, `turn_member` and
 * `parked_followup` are proven only by the python mirrors (task_complete.py
 * --glance; the turn closure; `--covers` closing a message the running reply
 * answered while it waited).
 * `pythonFlag` is the mirrors' transition_task keyword argument.
 * tests/test_worker_scripts.py pins the two sides 1:1 and
 * parses this literal: keep ONE entry per line in exactly this shape.
 */
export const TASK_EDGE_CONDITIONS = [
  'live_run',
  'glance',
  'turn_member',
  'parked_followup',
  'dispatch_suspended',
  'dispatch_suspended_transcribing',
] as const;
export type TaskEdgeCondition = (typeof TASK_EDGE_CONDITIONS)[number];

export interface ConditionalTaskTransition {
  readonly from: TaskState;
  readonly to: TaskState;
  readonly pythonFlag: string;
  readonly proof: string;
}

export const TASK_CONDITIONAL_TRANSITIONS: Readonly<Record<TaskEdgeCondition, ConditionalTaskTransition>> = {
  live_run: { from: 'done', to: 'cancelled', pythonFlag: 'allow_done_with_live_run', proof: 'a live background run names the task' },
  glance: { from: 'received', to: 'done', pythonFlag: 'allow_received_with_glance', proof: 'the Glance pre-check answered it without routing' },
  turn_member: { from: 'failed', to: 'done', pythonFlag: 'allow_failed_turn_member', proof: 'the turn closure proved the merged reply answered it' },
  parked_followup: { from: 'received', to: 'done', pythonFlag: 'allow_parked_followup', proof: 'the reply that was running when the message arrived closed it alongside itself' },
  dispatch_suspended: { from: 'received', to: 'done', pythonFlag: 'allow_dispatch_suspended', proof: 'the member dispatch suspension gate closed the task with a notice before routing' },
  dispatch_suspended_transcribing: { from: 'transcribing', to: 'done', pythonFlag: 'allow_dispatch_suspended', proof: 'the member dispatch suspension gate closed a voice task awaiting transcription with the same notice' },
};

/**
 * Moves a writer makes WITHOUT a paired event today. The TS gate always
 * writes one (transitionTask requires eventKind); the python mirrors accept
 * event_kind None for exactly these moves, from exactly these writers.
 * Requiring an event here would refuse a worker's ask withdrawal, which is a
 * separate, behaviour-changing decision. tests/test_worker_scripts.py parses
 * this literal: keep ONE entry per line in exactly this shape.
 */
export const EVENTLESS_TASK_TRANSITIONS: readonly { readonly from: TaskState; readonly to: TaskState; readonly writer: string }[] = [
  { from: 'awaiting_input', to: 'running', writer: 'task_input.py cancel' },
];

/**
 * Terminal states: a task here never resumes work; its only exit, if any, is
 * the operator's dismissal (to cancelled). DERIVED from TASK_TRANSITIONS, so
 * never hand-copy it. Copies that cannot import it (python, pa, public/app.js,
 * thread-status.ts) are pinned by tests that re-derive it from this table.
 */
export const TERMINAL_TASK_STATES: ReadonlySet<string> = new Set<string>(
  TASK_STATES.filter((state) => TASK_TRANSITIONS[state].every((to) => to === 'cancelled'))
);

/** Live states: every state that is not terminal, in TASK_STATES order. */
export const LIVE_TASK_STATE_LIST: readonly TaskState[] = TASK_STATES.filter(
  (state) => !TERMINAL_TASK_STATES.has(state)
);
export const LIVE_TASK_STATES: ReadonlySet<string> = new Set<string>(LIVE_TASK_STATE_LIST);
/** The SQL IN body for the live states (single-quoted, comma-separated, TASK_STATES order). */
export const LIVE_STATE_SQL_LIST = sqlStateList(LIVE_TASK_STATE_LIST);

/**
 * The operator-facing word for each task state: the ONE task-state label map
 * (canonical casing "Needs You", operator decision 2026-11-10). The three
 * pre-run states carry the app's waiting sub-state words, never "Sent"
 * (orchestrator decision 2026-11-10). public/app.js shows exactly these words
 * (STATE_TEXT, with WAITING_SUBSTATE_TEXT for the pre-run three), pinned by
 * src/tests/sync-twins.test.ts; the shared page and the notification titles
 * are pinned to it too. thread-status.ts THREAD_STATUS_WORDS shares seven
 * words with it (needs_you, recorded, transcribing, routed, running, done,
 * cancelled), pinned by src/tests/task-state-spec.test.ts.
 */
export const TASK_STATE_LABELS: Readonly<Record<TaskState, string>> = {
  received: 'Recorded',
  transcribing: 'Transcribing',
  routed: 'Routed',
  running: 'Running',
  awaiting_input: 'Needs You',
  transcribe_failed: 'Couldn’t hear that',
  done: 'Done',
  failed: 'Didn’t work',
  cancelled: 'Cancelled',
};

/** What a client shows for a state outside TASK_STATES (and logs once): never a word that claims progress. */
export const UNKNOWN_TASK_STATE_LABEL = 'Unknown';

/**
 * Which event kind may accompany a transition to each target state (§3's
 * state-machine table: every writer writes the state and its paired event in
 * one place). `→routed` accepts both the first routing and a reroute.
 */
export const TRANSITION_EVENT_KINDS: Readonly<Record<TaskState, readonly TaskEventKind[]>> = {
  // INSERT still writes task.received directly at creation; the →received
  // transition (transcription write-back) carries task.transcribed.
  received: ['task.transcribed'],
  transcribing: ['task.transcribed'],
  routed: ['task.routed', 'task.rerouted'],
  running: ['task.progress', 'task.input_received'],
  awaiting_input: ['task.input_needed'],
  transcribe_failed: ['task.failed'],
  done: ['task.completed'],
  failed: ['task.failed'],
  cancelled: ['task.cancelled'],
};

function assertTransition(
  from: TaskState,
  to: TaskState,
  proven: readonly TaskEdgeCondition[] = []
): void {
  const allowed = TASK_TRANSITIONS[from] ?? [];
  if (allowed.includes(to)) return;
  // A conditional edge opens only when the CALLER proved its condition (it
  // owns the evidence); the gate itself only refuses the blanket case.
  for (const condition of proven) {
    const edge = TASK_CONDITIONAL_TRANSITIONS[condition];
    if (edge.from === from && edge.to === to) return;
  }
  throw new LedgerError('illegal-transition', `illegal task state transition: ${from} -> ${to}`);
}

// --- Open / migrate ------------------------------------------------------------

// --- v1 → v2 migration (AI-213) ------------------------------------------------
// SQLite cannot ALTER a CHECK: each CHECK-bearing table is rebuilt (create →
// copy → drop → rename) inside ONE transaction, so a torn migration cannot
// exist. Each rebuild is gated on its own marker being absent from the
// table's sqlite_master.sql, so the pair is a no-op once either new
// vocabulary has landed and on any database already at user_version >=
// LEDGER_SCHEMA_VERSION (the guard in migrateLegacyChecks below compares
// against the constant, not a hardcoded number — it stays correct as the
// version rises).

/** v1 → v2 rebuild of `tasks` (marker: 'transcribing'). */
const TASKS_V2_REBUILD_SQL = `-- tasks rebuild (marker: 'transcribing')
CREATE TABLE tasks_v2_rebuild (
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
INSERT INTO tasks_v2_rebuild
  (task_id, tenant_id, source, transcript, request_text, state, routed_to, routing_reason, result_summary, created_at, updated_at)
SELECT task_id, tenant_id, source, transcript, request_text, state, routed_to, routing_reason, result_summary, created_at, updated_at
  FROM tasks;
DROP TABLE tasks;
ALTER TABLE tasks_v2_rebuild RENAME TO tasks;`;

/** v1 → v2 rebuild of `events` (marker: 'task.transcribed'). */
const EVENTS_V2_REBUILD_SQL = `-- events rebuild (marker: 'task.transcribed')
CREATE TABLE events_v2_rebuild (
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
INSERT INTO events_v2_rebuild (event_id, tenant_id, task_id, ref_id, kind, summary, payload_json, ts)
SELECT event_id, tenant_id, task_id, ref_id, kind, summary, payload_json, ts FROM events;
DROP TABLE events;
ALTER TABLE events_v2_rebuild RENAME TO events;`;

function getUserVersion(db: Database.Database): number {
  return Number(db.pragma('user_version', { simple: true }));
}

/**
 * Rebuild the CHECK-bearing tables of a pre-v2 database (no-op on
 * user_version >= LEDGER_SCHEMA_VERSION, or when both markers are already
 * present — true of every v2+ database, so this is a harmless re-check on a
 * v2 database being additionally migrated to v3).
 */
function migrateLegacyChecks(db: Database.Database): void {
  if (getUserVersion(db) >= LEDGER_SCHEMA_VERSION) return;
  const tableSql = (name: string): string | undefined =>
    ((db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as
      | { sql: string | null }
      | undefined)?.sql ?? undefined);
  const tasksSql = tableSql('tasks');
  const eventsSql = tableSql('events');
  const rebuildTasks = tasksSql !== undefined && !tasksSql.includes('transcribing');
  const rebuildEvents = eventsSql !== undefined && !eventsSql.includes('task.transcribed');
  if (!rebuildTasks && !rebuildEvents) return;
  // SQLite DDL is transactional — both rebuilds land together or not at all.
  db.transaction(() => {
    if (rebuildTasks) db.exec(TASKS_V2_REBUILD_SQL);
    if (rebuildEvents) db.exec(EVENTS_V2_REBUILD_SQL);
  }).immediate();
}

/** Write `user_version` only when the current value is lower — never demote. */
function setUserVersion(db: Database.Database): void {
  if (getUserVersion(db) >= LEDGER_SCHEMA_VERSION) return;
  db.pragma(`user_version = ${LEDGER_SCHEMA_VERSION}`);
}

/**
 * v2 → v3: two additive columns. Neither changes a CHECK, so a plain ALTER
 * TABLE ADD COLUMN works and the heavy v1→v2 rebuild is deliberately NOT the
 * model here. Idempotency is its own PRAGMA table_info probe (the CHECK-body
 * marker trick migrateLegacyChecks uses cannot see an additive column).
 * SQLite refuses a NOT NULL ADD COLUMN without a non-null default, so
 * conversation_id carries DEFAULT '' in the fresh schema too — the created
 * and migrated shapes stay identical. The backfill runs unconditionally: it is
 * cheap, idempotent, and also repairs a row that somehow reached ''.
 */
function migrateAddV3Columns(db: Database.Database): void {
  const columns = new Set(
    (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name)
  );
  if (!columns.has('conversation_id')) {
    db.exec("ALTER TABLE tasks ADD COLUMN conversation_id TEXT NOT NULL DEFAULT ''");
  }
  if (!columns.has('worker_resource')) {
    db.exec('ALTER TABLE tasks ADD COLUMN worker_resource TEXT');
  }
  db.prepare("UPDATE tasks SET conversation_id = task_id WHERE conversation_id = ''").run();
}

/**
 * v3 → v4: two additive, nullable columns. Same pattern as v3 (its own
 * PRAGMA table_info probe for idempotency; the CHECK-body marker trick
 * migrateLegacyChecks uses cannot see an additive column). Nullable, so no
 * DEFAULT is needed and no backfill is owed: a task created before v4 was
 * never recorded as a steer and its dispatch identity was never captured,
 * and NULL says exactly that. ORDER MATTERS — worker_dispatch_id is added
 * first so a migrated ledger's column order matches LEDGER_SCHEMA_SQL's.
 */
function migrateAddV4Columns(db: Database.Database): void {
  const columns = new Set(
    (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name)
  );
  if (!columns.has('worker_dispatch_id')) {
    db.exec('ALTER TABLE tasks ADD COLUMN worker_dispatch_id TEXT');
  }
  if (!columns.has('steer_mode')) {
    db.exec('ALTER TABLE tasks ADD COLUMN steer_mode TEXT');
  }
}

/**
 * v6 → v7: one additive, nullable column (the v3/v4 pattern: its own PRAGMA
 * table_info probe; nullable so no DEFAULT and no backfill — a task created
 * before v7 was never feedback, and NULL says exactly that).
 */
function migrateAddV7Column(db: Database.Database): void {
  const columns = new Set(
    (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name)
  );
  if (!columns.has('feedback_about')) {
    db.exec('ALTER TABLE tasks ADD COLUMN feedback_about TEXT');
  }
}

/**
 * v7 → v8: one additive, nullable column (the v3/v4/v7 pattern: its own
 * PRAGMA table_info probe; nullable so no DEFAULT and no backfill — a task
 * completed before v8 has no stored short summary, and NULL says exactly
 * that; the PWA falls back to its uncapped deterministic lead for those
 * rows). result_short is NEVER clamped or trimmed by any writer — the
 * uncapped-short contract is the reason this column exists.
 */
function migrateAddV8Column(db: Database.Database): void {
  const columns = new Set(
    (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name)
  );
  if (!columns.has('result_short')) {
    db.exec('ALTER TABLE tasks ADD COLUMN result_short TEXT');
  }
}

/**
 * v9 → v10: one additive, nullable column (the v3/v4/v7/v8 pattern: its own
 * PRAGMA table_info probe; nullable so no DEFAULT and no backfill — a task
 * completed before v10 has no stored chips, and NULL says exactly that; the
 * PWA renders no chip row when the column is NULL or empty). suggested_items
 * stores a JSON array of plain-language chip labels the worker emitted in
 * the same task_complete.py call as the answer (AI-234).
 */
function migrateAddV10Column(db: Database.Database): void {
  const columns = new Set(
    (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name)
  );
  if (!columns.has('suggested_items')) {
    db.exec('ALTER TABLE tasks ADD COLUMN suggested_items TEXT');
  }
}

/**
 * v10 → v11: one additive, nullable column (the v3/v4/v7/v8/v10 pattern: its
 * own PRAGMA table_info probe; nullable so no DEFAULT and no backfill — a task
 * whose FYI reply has not been sent yet, or one the bot never reaches, has no
 * captured Telegram message_id, and NULL says exactly that). `tg_message_id`
 * is the Telegram message_id of the FYI reply the retired Telegram bot posted
 * to the routed topic. The column was written by that bot; it has had no
 * writer since 2026-11-17 and no reader derives a link from it. The column
 * stays (NO migration, LEDGER_SCHEMA_VERSION unchanged): old rows carry it and
 * dropping a column is a schema change nothing here needs.
 */
function migrateAddV11Column(db: Database.Database): void {
  const columns = new Set(
    (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name)
  );
  if (!columns.has('tg_message_id')) {
    db.exec('ALTER TABLE tasks ADD COLUMN tg_message_id INTEGER');
  }
}

/**
 * v11 → v12: one additive, nullable column (the v3/v4/v7/v8/v10/v11 pattern:
 * its own PRAGMA table_info probe; nullable so no DEFAULT and no backfill — a
 * task completed before v12 has no structured answer data, and NULL says
 * exactly that; the PWA falls back to markdown for those rows).
 * result_structured stores a JSON string the worker emitted via
 * task_complete.py --structured; the PWA's presentation layer reads it to
 * choose a renderer (comparison, listing, guide, form-set, summary), falling
 * back to markdown when absent or unparseable.
 */
function migrateAddV12Column(db: Database.Database): void {
  const columns = new Set(
    (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name)
  );
  if (!columns.has('result_structured')) {
    db.exec('ALTER TABLE tasks ADD COLUMN result_structured TEXT');
  }
}

/**
 * v12 → v13: one additive, nullable column (the v3/v4/v7/v8/v10/v11/v12
 * pattern: its own PRAGMA table_info probe; nullable so no DEFAULT and no
 * backfill). `surface` is the viewport class of the device the question was
 * asked FROM — 'phone' or 'desktop', decided once by the PWA at creation
 * time and never recomputed. NULL is the honest value for every task created
 * before v13 and for any client that does not send the hint, and NULL renders
 * exactly as it did pre-P6: the PWA adds no layout class and the CSS media
 * query alone decides. The column is a LAYOUT PREFERENCE and never a content
 * gate (SPEC §6.3) — the same information is on the row whatever it says.
 */
function migrateAddV13Column(db: Database.Database): void {
  const columns = new Set(
    (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name)
  );
  if (!columns.has('surface')) {
    db.exec('ALTER TABLE tasks ADD COLUMN surface TEXT');
  }
}

/**
 * v13 → v14: two additive, nullable columns on two tables (the v3/v4/v7…v13
 * pattern: their own PRAGMA table_info probes, no DEFAULT, no backfill).
 * `tasks.retried_by` is NULL until the operator retries a failure;
 * `conversation_meta.viewed_at` is NULL until the operator views an answer
 * (stampPreV14Views below is the one data step). ORDER MATTERS for the
 * column-order pins: each is the LAST column of its table.
 */
function migrateAddV14Columns(db: Database.Database): void {
  const taskColumns = new Set(
    (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name)
  );
  if (!taskColumns.has('retried_by')) {
    db.exec('ALTER TABLE tasks ADD COLUMN retried_by TEXT');
  }
  const metaColumns = new Set(
    (db.pragma('table_info(conversation_meta)') as Array<{ name: string }>).map((c) => c.name)
  );
  if (!metaColumns.has('viewed_at')) {
    db.exec('ALTER TABLE conversation_meta ADD COLUMN viewed_at TEXT');
  }
  // Sticky summary lines (title/recap churn guard): the write-path age gates'
  // stamps. Same pragma-probe pattern, no DEFAULT, no backfill; NULL = the
  // field has never actually changed under the gates. ORDER MATTERS: declared
  // after viewed_at in LEDGER_SCHEMA_SQL, so the migrated tail matches a
  // fresh ledger's.
  if (!metaColumns.has('title_updated_at')) {
    db.exec('ALTER TABLE conversation_meta ADD COLUMN title_updated_at TEXT');
  }
  if (!metaColumns.has('recap_updated_at')) {
    db.exec('ALTER TABLE conversation_meta ADD COLUMN recap_updated_at TEXT');
  }
}

/**
 * v14 → v15: three additive, nullable columns on `tasks` (the v3/v4/v7…v14
 * pattern: own PRAGMA table_info probe, no DEFAULT, no backfill). They hold
 * the answer's provenance — CLI, resolved model and effort — stamped by the
 * dispatching session's env and written by the worker at each task.progress.
 * NULL says exactly that the row predates v15 or never stamped. ORDER MATTERS:
 * added in the same order as LEDGER_SCHEMA_SQL so a migrated ledger's column
 * tail matches a fresh one.
 */
function migrateAddV15Provenance(db: Database.Database): void {
  const columns = new Set(
    (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name)
  );
  if (!columns.has('worker_cli')) {
    db.exec('ALTER TABLE tasks ADD COLUMN worker_cli TEXT');
  }
  if (!columns.has('worker_model')) {
    db.exec('ALTER TABLE tasks ADD COLUMN worker_model TEXT');
  }
  if (!columns.has('worker_effort')) {
    db.exec('ALTER TABLE tasks ADD COLUMN worker_effort TEXT');
  }
}

/**
 * v15 → v16: six additive, nullable columns on `tasks` (the v3/v4/…/v15
 * pattern: own PRAGMA table_info probe, no DEFAULT, no backfill). They hold
 * the serving turn's routing metadata — who picked the worker, any placement
 * carry, steer/wait, effort projection and the count of dispatches that
 * failed before the serving hop — stamped via the PA_ROUTING_* env keys and
 * written by task_telemetry.py at each task.progress in the SAME UPDATE as
 * the worker_* provenance. NULL says exactly that the row predates v16 or
 * never stamped. ORDER MATTERS: added in the same order as LEDGER_SCHEMA_SQL
 * so a migrated ledger's column tail matches a fresh one.
 */
function migrateAddV16RoutingMetadata(db: Database.Database): void {
  const columns = new Set(
    (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name)
  );
  if (!columns.has('router_decision')) {
    db.exec('ALTER TABLE tasks ADD COLUMN router_decision TEXT');
  }
  if (!columns.has('router_placement')) {
    db.exec('ALTER TABLE tasks ADD COLUMN router_placement TEXT');
  }
  if (!columns.has('router_target')) {
    db.exec('ALTER TABLE tasks ADD COLUMN router_target TEXT');
  }
  if (!columns.has('router_steer')) {
    db.exec('ALTER TABLE tasks ADD COLUMN router_steer TEXT');
  }
  if (!columns.has('router_steer_by')) {
    db.exec('ALTER TABLE tasks ADD COLUMN router_steer_by TEXT');
  }
  if (!columns.has('router_effort_proj')) {
    db.exec('ALTER TABLE tasks ADD COLUMN router_effort_proj TEXT');
  }
  if (!columns.has('router_failovers')) {
    db.exec('ALTER TABLE tasks ADD COLUMN router_failovers INTEGER');
  }
}

/**
 * v18 → v19: four additive, nullable TEXT columns on `tasks` (the
 * migrateAddV13Column pattern: own PRAGMA table_info probe, no DEFAULT, no
 * backfill). They hold what the CREATING client reported about the device the
 * task was asked from — OS label, installed-app-vs-browser, timezone, locale —
 * rendered into every worker-facing injection text so the worker never has to
 * ask. NULL says exactly that the row predates v19 or the field was absent or
 * degraded (validate-and-degrade: bad metadata never fails a create). ORDER
 * MATTERS: added in the same order as LEDGER_SCHEMA_SQL so a migrated
 * ledger's column tail matches a fresh one.
 */
function migrateAddV19DeviceMeta(db: Database.Database): void {
  const columns = new Set(
    (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name)
  );
  if (!columns.has('device_os')) {
    db.exec('ALTER TABLE tasks ADD COLUMN device_os TEXT');
  }
  if (!columns.has('device_install')) {
    db.exec('ALTER TABLE tasks ADD COLUMN device_install TEXT');
  }
  if (!columns.has('device_timezone')) {
    db.exec('ALTER TABLE tasks ADD COLUMN device_timezone TEXT');
  }
  if (!columns.has('device_locale')) {
    db.exec('ALTER TABLE tasks ADD COLUMN device_locale TEXT');
  }
}

/**
 * v19 → v20 (unified routing brain phase B): one additive, nullable column on
 * `tasks` — the routing brain's placement-confidence label
 * (PA_ROUTING_CONFIDENCE, 'high' | 'low'), written by task_telemetry.py in the
 * same UPDATE as the router_* set. Own PRAGMA table_info probe, no DEFAULT, no
 * backfill (the v15/v16 pattern). Runs LAST among the tasks migrations — after
 * migrateV17TasksSource, so an older file is rebuilt first and this ALTER lands
 * on the rebuilt table, and after migrateAddV19DeviceMeta, so its four device_*
 * columns already exist. ALTER TABLE always appends, and LEDGER_SCHEMA_SQL
 * declares this column last, so the migrated tail matches a fresh ledger's tail
 * exactly: (device_locale, router_confidence).
 */
function migrateAddV20RouterConfidence(db: Database.Database): void {
  const columns = new Set(
    (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name)
  );
  if (!columns.has('router_confidence')) {
    db.exec('ALTER TABLE tasks ADD COLUMN router_confidence TEXT');
  }
}

/**
 * v20 → v21 (router-decline logging, 2026-10-16): one additive, nullable column
 * on `tasks` — WHY the routing brain produced no judgment and the floor placed
 * the task ('timeout' | 'schema-reject' | 'below-confidence' | 'unavailable'),
 * written by route_task.py --router-decline in the SAME transition_task UPDATE
 * as routing_reason. A placement-time fact, NOT part of the serving-turn
 * PA_ROUTING_* env bag; NULL on every row the brain judged. Own PRAGMA
 * table_info probe, no DEFAULT, no backfill (the v15/v16/v20 pattern). Runs
 * LAST among the tasks migrations; ALTER TABLE always appends and
 * LEDGER_SCHEMA_SQL declares this column last, so the migrated tail matches a
 * fresh ledger's tail exactly: (router_confidence, router_decline).
 */
function migrateAddV21RouterDecline(db: Database.Database): void {
  const columns = new Set(
    (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name)
  );
  if (!columns.has('router_decline')) {
    db.exec('ALTER TABLE tasks ADD COLUMN router_decline TEXT');
  }
}

/**
 * v21 → v22 (routing-brain-owns-dispatch, 2026-10-19): one additive, nullable
 * column on `tasks` — how the resume/fresh decision on a continuation turn was
 * made (PA_ROUTING_RESUME, the closed five-word vocabulary 'router-resume' |
 * 'router-fresh' | 'floor-resume' | 'floor-fresh' | 'premise-failed'), written
 * by task_telemetry.py in the SAME single UPDATE as the router_* set. NULL on
 * every uninstrumented row (pre-wave rows, non-continuation turns, absent
 * env). Own PRAGMA table_info probe, no DEFAULT, no backfill (the
 * v15/v16/v20/v21 pattern). Runs LAST among the tasks migrations; ALTER TABLE
 * always appends and LEDGER_SCHEMA_SQL declares this column last, so the
 * migrated tail matches a fresh ledger's tail exactly:
 * (router_confidence, router_decline, router_resume).
 */
function migrateAddV22RouterResume(db: Database.Database): void {
  const columns = new Set(
    (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name)
  );
  if (!columns.has('router_resume')) {
    db.exec('ALTER TABLE tasks ADD COLUMN router_resume TEXT');
  }
}

/**
 * v23 → v24 (operator model select, 2026-11-13): three additive, nullable
 * columns — conversation_meta.manual_select (the operator's model pick for
 * the conversation, raw JSON-TEXT as validated by the PUT endpoint),
 * tasks.router_operator_select (PA_ROUTING_OPERATOR_SELECT — whether the
 * serving turn HONORED that pick; the provenance word task_telemetry.py
 * stamps), and tasks.manual_select (the pick snapshotted onto EVERY new turn
 * at createTask, so dispatch-time readers never re-join meta). ONE function —
 * the first two-table migration in this file — probing table_info(tasks) AND
 * table_info(conversation_meta), adding each column when absent, no DEFAULT,
 * no backfill (the v15/v16/v20/v21/v22 pattern). Runs LAST in the migration
 * list; ALTER TABLE always appends and LEDGER_SCHEMA_SQL declares the tasks
 * pair last (the router_* provenance column first, manual_select LAST), so
 * the migrated tails match a fresh ledger's tails exactly: (… router_resume,
 * router_operator_select, manual_select) on tasks; (… recap_updated_at,
 * manual_select) on conversation_meta.
 */
function migrateAddNotesLocked(db: Database.Database): void {
  const cols = new Set(
    (db.pragma('table_info(conversation_notes)') as Array<{ name: string }>).map((c) => c.name)
  );
  if (!cols.has('locked')) {
    db.exec('ALTER TABLE conversation_notes ADD COLUMN locked INTEGER NOT NULL DEFAULT 0');
  }
}

function migrateAddV24ManualSelect(db: Database.Database): void {
  const taskColumns = new Set(
    (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name)
  );
  if (!taskColumns.has('router_operator_select')) {
    db.exec('ALTER TABLE tasks ADD COLUMN router_operator_select TEXT');
  }
  if (!taskColumns.has('manual_select')) {
    db.exec('ALTER TABLE tasks ADD COLUMN manual_select TEXT');
  }
  const metaColumns = new Set(
    (db.pragma('table_info(conversation_meta)') as Array<{ name: string }>).map((c) => c.name)
  );
  if (!metaColumns.has('manual_select')) {
    db.exec('ALTER TABLE conversation_meta ADD COLUMN manual_select TEXT');
  }
}

/**
 * v28 → v29 (pinned conversations, 2026-11-30): one additive column,
 * `conversation_meta.pinned_at` — the v3/v24 ALTER-guard pattern (own
 * PRAGMA table_info probe, no DEFAULT, no backfill: every existing
 * conversation reads not pinned). Runs after migrateAddV24ManualSelect so a
 * migrated table's tail matches a fresh ledger's (manual_select, pinned_at).
 */
function migrateAddV29PinnedAt(db: Database.Database): void {
  const metaColumns = new Set(
    (db.pragma('table_info(conversation_meta)') as Array<{ name: string }>).map((c) => c.name)
  );
  if (!metaColumns.has('pinned_at')) {
    db.exec('ALTER TABLE conversation_meta ADD COLUMN pinned_at TEXT');
  }
}

/**
 * v29 → v30 (run heartbeat, 2026-12-04): one additive nullable column,
 * `tasks.last_heartbeat_at` — the same ALTER-guard pattern (own PRAGMA
 * table_info probe, no DEFAULT, no backfill).
 */
function migrateAddV30LastHeartbeat(db: Database.Database): void {
  const taskColumns = new Set(
    (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name)
  );
  if (!taskColumns.has('last_heartbeat_at')) {
    db.exec('ALTER TABLE tasks ADD COLUMN last_heartbeat_at TEXT');
  }
}

/**
 * v30 → v31 (prompt-model-steering, 2026-12-06): one additive nullable column,
 * `tasks.router_model_source` — the PA_ROUTING_MODEL_SOURCE word task_telemetry.py
 * stamps for a BARE operator pick ('prefs-row' = an explicit non-false prefs row
 * exists for the resolved id; 'worker-default' = the worker's own default filled
 * it). NULL on named picks (the pick's model is its own source) and on every
 * uninstrumented row. The v30 ALTER-guard pattern (own PRAGMA table_info probe,
 * no DEFAULT, no backfill). Runs LAST among the tasks migrations; ALTER TABLE
 * always appends and LEDGER_SCHEMA_SQL declares this column last, so the
 * migrated tail matches a fresh ledger's tail exactly:
 * (… router_operator_select, manual_select, last_heartbeat_at, router_model_source).
 */
function migrateAddV31ModelSource(db: Database.Database): void {
  const taskColumns = new Set(
    (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((c) => c.name)
  );
  if (!taskColumns.has('router_model_source')) {
    db.exec('ALTER TABLE tasks ADD COLUMN router_model_source TEXT');
  }
}

/**
 * v31 → v32 (conversation forks + title rename, 2026-12-07; built on Windows as v30, renumbered at the 2026-12-09 machine merge because the Mac had already used v30/v31): two additive,
 * nullable columns — `conversation_meta.forked_from` and
 * `conversation_meta.recap_refresh_at` — the v3/v24/v29 ALTER-guard pattern
 * (own PRAGMA table_info probe, no DEFAULT, no backfill). Runs after
 * migrateAddV29PinnedAt so a migrated table's tail matches a fresh ledger's
 * (manual_select, pinned_at, forked_from, recap_refresh_at).
 */
function migrateAddV32ForkColumns(db: Database.Database): void {
  const metaColumns = new Set(
    (db.pragma('table_info(conversation_meta)') as Array<{ name: string }>).map((c) => c.name)
  );
  if (!metaColumns.has('forked_from')) {
    db.exec('ALTER TABLE conversation_meta ADD COLUMN forked_from TEXT');
  }
  if (!metaColumns.has('recap_refresh_at')) {
    db.exec('ALTER TABLE conversation_meta ADD COLUMN recap_refresh_at TEXT');
  }
}

/**
 * v24 → v25 (SSO login, 2026-11-14): three additive columns on `tenants` —
 * nullable `google_sub` (the bound Google account's subject id, backstopped
 * by the partial UNIQUE index `tenants_google_sub`), nullable `google_email`,
 * and `role TEXT NOT NULL DEFAULT 'operator'` (existing paired tenants
 * backfill to operator). Own PRAGMA table_info probe + `CREATE UNIQUE INDEX
 * IF NOT EXISTS` (idempotent), the established ALTER-guard pattern; no
 * constraint dropped, no table rebuilt — the live ledger migrates at its
 * next open.
 *
 * RUNS BEFORE openLedger's FIRST schema exec, not after it like the other
 * additive migrations: LEDGER_SCHEMA_SQL now carries `tenants_google_sub`,
 * and a CREATE INDEX referencing google_sub would FAIL that first exec on
 * any pre-v25 file whose tenants table predates the column. The guard
 * (tenants table must already exist) keeps fresh databases on the plain
 * path — they are born v25-complete from the schema exec itself.
 */
function migrateAddV25SsoIdentity(db: Database.Database): void {
  const tables = new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
      (r) => r.name
    )
  );
  if (!tables.has('tenants')) return;
  const columns = new Set(
    (db.pragma('table_info(tenants)') as Array<{ name: string }>).map((c) => c.name)
  );
  if (!columns.has('google_sub')) {
    db.exec('ALTER TABLE tenants ADD COLUMN google_sub TEXT');
  }
  if (!columns.has('google_email')) {
    db.exec('ALTER TABLE tenants ADD COLUMN google_email TEXT');
  }
  if (!columns.has('role')) {
    db.exec("ALTER TABLE tenants ADD COLUMN role TEXT NOT NULL DEFAULT 'operator'");
  }
  db.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS tenants_google_sub ON tenants(google_sub) WHERE google_sub IS NOT NULL'
  );
}

/**
 * v13 → v14 data step, run ONCE (only while user_version < 14, before the
 * bump) — operator decision D2, 2026-09-17. Every thread holding a done task
 * whose last update is more than RECENT_WINDOW_MS (24 h) before migration gets
 * conversation_meta.viewed_at = its newest done task's answer-landed time, so
 * pre-wave history enters Older conversations instead of surfacing as Ready
 * rows; the phone uploads its own read marks for the recent rest. A thread
 * that already has a view time is left alone, and conversation_meta.updated_at
 * is written only when this step inserts the row.
 */
function stampPreV14Views(db: Database.Database, now: Date): void {
  if (getUserVersion(db) >= 14) return;
  const cutoffIso = new Date(now.getTime() - RECENT_WINDOW_MS).toISOString();
  const insertedAt = now.toISOString();
  db.transaction(() => {
    const threads = db
      .prepare(
        `SELECT tenant_id, conversation_id FROM tasks
         GROUP BY tenant_id, conversation_id
         HAVING SUM(CASE WHEN state = 'done' THEN 1 ELSE 0 END) > 0 AND MAX(updated_at) < ?`
      )
      .all(cutoffIso) as Array<{ tenant_id: string; conversation_id: string }>;
    for (const thread of threads) {
      const done = db
        .prepare(
          `SELECT task_id, updated_at FROM tasks
           WHERE tenant_id = ? AND conversation_id = ? AND state = 'done'
           ORDER BY created_at DESC, task_id DESC LIMIT 1`
        )
        .get(thread.tenant_id, thread.conversation_id) as { task_id: string; updated_at: string };
      const landedAt =
        taskStatusInputsFor(db, thread.tenant_id, [done.task_id]).get(done.task_id)?.completed_at ?? done.updated_at;
      db.prepare(
        `INSERT OR IGNORE INTO conversation_meta (conversation_id, tenant_id, updated_at)
         VALUES (?, ?, ?)`
      ).run(thread.conversation_id, thread.tenant_id, insertedAt);
      db.prepare(
        `UPDATE conversation_meta SET viewed_at = ?
         WHERE conversation_id = ? AND tenant_id = ? AND viewed_at IS NULL`
      ).run(landedAt, thread.conversation_id, thread.tenant_id);
    }
  }).immediate();
}

/**
 * v8 → v9: the input_requests kind CHECK gains 'form'. SQLite cannot ALTER a
 * CHECK, so the table is rebuilt (create → copy → drop → rename) inside ONE
 * transaction — the v1→v2 rebuild pattern, marker-gated on the new
 * vocabulary's presence in sqlite_master.sql. The INSERT…SELECT carries ALL
 * TEN current columns (the v2 template copies only v1-era columns and must
 * NOT be copied verbatim). The dropped inputs_task_status index is recreated
 * by openLedger's second schema exec. No foreign_keys pragma is enabled, so
 * the DROP/RENAME cannot trip FK enforcement.
 */
const INPUTS_V9_REBUILD_SQL = `-- input_requests rebuild (marker: 'form')
CREATE TABLE input_requests_v9_rebuild (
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
INSERT INTO input_requests_v9_rebuild
  (request_id, task_id, tenant_id, kind, prompt, params_json, status, answer_pointer, created_at, answered_at)
SELECT request_id, task_id, tenant_id, kind, prompt, params_json, status, answer_pointer, created_at, answered_at
  FROM input_requests;
DROP TABLE input_requests;
ALTER TABLE input_requests_v9_rebuild RENAME TO input_requests;`;

function migrateV9InputChecks(db: Database.Database): void {
  if (getUserVersion(db) >= LEDGER_SCHEMA_VERSION) return;
  const inputsSql = ((db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get('input_requests') as
    | { sql: string | null }
    | undefined)?.sql ?? undefined);
  if (inputsSql === undefined || inputsSql.includes("'form'")) return;
  // SQLite DDL is transactional — a torn rebuild cannot exist.
  db.transaction(() => {
    db.exec(INPUTS_V9_REBUILD_SQL);
  }).immediate();
}

/**
 * v16 → v17: the `tasks.source` CHECK gains 'skill' and the table gains a
 * `skill` column (the producing skill's name on a source='skill' deliverable
 * row). SQLite cannot ALTER a CHECK, so the whole table is rebuilt (create →
 * copy → drop → rename) inside ONE transaction — the v1→v2 / v8→v9 rebuild
 * pattern, marker-gated on 'skill' appearing in the table's sqlite_master.sql.
 * The INSERT…SELECT carries ALL 32 pre-v17 columns explicitly and NULL for
 * skill (a v16-and-earlier row was never produced by a skill, and NULL says
 * exactly that). The rebuild also rewrites the column order to the schema's,
 * so a migrated ledger's column tail matches a fresh one. The dropped
 * tasks_tenant_created index is recreated by openLedger's second schema exec.
 * `tasks` is a FK parent (input_requests.task_id), so migrateV17TasksSource
 * drops foreign_keys enforcement for the rebuild window — the documented
 * SQLite procedure.
 */
const TASKS_V17_REBUILD_SQL = `-- tasks rebuild (marker: 'skill')
CREATE TABLE tasks_v17_rebuild (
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
INSERT INTO tasks_v17_rebuild
  (task_id, tenant_id, source, transcript, request_text, state, routed_to, routing_reason, result_summary, created_at, updated_at, conversation_id, worker_resource, worker_dispatch_id, steer_mode, feedback_about, result_short, suggested_items, tg_message_id, result_structured, surface, retried_by, worker_cli, worker_model, worker_effort, router_decision, router_placement, router_target, router_steer, router_steer_by, router_effort_proj, router_failovers, skill)
SELECT task_id, tenant_id, source, transcript, request_text, state, routed_to, routing_reason, result_summary, created_at, updated_at, conversation_id, worker_resource, worker_dispatch_id, steer_mode, feedback_about, result_short, suggested_items, tg_message_id, result_structured, surface, retried_by, worker_cli, worker_model, worker_effort, router_decision, router_placement, router_target, router_steer, router_steer_by, router_effort_proj, router_failovers, NULL
  FROM tasks;
DROP TABLE tasks;
ALTER TABLE tasks_v17_rebuild RENAME TO tasks;`;

function migrateV17TasksSource(db: Database.Database): void {
  if (getUserVersion(db) >= LEDGER_SCHEMA_VERSION) return;
  const tasksSql = ((db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get('tasks') as
    | { sql: string | null }
    | undefined)?.sql ?? undefined);
  if (tasksSql === undefined || tasksSql.includes("'skill'")) return;
  // `tasks` is a FK PARENT — input_requests.task_id REFERENCES it — so with
  // enforcement on (better-sqlite3's default) the DROP aborts while any
  // input_requests row exists. The documented SQLite table-rebuild procedure
  // turns enforcement OFF for the migration window; the pragma is a no-op
  // inside a transaction, so it wraps the transaction from outside. The v9
  // inputs rebuild never needed this because nothing references that table,
  // and the v1→v2 tasks rebuild only ever ran on v1 files, which predate
  // input_requests entirely. SQLite DDL is transactional — a torn rebuild
  // cannot exist.
  const fkWasOn = Number(db.pragma('foreign_keys', { simple: true })) === 1;
  if (fkWasOn) db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      db.exec(TASKS_V17_REBUILD_SQL);
    }).immediate();
  } finally {
    if (fkWasOn) db.pragma('foreign_keys = ON');
  }
}

/**
 * Open (creating if absent) the ledger with the production pragmas, apply
 * the schema (fresh databases are born v3), run the v1→v2 rebuild migration
 * and the v2→v3 additive-column migration, re-apply the schema to recreate
 * the indexes the DROP TABLEs removed, then bump `user_version` only when it
 * is lower. Called on every server start and by `--check`.
 */
export function openLedger(dbPath: string): Database.Database {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = openSqliteDb(dbPath);
  db.pragma('busy_timeout = 3000');
  db.pragma('journal_mode = WAL');
  // v25 tenants columns must exist BEFORE the schema exec — the partial
  // UNIQUE index inside LEDGER_SCHEMA_SQL references google_sub (see
  // migrateAddV25SsoIdentity's doc).
  migrateAddV25SsoIdentity(db);
  db.exec(LEDGER_SCHEMA_SQL);
  migrateLegacyChecks(db);
  migrateAddV3Columns(db);
  migrateAddV4Columns(db);
  migrateAddV7Column(db);
  migrateAddV8Column(db);
  migrateAddV10Column(db);
  migrateAddV11Column(db);
  migrateAddV12Column(db);
  migrateAddV13Column(db);
  migrateAddV14Columns(db);
  migrateAddV15Provenance(db);
  migrateAddV16RoutingMetadata(db);
  migrateV17TasksSource(db);
  migrateAddV19DeviceMeta(db);
  migrateAddV20RouterConfidence(db);
  migrateAddV21RouterDecline(db);
  migrateAddV22RouterResume(db);
  migrateAddV24ManualSelect(db);
  migrateAddNotesLocked(db);
  migrateAddV29PinnedAt(db);
  migrateAddV32ForkColumns(db);
  migrateV9InputChecks(db);
  migrateAddV30LastHeartbeat(db);
  migrateAddV31ModelSource(db);
  db.exec(LEDGER_SCHEMA_SQL);
  stampPreV14Views(db, new Date());
  setUserVersion(db);
  return db;
}

// --- Row shapes -----------------------------------------------------------------

export interface TenantRow {
  tenant_id: string;
  telegram_user_id: number;
  telegram_chat_id: number;
  display_name: string | null;
  created_at: string;
  /** v25 (SSO login): the bound Google account's subject id; NULL on paired-only tenants. */
  google_sub: string | null;
  /** v25 (SSO login): the bound account's verified email; NULL on paired-only tenants. */
  google_email: string | null;
  /** v25 (SSO login): 'operator' | 'member' — member-role tenants get 403 on the operator surfaces. */
  role: 'operator' | 'member';
}

export interface TaskRow {
  task_id: string;
  tenant_id: string;
  source: 'voice' | 'text' | 'skill';
  transcript: string | null;
  request_text: string;
  state: TaskState;
  routed_to: string | null;
  routing_reason: string | null;
  result_summary: string | null;
  created_at: string;
  updated_at: string;
  conversation_id: string;
  worker_resource: string | null;
  worker_dispatch_id: string | null;
  steer_mode: 'queue' | 'interrupt' | 'auto' | null;
  feedback_about: string | null;
  result_short: string | null;
  suggested_items: string | null;
  tg_message_id: number | null;
  result_structured: string | null;
  surface: 'phone' | 'desktop' | null;
  retried_by: string | null;
  worker_cli: string | null;
  worker_model: string | null;
  worker_effort: string | null;
  router_decision: string | null;
  router_placement: string | null;
  router_target: string | null;
  router_steer: string | null;
  router_steer_by: string | null;
  router_effort_proj: string | null;
  router_failovers: number | null;
  /** v17: the skill that produced a source='skill' deliverable row (written by
   *  task_complete.py --create); NULL on every non-skill row. */
  skill: string | null;
  /** v19: device metadata the CREATING client reported at POST /tasks; NULL on
   *  every pre-v19 row and per-field when the client omitted it or the server
   *  degraded it. Rendered into every worker-facing injection text. */
  device_os: string | null;
  device_install: 'app' | 'browser' | null;
  device_timezone: string | null;
  device_locale: string | null;
  /** v20 (unified routing brain phase B): PA_ROUTING_CONFIDENCE — 'high' | 'low';
   *  NULL when no placement question was asked or the run was uninstrumented. */
  router_confidence: string | null;
  /** v21 (router-decline logging, 2026-10-16): WHY the routing brain produced
   *  no judgment and the floor placed the task ('timeout' | 'schema-reject' |
   *  'below-confidence' | 'unavailable') — a placement-time fact written by
   *  route_task.py --router-decline; NULL when a judgment was made. */
  router_decline: string | null;
  /** v22 (routing-brain-owns-dispatch, 2026-10-19): PA_ROUTING_RESUME — how
   *  the resume/fresh decision was made ('router-resume' | 'router-fresh' |
   *  'floor-resume' | 'floor-fresh' | 'premise-failed'); NULL when
   *  uninstrumented. */
  router_resume: string | null;
  /** v24 (operator model select, 2026-11-13): PA_ROUTING_OPERATOR_SELECT —
   *  'operator' | 'overridden'; whether the serving turn honored the
   *  conversation's pick; NULL when uninstrumented. */
  router_operator_select: string | null;
  /** v24 (operator model select, 2026-11-13): the conversation's pick,
   *  snapshotted RAW (JSON-TEXT) from conversation_meta at createTask; NULL =
   *  Auto, no meta row, or a pre-v24 row. */
  manual_select: string | null;
  /** v30: ISO Z time of the run's last heartbeat or progress write; NULL = none. */
  last_heartbeat_at: string | null;
  /** v31 (prompt-model-steering, 2026-12-06): PA_ROUTING_MODEL_SOURCE —
   *  'prefs-row' | 'worker-default'; why a BARE pick's model serves. NULL on
   *  named picks and uninstrumented rows. */
  router_model_source: string | null;
}

export type InputRequestStatus = 'pending' | 'answered' | 'expired' | 'cancelled';

export interface InputRequestRow {
  request_id: string;
  task_id: string;
  tenant_id: string;
  kind: InputKind;
  prompt: string;
  params_json: string;
  status: InputRequestStatus;
  answer_pointer: string | null;
  created_at: string;
  answered_at: string | null;
}

export interface LedgerEventRow {
  event_id: number;
  tenant_id: string;
  task_id: string;
  ref_id: string;
  kind: TaskEventKind;
  summary: string | null;
  payload_json: string;
  ts: string;
}

function toEventRow(raw: unknown): LedgerEventRow {
  return raw as LedgerEventRow;
}

// --- Tenants ---------------------------------------------------------------------

export interface UpsertTenantInput {
  telegramUserId: number;
  telegramChatId: number;
  displayName?: string;
}

export function upsertTenant(db: Database.Database, input: UpsertTenantInput): TenantRow {
  const tenantId = tenantIdForTelegramUser(input.telegramUserId);
  db.prepare(
    `INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(tenant_id) DO UPDATE SET
       telegram_chat_id = excluded.telegram_chat_id,
       display_name = COALESCE(excluded.display_name, display_name)`
  ).run(tenantId, input.telegramUserId, input.telegramChatId, input.displayName ?? null, nowIso());
  return getTenant(db, tenantId) as TenantRow;
}

export function getTenant(db: Database.Database, tenantId: string): TenantRow | undefined {
  return db.prepare('SELECT * FROM tenants WHERE tenant_id = ?').get(tenantId) as
    | TenantRow
    | undefined;
}

export type TenantRole = 'operator' | 'member';

/**
 * The ONE role reader (member-tenant leak-fence WP-1, spec §3.1): SELECT the
 * tenants row's role. Fails CLOSED to 'member' on a missing row, a corrupt
 * role value, or a ledger fault — the inverse failure is a leak (a member
 * read as operator escapes every member fence). Callers that resolve a role
 * once per decision use `tenantRoleCached`: roles are mint-time stable
 * (upsertTenant never rewrites role on conflict), so the in-process Map never
 * goes stale.
 */
export function tenantRole(db: Database.Database, tenantId: string): TenantRole {
  return readTenantRoleClean(db, tenantId) ?? 'member';
}

/** The role on a CLEAN read (row found, or provably absent → 'member'), or
 *  undefined when the read itself threw — the caller fails closed, and the
 *  cache never stores a fault-derived answer. */
function readTenantRoleClean(db: Database.Database, tenantId: string): TenantRole | undefined {
  try {
    const row = db
      .prepare('SELECT role FROM tenants WHERE tenant_id = ?')
      .get(tenantId) as { role?: unknown } | undefined;
    if (row && (row.role === 'operator' || row.role === 'member')) return row.role;
    return 'member';
  } catch (err) {
    console.warn(
      `[tenant-role] reading tenant ${tenantId}'s role failed — failing closed to member (uncached): ${(err as Error).message}`
    );
    return undefined;
  }
}

const tenantRoleCache = new Map<string, TenantRole>();

/** Cached `tenantRole` — one ledger read per tenant per process lifetime.
 * Only a CLEAN read is cached (leak-fence code recheck, 2026-11-23): a
 * thrown read answers 'member' for THIS call and is retried next call, so a
 * transient ledger fault during an operator turn self-heals (spec §3.1 R6)
 * instead of pinning the operator to the member fence until restart — the
 * pa-side twin (`pa/src/lib/voice-inbox-ledger.ts`) has the same contract.
 * Test isolation: `__resetTenantRoleCacheForTests` (roles are mint-time
 * stable, so production never needs an invalidation path). */
export function tenantRoleCached(db: Database.Database, tenantId: string): TenantRole {
  const hit = tenantRoleCache.get(tenantId);
  if (hit !== undefined) return hit;
  const role = readTenantRoleClean(db, tenantId);
  if (role === undefined) return 'member';
  tenantRoleCache.set(tenantId, role);
  return role;
}

/** Test-only: clear the module-level tenantRole cache (per-test temp ledgers
 * reuse tenant ids across databases). */
export function __resetTenantRoleCacheForTests(): void {
  tenantRoleCache.clear();
}

/** Bootstrap lookup (pairing exchange): no tenant_id exists yet, so this is
 * keyed on the tenants table's own UNIQUE column, not on tenant data. */
export function getTenantByTelegramUser(
  db: Database.Database,
  telegramUserId: number
): TenantRow | undefined {
  return db.prepare('SELECT * FROM tenants WHERE telegram_user_id = ?').get(telegramUserId) as
    | TenantRow
    | undefined;
}

// --- Tasks ------------------------------------------------------------------------

export interface CreateTaskInput {
  source: 'voice' | 'text';
  /** Voice only; text tasks store NULL. */
  transcript?: string;
  requestText: string;
  /** Non-default INSERT-time state. Default 'received'; 'transcribing' is the
   * only legal non-default value (a voice upload waits for its transcript). */
  initialState?: 'transcribing';
  /** The conversation this task joins. Defaults to the task's own id (a
   * self-rooted conversation). */
  conversationId?: string;
  /** Recorded when the operator made this recording as a steer into the
   * conversation it continues. Read at routing time by route_task.py.
   * 'auto' (routing-brain-owns-dispatch, 2026-10-19) = the client did not
   * pick; the routing brain settles queue-vs-interrupt downstream. */
  steerMode?: 'queue' | 'interrupt' | 'auto';
  /** Operator feedback marker: the conversation or task this task is about.
   * Client-supplied at POST /tasks only (never model-writable); read at
   * injection time by the framing render. */
  feedbackAbout?: string;
  /** P6: the viewport class the question was asked from, as the client saw
   * it at creation time. Client-supplied at POST /tasks only. Omit it and the
   * row stores NULL, which is what every pre-v13 row carries and what the PWA
   * reads as "no preference — let the media query decide". */
  surface?: 'phone' | 'desktop';
  /** v19: device metadata the CREATING client reported at POST /tasks — OS
   * label, installed-app-vs-browser, timezone, locale. NULL on every pre-v19
   * row and per-field when the client omitted it or the server degraded it.
   * Rendered into every worker-facing injection text. */
  deviceOs?: string;
  deviceInstall?: 'app' | 'browser';
  deviceTimezone?: string;
  deviceLocale?: string;
  /** v14 thread Retry: the failed task this new task retries. The failed
   * row's retried_by is stamped in the SAME transaction as this INSERT, only
   * while it is still an unresolved failure (else the whole create is
   * refused), and the new task's task.received payload records retry_of.
   * Server-only (routes.ts thread retry). */
  retryOf?: string;
  /** Phase B (K5): false = do NOT cancel the conversation's awaiting_input
   *  siblings at create — serial mode supersedes at LANDING instead
   *  (task_steer.py). Absent/true = today's supersede-on-join. */
  supersedeAtJoin?: boolean;
  /** v23 (audit-fix wave): the creating client's idempotency key for this
   *  send. Recorded in task_client_requests in the SAME transaction as the
   *  task; a second create with the same key in this tenant fails on the
   *  unique index and writes nothing. POST /tasks looks the key up first
   *  (findTaskByClientRequestId), so a client retry gets the first task. */
  clientRequestId?: string;
  /** v31 (prompt-model-steering WP2, §2.3, 2026-12-06): the PER-PROMPT pick,
   *  RAW JSON-TEXT — written to tasks.manual_select in place of the meta
   *  snapshot when present, overriding it for THIS turn only (the composer's
   *  next-send pick; the conversation default is untouched). The endpoint
   *  validates it through pa's ONE parser (parseManualSelect) before
   *  passing; createTask re-validates only the type. Absent (undefined) =
   *  snapshot the conversation meta row, exactly today's rule. */
  manualSelectOverride?: string;
}

export function createTask(db: Database.Database, tenantId: string, input: CreateTaskInput): TaskRow {
  if (input.source !== 'voice' && input.source !== 'text') {
    throw new LedgerError('invalid-input', 'source must be "voice" or "text"');
  }
  if (typeof input.requestText !== 'string' || input.requestText.length < 1) {
    throw new LedgerError('invalid-input', 'requestText must be a non-empty string');
  }
  if (input.source === 'voice' && input.transcript !== undefined &&
    typeof input.transcript !== 'string') {
    throw new LedgerError('invalid-input', 'transcript must be a string when present');
  }
  if (input.initialState !== undefined && input.initialState !== 'transcribing') {
    throw new LedgerError('invalid-input', 'initialState must be "transcribing" when present');
  }
  if (input.conversationId !== undefined && (typeof input.conversationId !== 'string' || input.conversationId.length < 1)) {
    throw new LedgerError('invalid-input', 'conversationId must be a non-empty string when present');
  }
  if (input.steerMode !== undefined && input.steerMode !== 'queue' && input.steerMode !== 'interrupt' && input.steerMode !== 'auto') {
    throw new LedgerError('invalid-input', 'steerMode must be "queue", "interrupt" or "auto" when present');
  }
  if (input.feedbackAbout !== undefined && !/^vi-[0-9a-f]{12}$/.test(input.feedbackAbout)) {
    throw new LedgerError('invalid-input', 'feedbackAbout must be a "vi-<12 hex>" task or conversation id');
  }
  if (input.surface !== undefined && input.surface !== 'phone' && input.surface !== 'desktop') {
    throw new LedgerError('invalid-input', 'surface must be "phone" or "desktop" when present');
  }
  if (input.deviceOs !== undefined && !DEVICE_OS_PATTERN.test(input.deviceOs)) {
    throw new LedgerError('invalid-input', 'device_os is malformed');
  }
  if (input.deviceInstall !== undefined && input.deviceInstall !== 'app' && input.deviceInstall !== 'browser') {
    throw new LedgerError('invalid-input', 'device_install must be "app" or "browser" when present');
  }
  if (input.deviceTimezone !== undefined && !DEVICE_TIMEZONE_PATTERN.test(input.deviceTimezone)) {
    throw new LedgerError('invalid-input', 'device_timezone is malformed');
  }
  if (input.deviceLocale !== undefined && !DEVICE_LOCALE_PATTERN.test(input.deviceLocale)) {
    throw new LedgerError('invalid-input', 'device_locale is malformed');
  }
  if (input.retryOf !== undefined && !/^vi-[0-9a-f]{12}$/.test(input.retryOf)) {
    throw new LedgerError('invalid-input', 'retryOf must be a "vi-<12 hex>" task id');
  }
  if (input.clientRequestId !== undefined && !CLIENT_REQUEST_ID_PATTERN.test(input.clientRequestId)) {
    throw new LedgerError('invalid-input', 'clientRequestId must match CLIENT_REQUEST_ID_PATTERN when present');
  }
  if (input.manualSelectOverride !== undefined && typeof input.manualSelectOverride !== 'string') {
    throw new LedgerError('invalid-input', 'manualSelectOverride must be a string (raw JSON-TEXT) when present');
  }
  const taskId = mintTaskId();
  const ts = nowIso();
  const initialState = input.initialState ?? 'received';
  const tx = db.transaction(() => {
    // v24 snapshot rule (operator model select, 2026-11-13): the
    // conversation's pick rides EVERY new turn. Read raw JSON-TEXT from
    // conversation_meta INSIDE the same transaction — no parsing, no
    // validation (the write was validated at the endpoint); a self-rooted
    // create (no conversationId) has no meta row yet ⇒ NULL.
    // v31 (prompt-model-steering WP2, §2.3): a per-prompt pick passed
    // validated from the endpoint overrides the snapshot for THIS turn only.
    const manualSelect = input.manualSelectOverride !== undefined
      ? input.manualSelectOverride
      : (
        db.prepare(
          'SELECT manual_select FROM conversation_meta WHERE conversation_id = ? AND tenant_id = ?'
        ).get(input.conversationId ?? taskId, tenantId) as
          | { manual_select: string | null }
          | undefined
      )?.manual_select ?? null;
    db.prepare(
      `INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text, state, created_at, updated_at, conversation_id, steer_mode, feedback_about, surface, device_os, device_install, device_timezone, device_locale, manual_select)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(taskId, tenantId, input.source, input.transcript ?? null, input.requestText,
      initialState, ts, ts, input.conversationId ?? taskId, input.steerMode ?? null, input.feedbackAbout ?? null,
      input.surface ?? null, input.deviceOs ?? null, input.deviceInstall ?? null,
      input.deviceTimezone ?? null, input.deviceLocale ?? null, manualSelect);
    if (input.clientRequestId !== undefined) {
      db.prepare(
        `INSERT INTO task_client_requests (tenant_id, client_request_id, task_id, created_at)
         VALUES (?, ?, ?, ?)`
      ).run(tenantId, input.clientRequestId, taskId, ts);
    }
    if (input.retryOf !== undefined) {
      // v14 Retry: the failed row points at its retry in the SAME transaction
      // as the INSERT, and only while it is still an unresolved failure — a
      // concurrent second Retry, or a task that is not a failure, refuses the
      // whole create (nothing is written).
      const stamped = db
        .prepare(
          `UPDATE tasks SET retried_by = ?
           WHERE task_id = ? AND tenant_id = ? AND retried_by IS NULL
             AND state IN ('failed', 'transcribe_failed')`
        )
        .run(taskId, input.retryOf, tenantId);
      if (stamped.changes !== 1) {
        throw new LedgerError('illegal-transition', `task ${input.retryOf} is not an unresolved failure; nothing to retry`);
      }
    }
    // A Retry of a SYSTEM turn stays a system turn: the retry's request_text is
    // the machine prompt verbatim, so the marker has to ride along or the app
    // would render that prompt as the operator's own words. `occurrence_key` is
    // deliberately NOT propagated (it is a --create-only dedup token). A parse
    // failure or a missing task.received row adds no key (fail closed).
    const receivedPayload: Record<string, unknown> = {
      source: input.source,
      chars: input.requestText.length,
    };
    if (input.retryOf !== undefined) {
      receivedPayload.retry_of = input.retryOf;
      const prior = db
        .prepare(
          `SELECT payload_json FROM events
           WHERE tenant_id = ? AND task_id = ? AND kind = 'task.received'`
        )
        .get(tenantId, input.retryOf) as { payload_json: string } | undefined;
      if (prior !== undefined) {
        try {
          const parsed: unknown = JSON.parse(prior.payload_json);
          if (
            parsed !== null &&
            typeof parsed === 'object' &&
            !Array.isArray(parsed) &&
            (parsed as Record<string, unknown>)['origin'] === 'system'
          ) {
            receivedPayload.origin = 'system';
          }
        } catch {
          /* malformed payload: no key (fail closed) */
        }
      }
    }
    insertEvent(db, tenantId, taskId, 'task.received', { payload: receivedPayload });
    // One live question per conversation (2026-09-22): a new task JOINING an
    // existing conversation supersedes every sibling still parked at
    // awaiting_input — its question can no longer be the live one. Cancel the
    // SIBLING (not merely its ask): an ask-less awaiting_input row on a dead
    // dispatch is resurrected by the fallback sweep. transitionTask's own
    // awaiting_input→cancelled path flips its pending input_requests to
    // 'cancelled' and writes the paired task.cancelled event. Self-exclusion
    // is free — this row is 'received', never 'awaiting_input'.
    if (input.conversationId !== undefined && input.supersedeAtJoin !== false) {
      const staleAwaiting = db
        .prepare(
          `SELECT task_id FROM tasks
           WHERE tenant_id = ? AND conversation_id = ? AND state = 'awaiting_input'`
        )
        .all(tenantId, input.conversationId) as Array<{ task_id: string }>;
      for (const row of staleAwaiting) {
        transitionTask(db, tenantId, row.task_id, 'cancelled', {
          eventKind: 'task.cancelled',
          eventSummary: 'Superseded by a newer request in this conversation.',
          eventPayload: { superseded_by: taskId },
        });
      }
    }
  });
  tx.immediate();
  return getTask(db, tenantId, taskId) as TaskRow;
}

/** Tenant-scoped: a task is only visible through its own tenant. */
export function getTask(db: Database.Database, tenantId: string, taskId: string): TaskRow | undefined {
  return db
    .prepare('SELECT * FROM tasks WHERE task_id = ? AND tenant_id = ?')
    .get(taskId, tenantId) as TaskRow | undefined;
}

/** Raw JSON-TEXT pick per task id, for the dispatch-time first-seen rule
 *  (operator model select, 2026-11-13). Tenant-scoped. Missing ids are
 *  absent from the map. */
export function manualSelectsForTasks(
  db: Database.Database,
  tenantId: string,
  taskIds: readonly string[],
): Map<string, string | null> {
  const map = new Map<string, string | null>();
  if (taskIds.length === 0) return map;
  const rows = db
    .prepare(
      `SELECT task_id, manual_select FROM tasks
       WHERE tenant_id = ? AND task_id IN (${taskIds.map(() => '?').join(', ')})`
    )
    .all(tenantId, ...taskIds) as Array<{ task_id: string; manual_select: string | null }>;
  for (const row of rows) map.set(row.task_id, row.manual_select);
  return map;
}

/** v23 create idempotency: the task an earlier create carrying this
 *  client_request_id made in THIS tenant, or undefined. Tenant-scoped like
 *  every accessor here. */
export function findTaskByClientRequestId(
  db: Database.Database,
  tenantId: string,
  clientRequestId: string
): TaskRow | undefined {
  const row = db
    .prepare('SELECT task_id FROM task_client_requests WHERE tenant_id = ? AND client_request_id = ?')
    .get(tenantId, clientRequestId) as { task_id: string } | undefined;
  return row === undefined ? undefined : getTask(db, tenantId, row.task_id);
}

/** Skills whose DONE, ask-less `source='skill'` cards are system housekeeping
 *  ("Worker missing, re-dispatching…", "Lane task stalled…", "A background job
 *  has no conversation to report into"). The ONE list — every read-side hide
 *  goes through housekeepingCardSql, never a copy. pa-lane-adoption cards were
 *  minted by the WP-I unbound-run arm, a silent bookkeeper since 2026-11-11
 *  (commit cb0da73e) — its historical cards are system housekeeping. */
export const HOUSEKEEPING_CARD_SKILLS = ['pa-delivery', 'lane-progress-watch', 'pa-lane-adoption'] as const;

/** Skill+subject-prefix scoped housekeeping: cards the lane-silence watchdog
 *  minted before its 2026-11-11 silencing (operator ruling vi-82d6de4a84dd —
 *  no infra junk threads). The prefix is load-bearing because `attention-card`
 *  also carries real operator pages ("One tap needed on the computer"), so the
 *  skill can NEVER join HOUSEKEEPING_CARD_SKILLS wholesale — only a card whose
 *  request_text starts with the prefix is system housekeeping. Consumed by
 *  housekeepingCardSql (the ONE read-side hide predicate), never a copy. */
export const HOUSEKEEPING_CARD_PREFIXES: Readonly<Record<string, string>> = { 'attention-card': 'Lane ' };

/** A pa-delivery card whose text contains this is a result of a watch the
 *  operator armed ("Your background check finished"), not system housekeeping — it stays visible. */
export const HOUSEKEEPING_KEEP_TEXT = 'Your background check finished';

/** SQL predicate (trusted constants only, no params) true for a housekeeping
 *  card row aliased `alias`: skill source, one of HOUSEKEEPING_CARD_SKILLS,
 *  `done`, and NO input_requests row of any status (an actionable card stays
 *  visible) — OR a HOUSEKEEPING_CARD_PREFIXES match (skill not in the list,
 *  but its request_text starts with the skill's prefix: the lane-silence
 *  watchdog's legacy "Lane …" attention-cards). The LIKE prefix keeps the
 *  literal space after 'Lane' so a hypothetical "Language help" card never
 *  matches. Derived and read-side only — nothing is deleted, no schema change;
 *  GET task, the worker scripts and the ledger rows are untouched. */
export function housekeepingCardSql(alias = 'tasks'): string {
  const skills = HOUSEKEEPING_CARD_SKILLS.map((s) => `'${s}'`).join(',');
  const prefixed = Object.entries(HOUSEKEEPING_CARD_PREFIXES)
    .map(([skill, prefix]) => `(${alias}.skill = '${skill.replace(/'/g, "''")}' AND ${alias}.request_text LIKE '${prefix.replace(/'/g, "''")}%')`)
    .join(' OR ');
  const skillClause = prefixed ? `(${alias}.skill IN (${skills}) OR ${prefixed})` : `${alias}.skill IN (${skills})`;
  return `(${alias}.source = 'skill' AND ${skillClause} AND ${alias}.state = 'done'
    AND ${alias}.request_text NOT LIKE '%${HOUSEKEEPING_KEEP_TEXT}%'
    AND NOT EXISTS (SELECT 1 FROM input_requests hk_ir
                    WHERE hk_ir.task_id = ${alias}.task_id AND hk_ir.tenant_id = ${alias}.tenant_id))`;
}

/** SQL predicate (trusted constants, no params) true for a Glance-answered task
 *  aliased `alias` (operator decision 2026-11-10): `done`, with a task.completed
 *  event whose payload says glance:true (task_complete.py --glance). Such a task
 *  is not a turn — its question and answer ride the turn they describe as a
 *  work-log line (glanceLinesByTurn). LIKE only pre-filters; json_valid guards
 *  json_extract (which throws on a malformed payload). */
export function glanceAnsweredSql(alias = 'tasks'): string {
  return `(${alias}.state = 'done' AND EXISTS (SELECT 1 FROM events gl_ev
    WHERE gl_ev.task_id = ${alias}.task_id AND gl_ev.tenant_id = ${alias}.tenant_id
      AND gl_ev.kind = 'task.completed' AND gl_ev.payload_json LIKE '%"glance"%'
      AND (CASE WHEN json_valid(gl_ev.payload_json) THEN json_type(gl_ev.payload_json, '$.glance') ELSE NULL END) = 'true'))`;
}

/** Rows no render/summarize reader shows as a turn: housekeeping cards and
 *  Glance-answered tasks. RECENT_CANDIDATES_SQL keeps housekeepingCardSql on
 *  purpose (a candidate superset, summarized from the filtered list). */
// Cost weighed (2026-11-10): the count query goes ~6 ms -> ~28 ms on a 2,800-task ledger; list/detail unchanged.
export function hiddenTurnSql(alias = 'tasks'): string {
  return `(${housekeepingCardSql(alias)} OR ${glanceAnsweredSql(alias)})`;
}

export interface ListTasksOptions {
  status?: TaskState;
  limit?: number;
  /** Hide housekeeping cards and Glance-answered tasks (conversation-level
   *  reads only; GET /tasks and every other caller keep the raw list). */
  excludeHousekeeping?: boolean;
}

export function listTasks(
  db: Database.Database,
  tenantId: string,
  options: ListTasksOptions = {}
): TaskRow[] {
  const limit = options.limit ?? 100;
  const hide = options.excludeHousekeeping === true ? ` AND NOT ${hiddenTurnSql('tasks')}` : '';
  const rows = options.status
    ? db
      .prepare(
        `SELECT * FROM tasks WHERE tenant_id = ? AND state = ?${hide} ORDER BY created_at DESC, task_id DESC LIMIT ?`
      )
      .all(tenantId, options.status, limit)
    : db
      .prepare(`SELECT * FROM tasks WHERE tenant_id = ?${hide} ORDER BY created_at DESC, task_id DESC LIMIT ?`)
      .all(tenantId, limit);
  return rows as TaskRow[];
}

// --- Conversations ----------------------------------------------------------------
// A conversation is the set of tasks sharing one conversation_id (the root
// task's own id by default). "Newest task" throughout this section means
// `(created_at DESC, task_id DESC)` — the same ordering `listTasks` already
// returns rows in, so grouping preserves per-conversation newest-first order
// with no extra sort. No new SQL grouping and no new index (C9): this reads
// listTasks(limit 500) and groups in TypeScript.

export interface ConversationSummaryRow {
  conversation_id: string;
  task_count: number;
  request_text: string;
  latest_request_text: string;
  result_summary: string | null;
  state: TaskState;
  routed_to: string | null;
  created_at: string;
  updated_at: string;
  latest_task_id: string;
  pending_input_count: number;
  title: string | null;
  recap: string | null;
  next_action: string | null;
  /** AI-351 (2026-10-10): true while the thread has a LIVE member (the same
   *  LIVE_MEMBER_STATES set the status chip yields to). The stored next_action
   *  itself is retained (server-side suppression rules unchanged — the read
   *  gate above); this flag is the client's cue to hold back the in-thread
   *  'Next:' line and its Acknowledge chip while work is actively running,
   *  exactly as the status chip already yields. A note whose own ask was
   *  answered must not keep its closure affordance on screen mid-run. */
  next_action_suppressed: boolean;
  latest_step: string | null;
  /** v14 thread status (thread-status.ts); null = hidden. */
  status: ThreadStatusToken | null;
  status_rank: number | null;
  band: ThreadBand | null;
  /** v14 server view time of the thread's current answer; null = never viewed. */
  viewed_at: string | null;
  /** v14 the newest done task's completion time; null = no answer yet. */
  answer_landed_at: string | null;
  /** v14 failed / transcribe_failed tasks not retried and not too_short. */
  failed_unresolved: number;
  /** Phase B: tasks WAITING behind the conversation's running work (§2.3). */
  queued_count: number;
  /** Async-work visibility (2026-10-28, SPEC §4.2; reattached 2026-10-28):
   *  true while this conversation has a detached free stack waterfall run
   *  whose live registry row names one of its turns (the operator turn the
   *  run belongs to). The dedicated orchestration turn was retired — there is
   *  no ledger row to read the flag from, so this ledger-level summary ALWAYS
   *  says false and the server layer (routes.ts, from the async-work
   *  registry) sets the real value on the API payloads. The PWA's listing
   *  chip reads it; nothing else does. */
  orchestration_active: boolean;
  /** t-3 (2026-09-18): the conversation ROOT task's feedback_about — a
   *  'vi-<12 hex>' task/conversation id, or null. Client-writable only at
   *  conversation creation (routes.ts rejects feedback_about combined with
   *  continues); every continuation turn inherits the root's value at
   *  createTask time (routes.ts), so this stays the one value for the whole
   *  thread rather than degrading to null once the root scrolls out of view. */
  feedback_about: string | null;
  /** v17: the conversation ROOT task's source ('voice' | 'text' | 'skill') —
   *  the PWA's sourceMark picks its glyph off this. */
  source: TaskRow['source'];
  /** v17: the producing skill's name on a source='skill' conversation; null
   *  on every voice/text conversation. */
  skill: string | null;
  /** v29 (pinned conversations, 2026-11-30): ISO Z time the operator pinned
   *  the conversation (conversation_meta.pinned_at); null = not pinned. The
   *  Recent view keeps a pinned thread whatever its band; the share view
   *  drops the field. */
  pinned_at: string | null;
}

// --- Conversation summary lines (AI-222) ------------------------------------
// Worker-set title/recap/next_action, stored in `conversation_meta`. The
// server stores and returns these values; it NEVER derives them — the PWA
// owns the whole client-side fallback (see public/app.js's conversationLines,
// and CONTRACTS.md's "Conversation summary lines" section).

export const CONVERSATION_TITLE_MAX = 60;
export const CONVERSATION_RECAP_MAX = 400;
export const CONVERSATION_NEXT_ACTION_MAX = 200;

// Sticky summary lines: workers resend --title/--recap on EVERY completion, so
// the conversation listing re-phrased all day. The write path (setConversationMeta
// and the python shared helper's twin) refuses paraphrase-level rewrites and
// rate-limits genuine changes; --revise-summary (task_complete.py) overrides.
// Same values in the python twin — edit both together.
export const TITLE_STICKY_MIN_OVERLAP = 0.5;
export const RECAP_STICKY_MIN_OVERLAP = 0.6;
export const TITLE_STICKY_MIN_AGE_HOURS = 6;
export const RECAP_STICKY_MIN_AGE_MINUTES = 60;
// Operator ruling (2026-10-30): conversation title and recap capture the
// conversation's history and depth, not whatever topic was discussed in the
// newest ask. A worker resending an entirely new topic (< 0.2 / 0.15 containment
// vs stored) on a conversation with >= 6 tasks is refused unless --revise-summary
// was passed explicitly.
export const TITLE_FLIP_MAX_OVERLAP = 0.2;
export const RECAP_FLIP_MAX_OVERLAP = 0.15;
export const FLIP_GUARD_MIN_CONVERSATION_TASKS = 6;

const SUMMARY_STOPWORDS: ReadonlySet<string> = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'in', 'on', 'for', 'to', 'is', 'are', 'was',
  'were', 'be', 'been', 'being', 'with', 'at', 'by', 'it', 'its', 'this', 'that',
  'these', 'those', 'as', 'from', 'but', 'not', 'new', 'now', 'your', 'you', 'we',
  'our', 'my', 'me',
]);

/** Lowercased alphanumeric tokens (stopwords and single-character tokens
 *  dropped) — the containment input for the sticky gates. Twin of the python
 *  shared helper's summary_tokens. */
export function summaryTokens(text: string): Set<string> {
  return new Set(
    (text ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length > 1 && !SUMMARY_STOPWORDS.has(t))
  );
}

/** |cand ∩ stored| / max(1, min(|cand|, |stored|)); 0.0 when either set is
 *  empty. Twin of the python shared helper's summary_containment. */
export function summaryContainment(candTokens: Set<string>, storedTokens: Set<string>): number {
  if (candTokens.size === 0 || storedTokens.size === 0) return 0.0;
  let shared = 0;
  for (const t of candTokens) if (storedTokens.has(t)) shared++;
  return shared / Math.max(1, Math.min(candTokens.size, storedTokens.size));
}

/** Hours between an ISO stamp and `nowIso`; infinite when the stamp is
 *  missing, empty or unparseable — the sticky age gate then passes. Twin of
 *  the python shared helper's summary_age_hours. */
export function summaryAgeHours(stamp: string | null | undefined, nowIso: string): number {
  if (!stamp) return Number.POSITIVE_INFINITY;
  const then = Date.parse(stamp);
  const now = Date.parse(nowIso);
  if (Number.isNaN(then) || Number.isNaN(now)) return Number.POSITIVE_INFINITY;
  return (now - then) / 3_600_000;
}

export interface ConversationMetaRow {
  conversation_id: string;
  tenant_id: string;
  title: string | null;
  recap: string | null;
  next_action: string | null;
  updated_at: string;
  viewed_at: string | null;
  title_updated_at: string | null;
  recap_updated_at: string | null;
  /** v24 (operator model select, 2026-11-13): the operator's model pick for
   *  the conversation — raw JSON-TEXT as validated by the PUT endpoint;
   *  NULL = Auto. */
  manual_select: string | null;
  /** v29 (pinned conversations, 2026-11-30): ISO Z pin time; NULL = not
   *  pinned. Written only by setConversationPinned. */
  pinned_at: string | null;
  /** v30 (conversation forks, 2026-12-07): the conversation this one was
   *  forked from; NULL = not a fork. */
  forked_from: string | null;
  /** v30 (title rename, 2026-12-07): non-NULL = the recap is due for a
   *  refresh to match the current title. */
  recap_refresh_at: string | null;
}

export interface ConversationMetaPatch {
  title?: string;
  recap?: string;
  next_action?: string | null; // null clears
  /** v24 (operator model select, 2026-11-13): the pick as RAW JSON-TEXT —
   *  validated at the endpoint (PUT /api/v1/conversations/:id/model-select),
   *  never parsed here; null clears to Auto. NOT sticky-gated (those gates
   *  are title/recap only). NOTE: the python set_conversation_meta copies do
   *  NOT carry this field this wave — no python writer of the pick exists;
   *  the endpoint is the only writer. */
  manualSelect?: string | null;
}

export function getConversationMeta(
  db: Database.Database,
  tenantId: string,
  conversationId: string
): ConversationMetaRow | undefined {
  return db
    .prepare('SELECT * FROM conversation_meta WHERE conversation_id = ? AND tenant_id = ?')
    .get(conversationId, tenantId) as ConversationMetaRow | undefined;
}

/** Every meta row for one tenant, keyed by conversation_id — ONE query, folded
 *  onto listConversations' existing grouping exactly like pendingCounts. */
export function listConversationMeta(
  db: Database.Database,
  tenantId: string
): Map<string, ConversationMetaRow> {
  const rows = db
    .prepare('SELECT * FROM conversation_meta WHERE tenant_id = ?')
    .all(tenantId) as ConversationMetaRow[];
  const map = new Map<string, ConversationMetaRow>();
  for (const row of rows) map.set(row.conversation_id, row);
  return map;
}

// --- next_action suppression (waiting-band cleanup, 2026-09-23) ---------------
// Stored next_action values that must never drive the needs-you family. Two
// families, audited against the live ledger's 53 stored values:
//   N (none-leading): "None.", "null", "undefined", "Nothing outstanding.",
//     "N/A" — commentary dressed as an action (the null-like sentinel family,
//     recheck 2026-09-23: "undefined" was missing from the first cut).
//     Suppressed on read AND normalized to NULL on write
//     (setConversationMeta + the python shared helper mirror).
//   A (agent-work asks): "say go ahead to commit", "review the diff",
//     "run the commit skill" — work the system itself can do, which only the
//     operator-visible surfaces must never paint as Waiting. Suppressed on
//     READ ONLY — the stored record stays honest (it still renders inside the
//     answer body, the worker briefing and the public share's raw meta).
// `Nothing urgent — <real action>` is carved out of BOTH families: the leading
// hedge is sloppy drafting, but the trailing clause is a real dated action —
// hiding it is exactly the harm this rule exists to stop.

/** trim → strip ALL trailing '.' and whitespace → lowercase. Identical
 *  normalization to the python shared helper. */
export function normalizeNextActionText(text: string): string {
  return text.trim().replace(/[.\s]+$/u, '').toLowerCase();
}

const NEXT_ACTION_NONE_LEADING_RE = /^(none|n\/?a|nil|null|undefined|no (further )?action)\b|^(nothing)\b/;
const NOTHING_URGENT_RE = /^nothing urgent\b/;
const LEADING_FILLER_WORDS_RE = /^(?:you\b[:\-–— ]*|optional\b[:,]? ?|please )+/;

/** Agent-work/ops asks — applied to the normalized text AFTER the leading
 *  filler strip, so "You: review the diff…" and "You - decide …" lead with
 *  the verb. `diagnos\w*` (not the narrower `diagnos\b`) so "diagnosed" /
 *  "diagnose" both land — pattern coverage, not the literal spelling, is the
 *  contract. */
const NEXT_ACTION_AGENT_ASK_RES: readonly RegExp[] = [
  /^say (go|go-ahead|go ahead|push|the word|ship it)\b/,
  /^(decide|confirm)\b[^.]{0,70}\b(spec|build|trigger|push|commit|deploy|diagnos\w*|merge|uncommitted)\b/,
  /^awaiting (operator |your )?decision\b[^.]{0,50}\b(spec|build|trigger|push|commit|deploy|diagnos\w*|merge|uncommitted)\b/,
  /^review\b[^.]{0,50}(\bdiff\b|staged changes|\bcommits?\b)/,
  /^get\b[^.]{0,50}\b(committed|pushed|deployed|landed|merged)\b/,
  /^(commit|land|ship|merge)\b[^.]{0,40}\b(change|changes|fix|fixes|code|branch|commits|work)\b/,
  /^push\b[^.]{0,40}\b(change|changes|fix|fixes|code|branch|commits?)\b/,
  /^run\b[^.]{0,40}\b(commit|push|deploy|skill|workflow|pipeline|tests?)\b/,
  /^trigger\b[^.]{0,40}\b(build|deploy|pipeline|push|commit|workflow|skill)\b/,
  /^restart\b[^.]{0,40}\b(server|service|bot|worker|daemon|process|app)\b/,
  /^(spawn|dispatch|queue|direct)\b[^.]{0,50}\b(task|fix|wave|build|dispatch|worker|agent)\b/,
];

/** Family N only — the write-side filler predicate (setConversationMeta and
 *  the python shared helper). Agent-asks deliberately return false here:
 *  they store verbatim and only the read side suppresses them. */
export function isNoneLeadingNextAction(text: string | null | undefined): boolean {
  if (!text) return false;
  const n = normalizeNextActionText(text);
  if (NOTHING_URGENT_RE.test(n)) return false;
  return NEXT_ACTION_NONE_LEADING_RE.test(n);
}

/** Read-side predicate — the SINGLE choke point every operator-facing surface
 *  funnels through (summarizeConversation). Real-life actions and decisions —
 *  calls, taps, purchases, form filings, app-open verification, pick-one
 *  choices, budgets, config-shape decisions without an agent-work object —
 *  return false and keep their Waiting chip. */
export function isNextActionSuppressed(stored: string | null | undefined): boolean {
  if (!stored) return false;
  const n = normalizeNextActionText(stored);
  if (n === '') return false;
  if (NOTHING_URGENT_RE.test(n)) return false;
  if (NEXT_ACTION_NONE_LEADING_RE.test(n)) return true;
  const unprefixed = n.replace(LEADING_FILLER_WORDS_RE, '');
  return NEXT_ACTION_AGENT_ASK_RES.some((re) => re.test(unprefixed));
}

/**
 * Partial upsert (D3 of the AI-222 spec). Present keys write (clamped);
 * absent keys are untouched. `next_action: null` clears it. `titleIfAbsent:
 * true` makes `title` write only when no title is stored yet (D4) — the
 * routing worker's title is an INITIAL title and must never overwrite one a
 * working worker already chose.
 *
 * Sticky gates (title/recap churn guard): the existing row is READ first, and
 * a paraphrase-level rewrite (token containment >= TITLE_STICKY_MIN_OVERLAP /
 * RECAP_STICKY_MIN_OVERLAP vs the stored value) is refused, as is a genuine
 * change inside the rate window (titles 6h, recaps 60min — read off the
 * title_updated_at/recap_updated_at stamps). An anti-flip guard (operator ruling
 * 2026-10-30) refuses complete subject flips (< 0.2 / 0.15 containment) on
 * conversations with >= 6 tasks unless force is passed. A write that passes
 * stamps its column; `force` bypasses BOTH gates (still stamps). A
 * fully-suppressed patch writes nothing — not even the row. Twin of the python
 * shared helper's set_conversation_meta — edit both together (EXCEPTION,
 * manual-select wave 2026-11-13: `manualSelect` is TS-only — no python writer
 * of the pick exists, the PUT endpoint is the only writer; the python copies
 * deliberately stay without the field).
 */
export function setConversationMeta(
  db: Database.Database,
  tenantId: string,
  conversationId: string,
  patch: ConversationMetaPatch,
  nowIso: string,
  options: { titleIfAbsent?: boolean; force?: boolean } = {}
): void {
  const row = db
    .prepare(
      `SELECT title, recap, title_updated_at, recap_updated_at
       FROM conversation_meta WHERE conversation_id = ?`
    )
    .get(conversationId) as
    | { title: string | null; recap: string | null; title_updated_at: string | null; recap_updated_at: string | null }
    | undefined;
  const storedTitle = (row?.title ?? '').trim();
  const storedRecap = (row?.recap ?? '').trim();
  const titleAgeHours = summaryAgeHours(row?.title_updated_at, nowIso);
  const recapAgeHours = summaryAgeHours(row?.recap_updated_at, nowIso);
  let taskCount = 0;
  try {
    const trow = db
      .prepare('SELECT COUNT(*) AS count FROM tasks WHERE conversation_id = ?')
      .get(conversationId) as { count?: number } | undefined;
    taskCount = trow?.count ?? 0;
  } catch {
    taskCount = 0;
  }
  const sets: string[] = [];
  const params: unknown[] = [];
  if (patch.title !== undefined) {
    const value = patch.title.trim().slice(0, CONVERSATION_TITLE_MAX);
    let suppressed =
      Boolean(storedTitle) &&
      !options.force &&
      (options.titleIfAbsent ||
        summaryContainment(summaryTokens(value), summaryTokens(storedTitle)) >= TITLE_STICKY_MIN_OVERLAP ||
        titleAgeHours < TITLE_STICKY_MIN_AGE_HOURS);
    if (!suppressed && storedTitle && !options.force && !options.titleIfAbsent) {
      const titleOverlap = summaryContainment(summaryTokens(value), summaryTokens(storedTitle));
      if (taskCount >= FLIP_GUARD_MIN_CONVERSATION_TASKS && titleOverlap < TITLE_FLIP_MAX_OVERLAP) {
        suppressed = true;
      }
    }
    if (!suppressed) {
      sets.push('title = ?', 'title_updated_at = ?');
      params.push(value, nowIso);
    }
  }
  if (patch.recap !== undefined) {
    const value = patch.recap.trim().slice(0, CONVERSATION_RECAP_MAX);
    let suppressed =
      Boolean(storedRecap) &&
      !options.force &&
      (summaryContainment(summaryTokens(value), summaryTokens(storedRecap)) >= RECAP_STICKY_MIN_OVERLAP ||
        recapAgeHours < RECAP_STICKY_MIN_AGE_MINUTES / 60);
    if (!suppressed && storedRecap && !options.force) {
      const recapOverlap = summaryContainment(summaryTokens(value), summaryTokens(storedRecap));
      if (taskCount >= FLIP_GUARD_MIN_CONVERSATION_TASKS && recapOverlap < RECAP_FLIP_MAX_OVERLAP) {
        suppressed = true;
      }
    }
    if (!suppressed) {
      sets.push('recap = ?', 'recap_updated_at = ?');
      params.push(value, nowIso);
    }
  }
  if (patch.next_action !== undefined) {
    sets.push('next_action = ?');
    params.push(
      patch.next_action === null
        ? null
        : isNoneLeadingNextAction(patch.next_action)
          ? null // none-leading filler stores NULL (agent-asks store verbatim — read side suppresses)
          : patch.next_action.trim().slice(0, CONVERSATION_NEXT_ACTION_MAX) || null
    );
  }
  if (patch.manualSelect !== undefined) {
    // v24 (operator model select, 2026-11-13): the operator's pick, stored
    // RAW (JSON-TEXT validated at the endpoint) or NULL for Auto. The
    // title/recap sticky + flip gates deliberately do NOT apply — a pick is
    // an explicit operator act, never worker churn to be damped.
    sets.push('manual_select = ?');
    params.push(patch.manualSelect);
  }
  if (sets.length === 0) return;
  db.prepare(
    `INSERT OR IGNORE INTO conversation_meta (conversation_id, tenant_id, updated_at)
     VALUES (?, ?, ?)`
  ).run(conversationId, tenantId, nowIso);
  sets.push('updated_at = ?');
  params.push(nowIso);
  params.push(conversationId);
  db.prepare(
    `UPDATE conversation_meta SET ${sets.join(', ')} WHERE conversation_id = ?`
  ).run(...params);
}

/** Group rows by conversation_id, preserving each row's relative order
 * (callers pass rows already sorted `created_at DESC, task_id DESC`, so the
 * first entry of each group is that conversation's newest task). */
function groupByConversation(rows: readonly TaskRow[]): Map<string, TaskRow[]> {
  const groups = new Map<string, TaskRow[]>();
  for (const row of rows) {
    const existing = groups.get(row.conversation_id);
    if (existing) existing.push(row);
    else groups.set(row.conversation_id, [row]);
  }
  return groups;
}

/** First non-null value of `field` scanning newest-to-oldest. */
function firstNonNull(rows: readonly TaskRow[], field: 'result_summary' | 'routed_to'): string | null {
  for (const row of rows) {
    if (row[field] !== null) return row[field];
  }
  return null;
}

/** The root task of a conversation: the task whose task_id === conversationId;
 * falls back to the oldest task when the root itself is not present. */
function rootTask(conversationId: string, rows: readonly TaskRow[]): TaskRow {
  return rows.find((r) => r.task_id === conversationId) ?? rows[rows.length - 1];
}

/** Exported for routes.ts's conversation-detail endpoint, which computes an
 * exact (uncapped) task list via listConversationTasks and needs the same
 * summarization rules `listConversations` uses internally — reusing this
 * avoids a second hand-written copy of the newest/oldest/root logic above.
 * v14: `updated_at` is the newest update across the thread's tasks, and the
 * status fields come from deriveThreadStatus. `statusInputs` (per task:
 * newest completion time, newest failure code — taskStatusInputsFor) and
 * `now` default to "none" and the real clock.
 * WP-8 (2026-09-22): `pending` carries the pending-ask count AND the newest
 * pending ask's created_at — the freshness the needs-you decay reads.
 * `needsYouStaleMs` is the decay window (config needs_you_stale_ms). */
export interface PendingAskInfo {
  count: number;
  /** Epoch-ms of the newest pending input_request's created_at; null = the
   *  caller counted asks without timestamps (treated as fresh). */
  newestMs: number | null;
}

export function summarizeConversation(
  conversationId: string,
  rows: readonly TaskRow[],
  pending: PendingAskInfo,
  meta: ConversationMetaRow | undefined,
  statusInputs: ReadonlyMap<string, TaskStatusInput> = new Map(),
  now: Date = new Date(),
  needsYouStaleMs: number = NEEDS_YOU_STALE_MS,
  // Required, never defaulted: an omitted map would silently put machine-written
  // text back on the wire (see `latestNonSystem` below).
  taskOrigins: ReadonlyMap<string, string>
): ConversationSummaryRow {
  const newest = rows[0];
  const oldest = rows[rows.length - 1];
  const root = rootTask(conversationId, rows);
  // WP-6 (2026-09-22): `state`/`latest_task_id` anchor to the member the chip
  // is talking about — the highest-precedence LIVE member, in the same order
  // deriveThreadStatus ranks candidates (pre-running stage, then the asking
  // task, then the running one). Rows arrive newest-first, so each find takes
  // the NEWEST member in that state. Only when nothing is live does the
  // newest-by-creation row anchor — an all-terminal thread is unchanged.
  // Phase B: a WAITING member never anchors the chip — it waits behind the
  // running member or the landed answer (gate UI-5).
  const waitingIds = new Set(
    rows
      .filter((r) => isWaitingTaskState(r.state, statusInputs.get(r.task_id)?.waiting))
      .map((r) => r.task_id),
  );
  const anchor =
    rows.find((r) => (r.state === 'received' || r.state === 'transcribing' || r.state === 'routed') && !waitingIds.has(r.task_id)) ??
    rows.find((r) => r.state === 'awaiting_input') ??
    rows.find((r) => r.state === 'running') ??
    rows.find((r) => !waitingIds.has(r.task_id)) ??
    newest;
  let lastUpdate = newest.updated_at;
  for (const row of rows) {
    if (row.updated_at > lastUpdate) lastUpdate = row.updated_at;
  }
  const viewedAt = meta?.viewed_at ?? null;
  // WP-7 (2026-09-22): a stored next_action is ACTIONABLE only while someone
  // can still act on it — a live member, a pending ask, or an answer that
  // landed cleanly. On an all-terminal thread whose newest member died
  // (cancelled/failed) it is residue from a killed session and must not be
  // presented as an instruction (the vi-45aa7cf610c5 'Scan the QR…' row).
  // The write path (transitionTask) clears it on the death transition that
  // strands it; this read-side suppression covers residue written before the
  // fix and deaths the python workers write directly. A done-newest thread
  // keeps it — that is exactly the t-3 "the answer itself left an ask" case.
  const anyLiveMember = rows.some((r) => LIVE_MEMBER_STATES.has(r.state));
  const nextActionStored = meta?.next_action ?? null;
  // 2026-09-23: on top of the WP-7 residue gate, none-leading filler and
  // agent-work asks are suppressed at this single read point — they must
  // never paint Needs You / Waiting even when a live member keeps them
  // actionable (the stored record itself is untouched).
  const nextActionActionable =
    nextActionStored !== null &&
    !isNextActionSuppressed(nextActionStored) &&
    (anyLiveMember || pending.count > 0 || anchor.state === 'done');
  const nextAction = nextActionActionable ? nextActionStored : null;
  // t-3 (2026-09-18): conversation_meta.next_action is the worker's own
  // "you still have to do X" note (task_complete.py --next, written from a
  // NEXT ACTIONS block's first You step) — its presence IS the LLM-response
  // signal that the operator must act, so it feeds the needs-you family the
  // same way deriveThreadStatus already reads viewedAt/pendingInputCount.
  // WP-8 adds the signal's freshness: meta.updated_at is the closest the
  // schema has to a next_action write time (no per-field timestamp).
  // Scheduled-visibility (2026-11-04): copy input.scheduled into the
  // ThreadStatusTask row; call readScheduledArms(conversationId), drop rows
  // whose crId appears in any member's scheduled markers (armed OR resolved),
  // pass the survivors as the 6th arg. Do NOT add fields to ConversationSummaryRow.
  const memberCrIds = new Set<string>();
  for (const row of rows) {
    const sched = statusInputs.get(row.task_id)?.scheduled;
    if (sched?.crId) memberCrIds.add(sched.crId);
  }
  const fsArms = readScheduledArms(conversationId);
  const survivorArms = fsArms.filter((arm) => arm.crId === null || !memberCrIds.has(arm.crId));
  const scheduledArmsForDerive = survivorArms.map((arm) => ({ armed: true, next_check_ms: arm.nextCheckMs }));
  const derived = deriveThreadStatus(
    rows.map((row) => {
      const input = statusInputs.get(row.task_id);
      const sched = input?.scheduled;
      return {
        task_id: row.task_id,
        state: row.state,
        created_at: row.created_at,
        updated_at: row.updated_at,
        retried_by: row.retried_by ?? null,
        failure_code: input?.failure_code ?? null,
        completed_at: input?.completed_at ?? null,
        waiting: waitingIds.has(row.task_id),
        // crId is dedup glue only — the derive input is {armed, next_check_ms} (§0).
        scheduled: sched === undefined ? undefined : { armed: sched.armed, next_check_ms: sched.next_check_ms },
      };
    }),
    viewedAt,
    pending.count,
    now,
    {
      nextActionPending: nextAction !== null,
      newestPendingAskMs: pending.newestMs,
      nextActionWrittenMs: meta === undefined ? null : Date.parse(meta.updated_at),
      staleMs: needsYouStaleMs,
    },
    scheduledArmsForDerive
  );
  // D4: a system handoff turn has no user origination IN the conversation, so
  // `latest_request_text` skips it — a run of them, not just the head (rows
  // are newest-first). Machine-authored turns were exactly `system` and the
  // retired `orchestration` origin (2026-10-28); with the retirement the
  // system handoff is the only origin this pick ever skips. The root is the
  // fallback — it is always an operator or skill task.
  const latestNonSystem = rows.find((row) => taskOrigins.get(row.task_id) !== SYSTEM_TURN_ORIGIN) ?? root;
  return {
    conversation_id: conversationId,
    task_count: rows.length,
    request_text: root.request_text,
    latest_request_text: latestNonSystem.request_text,
    result_summary: firstNonNull(rows, 'result_summary'),
    state: anchor.state,
    routed_to: firstNonNull(rows, 'routed_to'),
    created_at: oldest.created_at,
    updated_at: lastUpdate,
    latest_task_id: anchor.task_id,
    pending_input_count: pending.count,
    title: meta?.title ?? null,
    recap: meta?.recap ?? null,
    next_action: nextAction,
    next_action_suppressed: anyLiveMember,
    latest_step: null,
    status: derived.status,
    status_rank: derived.status_rank,
    band: derived.band,
    viewed_at: viewedAt,
    answer_landed_at: derived.answer_landed_at,
    failed_unresolved: derived.failed_unresolved,
    queued_count: derived.queued_count,
    orchestration_active: false,
    feedback_about: root.feedback_about ?? null,
    source: root.source,
    skill: root.skill ?? null,
    pinned_at: meta?.pinned_at ?? null,
  };
}

/** Every task of one conversation, reading order (`created_at ASC, task_id
 * ASC`) IS the conversation — tenant-scoped like every other reader here. */
export function listConversationTasks(
  db: Database.Database,
  tenantId: string,
  conversationId: string
): TaskRow[] {
  return db
    .prepare(
      'SELECT * FROM tasks WHERE tenant_id = ? AND conversation_id = ? ORDER BY created_at ASC, task_id ASC'
    )
    .all(tenantId, conversationId) as TaskRow[];
}

/** The thread a reader RENDERS or SUMMARIZES: listConversationTasks minus
 *  housekeeping cards (HOUSEKEEPING_CARD_SKILLS) and Glance-answered tasks, so
 *  neither moves a thread's count, status, recency or text. Empty when the
 *  conversation holds only such rows — callers treat that exactly like an
 *  unknown id. Write-side and sweep callers keep the raw listConversationTasks. */
export function listVisibleConversationTasks(
  db: Database.Database,
  tenantId: string,
  conversationId: string
): TaskRow[] {
  return db
    .prepare(
      `SELECT * FROM tasks WHERE tenant_id = ? AND conversation_id = ? AND NOT ${hiddenTurnSql('tasks')}
       ORDER BY created_at ASC, task_id ASC`
    )
    .all(tenantId, conversationId) as TaskRow[];
}

/** listVisibleConversationTasks for many conversations in ONE statement
 *  (relay speed RS1): same hidden-turn filter (housekeeping cards +
 *  Glance-answered tasks), same per-conversation order
 *  (created_at ASC, task_id ASC); the caller groups by conversation_id. */
function listVisibleTasksOfConversations(
  db: Database.Database,
  tenantId: string,
  conversationIds: readonly string[]
): TaskRow[] {
  if (conversationIds.length === 0) return [];
  return db
    .prepare(
      `SELECT * FROM tasks WHERE tenant_id = ? AND conversation_id IN (SELECT value FROM json_each(?))
         AND NOT ${hiddenTurnSql('tasks')}
       ORDER BY created_at ASC, task_id ASC`
    )
    .all(tenantId, JSON.stringify(conversationIds)) as TaskRow[];
}

/** One Glance line (operator decision 2026-11-10; contract ST-4). */
export interface GlanceLine { task_id: string; question: string; answer: string; at: string; event_id: number; }

/** Each Glance-answered task of a conversation, attached to the turn it
 *  describes: its payload's glance_for when that names one of `turnsAsc`, else
 *  (rows written before glance_for existed) the newest turn that was live when
 *  the answer was given, else the newest turn created at or before it.
 *  `turnsAsc` is listVisibleConversationTasks' output (created_at ASC). Each
 *  turn's lines are in answer-time order. Times compare via Date.parse — the
 *  python writers stamp +00:00 microseconds, the TS writers Z milliseconds. */
export function glanceLinesByTurn(
  db: Database.Database,
  tenantId: string,
  conversationId: string,
  turnsAsc: readonly TaskRow[]
): Map<string, GlanceLine[]> {
  const out = new Map<string, GlanceLine[]>();
  if (turnsAsc.length === 0) return out;
  const rows = db
    .prepare(
      `SELECT t.task_id, t.request_text, t.result_summary, e.payload_json, e.ts, e.event_id
       FROM tasks t JOIN events e ON e.task_id = t.task_id AND e.tenant_id = t.tenant_id
       WHERE t.tenant_id = ? AND t.conversation_id = ? AND t.state = 'done'
         AND e.kind = 'task.completed' AND e.payload_json LIKE '%"glance"%'
       ORDER BY e.event_id ASC`
    )
    .all(tenantId, conversationId) as Array<{
      task_id: string;
      request_text: string;
      result_summary: string | null;
      payload_json: string;
      ts: string;
      event_id: number;
    }>;
  const seen = new Set<string>();
  const found: Array<{ task_id: string; question: string; answer: string; at: string; glanceFor: string | null; event_id: number }> = [];
  for (const row of rows) {
    if (seen.has(row.task_id)) continue;
    let payload: unknown;
    try {
      payload = JSON.parse(row.payload_json);
    } catch {
      continue;
    }
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) continue;
    const p = payload as Record<string, unknown>;
    if (p.glance !== true) continue;
    seen.add(row.task_id);
    const question = (row.request_text ?? '').trim();
    if (question === '') continue;
    found.push({
      task_id: row.task_id,
      question,
      answer: row.result_summary ?? '',
      at: row.ts,
      event_id: row.event_id,
      glanceFor: typeof p.glance_for === 'string' ? p.glance_for : null,
    });
  }
  if (found.length === 0) return out;
  const endOf = new Map<string, number>();
  const ended = turnsAsc.filter((t) => !LIVE_MEMBER_STATES.has(t.state)).map((t) => t.task_id);
  if (ended.length > 0) {
    const ends = db
      .prepare(
        `SELECT task_id, MIN(ts) AS ts FROM events
         WHERE tenant_id = ? AND task_id IN (SELECT value FROM json_each(?))
           AND kind IN ('task.completed','task.failed','task.cancelled')
         GROUP BY task_id`
      )
      .all(tenantId, JSON.stringify(ended)) as Array<{ task_id: string; ts: string }>;
    for (const e of ends) endOf.set(e.task_id, Date.parse(e.ts));
  }
  const turnIds = new Set(turnsAsc.map((t) => t.task_id));
  for (const g of found) {
    const atMs = Date.parse(g.at);
    let target: string | null = null;
    if (g.glanceFor !== null && turnIds.has(g.glanceFor)) {
      target = g.glanceFor;
    } else {
      const before = turnsAsc.filter((t) => Date.parse(t.created_at) <= atMs);
      let pick: TaskRow | undefined;
      for (const t of before) {
        const live = LIVE_MEMBER_STATES.has(t.state);
        const endMs = endOf.get(t.task_id);
        if (live || (endMs !== undefined && endMs > atMs)) pick = t;
      }
      if (pick === undefined && before.length > 0) pick = before[before.length - 1];
      if (pick !== undefined) target = pick.task_id;
    }
    if (target === null) continue;
    const list = out.get(target) ?? [];
    list.push({ task_id: g.task_id, question: g.question, answer: g.answer, at: g.at, event_id: g.event_id });
    out.set(target, list);
  }
  for (const list of out.values()) {
    list.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || (a.task_id < b.task_id ? -1 : a.task_id > b.task_id ? 1 : 0));
  }
  return out;
}

export interface ListConversationsOptions {
  limit?: number;
  /** v14: the status clock — defaults to the real clock. */
  now?: Date;
  /** WP-8: the needs-you decay window — config needs_you_stale_ms. */
  needsYouStaleMs?: number;
}

/** One summary row per conversation, newest first by `(updated_at DESC,
 * conversation_id DESC)`. `pending_input_count` and each pending ask's
 * freshness come from one tenant-scoped input_requests query, folded onto the
 * same grouping. */
export function listConversations(
  db: Database.Database,
  tenantId: string,
  options: ListConversationsOptions = {}
): ConversationSummaryRow[] {
  const limit = options.limit ?? 100;
  const now = options.now ?? new Date();
  const staleMs = options.needsYouStaleMs ?? NEEDS_YOU_STALE_MS;
  const rows = listTasks(db, tenantId, { limit: 500, excludeHousekeeping: true });
  const groups = groupByConversation(rows);
  const taskToConversation = new Map<string, string>();
  for (const row of rows) taskToConversation.set(row.task_id, row.conversation_id);
  const pendingInfo = new Map<string, PendingAskInfo>();
  const pendingRows = db
    .prepare("SELECT task_id, created_at FROM input_requests WHERE tenant_id = ? AND status = 'pending'")
    .all(tenantId) as Array<{ task_id: string; created_at: string }>;
  for (const { task_id: taskId, created_at: createdAt } of pendingRows) {
    const conversationId = taskToConversation.get(taskId);
    if (conversationId === undefined) continue;
    const info = pendingInfo.get(conversationId) ?? { count: 0, newestMs: null };
    info.count += 1;
    const ms = Date.parse(createdAt);
    if (!Number.isNaN(ms) && (info.newestMs === null || ms > info.newestMs)) info.newestMs = ms;
    pendingInfo.set(conversationId, info);
  }
  const metas = listConversationMeta(db, tenantId);
  const statusInputs = taskStatusInputsFor(db, tenantId, rows.map((row) => row.task_id));
  const taskOrigins = turnOriginsByTaskId(db, tenantId, rows.map((row) => row.task_id));
  const summaries = [...groups.entries()].map(([conversationId, groupRows]) =>
    summarizeConversation(
      conversationId,
      groupRows,
      pendingInfo.get(conversationId) ?? { count: 0, newestMs: null },
      metas.get(conversationId),
      statusInputs,
      now,
      staleMs,
      taskOrigins
    )
  );
  summaries.sort((a, b) => {
    if (a.updated_at !== b.updated_at) return a.updated_at > b.updated_at ? -1 : 1;
    return a.conversation_id > b.conversation_id ? -1 : 1;
  });
  const sliced = summaries.slice(0, limit);
  const taskIds = sliced.map((row) => row.latest_task_id);
  const stepByTaskId = latestStepsFor(db, tenantId, taskIds);
  return sliced.map((row) => ({
    ...row,
    latest_step: stepByTaskId.get(row.latest_task_id) ?? null,
  }));
}

/** Search-term filter shared by countConversations and listConversationsPage:
 * whitespace-tokenized terms, AND across terms, each term a LIKE-OR across
 * tasks.request_text, tasks.transcript, tasks.result_summary, conversation_meta.title and
 * conversation_meta.recap — all contains-match (likeTerm's `%` wrap) under
 * ESCAPE '!' so literal `%`/`_`/`!` never widen a search. Returns the AND-
 * clauses and their params, or null when q is absent/whitespace-only
 * (unfiltered). Callers add the LEFT JOIN on conversation_meta — a
 * conversation may have no meta row, so NULL meta fields simply don't match. */
function conversationSearchFilter(q: string | null | undefined): {
  andClauses: string;
  params: string[];
} | null {
  const terms = likeSearchTerms(q);
  if (terms.length === 0) return null;
  const orClause =
    `(tasks.request_text LIKE ? ESCAPE '!'
     OR tasks.transcript LIKE ? ESCAPE '!'
     OR tasks.result_summary LIKE ? ESCAPE '!'
     OR conversation_meta.title LIKE ? ESCAPE '!'
     OR conversation_meta.recap LIKE ? ESCAPE '!')`;
  return {
    andClauses: terms.map(() => `AND ${orClause}`).join('\n  '),
    params: terms.flatMap((t) => [t, t, t, t, t]),
  };
}

/** Total conversations for the tenant — the same universe (every
 * conversation_id on the tenant's tasks) the paged reader below walks, and
 * the `total` GET /conversations always returns (vi-19787afc4b2e). With `q`
 * the count is the FILTERED universe (archive search, 2026-09-15). */
export function countConversations(
  db: Database.Database,
  tenantId: string,
  q?: string | null
): number {
  const filter = conversationSearchFilter(q);
  if (filter === null) {
    const row = db
      .prepare(
        `SELECT COUNT(DISTINCT conversation_id) AS n FROM tasks
         WHERE tenant_id = ? AND NOT ${hiddenTurnSql('tasks')}`
      )
      .get(tenantId) as { n: number };
    return row.n;
  }
  const row = db
    .prepare(
      `SELECT COUNT(DISTINCT tasks.conversation_id) AS n
       FROM tasks
       LEFT JOIN conversation_meta
         ON conversation_meta.conversation_id = tasks.conversation_id
        AND conversation_meta.tenant_id = tasks.tenant_id
       WHERE tasks.tenant_id = ? AND NOT ${hiddenTurnSql('tasks')}
       ${filter.andClauses}`
    )
    .get(tenantId, ...filter.params) as { n: number };
  return row.n;
}

export interface ListConversationsPageOptions {
  limit?: number;
  offset?: number;
  q?: string | null;
  /** v14: the status clock — defaults to the real clock. */
  now?: Date;
  /** WP-8: the needs-you decay window — config needs_you_stale_ms. */
  needsYouStaleMs?: number;
}

/**
 * One page of conversation summaries, newest first by `(MAX(updated_at) DESC,
 * conversation_id DESC)` — the same ordering rule listConversations applies in
 * TypeScript, here expressed in SQL so OFFSET can page it. Page identities
 * come from ONE grouped query; each page entry is then summarized from its
 * visible task list (listVisibleConversationTasks + summarizeConversation) — correct at
 * any depth, where listConversations' 500-task grouping window cannot express
 * an offset honestly (why this reader exists, vi-19787afc4b2e). No
 * `conversation_id <> ''` guard: the column is always written explicitly
 * (CONTRACTS.md), and omitting it keeps this query's universe identical to
 * listConversations'.
 */
export function listConversationsPage(
  db: Database.Database,
  tenantId: string,
  options: ListConversationsPageOptions = {}
): ConversationSummaryRow[] {
  const limit = options.limit ?? 20;
  const offset = options.offset ?? 0;
  const q = options.q ?? null;
  const filter = conversationSearchFilter(q);
  const pageIds = (
    filter === null
      ? (db
          .prepare(
            `SELECT conversation_id FROM tasks
             WHERE tenant_id = ? AND NOT ${hiddenTurnSql('tasks')}
             GROUP BY conversation_id
             ORDER BY MAX(updated_at) DESC, conversation_id DESC
             LIMIT ? OFFSET ?`
          )
          .all(tenantId, limit, offset) as Array<{ conversation_id: string }>)
      : (db
          .prepare(
            `SELECT tasks.conversation_id
             FROM tasks
             LEFT JOIN conversation_meta
               ON conversation_meta.conversation_id = tasks.conversation_id
              AND conversation_meta.tenant_id = tasks.tenant_id
             WHERE tasks.tenant_id = ? AND NOT ${hiddenTurnSql('tasks')}
             ${filter.andClauses}
             GROUP BY tasks.conversation_id
             ORDER BY MAX(tasks.updated_at) DESC, tasks.conversation_id DESC
             LIMIT ? OFFSET ?`
          )
          .all(tenantId, ...filter.params, limit, offset) as Array<{ conversation_id: string }>)
  ).map((row) => row.conversation_id);
  if (pageIds.length === 0) return [];
  // Pending counts + freshness: ONE page-scoped join instead of N
  // per-conversation scans. newestMs feeds the WP-8 needs-you decay.
  const placeholders = pageIds.map(() => '?').join(',');
  const pendingRows = db
    .prepare(
      `SELECT t.conversation_id AS cid, COUNT(*) AS n, MAX(r.created_at) AS newest
       FROM input_requests r
       JOIN tasks t ON t.task_id = r.task_id AND t.tenant_id = r.tenant_id
       WHERE r.tenant_id = ? AND r.status = 'pending'
         AND t.conversation_id IN (${placeholders})
       GROUP BY t.conversation_id`
    )
    .all(tenantId, ...pageIds) as Array<{ cid: string; n: number; newest: string | null }>;
  const pendingInfo = new Map<string, PendingAskInfo>();
  for (const row of pendingRows) {
    const ms = row.newest === null ? Number.NaN : Date.parse(row.newest);
    pendingInfo.set(row.cid, { count: row.n, newestMs: Number.isNaN(ms) ? null : ms });
  }
  const metas = listConversationMeta(db, tenantId);
  const now = options.now ?? new Date();
  const staleMs = options.needsYouStaleMs ?? NEEDS_YOU_STALE_MS;
  const tasksByConversation = new Map<string, TaskRow[]>(
    pageIds.map((conversationId) => [conversationId, listVisibleConversationTasks(db, tenantId, conversationId)])
  );
  const statusInputs = taskStatusInputsFor(
    db,
    tenantId,
    [...tasksByConversation.values()].flat().map((task) => task.task_id)
  );
  const taskOrigins = turnOriginsByTaskId(
    db,
    tenantId,
    [...tasksByConversation.values()].flat().map((task) => task.task_id)
  );
  const summaries = pageIds.map((conversationId) => {
    const tasksAsc = tasksByConversation.get(conversationId) ?? [];
    return summarizeConversation(
      conversationId,
      [...tasksAsc].reverse(),
      pendingInfo.get(conversationId) ?? { count: 0, newestMs: null },
      metas.get(conversationId),
      statusInputs,
      now,
      staleMs,
      taskOrigins
    );
  });
  const stepByTaskId = latestStepsFor(db, tenantId, summaries.map((row) => row.latest_task_id));
  return summaries.map((row) => ({
    ...row,
    latest_step: stepByTaskId.get(row.latest_task_id) ?? null,
  }));
}

/** latest_step enrichment shared by listConversations and
 * listConversationsPage — one copy of the newest-task.progress-per-
 * conversation rule. Keys are the given latest_task_ids; absent → null. */
function latestStepsFor(
  db: Database.Database,
  tenantId: string,
  latestTaskIds: string[]
): Map<string, string | null> {
  const stepByTaskId = new Map<string, string | null>();
  if (latestTaskIds.length === 0) return stepByTaskId;
  const placeholders = latestTaskIds.map(() => '?').join(',');
  // Newest-first so the first row seen per task_id is its max(event_id) —
  // avoids a correlated subquery for the same result.
  const stepRows = db
    .prepare(
      `SELECT task_id, payload_json FROM events
       WHERE tenant_id = ? AND kind = 'task.progress' AND task_id IN (${placeholders})
       ORDER BY event_id DESC`
    )
    .all(tenantId, ...latestTaskIds) as Array<{ task_id: string; payload_json: string }>;
  for (const { task_id: taskId, payload_json: payloadJson } of stepRows) {
    if (stepByTaskId.has(taskId)) continue;
    let step: string | null = null;
    try {
      const parsed = JSON.parse(payloadJson) as { step?: unknown };
      // Phase B: a steer/landing marker is not a work step — look past it to
      // the task's newest real progress event.
      if (isSteerMarker(parsed)) continue;
      step = typeof parsed.step === 'string' ? parsed.step : null;
    } catch {
      step = null;
    }
    stepByTaskId.set(taskId, step);
  }
  return stepByTaskId;
}

/** Per-task inputs the thread-status rule reads from events (v14): the
 *  newest task.completed event time and the newest task.failed event's
 *  payload `code`. */
export interface TaskStatusInput {
  failure_code: string | null;
  completed_at: string | null;
  /** Phase B (§2.3): the task's newest steer marker says queued / queued-instead. */
  waiting?: boolean;
  /** Scheduled-visibility (2026-11-04): armed scheduled callback for this task. */
  scheduled?: { armed: boolean; next_check_ms: number | null; crId: string | null };
}

const STATUS_INPUT_CHUNK = 400;

/** S2 can-fail neuter flag (the lane-ledger-sync.ts:77-88 technique): a
 *  runtime flag the compiler cannot fold. true ONLY for the S2 can-fail
 *  proof — it bypasses the scheduled-marker scan below (the S2-L tests go
 *  red). Shipped value false; never true outside the proof. */
const CANFAIL_S2_SCHEDULED_SCAN_NEUTER = false;

/** One query per 400 task ids, newest event last (event_id ASC), so the last
 *  row seen per kind wins. Tasks with neither event are absent from the map. */
export function taskStatusInputsFor(
  db: Database.Database,
  tenantId: string,
  taskIds: readonly string[]
): Map<string, TaskStatusInput> {
  const inputs = new Map<string, TaskStatusInput>();
  for (let i = 0; i < taskIds.length; i += STATUS_INPUT_CHUNK) {
    const chunk = taskIds.slice(i, i + STATUS_INPUT_CHUNK);
    const placeholders = chunk.map(() => '?').join(',');
    const events = db
      .prepare(
        `SELECT task_id, kind, payload_json, ts FROM events
         WHERE tenant_id = ? AND kind IN ('task.completed', 'task.failed') AND task_id IN (${placeholders})
         ORDER BY event_id ASC`
      )
      .all(tenantId, ...chunk) as Array<{ task_id: string; kind: string; payload_json: string; ts: string }>;
    for (const event of events) {
      const input = inputs.get(event.task_id) ?? { failure_code: null, completed_at: null };
      if (event.kind === 'task.completed') {
        input.completed_at = event.ts;
      } else {
        let code: string | null = null;
        try {
          const parsed: unknown = JSON.parse(event.payload_json);
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const value = (parsed as Record<string, unknown>)['code'];
            code = typeof value === 'string' ? value : null;
          }
        } catch {
          code = null;
        }
        input.failure_code = code;
      }
      inputs.set(event.task_id, input);
    }
    // Phase B (§2.3 WAITING rule): each task's NEWEST steer/landing marker,
    // picked by contracts.ts newestSteerMarker (the one TS derivation). LIKE
    // only pre-filters (json_extract would throw on a malformed payload).
    const markerRows = db
      .prepare(
        `SELECT task_id, payload_json FROM events
         WHERE tenant_id = ? AND kind = 'task.progress' AND task_id IN (${placeholders})
           AND ${STEER_MARKER_PREFILTER_SQL}
         ORDER BY event_id ASC`
      )
      .all(tenantId, ...chunk) as Array<{ task_id: string; payload_json: string }>;
    const markerPayloads = new Map<string, unknown[]>();
    for (const row of markerRows) {
      let payload: unknown = null;
      try {
        payload = JSON.parse(row.payload_json);
      } catch {
        payload = null;
      }
      const list = markerPayloads.get(row.task_id) ?? [];
      list.push(payload);
      markerPayloads.set(row.task_id, list);
    }
    for (const [taskId, payloads] of markerPayloads) {
      const newest = newestSteerMarker(payloads);
      if (newest === null) continue;
      const input = inputs.get(taskId) ?? { failure_code: null, completed_at: null };
      input.waiting = isWaitingMarker(newest);
      inputs.set(taskId, input);
    }
    // Follow-ups v2 (schema v26): a follow-up the engine still holds (not
    // yet picked up / answered / removed), or one it could not deliver (it
    // waits for the operator's Retry), sits behind the running work — it
    // never anchors the chip as "Received — deciding where it goes".
    const openFollowups = db
      .prepare(
        `SELECT task_id FROM followups
         WHERE tenant_id = ? AND task_id IN (${placeholders})
           AND (state = 'failed' OR state NOT IN (${[...FOLLOWUP_TERMINAL_STATES].map((st) => `'${st}'`).join(', ')}))`
      )
      .all(tenantId, ...chunk) as Array<{ task_id: string }>;
    for (const row of openFollowups) {
      const input = inputs.get(row.task_id) ?? { failure_code: null, completed_at: null };
      input.waiting = true;
      inputs.set(row.task_id, input);
    }
    // Scheduled-visibility (2026-11-04): each task's NEWEST scheduled marker.
    // LIKE pre-filters; parse-then-decide newest-wins per task →
    // input.scheduled = {armed, next_check_ms} (armed = callback payload newest;
    // resolved wins → armed false; next_check_ms = Date.parse(next_check_at), NaN → null).
    const scheduledRows = CANFAIL_S2_SCHEDULED_SCAN_NEUTER
      ? []
      : db
      .prepare(
        `SELECT task_id, payload_json FROM events
         WHERE tenant_id = ? AND kind = 'task.progress' AND task_id IN (${placeholders})
           AND (payload_json LIKE '%"scheduled_callback"%' OR payload_json LIKE '%"scheduled_resolved"%')
         ORDER BY event_id ASC`
      )
      .all(tenantId, ...chunk) as Array<{ task_id: string; payload_json: string }>;
    const newestScheduled = new Map<string, unknown>();
    for (const row of scheduledRows) {
      let payload: unknown = null;
      try {
        payload = JSON.parse(row.payload_json);
      } catch {
        payload = null;
      }
      if (payload !== null && typeof payload === 'object' && !Array.isArray(payload)) {
        const rec = payload as Record<string, unknown>;
        if ('scheduled_callback' in rec || 'scheduled_resolved' in rec) {
          newestScheduled.set(row.task_id, payload);
        }
      }
    }
    for (const [taskId, payload] of newestScheduled) {
      const input = inputs.get(taskId) ?? { failure_code: null, completed_at: null };
      const rec = payload as Record<string, unknown>;
      if ('scheduled_resolved' in rec) {
        const cb = rec['scheduled_resolved'] as Record<string, unknown> | undefined;
        const crId = cb && typeof cb['id'] === 'string' ? cb['id'] : null;
        input.scheduled = { armed: false, next_check_ms: null, crId };
      } else if ('scheduled_callback' in rec) {
        const cb = rec['scheduled_callback'] as Record<string, unknown> | undefined;
        const nextCheckAt = cb && typeof cb['next_check_at'] === 'string' ? cb['next_check_at'] : null;
        const nextCheckMs = nextCheckAt ? Date.parse(nextCheckAt) : null;
        const crId = cb && typeof cb['id'] === 'string' ? cb['id'] : null;
        input.scheduled = { armed: true, next_check_ms: Number.isNaN(nextCheckMs ?? Number.NaN) ? null : nextCheckMs, crId };
      }
      inputs.set(taskId, input);
    }
  }
  return inputs;
}

/** One conversation's summary from its FULL task list — the detail endpoint's
 *  and the share view's reader (v14). undefined when the conversation has no
 *  task under this tenant. */
export function summarizeConversationById(
  db: Database.Database,
  tenantId: string,
  conversationId: string,
  now: Date = new Date(),
  needsYouStaleMs: number = NEEDS_YOU_STALE_MS
): ConversationSummaryRow | undefined {
  const tasksAsc = listVisibleConversationTasks(db, tenantId, conversationId);
  if (tasksAsc.length === 0) return undefined;
  const taskIds = new Set(tasksAsc.map((task) => task.task_id));
  const pendingRows = db
    .prepare("SELECT task_id, created_at FROM input_requests WHERE tenant_id = ? AND status = 'pending'")
    .all(tenantId) as Array<{ task_id: string; created_at: string }>;
  const pending: PendingAskInfo = { count: 0, newestMs: null };
  for (const row of pendingRows) {
    if (!taskIds.has(row.task_id)) continue;
    pending.count += 1;
    const ms = Date.parse(row.created_at);
    if (!Number.isNaN(ms) && (pending.newestMs === null || ms > pending.newestMs)) pending.newestMs = ms;
  }
  return summarizeConversation(
    conversationId,
    [...tasksAsc].reverse(),
    pending,
    getConversationMeta(db, tenantId, conversationId),
    taskStatusInputsFor(db, tenantId, [...taskIds]),
    now,
    needsYouStaleMs,
    turnOriginsByTaskId(db, tenantId, [...taskIds])
  );
}

/** Candidate superset for the Recent view: a thread updated within 24 h, one
 *  with a live task, an unretried failure or a pending ask, a thread with a
 *  done task that was never viewed or was viewed within the hour, or one
 *  whose done task was updated or completed after its view. A pinned thread (v29, conversation_meta.pinned_at set) is always a candidate. The status rule
 *  then decides. Named parameters: @tenant, @recentCutoff, @viewedCutoff.
 *  Done-after-view is decided from two aggregates (the newest done-task update, and the newest task.completed event of a done task), never a per-conversation correlated scan: that form was O(conversations x tasks), ~300 ms on 1.6k tasks (relay speed RS1, 2026-10-21). */
export const RECENT_CANDIDATES_SQL = `WITH conv AS (
  SELECT conversation_id AS cid,
         MAX(updated_at) AS last_update,
         SUM(CASE WHEN state IN (${LIVE_STATE_SQL_LIST}) THEN 1 ELSE 0 END) AS live_n,
         SUM(CASE WHEN state IN ('failed','transcribe_failed') AND retried_by IS NULL THEN 1 ELSE 0 END) AS failed_n,
         SUM(CASE WHEN state = 'done' THEN 1 ELSE 0 END) AS done_n,
         MAX(CASE WHEN state = 'done' THEN updated_at END) AS done_last_update
  FROM tasks
  WHERE tenant_id = @tenant AND NOT ${housekeepingCardSql('tasks')}
  GROUP BY conversation_id
),
done_completed AS (
  SELECT d.conversation_id AS cid, MAX(e.ts) AS last_completed
  FROM events e
  JOIN tasks d ON d.task_id = e.task_id AND d.tenant_id = e.tenant_id
  WHERE e.tenant_id = @tenant AND e.kind = 'task.completed' AND d.state = 'done'
    AND NOT ${housekeepingCardSql('d')}
  GROUP BY d.conversation_id
)
SELECT conv.cid AS conversation_id
FROM conv
LEFT JOIN conversation_meta m ON m.conversation_id = conv.cid AND m.tenant_id = @tenant
LEFT JOIN done_completed dc ON dc.cid = conv.cid
WHERE conv.last_update >= @recentCutoff
   OR conv.live_n > 0
   OR conv.failed_n > 0
   OR (conv.done_n > 0 AND (m.viewed_at IS NULL OR m.viewed_at >= @viewedCutoff))
   OR (conv.done_n > 0 AND (conv.done_last_update > m.viewed_at OR dc.last_completed > m.viewed_at))
   OR m.pinned_at IS NOT NULL
   OR conv.cid IN (
        SELECT t.conversation_id FROM input_requests r
        JOIN tasks t ON t.task_id = r.task_id AND t.tenant_id = r.tenant_id
        WHERE r.tenant_id = @tenant AND r.status = 'pending')`;

export interface ListRecentConversationsOptions {
  /** The windows' and the status rule's clock — defaults to the real clock. */
  now?: Date;
  /** WP-8: the needs-you decay window — config needs_you_stale_ms. */
  needsYouStaleMs?: number;
}

/**
 * The Recent view (v14): every thread whose status band is live or history (v29: plus every pinned thread, whatever its band),
 * sorted by status rank, then newest update, then conversation_id — with NO
 * row cap, so an unviewed answer of any age is never lost to a limit.
 * RECENT_CANDIDATES_SQL selects a superset; each candidate is summarized from
 * its visible task list (hiddenTurnSql) and the band decides.
 */
export function listRecentConversations(
  db: Database.Database,
  tenantId: string,
  options: ListRecentConversationsOptions = {}
): ConversationSummaryRow[] {
  const now = options.now ?? new Date();
  const staleMs = options.needsYouStaleMs ?? NEEDS_YOU_STALE_MS;
  const candidates = db
    .prepare(RECENT_CANDIDATES_SQL)
    .all({
      tenant: tenantId,
      recentCutoff: new Date(now.getTime() - RECENT_WINDOW_MS).toISOString(),
      viewedCutoff: new Date(now.getTime() - VIEWED_WINDOW_MS).toISOString(),
    }) as Array<{ conversation_id: string }>;
  if (candidates.length === 0) return [];
  const tasksByConversation = new Map<string, TaskRow[]>();
  for (const { conversation_id: conversationId } of candidates) tasksByConversation.set(conversationId, []);
  const conversationByTask = new Map<string, string>();
  for (const task of listVisibleTasksOfConversations(db, tenantId, [...tasksByConversation.keys()])) {
    tasksByConversation.get(task.conversation_id)?.push(task);
    conversationByTask.set(task.task_id, task.conversation_id);
  }
  const pendingInfo = new Map<string, PendingAskInfo>();
  const pendingRows = db
    .prepare("SELECT task_id, created_at FROM input_requests WHERE tenant_id = ? AND status = 'pending'")
    .all(tenantId) as Array<{ task_id: string; created_at: string }>;
  for (const { task_id: taskId, created_at: createdAt } of pendingRows) {
    const conversationId = conversationByTask.get(taskId);
    if (conversationId === undefined) continue;
    const info = pendingInfo.get(conversationId) ?? { count: 0, newestMs: null };
    info.count += 1;
    const ms = Date.parse(createdAt);
    if (!Number.isNaN(ms) && (info.newestMs === null || ms > info.newestMs)) info.newestMs = ms;
    pendingInfo.set(conversationId, info);
  }
  const metas = listConversationMeta(db, tenantId);
  const statusInputs = taskStatusInputsFor(db, tenantId, [...conversationByTask.keys()]);
  const taskOrigins = turnOriginsByTaskId(db, tenantId, [...conversationByTask.keys()]);
  const summaries: ConversationSummaryRow[] = [];
  for (const [conversationId, tasksAsc] of tasksByConversation) {
    if (tasksAsc.length === 0) continue;
    const summary = summarizeConversation(
      conversationId,
      [...tasksAsc].reverse(),
      pendingInfo.get(conversationId) ?? { count: 0, newestMs: null },
      metas.get(conversationId),
      statusInputs,
      now,
      staleMs,
      taskOrigins
    );
    if (summary.band === 'live' || summary.band === 'history' || summary.pinned_at !== null) summaries.push(summary);
  }
  summaries.sort((a, b) => {
    const rankA = a.status_rank ?? Number.MAX_SAFE_INTEGER;
    const rankB = b.status_rank ?? Number.MAX_SAFE_INTEGER;
    if (rankA !== rankB) return rankA - rankB;
    if (a.updated_at !== b.updated_at) return a.updated_at > b.updated_at ? -1 : 1;
    return a.conversation_id > b.conversation_id ? -1 : 1;
  });
  const stepByTaskId = latestStepsFor(db, tenantId, summaries.map((row) => row.latest_task_id));
  return summaries.map((row) => ({
    ...row,
    latest_step: stepByTaskId.get(row.latest_task_id) ?? null,
  }));
}

/** The placeholder `request_text` a voice task carries from creation until
 * transcription completes (routes.ts's createTaskHandler). Exported so the
 * two places that need to recognize "no real content yet" — this file and
 * routes.ts's own write of the placeholder — share one literal instead of
 * two hand-copies drifting apart. */
export const VOICE_TRANSCRIBING_PLACEHOLDER = '(voice recording)';

/** request_text for a files-only task (no audio, no text): honest about
 * carrying only attachments. Exported beside VOICE_TRANSCRIBING_PLACEHOLDER
 * so routes.ts's write and the tests assert one literal. */
export const ATTACHMENTS_PLACEHOLDER = '(attachments)';

/** D4 of the WP-5 spec: the worker resource of the conversation's newest task
 * that has one, whatever that task's state — a finished conversation is still
 * steerable (handleSteer's wake path). NON-OPERATIVE: this exists only to
 * label the create response's snapshot. The operative copy the bot acts on is
 * voiceInboxConversationState in pa/src/lib/voice-inbox-ledger.ts; drift
 * between the two is cosmetic because this one decides nothing. */
export function conversationWorkerResource(
  db: Database.Database,
  tenantId: string,
  conversationId: string
): string | null {
  const row = db
    .prepare(
      `SELECT worker_resource FROM tasks
       WHERE tenant_id = ? AND conversation_id = ? AND worker_resource IS NOT NULL AND worker_resource != ''
       ORDER BY updated_at DESC, task_id DESC LIMIT 1`
    )
    .get(tenantId, conversationId) as { worker_resource: string } | undefined;
  return row ? row.worker_resource.trim() : null;
}

export interface SetConversationViewedInput {
  /** The one-time read-mark upload's time (ISO Z), honoured only when the
   *  thread has no view time at all. */
  at?: string;
  now: Date;
}

export interface ConversationViewedResult {
  changed: boolean;
  viewed_at: string | null;
}

/**
 * Record the operator's view of a thread's CURRENT answer (v14). Writes only
 * when the thread is unviewed for that answer — no view time, or one earlier
 * than the newest done task's answer-landed time — so a re-open never
 * restarts the Viewed window and a new answer makes the thread writable
 * again. `at` is honoured only when the thread has no view time; otherwise the
 * write uses `now`. A thread with no done task has nothing to view and writes
 * nothing. Throws task-not-found when the conversation has no task under this
 * tenant. conversation_meta.updated_at is written only on the row's INSERT.
 */
export function setConversationViewed(
  db: Database.Database,
  tenantId: string,
  conversationId: string,
  input: SetConversationViewedInput
): ConversationViewedResult {
  let result: ConversationViewedResult = { changed: false, viewed_at: null };
  const tx = db.transaction(() => {
    const tasksAsc = listVisibleConversationTasks(db, tenantId, conversationId);
    if (tasksAsc.length === 0) throw new LedgerError('task-not-found', 'conversation not found');
    const current = getConversationMeta(db, tenantId, conversationId)?.viewed_at ?? null;
    const done = [...tasksAsc].reverse().find((task) => task.state === 'done');
    if (done === undefined) {
      result = { changed: false, viewed_at: current };
      return;
    }
    const landedAt =
      taskStatusInputsFor(db, tenantId, [done.task_id]).get(done.task_id)?.completed_at ?? done.updated_at;
    if (current !== null && Date.parse(current) >= Date.parse(landedAt)) {
      result = { changed: false, viewed_at: current };
      return;
    }
    const value = current === null && input.at !== undefined ? input.at : input.now.toISOString();
    db.prepare(
      `INSERT OR IGNORE INTO conversation_meta (conversation_id, tenant_id, updated_at)
       VALUES (?, ?, ?)`
    ).run(conversationId, tenantId, input.now.toISOString());
    db.prepare(
      'UPDATE conversation_meta SET viewed_at = ? WHERE conversation_id = ? AND tenant_id = ?'
    ).run(value, conversationId, tenantId);
    result = { changed: true, viewed_at: value };
  });
  tx.immediate();
  return result;
}

export interface AcknowledgeConversationResult {
  changed: boolean;
  viewed_at: string;
}

/**
 * Operator closure for a stored `next_action` the system can never observe
 * completing (waiting-band cleanup, 2026-09-23 — the PWA's Acknowledge row):
 * clears `conversation_meta.next_action` and re-stamps `viewed_at` to `now`,
 * unconditionally. Touching ONLY the meta row is the contract — no input
 * request, task state or event moves; a thread whose needs-you comes from a
 * pending ask keeps its chip (the ask owns its own affordance), and a thread
 * with no answer ignores the stamp until the next answer lands newer.
 * `changed` reports whether anything material flipped — a stored action
 * existed, or no view time was recorded yet — not whether the write ran (it
 * always does; idempotent). Throws task-not-found when the conversation has
 * no task under this tenant. conversation_meta.updated_at is written only on
 * the row's INSERT (the insert-only rule).
 */
export function acknowledgeConversation(
  db: Database.Database,
  tenantId: string,
  conversationId: string,
  now: Date
): AcknowledgeConversationResult {
  const nowIso = now.toISOString();
  let result: AcknowledgeConversationResult = { changed: false, viewed_at: nowIso };
  const tx = db.transaction(() => {
    const tasksAsc = listVisibleConversationTasks(db, tenantId, conversationId);
    if (tasksAsc.length === 0) throw new LedgerError('task-not-found', 'conversation not found');
    const prior = getConversationMeta(db, tenantId, conversationId);
    db.prepare(
      `INSERT OR IGNORE INTO conversation_meta (conversation_id, tenant_id, updated_at)
       VALUES (?, ?, ?)`
    ).run(conversationId, tenantId, nowIso);
    db.prepare(
      'UPDATE conversation_meta SET next_action = NULL, viewed_at = ? WHERE conversation_id = ? AND tenant_id = ?'
    ).run(nowIso, conversationId, tenantId);
    result = {
      changed: prior?.next_action != null || prior?.viewed_at == null,
      viewed_at: nowIso,
    };
  });
  tx.immediate();
  return result;
}

export interface ConversationPinnedResult {
  changed: boolean;
  pinned_at: string | null;
}

/**
 * Pin or unpin a conversation (schema v29, 2026-11-30) — the ONLY writer of
 * conversation_meta.pinned_at (POST /conversations/:id/pin). Pinning stamps
 * `now` once: a conversation already pinned keeps its first stamp, so the
 * newest-pin-first order never reshuffles on a repeat tap. Unpinning stores
 * NULL. Touches ONLY pinned_at: conversation_meta.updated_at is written only
 * on the row's INSERT (the insert-only rule — that stamp is the needs-you
 * freshness of a stored next_action, WP-8). `changed` reports whether the
 * stored value moved; a no-op writes nothing. Throws task-not-found when the
 * conversation has no visible task under this tenant (another tenant's id
 * included).
 */
export function setConversationPinned(
  db: Database.Database,
  tenantId: string,
  conversationId: string,
  pinned: boolean,
  now: Date
): ConversationPinnedResult {
  const nowIso = now.toISOString();
  let result: ConversationPinnedResult = { changed: false, pinned_at: null };
  const tx = db.transaction(() => {
    const tasksAsc = listVisibleConversationTasks(db, tenantId, conversationId);
    if (tasksAsc.length === 0) throw new LedgerError('task-not-found', 'conversation not found');
    const current = getConversationMeta(db, tenantId, conversationId)?.pinned_at ?? null;
    if (pinned) {
      if (current !== null) {
        result = { changed: false, pinned_at: current };
        return;
      }
      db.prepare(
        `INSERT OR IGNORE INTO conversation_meta (conversation_id, tenant_id, updated_at)
         VALUES (?, ?, ?)`
      ).run(conversationId, tenantId, nowIso);
      db.prepare(
        'UPDATE conversation_meta SET pinned_at = ? WHERE conversation_id = ? AND tenant_id = ?'
      ).run(nowIso, conversationId, tenantId);
      result = { changed: true, pinned_at: nowIso };
      return;
    }
    if (current === null) {
      result = { changed: false, pinned_at: null };
      return;
    }
    db.prepare(
      'UPDATE conversation_meta SET pinned_at = NULL WHERE conversation_id = ? AND tenant_id = ?'
    ).run(conversationId, tenantId);
    result = { changed: true, pinned_at: null };
  });
  tx.immediate();
  return result;
}

// --- Conversation forks + title rename (schema v30, 2026-12-07) ---------------

export interface ForkSeed {
  /** The parent conversation's id ('vi-<12 hex>'). */
  from: string;
  /** The operator's title for the fork, already trimmed and length-checked. */
  title: string;
}

/**
 * v30: seeds a brand-new, self-rooted conversation as a FORK of `seed.from`:
 * lineage, the operator's title, and a copy of the parent's recap.
 *
 * Title stamps: when the operator kept the parent's title verbatim,
 * `title_updated_at` stays NULL so the fork's first answer may give the fork
 * its own name; when the operator typed a different title, the stamp is `now`
 * (the sticky gates then protect it like any operator rename). The recap copy
 * carries NO stamp, so the first answer may rewrite it freely. When the fork
 * was named differently, `recap_refresh_at` is set so the summary-refresh job
 * rewrites the copied recap for the new subject. `updated_at` is written only
 * when this call creates the row (it is the needs-you freshness of
 * next_action and must not move).
 */
export function seedForkConversation(
  db: Database.Database,
  tenantId: string,
  conversationId: string,
  seed: ForkSeed,
  nowIso: string
): { title: string; summaryRefresh: boolean } {
  const parent = getConversationMeta(db, tenantId, seed.from);
  const parentTitle = (parent?.title ?? '').trim();
  const ownTitle = seed.title.trim().slice(0, CONVERSATION_TITLE_MAX);
  const operatorNamed = ownTitle !== '' && ownTitle !== parentTitle;
  const summaryRefresh = operatorNamed;
  db.prepare(
    `INSERT OR IGNORE INTO conversation_meta (conversation_id, tenant_id, updated_at)
     VALUES (?, ?, ?)`
  ).run(conversationId, tenantId, nowIso);
  db.prepare(
    `UPDATE conversation_meta
     SET title = ?, title_updated_at = ?, recap = ?, recap_updated_at = NULL,
         forked_from = ?, recap_refresh_at = ?
     WHERE conversation_id = ? AND tenant_id = ?`
  ).run(ownTitle || null, operatorNamed ? nowIso : null, parent?.recap ?? null, seed.from, summaryRefresh ? nowIso : null, conversationId, tenantId);
  return { title: ownTitle, summaryRefresh };
}

export interface RenameConversationResult {
  changed: boolean;
  title: string;
  /** 'queued' = the conversation has a finished turn, so the recap is due for a refresh. */
  summaryRefresh: 'queued' | 'not-needed';
}

/**
 * v30: the operator renames a conversation (POST /conversations/:id/title).
 * The title is written unconditionally and stamped now — an explicit operator
 * act, never worker churn to be damped — and `recap_refresh_at` is set when
 * the conversation has at least one finished, visible turn (a conversation
 * with nothing finished has nothing to re-summarize). An unchanged title
 * writes nothing. `updated_at` is written only when this call creates the
 * row (the needs-you freshness of next_action never moves on a rename).
 */
export function renameConversation(
  db: Database.Database,
  tenantId: string,
  conversationId: string,
  title: string,
  nowIso: string
): RenameConversationResult {
  const value = title.trim().slice(0, CONVERSATION_TITLE_MAX);
  const current = (getConversationMeta(db, tenantId, conversationId)?.title ?? '').trim();
  if (current === value) return { changed: false, title: value, summaryRefresh: 'not-needed' };
  const hasClosedTurn =
    db.prepare(
      `SELECT 1 AS one FROM tasks WHERE tenant_id = ? AND conversation_id = ? AND state = 'done'
         AND NOT ${hiddenTurnSql('tasks')} LIMIT 1`
    ).get(tenantId, conversationId) !== undefined;
  db.prepare(
    `INSERT OR IGNORE INTO conversation_meta (conversation_id, tenant_id, updated_at)
     VALUES (?, ?, ?)`
  ).run(conversationId, tenantId, nowIso);
  db.prepare(
    `UPDATE conversation_meta SET title = ?, title_updated_at = ?, recap_refresh_at = ?
     WHERE conversation_id = ? AND tenant_id = ?`
  ).run(value, nowIso, hasClosedTurn ? nowIso : null, conversationId, tenantId);
  return { changed: true, title: value, summaryRefresh: hasClosedTurn ? 'queued' : 'not-needed' };
}

export interface ForkRef {
  /** The parent conversation's id. */
  conversationId: string;
  /** The parent's CURRENT stored title; null when it has none. */
  title: string | null;
}

/** v30: the fork lineage of one conversation — undefined when it is not a fork. */
export function forkRefOf(db: Database.Database, tenantId: string, conversationId: string): ForkRef | undefined {
  const from = getConversationMeta(db, tenantId, conversationId)?.forked_from ?? null;
  if (from === null || from === '') return undefined;
  return { conversationId: from, title: getConversationMeta(db, tenantId, from)?.title ?? null };
}

export interface PendingRecapRefresh {
  tenant_id: string;
  conversation_id: string;
}

/** v30: conversations whose recap is due for a refresh at or before `nowIso`, oldest first. */
export function listPendingRecapRefreshes(
  db: Database.Database,
  nowIso: string,
  limit: number
): PendingRecapRefresh[] {
  return db.prepare(
    `SELECT tenant_id, conversation_id FROM conversation_meta
     WHERE recap_refresh_at IS NOT NULL AND recap_refresh_at <= ?
     ORDER BY recap_refresh_at ASC LIMIT ?`
  ).all(nowIso, limit) as PendingRecapRefresh[];
}

/** v30: the summary-refresh job finished (or gave up): no refresh is pending. */
export function clearRecapRefresh(db: Database.Database, tenantId: string, conversationId: string): void {
  db.prepare(
    'UPDATE conversation_meta SET recap_refresh_at = NULL WHERE conversation_id = ? AND tenant_id = ?'
  ).run(conversationId, tenantId);
}

/** v30: a failed refresh attempt — the same marker moves `retryAtIso` forward so the next tick does not retry at once. */
export function deferRecapRefresh(db: Database.Database, tenantId: string, conversationId: string, retryAtIso: string): void {
  db.prepare(
    'UPDATE conversation_meta SET recap_refresh_at = ? WHERE conversation_id = ? AND tenant_id = ?'
  ).run(retryAtIso, conversationId, tenantId);
}

/**
 * v30: the summary-refresh job's write — the new recap and its stamp, and the
 * pending marker cleared. Never touches `updated_at` (the needs-you freshness
 * of next_action) and bypasses the sticky gates on purpose: the operator's
 * rename is what made the old recap stale. Throws on an empty or over-long recap.
 */
export function writeRefreshedRecap(
  db: Database.Database,
  tenantId: string,
  conversationId: string,
  recap: string,
  nowIso: string
): void {
  const value = recap.trim();
  if (value.length < 1 || value.length > CONVERSATION_RECAP_MAX) {
    throw new LedgerError('invalid-input', `recap must be text of 1 to ${CONVERSATION_RECAP_MAX} characters`);
  }
  db.prepare(
    `INSERT OR IGNORE INTO conversation_meta (conversation_id, tenant_id, updated_at)
     VALUES (?, ?, ?)`
  ).run(conversationId, tenantId, nowIso);
  db.prepare(
    `UPDATE conversation_meta SET recap = ?, recap_updated_at = ?, recap_refresh_at = NULL
     WHERE conversation_id = ? AND tenant_id = ?`
  ).run(value, nowIso, conversationId, tenantId);
}

function isUnresolvedFailureRow(task: TaskRow, inputs: ReadonlyMap<string, TaskStatusInput>): boolean {
  return isUnresolvedFailure({
    state: task.state,
    retried_by: task.retried_by ?? null,
    failure_code: inputs.get(task.task_id)?.failure_code ?? null,
  });
}

/** The thread's unresolved failures (v14 Retry) — failed / transcribe_failed,
 *  not retried, never too_short — OLDEST first, so their retries keep the
 *  operator's send order. null when the conversation has no task. */
export function listRetryableFailures(
  db: Database.Database,
  tenantId: string,
  conversationId: string
): TaskRow[] | null {
  const tasksAsc = listConversationTasks(db, tenantId, conversationId);
  if (tasksAsc.length === 0) return null;
  const inputs = taskStatusInputsFor(db, tenantId, tasksAsc.map((task) => task.task_id));
  return tasksAsc.filter((task) => isUnresolvedFailureRow(task, inputs));
}

/** Every task a thread cancel moves to cancelled (v14): live tasks plus
 *  unresolved failures, oldest first. null when the conversation has no task. */
export function listCancellableTasks(
  db: Database.Database,
  tenantId: string,
  conversationId: string
): TaskRow[] | null {
  const tasksAsc = listConversationTasks(db, tenantId, conversationId);
  if (tasksAsc.length === 0) return null;
  const inputs = taskStatusInputsFor(db, tenantId, tasksAsc.map((task) => task.task_id));
  return tasksAsc.filter((task) => LIVE_TASK_STATES.has(task.state) || isUnresolvedFailureRow(task, inputs));
}

/** A task in a conversation whose NEWEST scheduled marker still says armed
 *  (an unresolved `scheduled_callback`, no later `scheduled_resolved`).
 *  `crId` is the callback's `id` (e.g. `cr-deadbeef`) or null when absent. */
export interface ArmedScheduledCallback {
  taskId: string;
  crId: string | null;
}

/** Every conversation task whose scheduled follow-up is still armed
 *  (Scheduled-visibility `input.scheduled.armed === true`), oldest first.
 *  [] when the conversation has no visible task. */
export function listArmedScheduledCallbacks(
  db: Database.Database,
  tenantId: string,
  conversationId: string
): ArmedScheduledCallback[] {
  const tasksAsc = listVisibleConversationTasks(db, tenantId, conversationId);
  if (tasksAsc.length === 0) return [];
  const inputs = taskStatusInputsFor(db, tenantId, tasksAsc.map((task) => task.task_id));
  const armed: ArmedScheduledCallback[] = [];
  for (const task of tasksAsc) {
    const input = inputs.get(task.task_id);
    if (input?.scheduled?.armed === true) armed.push({ taskId: task.task_id, crId: input.scheduled.crId ?? null });
  }
  return armed;
}

/** Cancel every still-armed scheduled callback in a conversation (operator
 *  Stop): append `scheduled_resolved { outcome: 'cancelled' }` so the
 *  conversation drops Delayed/Scheduled. Returns the count cleared. */
export function clearConversationScheduledCallbacks(
  db: Database.Database,
  tenantId: string,
  conversationId: string
): number {
  const armed = listArmedScheduledCallbacks(db, tenantId, conversationId);
  for (const entry of armed) {
    appendEvent(db, tenantId, entry.taskId, 'task.progress', {
      payload: { step: 'Scheduled follow-up cancelled by operator', scheduled_resolved: { id: entry.crId ?? 'scheduled', outcome: 'cancelled' } },
    });
  }
  return armed.length;
}

// --- Conversation shares (AI-227, schema v6) --------------------------------
// A public, read-only, no-expiry share link for one conversation. One active
// (revoked_at IS NULL) row per (tenant_id, conversation_id) at a time — minting
// while one is already active is idempotent (returns the existing row rather
// than minting a second), and revoking never deletes the row (an audit trail
// of every token ever issued for the conversation).

export interface ConversationShare {
  token: string;
  tenant_id: string;
  conversation_id: string;
  created_at: string;
  revoked_at: string | null;
}

/**
 * Mint (or return the existing) active share for a conversation. Throws
 * `LedgerError('task-not-found')` when no task exists for this tenant with
 * this conversation_id — the same not-found the route layer already maps to
 * 404 for every other conversation-scoped call.
 */
export function mintConversationShare(
  db: Database.Database,
  tenantId: string,
  conversationId: string
): ConversationShare {
  const existing = getActiveConversationShare(db, tenantId, conversationId);
  if (existing) return existing;
  const hasTask = db
    .prepare(
      `SELECT 1 FROM tasks WHERE tenant_id = ? AND conversation_id = ? AND NOT ${hiddenTurnSql('tasks')} LIMIT 1`
    )
    .get(tenantId, conversationId);
  if (!hasTask) {
    throw new LedgerError('task-not-found', 'conversation not found');
  }
  const token = randomBytes(32).toString('base64url');
  const ts = nowIso();
  db.prepare(
    `INSERT INTO conversation_shares (token, tenant_id, conversation_id, created_at)
     VALUES (?, ?, ?, ?)`
  ).run(token, tenantId, conversationId, ts);
  return { token, tenant_id: tenantId, conversation_id: conversationId, created_at: ts, revoked_at: null };
}

/** The one active share for this conversation, or null if none. */
export function getActiveConversationShare(
  db: Database.Database,
  tenantId: string,
  conversationId: string
): ConversationShare | null {
  const row = db
    .prepare(
      `SELECT * FROM conversation_shares
       WHERE tenant_id = ? AND conversation_id = ? AND revoked_at IS NULL`
    )
    .get(tenantId, conversationId) as ConversationShare | undefined;
  return row ?? null;
}

/**
 * Revoke the active share for a conversation, if any. Never deletes the row
 * — `revoked_at` is set instead, so the token becomes unresolvable but its
 * audit trail remains. Returns `true` only when a row was actually updated
 * (an already-revoked or never-shared conversation returns `false` with no
 * error).
 */
export function revokeConversationShare(
  db: Database.Database,
  tenantId: string,
  conversationId: string
): boolean {
  const result = db
    .prepare(
      `UPDATE conversation_shares SET revoked_at = ?
       WHERE tenant_id = ? AND conversation_id = ? AND revoked_at IS NULL`
    )
    .run(nowIso(), tenantId, conversationId);
  return result.changes > 0;
}

/**
 * Resolve a public share token to its (tenant_id, conversation_id) — the
 * ONLY entry point the unauthenticated `/api/v1/share/:token` route uses.
 * Returns null for an unknown OR a revoked token — both are indistinguishable
 * 404s to the public viewer.
 */
export function resolveConversationShareToken(
  db: Database.Database,
  token: string
): { tenant_id: string; conversation_id: string } | null {
  const row = db
    .prepare(
      `SELECT tenant_id, conversation_id FROM conversation_shares
       WHERE token = ? AND revoked_at IS NULL`
    )
    .get(token) as { tenant_id: string; conversation_id: string } | undefined;
  return row ?? null;
}

// --- Attachment download tokens (schema v18, tt-e9575663f7da) ----------------
// Short-lived signed download grants for one attachment of one task. The
// unguessable random token IS the auth (the conversation_shares precedent),
// but these expire: an expired and an unknown token resolve to the same null.
// Mint time is the only janitor — every mint purges expired rows globally.

export const ATTACHMENT_DOWNLOAD_TTL_SECONDS = 300;

export interface AttachmentDownloadToken {
  token: string;
  tenant_id: string;
  task_id: string;
  file_name: string;
  created_at: string;
  expires_at: string;
}

/**
 * Mint (or return the existing unexpired) download token for one attachment.
 * Throws `LedgerError('task-not-found')` when no task exists for this tenant
 * with this task_id — the same not-found the route layer already maps to 404.
 * Idempotent like `mintConversationShare`: repeated taps reuse the live row
 * and never stack tokens.
 */
export function mintAttachmentDownloadToken(
  db: Database.Database,
  tenantId: string,
  taskId: string,
  fileName: string
): AttachmentDownloadToken {
  const now = nowIso();
  db.prepare('DELETE FROM attachment_download_tokens WHERE expires_at <= ?').run(now);
  const existing = db
    .prepare(
      `SELECT * FROM attachment_download_tokens
       WHERE tenant_id = ? AND task_id = ? AND file_name = ? AND expires_at > ?`
    )
    .get(tenantId, taskId, fileName, now) as AttachmentDownloadToken | undefined;
  if (existing) return existing;
  const hasTask = db
    .prepare('SELECT 1 FROM tasks WHERE tenant_id = ? AND task_id = ? LIMIT 1')
    .get(tenantId, taskId);
  if (!hasTask) {
    throw new LedgerError('task-not-found', 'conversation not found');
  }
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + ATTACHMENT_DOWNLOAD_TTL_SECONDS * 1000).toISOString();
  db.prepare(
    `INSERT INTO attachment_download_tokens (token, tenant_id, task_id, file_name, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(token, tenantId, taskId, fileName, now, expiresAt);
  return { token, tenant_id: tenantId, task_id: taskId, file_name: fileName, created_at: now, expires_at: expiresAt };
}

/**
 * Resolve a download token to its (tenant_id, task_id, file_name) — the ONLY
 * entry point the unauthenticated `/api/v1/download/:token` route uses.
 * Returns null for an unknown OR an expired token — both are indistinguishable
 * 404s to the public caller.
 */
export function resolveAttachmentDownloadToken(
  db: Database.Database,
  token: string
): { tenant_id: string; task_id: string; file_name: string } | null {
  const row = db
    .prepare(
      `SELECT tenant_id, task_id, file_name FROM attachment_download_tokens
       WHERE token = ? AND expires_at > ?`
    )
    .get(token, nowIso()) as { tenant_id: string; task_id: string; file_name: string } | undefined;
  return row ?? null;
}

export interface TransitionInput {
  /** Required — every state change writes its paired event (§3). */
  eventKind: TaskEventKind;
  eventSummary?: string;
  eventPayload?: Record<string, unknown>;
  routedTo?: string;
  routingReason?: string;
  resultSummary?: string;
  /** Proven-evidence opt-in for the ONE conditional edge (`done → cancelled`,
   *  2026-10-29): set it ONLY after a live async-work registry row names this
   *  task (routes.ts' task cancel is the only caller). Absent/false, a `done`
   *  answer is history and stays untouchable. */
  allowDoneWithLiveRun?: boolean;
  /** Proven-evidence opt-in for the `dispatch_suspended` conditional pair
   *  (`received → done` and `transcribing → done`, member-tenant leak-fence
   *  WP-1): set it ONLY when the member dispatch suspension gate closes a
   *  member tenant's task at ingress under `PA_MEMBER_DISPATCH_SUSPENDED=1`
   *  with the pinned member notice. routes.ts' enqueueInboxEntry is the only
   *  caller. */
  allowDispatchSuspended?: boolean;
  /** The instant written to tasks.updated_at (default: now). createInputRequest
   *  and answerInputRequest pass the timestamp they also stamp on the
   *  input_requests row, so the two rows agree exactly. */
  at?: string;
}

export interface TransitionResult {
  task: TaskRow;
  event: LedgerEventRow;
}

/**
 * Apply one state-machine transition and write its paired event atomically.
 * Throws LedgerError('task-not-found') when the task does not exist under
 * this tenant, LedgerError('illegal-transition') when the move is not in the
 * table — in both cases nothing is written.
 */
export function transitionTask(
  db: Database.Database,
  tenantId: string,
  taskId: string,
  toState: TaskState,
  input: TransitionInput
): TransitionResult {
  const allowedKinds = TRANSITION_EVENT_KINDS[toState];
  if (!allowedKinds.includes(input.eventKind)) {
    throw new LedgerError(
      'illegal-transition',
      `event kind ${input.eventKind} may not accompany a transition to ${toState}`
    );
  }
  const ts = input.at ?? nowIso();
  let event: LedgerEventRow | undefined;
  // The state read + transition check happen INSIDE the transaction: the
  // python worker scripts write this same file concurrently, so a check made
  // outside could validate against a stale state and let an illegal
  // transition land.
  const tx = db.transaction(() => {
    const task = getTask(db, tenantId, taskId);
    if (!task) throw new LedgerError('task-not-found', `task ${taskId} not found for tenant`);
    const proven: TaskEdgeCondition[] = [];
    if (input.allowDoneWithLiveRun === true) proven.push('live_run');
    if (input.allowDispatchSuspended === true) {
      proven.push('dispatch_suspended', 'dispatch_suspended_transcribing');
    }
    assertTransition(task.state, toState, proven);
    // A task can leave awaiting_input by a route OTHER than answerInputRequest
    // (operator cancel, reroute, or a direct done/failed) — 'running' is the
    // only target that path itself produces. Any pending input_requests row
    // left behind would otherwise sit at status='pending' forever (nothing
    // else ever closes it), permanently misreporting the conversation as
    // needing the operator's response after the operator has already moved
    // it on.
    if (task.state === 'awaiting_input' && toState !== 'running') {
      db.prepare(
        `UPDATE input_requests SET status = ?, answered_at = ?
         WHERE task_id = ? AND tenant_id = ? AND status = 'pending'`
      ).run(toState === 'cancelled' ? 'cancelled' : 'expired', ts, taskId, tenantId);
    }
    db.prepare(
      `UPDATE tasks
       SET state = ?,
           routed_to = COALESCE(?, routed_to),
           routing_reason = COALESCE(?, routing_reason),
           result_summary = COALESCE(?, result_summary),
           updated_at = ?
       WHERE task_id = ? AND tenant_id = ?`
    ).run(toState, input.routedTo ?? null, input.routingReason ?? null,
      input.resultSummary ?? null, ts, taskId, tenantId);
    // Entering `routed` means "unclaimed, waiting for pickup" in EVERY legal
    // transition into it (received/routed/running/awaiting_input -> routed).
    // A dead worker's identity left on a routed row is meaningless by
    // definition and is exactly what orphans the task: the fallback job's
    // stale-routed scan only considers rows with NO worker_resource, so a
    // replayed task that keeps a dead worker's identity matches no scan and
    // nothing ever retries it (2026-09-12 dispatch-reliability incident, task
    // vi-c1f51a157e11: replayed at 10:03, silent until 11:05). Scoped to
    // `routed` ONLY: terminal states keep identity as history (a terminal
    // sibling must never block a replay) and a fresh pickup re-records it on
    // the first task.progress. Runs inside the same transaction — the clear
    // and the state change land together or not at all.
    if (toState === 'routed') {
      db.prepare(
        `UPDATE tasks SET worker_resource = NULL, worker_dispatch_id = NULL
         WHERE task_id = ? AND tenant_id = ?`
      ).run(taskId, tenantId);
    }
    // WP-7 (2026-09-22): the death transition that strands the conversation's
    // stored next_action clears it. conversation_meta has no per-field writer,
    // so the clear is gated on the residue shape, not attribution: a member
    // just died (cancelled/failed/transcribe_failed), nothing is still live,
    // and no pending ask survives — any instruction left standing describes a
    // session nothing can act on (vi-45aa7cf610c5's 'Scan the QR…' painted
    // Needs You ~40 min after the session was killed). 'done' is NOT here:
    // completing is exactly when task_complete.py --next legitimately writes
    // the next step, and a sibling's earlier next_action is the t-3 ask the
    // thread still owes. While a member stays live or a pending ask stands,
    // the action could still be for them — kept.
    if (toState === 'cancelled' || toState === 'failed' || toState === 'transcribe_failed') {
      const remainingLive = db
        .prepare(
          `SELECT 1 FROM tasks
           WHERE tenant_id = ? AND conversation_id = ? AND task_id != ?
             AND state IN (${LIVE_STATE_SQL_LIST})
           LIMIT 1`
        )
        .get(tenantId, task.conversation_id, taskId);
      if (remainingLive === undefined) {
        const remainingPending = db
          .prepare(
            `SELECT 1 FROM input_requests r
             JOIN tasks t ON t.task_id = r.task_id AND t.tenant_id = r.tenant_id
             WHERE t.tenant_id = ? AND t.conversation_id = ? AND r.status = 'pending'
             LIMIT 1`
          )
          .get(tenantId, task.conversation_id);
        if (remainingPending === undefined) {
          db.prepare(
            `UPDATE conversation_meta SET next_action = NULL
             WHERE conversation_id = ? AND tenant_id = ?`
          ).run(task.conversation_id, tenantId);
        }
      }
    }
    event = insertEvent(db, tenantId, taskId, input.eventKind, {
      summary: input.eventSummary,
      payload: input.eventPayload,
    });
  });
  tx.immediate();
  return { task: getTask(db, tenantId, taskId) as TaskRow, event: event as LedgerEventRow };
}

// --- Events -------------------------------------------------------------------------

interface AppendEventInput {
  summary?: string;
  payload?: Record<string, unknown>;
}

/** Shared insert (caller owns the transaction when one is open). */
function insertEvent(
  db: Database.Database,
  tenantId: string,
  taskId: string,
  kind: TaskEventKind,
  input: AppendEventInput = {}
): LedgerEventRow {
  if (!isTaskEventKind(kind)) {
    throw new LedgerError('invalid-input', `unknown event kind: ${String(kind)}`);
  }
  const refId = makeRefId();
  const summary = input.summary === undefined ? null : input.summary.slice(0, EVENT_SUMMARY_MAX);
  const payloadJson = JSON.stringify(input.payload ?? {});
  const result = db
    .prepare(
      `INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(tenantId, taskId, refId, kind, summary, payloadJson, nowIso());
  const rowId = Number(result.lastInsertRowid);
  return toEventRow(
    db.prepare('SELECT * FROM events WHERE event_id = ?').get(rowId)
  );
}

/**
 * Append a non-transitional event (e.g. `task.result_ready`, or `task.progress`
 * while already running). Throws when the task does not exist under this
 * tenant or the kind is outside the vocabulary.
 */
export function appendEvent(
  db: Database.Database,
  tenantId: string,
  taskId: string,
  kind: TaskEventKind,
  input: AppendEventInput = {}
): LedgerEventRow {
  const task = getTask(db, tenantId, taskId);
  if (!task) throw new LedgerError('task-not-found', `task ${taskId} not found for tenant`);
  return insertEvent(db, tenantId, taskId, kind, input);
}

export interface ListEventsOptions {
  /** Incremental poll (§6 `GET /tasks/:id/events?after=`): only rows with a
   * strictly greater event_id. */
  afterEventId?: number;
}

export function listEvents(
  db: Database.Database,
  tenantId: string,
  taskId: string,
  options: ListEventsOptions = {}
): LedgerEventRow[] {
  const after = options.afterEventId;
  const rows =
    after === undefined
      ? db
        .prepare('SELECT * FROM events WHERE tenant_id = ? AND task_id = ? ORDER BY event_id ASC')
        .all(tenantId, taskId)
      : db
        .prepare(
          'SELECT * FROM events WHERE tenant_id = ? AND task_id = ? AND event_id > ? ORDER BY event_id ASC'
        )
        .all(tenantId, taskId, after);
  return rows.map(toEventRow);
}

/**
 * The ONE list of machine-authored turn origins (async-work-visibility SPEC
 * 2026-10-28 §2.2, narrowed twice: once by the operator's user-origination
 * principle, then by the 2026-10-28 retirement of the dedicated orchestration
 * turn — the detached free stack waterfall is an internal construct of the
 * operator turn, so it never had a turn origin of its own).
 *
 *  - `system` — the reminder-resume handoff (create_conversation_task.py's
 *    default stamp; backfilled by scripts/backfill_system_origin.py). The app
 *    hides its request bubble; its work block, answer and attachments render;
 *    `latest_request_text` still skips it (SYSTEM_TURN_ORIGIN).
 *
 * Historic rows stamped `origin: "orchestration"` (the 2026-10-28 morning's
 * dedicated orchestration turn) remain ordinary data: the archive migration
 * still skips them, and nothing filters them from the briefing or the
 * `latest_request_text` pick anymore.
 */
export const MACHINE_TURN_ORIGINS = ['system'] as const;
export type MachineTurnOrigin = (typeof MACHINE_TURN_ORIGINS)[number];
/** The reminder-resume handoff turn's origin marker — create_conversation_task.py's
 *  default stamp. The ONE origin `latest_request_text` skips (D4): a system
 *  handoff has no user origination in the conversation. */
export const SYSTEM_TURN_ORIGIN: MachineTurnOrigin = 'system';

/** The task ids whose `task.received` event carries an `origin` — the marker
 *  the machine writers stamp (create_conversation_task.py), read back so the
 *  app can render the turn without its machine-authored prompt. One query per
 *  STATUS_INPUT_CHUNK ids, the same chunking and the same parse-in-JS
 *  convention taskStatusInputsFor follows (never json_extract); a malformed
 *  payload fails CLOSED to no origin and never throws. Empty input returns an
 *  empty map without querying. */
export function turnOriginsByTaskId(
  db: Database.Database,
  tenantId: string,
  taskIds: readonly string[]
): Map<string, string> {
  const origins = new Map<string, string>();
  for (let i = 0; i < taskIds.length; i += STATUS_INPUT_CHUNK) {
    const chunk = taskIds.slice(i, i + STATUS_INPUT_CHUNK);
    const placeholders = chunk.map(() => '?').join(',');
    const events = db
      .prepare(
        `SELECT task_id, payload_json FROM events
         WHERE tenant_id = ? AND kind = 'task.received' AND task_id IN (${placeholders})`
      )
      .all(tenantId, ...chunk) as Array<{ task_id: string; payload_json: string }>;
    for (const event of events) {
      let origin: unknown = null;
      try {
        const parsed: unknown = JSON.parse(event.payload_json);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          origin = (parsed as Record<string, unknown>)['origin'];
        }
      } catch {
        origin = null;
      }
      if (typeof origin === 'string' && origin !== '') origins.set(event.task_id, origin);
    }
  }
  return origins;
}

/**
 * The conversation ids that CONTAIN any of the given task ids — the join the
 * server layer needs to place the async-work registry's live rows (each row
 * names the operator turn its run serves via LANE_TASK_ID) onto conversation
 * summaries for the `orchestration_active` chip. Tenant-scoped, chunked like
 * turnOriginsByTaskId; empty input returns an empty set without querying.
 */
export function conversationsContainingTaskIds(
  db: Database.Database,
  tenantId: string,
  taskIds: readonly string[]
): Set<string> {
  const out = new Set<string>();
  if (taskIds.length === 0) return out;
  for (let i = 0; i < taskIds.length; i += STATUS_INPUT_CHUNK) {
    const chunk = taskIds.slice(i, i + STATUS_INPUT_CHUNK);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT DISTINCT conversation_id FROM tasks
         WHERE tenant_id = ? AND conversation_id != '' AND task_id IN (${placeholders})`
      )
      .all(tenantId, ...chunk) as Array<{ conversation_id: string }>;
    for (const row of rows) out.add(row.conversation_id);
  }
  return out;
}

// --- Input requests -------------------------------------------------------------------

export interface CreatedInputRequest {
  request: InputRequestRow;
  task: TaskRow;
  event: LedgerEventRow;
}

/**
 * Create a widget input request on a running task: validates against the §4
 * widget contract, moves the task running → awaiting_input through transitionTask, and writes the
 * paired `task.input_needed` event — one transaction. The TS-side validator is
 * the same table the python `task_input.py` enforces.
 */
export function createInputRequest(
  db: Database.Database,
  tenantId: string,
  taskId: string,
  input: unknown
): CreatedInputRequest {
  const validated = validateInputRequest(input);
  if (!validated.ok) {
    throw new LedgerError('invalid-input', `invalid input request: ${validated.error}`);
  }
  const request = validated.value;
  const requestId = mintRequestId();
  const ts = nowIso();
  let event: LedgerEventRow | undefined;
  // Read + transition check inside the transaction (concurrent python writers).
  const tx = db.transaction(() => {
    // The gate (task-not-found; legal only from running) and the paired
    // task.input_needed event come from transitionTask, the ONE state writer.
    // `at` keeps tasks.updated_at equal to the ask's created_at.
    const moved = transitionTask(db, tenantId, taskId, 'awaiting_input', {
      eventKind: 'task.input_needed',
      eventPayload: { request_id: requestId, kind: request.kind },
      at: ts,
    });
    db.prepare(
      `INSERT INTO input_requests
         (request_id, task_id, tenant_id, kind, prompt, params_json, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`
    ).run(requestId, taskId, tenantId, request.kind, request.prompt,
      JSON.stringify(request.params), ts);
    event = moved.event;
  });
  tx.immediate();
  return {
    request: getInputRequest(db, tenantId, taskId, requestId) as InputRequestRow,
    task: getTask(db, tenantId, taskId) as TaskRow,
    event: event as LedgerEventRow,
  };
}

export function getInputRequest(
  db: Database.Database,
  tenantId: string,
  taskId: string,
  requestId: string
): InputRequestRow | undefined {
  return db
    .prepare(
      'SELECT * FROM input_requests WHERE request_id = ? AND task_id = ? AND tenant_id = ?'
    )
    .get(requestId, taskId, tenantId) as InputRequestRow | undefined;
}

export interface ListInputRequestsOptions {
  status?: InputRequestStatus;
}

export function listInputRequests(
  db: Database.Database,
  tenantId: string,
  taskId: string,
  options: ListInputRequestsOptions = {}
): InputRequestRow[] {
  const rows = options.status
    ? db
      .prepare(
        'SELECT * FROM input_requests WHERE tenant_id = ? AND task_id = ? AND status = ? ORDER BY created_at ASC'
      )
      .all(tenantId, taskId, options.status)
    : db
      .prepare('SELECT * FROM input_requests WHERE tenant_id = ? AND task_id = ? ORDER BY created_at ASC')
      .all(tenantId, taskId);
  return rows as InputRequestRow[];
}

export interface AnsweredInputRequest {
  request: InputRequestRow;
  task: TaskRow;
  event: LedgerEventRow;
}

/**
 * Record an answer: the ledger stores ONLY the pointer to the stored answer
 * file (never the value), marks the request answered, moves the task
 * awaiting_input → running through transitionTask, and writes the paired `task.input_received`
 * event — one transaction.
 */
export function answerInputRequest(
  db: Database.Database,
  tenantId: string,
  taskId: string,
  requestId: string,
  input: { answerPointer: string; answeredAt?: string }
): AnsweredInputRequest {
  const ts = input.answeredAt ?? nowIso();
  let event: LedgerEventRow | undefined;
  // Read + status/transition checks inside the transaction (concurrent python
  // writers); everything rolls back together on any rejection.
  const tx = db.transaction(() => {
    const request = getInputRequest(db, tenantId, taskId, requestId);
    if (!request) {
      throw new LedgerError('request-not-found', `input request ${requestId} not found for tenant`);
    }
    if (request.status !== 'pending') {
      throw new LedgerError(
        'request-already-answered',
        `input request ${requestId} is ${request.status}, not pending`
      );
    }
    // The gate + paired task.input_received event come from transitionTask;
    // `at` keeps tasks.updated_at equal to the request's answered_at.
    const moved = transitionTask(db, tenantId, taskId, 'running', {
      eventKind: 'task.input_received',
      eventPayload: { request_id: requestId, kind: request.kind },
      at: ts,
    });
    db.prepare(
      `UPDATE input_requests
       SET status = 'answered', answer_pointer = ?, answered_at = ?
       WHERE request_id = ? AND task_id = ? AND tenant_id = ?`
    ).run(input.answerPointer, ts, requestId, taskId, tenantId);
    // The operator just answered what the stored next_action was asking for.
    // Mirrors the WP-7 death-transition residue clear (above): if nothing
    // ELSE still needs them (no other pending ask, no other member parked at
    // awaiting_input), the instruction is satisfied — clear it so the chip
    // reads the resumed work's own state (running) instead of re-showing
    // Needs You for the rest of the run, which only a later task_complete.py
    // --next write would otherwise correct (2026-09-22 operator report: the
    // chip stayed Needs You through the whole resumed run after the answer).
    const remainingPending = db
      .prepare(
        `SELECT 1 FROM input_requests r
         JOIN tasks t ON t.task_id = r.task_id AND t.tenant_id = r.tenant_id
         WHERE t.tenant_id = ? AND t.conversation_id = ? AND r.status = 'pending'
         LIMIT 1`
      )
      .get(tenantId, moved.task.conversation_id);
    if (remainingPending === undefined) {
      const remainingAwaiting = db
        .prepare(
          `SELECT 1 FROM tasks
           WHERE tenant_id = ? AND conversation_id = ? AND task_id != ? AND state = 'awaiting_input'
           LIMIT 1`
        )
        .get(tenantId, moved.task.conversation_id, taskId);
      if (remainingAwaiting === undefined) {
        db.prepare(
          `UPDATE conversation_meta SET next_action = NULL
           WHERE conversation_id = ? AND tenant_id = ?`
        ).run(moved.task.conversation_id, tenantId);
      }
    }
    event = moved.event;
  });
  tx.immediate();
  return {
    request: getInputRequest(db, tenantId, taskId, requestId) as InputRequestRow,
    task: getTask(db, tenantId, taskId) as TaskRow,
    event: event as LedgerEventRow,
  };
}

// Re-exported so consumers of the ledger get the whole widget vocabulary from
// one import site alongside the state machine.
export { INPUT_KINDS };
export type { InputKind, TaskEventKind };
