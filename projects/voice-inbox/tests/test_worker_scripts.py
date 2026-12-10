#!/usr/bin/env python3
"""Voice-inbox worker-script suite (route / telemetry / input / complete / transcribe).

Two layers:

1. Sync tests — the python worker scripts are pinned to the committed TS
   ledger. The test reads ``src/ledger.ts`` and ``src/contracts.ts`` at
   runtime, extracts the schema SQL, the vocabularies and the transition
   table, and asserts byte/list equality against this file's pinned copy of
   the schema and against the scripts' own constants. Editing one side
   without the other fails a gate (the python test owns the sync).
2. Functional tests — each script runs as a real subprocess against a ledger
   created by executing the EXTRACTED TS SQL (the real producer output, not a
   hand-built fixture), plus the real ``pa/scripts/decisions.py`` for the
   decision-trace path.

Conventions: every test isolates runtime state under a per-test ``PA_HOME``
(the repo convention); no test talks to the network or to the live ``~/.pa``.
"""

from __future__ import annotations

import ast
import http.server
import inspect
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parent
REPO = PROJECT.parents[1]
SCRIPTS = PROJECT / "scripts"
LEDGER_TS = PROJECT / "src" / "ledger.ts"
CONTRACTS_TS = PROJECT / "src" / "contracts.ts"
SCRIPT_NAMES = ["route_task.py", "task_telemetry.py", "task_input.py", "task_complete.py",
                "task_transcribe.py"]

sys.path.insert(0, str(SCRIPTS))
import route_task  # noqa: E402
import dir_lock_refusal  # noqa: E402 — on sys.path once route_task is imported
import task_complete  # noqa: E402
import task_input  # noqa: E402
import task_telemetry  # noqa: E402
import task_transcribe  # noqa: E402
import create_conversation_task  # noqa: E402

TENANT_ID = "t-42"
CHAT_ID = -1001234567890
THREAD_ID = 1040
TOPIC_KEY = f"{CHAT_ID}_{THREAD_ID}"
TASK_ID = "vi-" + "ab" * 6
REQUEST_TEXT = "Summarize the Q3 report"
LEDGER_MISSING_MSG = "ledger missing: start the server first"

# ---------------------------------------------------------------------------
# Pinned copies of the shared contract text (transcribed from the 2026-09-05
# build spec; the runtime extractions from the TS sources must equal these).
# ---------------------------------------------------------------------------

SCHEMA_SQL = """CREATE TABLE IF NOT EXISTS tenants (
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
  forked_from     TEXT,                        -- v30 (conversation forks, 2026-12-07): 'vi-<12 hex>' id of the conversation this one was forked from; NULL = not a fork. Written once, at fork creation
  recap_refresh_at TEXT                        -- v30 (title rename, 2026-12-07): ISO Z time the recap became due for a refresh to match the current title; NULL = none. Set by a rename or a fork; cleared by the summary-refresh job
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
);"""

# The target-topic injection text of the route-queue contract, transcribed
# independently from the spec (route_task.py must render exactly this). The
# {work_contract} slot renders route_task.ORIGINAL_WORK_CONTRACT on ordinary
# turns and route_task.FEEDBACK_TURN_CONTRACT on feedback turns (2026-10-25).
EXPECTED_TARGET_TEXT = (
    "{requester_frame}{request_text}. {briefing}{framing}{attachments}{device_segment}[Voice task {task_id} routed from inbox — reason: {reason}] "
    "This task arrives from the voice-inbox app — our own PWA (long-press "
    "menus, custom sheets, inline widgets); design UI answers for that "
    "surface, not Telegram's Bot-API constraints. "
    "{work_contract}"
    "Run first: python \"{repo}/projects/voice-inbox/scripts/task_telemetry.py\" "
    "start --task {task_id}. "
    "Operator input (secret, choice, confirm/yes-no, file, Google consent) "
    "uses python \"{repo}/projects/voice-inbox/scripts/task_input.py\" "
    "create --help — a typed widget, never chat text or HTML. "
    "If a tool needs authorization (URL, code, key, password, or an "
    "unanswerable yes/no): pa auth request with the shape, pa auth wait, "
    "then re-run non-interactively — never stall or ask in chat. "
    "Choose the topic autonomously — never ask which (torn: the closest "
    "match; state the reason); if it proves wrong mid-task, move it "
    "silently: "
    "python \"{repo}/projects/voice-inbox/scripts/route_task.py\" --task {task_id} "
    "--topic <chatId>_<threadId> --reason \"<one short plain line — where it "
    "was sent and why, in words; no internal ids or codes (AI-230, vi-, "
    "tt-, cr-, WP 1), no file paths, no tool names>\" --self-reroute — "
    "never ask in chat; further turns "
    "land in the new topic. "
    "Emit progress via task_telemetry.py while you work — a plain update "
    "whenever a chunk of the work lands, at least every few minutes on a "
    "long task (plan:/build:/verify: optional, else plain Running); finish with "
    "python \"{repo}/projects/voice-inbox/scripts/task_complete.py\" "
    "--task {task_id} --summary \"<the complete answer>\". "
    "The summary is what the {summary_audience} reads: every substantive detail, no "
    "trimming; strip only technical narration (tool names, paths, "
    "commands). "
    "Also pass --short \"<the verdict, not the reasoning>\" — one or two plain "
    "sentences for a non-technical reader, in the product's own terms; never "
    "a truncated start, never capped. "
    "Never narrate internal housekeeping (brain upkeep, claims, gates, "
    "telemetry) — do it silently; {paging_clause}. "
    "Format richly (the card renders markdown): blank lines between points, "
    "### headings, **bold**, - or 1) lists, |---| pipe tables, code fences, "
    "bare links, or a --structured call action for a phone number. "
    "A long --summary with only paragraphs and no markdown marker is refused "
    "at close — plain language is about jargon, not about refusing bullets. "
    "Never hard-code colours in HTML. "
    "Keep the conversation's three summary lines current (whole "
    "conversation, not just this turn): the title names its overall subject "
    "and moves ONLY when the whole conversation genuinely does — never "
    "because the latest ask is new; the recap names that subject and where "
    "things stand now; when unsure, resend the stored lines. Pass --title "
    "(short noun phrase, ≤60 chars, never request transcription), --recap "
    "(1-2 plain sentences on overall status) and --next ({next_parenthetical}) "
    "to task_complete.py, "
    "and the same three flags to task_input.py create whenever you ask a "
    "question. "
    "Phrase --prompt and choice labels in plain language — no ids, tool names, paths, or technical terms. "
    "Pass --suggest \"<plain follow-up>\" (0..4, ≤40 chars each, plain "
    "words only; non-plain dropped); omit when nothing natural follows. "
    "For comparison/listing/guide/form-set/summary answers, pass "
    "--structured <json> (task_complete.py --help). "
)

# GOLDEN_BRIEFING_TEMPLATE — the byte-identical twin of
# `src/tests/conversation-briefing.test.ts`'s GOLDEN_A (fixture A), parameterised
# on the ledger path since the lookup line always names it (t-3, 2026-09-18: the
# per-turn dump was replaced with a single runnable ledger-lookup line, so the
# constant is no longer ledger-path-independent). The pair IS the cross-language
# pin (§7.2 G4 of the AI-conversation-context spec, 2026-09-10): editing one
# without moving the other breaks it.
GOLDEN_BRIEFING_TEMPLATE = (
    "Conversation so far (vi-aaaaaaaaaaaa): 2 earlier turn(s), oldest first.\n"
    "Title: Strava caption for today's workout\n"
    "Where it stands: Three caption drafts are on the table; the operator wants a shorter one.\n"
    "Next: Pick one of the three captions.\n"
    "Full turn-by-turn record: sqlite3 \"{ledger_path}\" \"SELECT created_at, request_text, "
    "result_summary FROM tasks WHERE conversation_id = 'vi-aaaaaaaaaaaa' ORDER BY created_at ASC\".\n"
    "End of the conversation record. Do not restate what is already recorded above — state only what is new or changed.\n"
)

# The fixed-ledger-path instance used by tests that call build_conversation_briefing
# directly with an explicit ledger_path argument (matches the TS test's LEDGER_PATH).
GOLDEN_BRIEFING = GOLDEN_BRIEFING_TEMPLATE.format(ledger_path="C:/tmp/pa/voice-inbox/ledger.sqlite")

# WP-7 (member-tenant leak fence, 2026-11-18): the target template's
# role-conditional slots. The operator values reproduce HEAD's bytes exactly,
# so every pre-existing EXPECTED_TARGET_TEXT render passes UNCHANGED — each
# .format caller spreads these explicitly (a caller that forgets them
# KeyErrors on the first member slot, by construction). Member goldens pass
# the member values explicitly instead (see test_member_tenant_frame.py).
# The production spread (not a hand-kept key list): a future slot flows into
# every caller automatically. The operator VALUES' bytes are pinned separately
# by test_member_tenant_frame.py::test_operator_slots_are_head_byte_identity.
OPERATOR_SLOT_KWARGS = route_task.injection_slots_for_role("operator", "")

# ---------------------------------------------------------------------------
# Extraction helpers (the TS sources are the single source of truth)
# ---------------------------------------------------------------------------


def extract_schema_sql() -> str:
    text = LEDGER_TS.read_text(encoding="utf-8")
    match = re.search(r"LEDGER_SCHEMA_SQL = `(.*?)`;", text, re.S)
    assert match, "LEDGER_SCHEMA_SQL template literal not found in ledger.ts"
    return match.group(1)


def extract_ledger_schema_version() -> int:
    match = re.search(r"export const LEDGER_SCHEMA_VERSION = (\d+);",
                      LEDGER_TS.read_text(encoding="utf-8"))
    assert match, "LEDGER_SCHEMA_VERSION not found in ledger.ts"
    return int(match.group(1))


def extract_quoted_list(text: str, pattern: str) -> list[str]:
    match = re.search(pattern, text, re.S)
    assert match, f"pattern not found: {pattern}"
    return re.findall(r"'([^']+)'", match.group(1))


def extract_ledger_states() -> list[str]:
    return extract_quoted_list(LEDGER_TS.read_text(encoding="utf-8"),
                               r"export const TASK_STATES = \[(.*?)\] as const")


def extract_ledger_transitions() -> dict[str, list[str]]:
    text = LEDGER_TS.read_text(encoding="utf-8")
    match = re.search(r"export const TASK_TRANSITIONS[^=]*= \{(.*?)\n\};", text, re.S)
    assert match, "TASK_TRANSITIONS record not found in ledger.ts"
    entries = dict(re.findall(r"(\w+): \[([^\]]*)\]", match.group(1)))
    return {state: re.findall(r"'([^']+)'", targets) for state, targets in entries.items()}


def extract_ts_conditional_edges() -> dict[str, tuple[str, str, str]]:
    """{condition: (from, to, pythonFlag)} parsed from ledger.ts
    TASK_CONDITIONAL_TRANSITIONS — the literal is one entry per line and the
    row count must equal the body's line count, or a malformed row slips by."""
    text = LEDGER_TS.read_text(encoding="utf-8")
    match = re.search(r"export const TASK_CONDITIONAL_TRANSITIONS[^=]*= \{\n(.*?)\n\};",
                      text, re.S)
    assert match, "TASK_CONDITIONAL_TRANSITIONS not found in ledger.ts"
    body = match.group(1)
    rows = re.findall(
        r"^  (\w+): \{ from: '(\w+)', to: '(\w+)', pythonFlag: '(\w+)', proof: '[^']*' \},$",
        body, re.M)
    assert len(rows) == len(body.splitlines()), \
        "TASK_CONDITIONAL_TRANSITIONS has a row the parser did not read"
    return {condition: (from_state, to_state, flag)
            for condition, from_state, to_state, flag in rows}


def extract_ts_event_kinds() -> dict[str, list[str]]:
    """{to_state: [event kinds]} parsed from ledger.ts TRANSITION_EVENT_KINDS.
    The body's `//` comment lines match nothing; every state must parse."""
    text = LEDGER_TS.read_text(encoding="utf-8")
    match = re.search(r"export const TRANSITION_EVENT_KINDS[^=]*= \{(.*?)\n\};",
                      text, re.S)
    assert match, "TRANSITION_EVENT_KINDS not found in ledger.ts"
    kinds = {state: re.findall(r"'([^']+)'", bracketed)
             for state, bracketed
             in re.findall(r"^\s*(\w+): \[([^\]]*)\]", match.group(1), re.M)}
    assert sorted(kinds) == sorted(extract_ledger_states()), \
        "TRANSITION_EVENT_KINDS keys differ from TASK_STATES"
    return kinds


def extract_ts_eventless() -> list[tuple[str, str, str]]:
    """[(from, to, writer)] parsed from ledger.ts EVENTLESS_TASK_TRANSITIONS —
    one entry per line; the row count must equal the body's line count."""
    text = LEDGER_TS.read_text(encoding="utf-8")
    match = re.search(r"export const EVENTLESS_TASK_TRANSITIONS[^=]*= \[\n(.*?)\n\];",
                      text, re.S)
    assert match, "EVENTLESS_TASK_TRANSITIONS not found in ledger.ts"
    body = match.group(1)
    rows = re.findall(r"^  \{ from: '(\w+)', to: '(\w+)', writer: '([^']*)' \},$",
                      body, re.M)
    assert len(rows) == len(body.splitlines()), \
        "EVENTLESS_TASK_TRANSITIONS has a row the parser did not read"
    return rows


STATE_ALT = "received|transcribing|routed|running|awaiting_input|transcribe_failed|done|failed|cancelled"
STATE_LIST_RE = re.compile(r"""['"](?:%s)['"](?:\s*,\s*['"](?:%s)['"])+""" % (STATE_ALT, STATE_ALT))
STATE_NAME_RE = re.compile(r"""['"](%s)['"]""" % STATE_ALT)


def state_category_copies(text: str, states: list[str], terminal: set[str]) -> list[tuple[str, int]]:
    """(category, line) for every literal list in `text` whose set equals ALL, LIVE or TERMINAL.
    Callers key files by `path.relative_to(root).as_posix()`."""
    live = {s for s in states if s not in terminal}
    out = []
    for m in STATE_LIST_RE.finditer(text):
        got = set(STATE_NAME_RE.findall(m.group(0)))
        cat = ("ALL" if got == set(states) else "LIVE" if got == live
               else "TERMINAL" if got == terminal else None)
        if cat:
            out.append((cat, text.count("\n", 0, m.start()) + 1))
    return out


def extract_contracts_kinds(pattern: str) -> list[str]:
    return extract_quoted_list(CONTRACTS_TS.read_text(encoding="utf-8"), pattern)


def sql_tables(schema_sql: str) -> dict[str, str]:
    tables = re.findall(r"CREATE TABLE IF NOT EXISTS (\w+) \((.*?)\);\n", schema_sql, re.S)
    return dict(tables)


def sql_check_list(table_body: str, column: str) -> list[str]:
    match = re.search(rf"CHECK \({column} IN\s*\((.*?)\)\)", table_body, re.S)
    assert match, f"CHECK IN list for {column} not found"
    return re.findall(r"'([^']+)'", match.group(1))


def shared_block(script_name: str) -> str:
    text = (SCRIPTS / script_name).read_text(encoding="utf-8")
    match = re.search(r"^# BEGIN SHARED LEDGER HELPER\n(.*?)^# END SHARED LEDGER HELPER",
                      text, re.S | re.M)
    assert match, f"shared helper block not found in {script_name}"
    return match.group(1)


# ---------------------------------------------------------------------------
# Test-environment helpers
# ---------------------------------------------------------------------------


def iso_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def make_ledger(tmp_path: Path) -> Path:
    """Create the ledger by executing the SQL extracted from the committed TS."""
    vi_dir = tmp_path / "voice-inbox"
    vi_dir.mkdir(parents=True)
    db_path = vi_dir / "ledger.sqlite"
    conn = sqlite3.connect(db_path)
    conn.execute("PRAGMA journal_mode = WAL")
    conn.executescript(extract_schema_sql())
    conn.execute(f"PRAGMA user_version = {extract_ledger_schema_version()}")
    conn.commit()
    conn.close()
    return db_path


def seed_task(db_path: Path, task_id: str = TASK_ID, state: str = "received",
              request_text: str = REQUEST_TEXT, source: str = "text",
              conversation_id: str | None = None,
              steer_mode: str | None = None,
              worker_dispatch_id: str | None = None,
              created_at: str | None = None,
              result_summary: str | None = None,
              feedback_about: str | None = None,
              routed_to: str | None = None,
              skill: str | None = None,
              device_os: str | None = None,
              device_install: str | None = None,
              device_timezone: str | None = None,
              device_locale: str | None = None) -> None:
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT OR IGNORE INTO tenants"
            " (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)"
            " VALUES (?, 42, ?, 'Operator', ?)",
            (TENANT_ID, CHAT_ID, iso_now()),
        )
        conn.execute(
            "INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text,"
            " state, result_summary, created_at, updated_at, conversation_id, steer_mode,"
            " worker_dispatch_id, feedback_about, routed_to, skill,"
            " device_os, device_install, device_timezone, device_locale)"
            " VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (task_id, TENANT_ID, source, request_text, state, result_summary,
             created_at if created_at is not None else iso_now(), iso_now(),
             conversation_id if conversation_id is not None else task_id,
             steer_mode, worker_dispatch_id, feedback_about, routed_to, skill,
             device_os, device_install, device_timezone, device_locale),
        )
    conn.close()


def seed_conversation_meta(db_path: Path, conversation_id: str, tenant_id: str = TENANT_ID,
                            title: str | None = None, recap: str | None = None,
                            next_action: str | None = None) -> None:
    """Direct conversation_meta row insert for briefing fixtures (mirrors the
    TS suite's setConversationMeta seeding — this test file never calls the
    scripts' own set_conversation_meta for fixture setup, only to exercise it)."""
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT INTO conversation_meta"
            " (conversation_id, tenant_id, title, recap, next_action, updated_at)"
            " VALUES (?, ?, ?, ?, ?, ?)",
            (conversation_id, tenant_id, title, recap, next_action, iso_now()),
        )
    conn.close()


def seed_topics(pa_home: Path) -> None:
    (pa_home / "telegram-topic-names.json").write_text(json.dumps({
        str(CHAT_ID): {str(THREAD_ID): {"name": "Reports", "description": "report tasks"}},
    }), encoding="utf-8")


def make_case(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, task_state: str = "received",
              topics: bool = True) -> Path:
    """Fresh isolated PA_HOME with a seeded ledger (+ task) and topic names."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    # A dispatched worker's own dispatch identity must not leak into fixtures:
    # route/complete payload pins deep-equal their payload dicts, and the
    # runner's PA_WORKER_DISPATCH_ID would add routed_by_dispatch /
    # closed_by_dispatch keys only when tests run FROM a dispatched worker
    # (env-isolated fixtures, 2026-10-19).
    monkeypatch.delenv("PA_WORKER_DISPATCH_ID", raising=False)
    db_path = make_ledger(tmp_path)
    seed_task(db_path, state=task_state)
    if topics:
        seed_topics(tmp_path)
    return db_path


def make_voice_case(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Like make_case, but the task is a voice recording sitting in the
    transcribing stage (the state the server leaves a fresh voice task in).
    request_text is the placeholder literal — the shape a voice-only create
    stores (a task with a real caption exercises the caption branch in
    test_task_transcribe_caption.py)."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    monkeypatch.delenv("PA_WORKER_DISPATCH_ID", raising=False)
    db_path = make_ledger(tmp_path)
    seed_task(db_path, source="voice", state="transcribing",
              request_text=task_transcribe.VOICE_PLACEHOLDER)
    seed_topics(tmp_path)
    return db_path


def run_script(name: str, *argv: str, pa_home: Path,
                extra_env: dict[str, str | None] | None = None) -> subprocess.CompletedProcess:
    """`extra_env` overlays on top of the real environment; a `None` value
    deletes the key (used to prove behavior when a var is truly absent,
    regardless of whatever the host environment happens to carry). Inherited
    PA_WORKER_*/PA_ROUTING_* keys are dropped first (D13: attribution must
    come from the test's own extra_env, never the host shell)."""
    # PA_NOTIFY_DISABLED defaults to 1 here (the bot/pa suites' same gate):
    # task_complete/task_input fire a best-effort `pa ping` attention page on
    # success, and a test run must never page the operator for real.
    env = {**os.environ, "PA_HOME": str(pa_home), "PA_NOTIFY_DISABLED": "1"}
    for key in [k for k in env if k.startswith(("PA_WORKER_", "PA_ROUTING_"))]:
        del env[key]
    for key, value in (extra_env or {}).items():
        if value is None:
            env.pop(key, None)
        else:
            env[key] = value
    return subprocess.run(
        [sys.executable, str(SCRIPTS / name), *argv],
        capture_output=True, encoding="utf-8", errors="replace", env=env, timeout=60,
    )


def out_json(proc: subprocess.CompletedProcess) -> dict:
    lines = [line for line in proc.stdout.strip().splitlines() if line.strip()]
    assert lines, f"no stdout: rc={proc.returncode} stderr={proc.stderr}"
    return json.loads(lines[-1])


def expect_fail(proc: subprocess.CompletedProcess, fragment: str) -> dict:
    assert proc.returncode == 1, \
        f"expected exit 1, got {proc.returncode}: stdout={proc.stdout!r} stderr={proc.stderr!r}"
    payload = out_json(proc)
    assert payload.get("ok") is False
    assert fragment in str(payload.get("error")), payload
    return payload


def fetch_one(db_path: Path, sql: str, params: tuple = ()) -> dict:
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        row = conn.execute(sql, params).fetchone()
        return dict(row) if row is not None else {}
    finally:
        conn.close()


def fetch_all(db_path: Path, sql: str, params: tuple = ()) -> list[dict]:
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        return [dict(row) for row in conn.execute(sql, params).fetchall()]
    finally:
        conn.close()


def read_queue(pa_home: Path) -> list[dict]:
    """All queued route entries across BOTH channel files (W2 demux): the
    telegram file is read first, then route-queue-pwa.jsonl. Entries are
    returned verbatim — no marker key — because several callers pin the
    exact serialized key ORDER of a line (contract v5 tests pin file
    placement directly in test_route_queue_demux.py instead)."""
    vi = pa_home / "voice-inbox"
    tg = vi / "route-queue.jsonl"
    pwa = vi / "route-queue-pwa.jsonl"
    assert tg.exists() or pwa.exists(), "no route queue file was written"
    entries = []
    for path in (tg, pwa):
        if not path.exists():
            continue
        for line in path.read_text(encoding="utf-8").splitlines():
            if line.strip():
                entries.append(json.loads(line))
    return entries


TRANSITION_EVENT_FOR = {
    "received": "task.transcribed", "transcribing": "task.transcribed", "routed": "task.routed",
    "running": "task.progress", "awaiting_input": "task.input_needed",
    "transcribe_failed": "task.failed", "done": "task.completed", "failed": "task.failed",
    "cancelled": "task.cancelled",
}


def call_transition(module, task_id: str, to_state: str, event_kind: str | None, **kwargs):
    """Run module.transition_task in its own `with conn:` block, the way the
    scripts do. Returns ("ok", ref_id) or ("refused", exit_code)."""
    conn = module.open_ledger()
    try:
        with conn:
            ref_id, _ts = module.transition_task(conn, task_id, to_state, event_kind, **kwargs)
        return ("ok", ref_id)
    except SystemExit as exc:
        return ("refused", exc.code)
    finally:
        conn.close()


def seed_pending_ask(db_path: Path, request_id: str, task_id: str) -> None:
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT INTO input_requests"
            " (request_id, task_id, tenant_id, kind, prompt, params_json, status, created_at)"
            " VALUES (?, ?, ?, 'text', 'a question', '{}', 'pending', ?)",
            (request_id, task_id, TENANT_ID, iso_now()),
        )
    conn.close()


# ---------------------------------------------------------------------------
# Sync tests — python scripts pinned to the committed TS ledger
# ---------------------------------------------------------------------------


def test_schema_sql_byte_sync_with_ledger_ts():
    assert extract_schema_sql() == SCHEMA_SQL


def test_event_vocabulary_sync():
    events_body = sql_tables(SCHEMA_SQL)["events"]
    from_sql = sql_check_list(events_body, "kind")
    from_contracts = extract_contracts_kinds(r"export const TASK_EVENT_KINDS = \[(.*?)\] as const")
    assert from_sql == from_contracts
    for name in SCRIPT_NAMES:
        module = {"route_task.py": route_task, "task_telemetry.py": task_telemetry,
                  "task_input.py": task_input, "task_complete.py": task_complete,
                  "task_transcribe.py": task_transcribe}[name]
        assert module.TASK_EVENT_KINDS == from_sql, name


def test_input_kinds_sync():
    inputs_body = sql_tables(SCHEMA_SQL)["input_requests"]
    from_sql = sql_check_list(inputs_body, "kind")
    from_contracts = extract_contracts_kinds(r"export const INPUT_KINDS = \[(.*?)\] as const")
    assert from_sql == from_contracts
    for module in (route_task, task_telemetry, task_input, task_complete, task_transcribe):
        assert module.INPUT_KINDS == from_sql


def test_oauth_providers_sync():
    from_contracts = extract_contracts_kinds(r"export const OAUTH_PROVIDERS = \[(.*?)\] as const")
    assert task_input.OAUTH_PROVIDERS == from_contracts


def test_set_conversation_meta_sync():
    """AI-222 hand-copies `set_conversation_meta` into all FIVE worker scripts
    (route_task.py, task_complete.py, task_input.py, task_telemetry.py,
    task_transcribe.py — each a standalone script with no shared import), the
    same pattern as the target-injection-text triple-copy and
    TASK_STATES/transition-table five-copy already pinned above. Nothing
    pinned this fifth copy before this test (deep-recheck 2026-09-10): the
    five bodies happen to be byte-identical today, but a future edit to only
    one of them would sail through every existing gate silently."""
    import inspect

    reference = inspect.getsource(route_task.set_conversation_meta)
    for module in (task_complete, task_input, task_telemetry, task_transcribe):
        assert inspect.getsource(module.set_conversation_meta) == reference, (
            f"{module.__name__}.set_conversation_meta has drifted from route_task.py's copy"
        )


def test_task_states_sync():
    tasks_body = sql_tables(SCHEMA_SQL)["tasks"]
    from_sql = sql_check_list(tasks_body, "state")
    assert from_sql == extract_ledger_states()
    for module in (route_task, task_telemetry, task_input, task_complete, task_transcribe):
        assert module.TASK_STATES == from_sql


def test_transition_table_sync():
    from_ts = extract_ledger_transitions()
    for module in (route_task, task_telemetry, task_input, task_complete, task_transcribe):
        assert module.TASK_TRANSITIONS == from_ts


def test_shared_helper_blocks_byte_identical():
    blocks = {name: shared_block(name) for name in SCRIPT_NAMES}
    unique = set(blocks.values())
    assert len(unique) == 1, f"shared helper drifted across: {[n for n, b in blocks.items() if b != next(iter(unique))]}"
    block = next(iter(unique))
    # The helper must never create schema and must carry the pinned refusal.
    assert "CREATE TABLE" not in block and "CREATE INDEX" not in block
    assert "executescript" not in block
    assert LEDGER_MISSING_MSG in block


def test_transition_helper_matrix_accepts_only_table_edges(tmp_path, monkeypatch, capsys):
    """Thread lifecycle (2026-09-17): the helper's UPDATE predicate is the only
    gate — every (from, to) pair lands iff the pinned table allows it, and a
    refused pair writes neither state nor event."""
    for from_state in task_complete.TASK_STATES:
        for to_state in task_complete.TASK_STATES:
            home = tmp_path / f"{from_state}-{to_state}"
            db_path = make_case(home, monkeypatch, task_state=from_state)
            outcome, _ = call_transition(task_complete, TASK_ID, to_state,
                                         TRANSITION_EVENT_FOR[to_state])
            legal = to_state in task_complete.TASK_TRANSITIONS[from_state]
            state = fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                              (TASK_ID,))["state"]
            kinds = [e["kind"] for e in fetch_all(db_path, "SELECT kind FROM events")]
            if legal:
                assert outcome == "ok", (from_state, to_state)
                assert state == to_state, (from_state, to_state)
                assert kinds == [TRANSITION_EVENT_FOR[to_state]], (from_state, to_state)
            else:
                assert outcome == "refused", (from_state, to_state)
                assert state == from_state, (from_state, to_state)
                assert kinds == [], (from_state, to_state)
    capsys.readouterr()


def test_transition_done_cancel_live_run_allowance(tmp_path, monkeypatch, capsys):
    """The live_run conditional edge (2026-10-29): done -> cancelled exists ONLY
    through the explicit, evidence-bearing opt-in the caller passes after a
    live async-work registry row named the task (the stop control on a done
    turn whose background run still works). Without the opt-in the pinned
    matrix above already proves done is terminal; with it the flip lands and
    writes the paired event; any other target is refused."""
    db_path = make_case(tmp_path, monkeypatch, task_state="done")
    outcome, _ = call_transition(task_complete, TASK_ID, "cancelled", "task.cancelled")
    assert outcome == "refused"
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["state"] == "done"

    outcome, ref_id = call_transition(task_complete, TASK_ID, "cancelled", "task.cancelled",
                                      allow_done_with_live_run=True)
    assert outcome == "ok"
    assert ref_id is not None
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["state"] == "cancelled"
    kinds = [e["kind"] for e in fetch_all(db_path, "SELECT kind FROM events")]
    assert kinds == ["task.cancelled"]

    # The opt-in never widens any other target.
    db_path2 = make_case(tmp_path / "wrong-target", monkeypatch, task_state="done")
    outcome, _ = call_transition(task_complete, TASK_ID, "done", "task.completed",
                                 allow_done_with_live_run=True)
    assert outcome == "refused"
    assert fetch_one(db_path2, "SELECT state FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["state"] == "done"
    capsys.readouterr()


def test_transition_allowance_refused_for_other_targets(tmp_path, monkeypatch, capsys):
    """The opt-in flag refuses any to_state other than cancelled, even from a
    done row — the allowance is scoped, never a general done exit."""
    db_path = make_case(tmp_path, monkeypatch, task_state="done")
    outcome, _ = call_transition(task_complete, TASK_ID, "failed", "task.failed",
                                 allow_done_with_live_run=True)
    assert outcome == "refused"
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["state"] == "done"
    capsys.readouterr()


# ---------------------------------------------------------------------------
# SM1 — python mirrors pinned to the ledger's declared state spec
# (request-status wave 1, WP-03). The TS side declares the conditional edges,
# the per-target event kinds and the one eventless move as DATA; these tests
# pin the python copies 1:1 and re-derive the terminal set from the table.
# ---------------------------------------------------------------------------


SHARED_BLOCK_MODULE_NAMES = {"route_task.py", "task_complete.py", "task_input.py",
                           "task_telemetry.py", "task_transcribe.py"}


def test_sm1_terminal_set_derives_from_table():
    """Every shared-block script's TERMINAL_TASK_STATES equals the set
    re-derived from ledger.ts TASK_TRANSITIONS (every out-edge is to
    cancelled), never a hand copy (request-status wave 1, WP-03)."""
    derived = {s for s in extract_ledger_states()
               if all(t == "cancelled" for t in extract_ledger_transitions()[s])}
    for module in (route_task, task_complete, task_input, task_telemetry, task_transcribe):
        assert set(module.TERMINAL_TASK_STATES) == derived, module.__name__
    assert route_task.TERMINAL_TASK_STATES == ('done', 'failed', 'cancelled', 'transcribe_failed')


def test_sm1_conditional_edges_match_ts(tmp_path, monkeypatch, capsys):
    """The allow_* kwargs of each shared transition_task equal the pythonFlags
    declared in ledger.ts TASK_CONDITIONAL_TRANSITIONS, and each edge opens
    ONLY on its flag (request-status wave 1, WP-03)."""
    edges = extract_ts_conditional_edges()
    for module in (route_task, task_complete, task_input, task_telemetry, task_transcribe):
        allow_params = {name for name in inspect.signature(module.transition_task).parameters
                        if name.startswith("allow_")}
        assert allow_params == {flag for _from, _to, flag in edges.values()}, module.__name__
    transitions = extract_ledger_transitions()
    for condition, (from_state, to_state, flag) in edges.items():
        # Without the flag the move is refused; with it the move lands and
        # writes exactly its paired event.
        db_path = make_case(tmp_path / f"{condition}-without", monkeypatch,
                            task_state=from_state)
        outcome, _ = call_transition(task_complete, TASK_ID, to_state,
                                     TRANSITION_EVENT_FOR[to_state])
        assert outcome == "refused", (condition, from_state, to_state)
        assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                         (TASK_ID,))["state"] == from_state

        db_path = make_case(tmp_path / f"{condition}-with", monkeypatch,
                            task_state=from_state)
        outcome, _ = call_transition(task_complete, TASK_ID, to_state,
                                     TRANSITION_EVENT_FOR[to_state], **{flag: True})
        assert outcome == "ok", (condition, from_state, to_state)
        assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                         (TASK_ID,))["state"] == to_state
        kinds = [e["kind"] for e in fetch_all(db_path, "SELECT kind FROM events")]
        assert kinds == [TRANSITION_EVENT_FOR[to_state]], (condition, from_state, to_state)

        # The flag opens only its own pair: from every other state whose table
        # row lacks `to`, the move is still refused — EXCEPT a from-state of
        # another edge sharing the SAME flag (one python flag may serve
        # several TS rows: allow_dispatch_suspended serves BOTH the
        # dispatch_suspended (received->done) and
        # dispatch_suspended_transcribing (transcribing->done) rows, so each
        # row's twin from-state is admitted by the same flag).
        sibling_from_states = {frm for frm, _t, fl in edges.values() if fl == flag}
        for other in extract_ledger_states():
            if other == from_state or to_state in transitions[other]:
                continue
            if other in sibling_from_states:
                continue
            db_path = make_case(tmp_path / f"{condition}-from-{other}", monkeypatch,
                                task_state=other)
            outcome, _ = call_transition(task_complete, TASK_ID, to_state,
                                         TRANSITION_EVENT_FOR[to_state], **{flag: True})
            assert outcome == "refused", (condition, other, to_state)
            assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                             (TASK_ID,))["state"] == other
    capsys.readouterr()


def test_sm1_dispatch_suspended_edge_pair(tmp_path, monkeypatch):
    """WP-1 python mirror (member-tenant leak fence, sequenced to WP-7 per the
    WP-01 report addendum): the containment gate's conditional pair opens ONLY
    on `allow_dispatch_suspended` — ONE python flag serving both TS rows
    (dispatch_suspended: received->done; dispatch_suspended_transcribing:
    transcribing->done). Without the flag the two moves stay refused; a
    cancelled task refuses under the flag (the pair opens only the two named
    edges, not a blanket path to done)."""

    edges = extract_ts_conditional_edges()
    assert edges["dispatch_suspended"] == ("received", "done", "allow_dispatch_suspended")
    assert edges["dispatch_suspended_transcribing"] == (
        "transcribing", "done", "allow_dispatch_suspended")

    db_path = make_case(tmp_path / "susp-received-without", monkeypatch, task_state="received")
    outcome, _ = call_transition(task_complete, TASK_ID, "done", TRANSITION_EVENT_FOR["done"])
    assert outcome == "refused"
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["state"] == "received"

    db_path = make_case(tmp_path / "susp-received-with", monkeypatch, task_state="received")
    outcome, _ = call_transition(task_complete, TASK_ID, "done",
                                 TRANSITION_EVENT_FOR["done"],
                                 allow_dispatch_suspended=True)
    assert outcome == "ok"
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["state"] == "done"
    kinds = [e["kind"] for e in fetch_all(db_path, "SELECT kind FROM events")]
    assert kinds == [TRANSITION_EVENT_FOR["done"]]

    db_path = make_case(tmp_path / "susp-transcribing-with", monkeypatch,
                        task_state="transcribing")
    outcome, _ = call_transition(task_complete, TASK_ID, "done",
                                 TRANSITION_EVENT_FOR["done"],
                                 allow_dispatch_suspended=True)
    assert outcome == "ok"
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["state"] == "done"

    db_path = make_case(tmp_path / "susp-cancelled-with", monkeypatch, task_state="cancelled")
    outcome, _ = call_transition(task_complete, TASK_ID, "done",
                                 TRANSITION_EVENT_FOR["done"],
                                 allow_dispatch_suspended=True)
    assert outcome == "refused"
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["state"] == "cancelled"


def test_sm1_event_kinds_match_ts():
    """Every transition_task call site in scripts/*.py passes an event kind
    declared for its target in ledger.ts TRANSITION_EVENT_KINDS — or None on
    a move EVENTLESS_TASK_TRANSITIONS declares for that file (request-status
    wave 1, WP-03)."""
    kinds_for = extract_ts_event_kinds()
    eventless = extract_ts_eventless()
    for to_state, kind in TRANSITION_EVENT_FOR.items():
        assert kind in kinds_for[to_state], (to_state, kind)
    # A Name arg 3 is legal only where task_telemetry dispatches on `kind`;
    # the call must sit in the BODY of the enclosing `kind == "<expected>"`
    # guard (an elif is an ast.If inside the parent's orelse).
    name_arg_allowed = {("task_telemetry.py", "running"): "task.progress",
                        ("task_telemetry.py", "failed"): "task.failed"}
    visited = 0
    for path in sorted(SCRIPTS.glob("*.py")):
        tree = ast.parse(path.read_text(encoding="utf-8"))
        parents: dict[ast.AST, ast.AST] = {}
        for parent_node in ast.walk(tree):
            for child in ast.iter_child_nodes(parent_node):
                parents[child] = parent_node
        for node in ast.walk(tree):
            if not (isinstance(node, ast.Call) and isinstance(node.func, ast.Name)
                    and node.func.id == "transition_task"):
                continue
            visited += 1
            assert len(node.args) >= 4, \
                f"{path.name}:{node.lineno} transition_task has under 4 positional args"
            to_arg, kind_arg = node.args[2], node.args[3]
            assert isinstance(to_arg, ast.Constant) and isinstance(to_arg.value, str), \
                f"{path.name}:{node.lineno} to_state is not a string constant"
            to_state = to_arg.value
            if isinstance(kind_arg, ast.Constant) and kind_arg.value is None:
                writers = [writer for _f, t, writer in eventless if t == to_state]
                assert any(w.startswith(path.name) for w in writers), \
                    (f"{path.name}:{node.lineno} eventless move to {to_state} is not "
                     f"declared for this file in EVENTLESS_TASK_TRANSITIONS")
            elif isinstance(kind_arg, ast.Constant) and isinstance(kind_arg.value, str):
                assert kind_arg.value in kinds_for[to_state], \
                    (f"{path.name}:{node.lineno} kind {kind_arg.value!r} is not declared "
                     f"for {to_state} in TRANSITION_EVENT_KINDS")
            elif isinstance(kind_arg, ast.Name):
                expected = name_arg_allowed.get((path.name, to_state))
                assert expected is not None, \
                    f"{path.name}:{node.lineno} unexpected non-constant kind for {to_state}"
                assert expected in kinds_for[to_state]
                guard = None
                prev = node
                cur = parents.get(node)
                while cur is not None:
                    if (isinstance(cur, ast.If) and isinstance(cur.test, ast.Compare)
                            and isinstance(cur.test.left, ast.Name)
                            and cur.test.left.id == "kind"
                            and len(cur.test.ops) == 1
                            and isinstance(cur.test.ops[0], ast.Eq)
                            and len(cur.test.comparators) == 1
                            and isinstance(cur.test.comparators[0], ast.Constant)
                            and isinstance(cur.test.comparators[0].value, str)):
                        guard = cur
                        break
                    prev = cur
                    cur = parents.get(cur)
                assert guard is not None, \
                    f"{path.name}:{node.lineno} no enclosing `kind ==` guard found"
                assert guard.test.comparators[0].value == expected, \
                    (f"{path.name}:{node.lineno} sits under kind == "
                     f"{guard.test.comparators[0].value!r}, expected {expected!r}")
                assert prev in guard.body, \
                    f"{path.name}:{node.lineno} call sits in the guard's orelse"
            else:
                raise AssertionError(
                    f"{path.name}:{node.lineno} transition_task kind arg is neither a "
                    f"constant nor the dispatch name: {ast.dump(kind_arg)}")
    assert visited == 14, \
        f"expected the 14 transition_task call sites (13 before the parked " \
        f"follow-up close was added 2026-12-01; 16 before the join-time " \
        f"supersede blocks were deleted 2026-12-01), saw {visited}"


def test_sm1_no_raw_state_update_in_scripts():
    """No script moves tasks.state outside transition_task — a raw UPDATE
    bypasses the gate and the paired event (request-status wave 1, WP-03)."""
    raw_update = re.compile(r"UPDATE\s+tasks\s+SET\s+state\b", re.I)
    for path in sorted(SCRIPTS.glob("*.py")):
        assert not raw_update.search(path.read_text(encoding="utf-8")), path.name


def test_sm1_no_hand_copied_state_category():
    """A FULL state category (ALL/LIVE/TERMINAL) exists only as the declared
    constants inside the five shared helper blocks; anywhere else is a hand
    copy that drifts (request-status wave 1, WP-03)."""
    states = extract_ledger_states()
    derived_terminal = {s for s in states
                        if all(t == "cancelled" for t in extract_ledger_transitions()[s])}
    violations: list[str] = []
    for path in sorted(SCRIPTS.glob("*.py")):
        text = path.read_text(encoding="utf-8")
        hits = state_category_copies(text, states, derived_terminal)
        if path.name not in SHARED_BLOCK_MODULE_NAMES:
            for cat, line in hits:
                violations.append(f"{path.name}:{line} {cat}")
            continue
        block_match = re.search(
            r"^# BEGIN SHARED LEDGER HELPER\n(.*?)^# END SHARED LEDGER HELPER",
            text, re.S | re.M)
        assert block_match, f"{path.name}: shared helper block not found"
        block_start = text.count("\n", 0, block_match.start(1)) + 1
        block_end = text.count("\n", 0, block_match.end(1)) + 1
        inside = [(cat, line) for cat, line in hits if block_start <= line <= block_end]
        outside = [(cat, line) for cat, line in hits
                   if not (block_start <= line <= block_end)]
        cats = [cat for cat, _line in inside]
        if cats != ["ALL", "TERMINAL"]:
            violations.append(
                f"{path.name}: shared-block categories {cats} != ['ALL', 'TERMINAL']")
        for cat, line in outside:
            violations.append(f"{path.name}:{line} {cat} outside the shared block")
    assert not violations, "hand-copied state categories: " + "; ".join(violations)


def test_transition_helper_race_two_writers_one_wins_no_second_event(tmp_path, monkeypatch, capsys):
    """Two writers race the same completion: exactly one lands, the loser is
    refused, and exactly one task.completed event exists."""
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    barrier = threading.Barrier(2)
    outcomes: list[str] = []
    lock = threading.Lock()

    def writer() -> None:
        conn = task_complete.open_ledger()
        try:
            barrier.wait()
            try:
                with conn:
                    task_complete.transition_task(conn, TASK_ID, "done", "task.completed",
                                                  {"result_chars": 1})
                result = "ok"
            except SystemExit:
                result = "refused"
        finally:
            conn.close()
        with lock:
            outcomes.append(result)

    threads = [threading.Thread(target=writer) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)
    assert sorted(outcomes) == ["ok", "refused"]
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?", (TASK_ID,))["state"] == "done"
    assert len(fetch_all(db_path, "SELECT * FROM events WHERE kind = 'task.completed'")) == 1
    capsys.readouterr()


def test_transition_helper_expires_only_the_tasks_own_asks_when_leaving_awaiting_input(tmp_path, monkeypatch, capsys):
    db_path = make_case(tmp_path, monkeypatch, task_state="awaiting_input")
    other_id = "vi-" + "cd" * 6
    seed_task(db_path, task_id=other_id, state="awaiting_input", conversation_id=TASK_ID)
    own_ask, other_ask = "ir-" + "aa" * 6, "ir-" + "bb" * 6
    seed_pending_ask(db_path, own_ask, TASK_ID)
    seed_pending_ask(db_path, other_ask, other_id)
    status = lambda rid: fetch_one(db_path, "SELECT status FROM input_requests WHERE request_id = ?",
                                   (rid,))["status"]
    assert call_transition(task_telemetry, TASK_ID, "failed", "task.failed",
                           payload={"reason": "r"})[0] == "ok"
    assert status(own_ask) == "expired"
    assert status(other_ask) == "pending"
    assert call_transition(task_telemetry, other_id, "cancelled", "task.cancelled",
                           payload={"by": "operator"})[0] == "ok"
    assert status(other_ask) == "cancelled"
    third_id, third_ask = "vi-" + "ef" * 6, "ir-" + "cc" * 6
    seed_task(db_path, task_id=third_id, state="awaiting_input", conversation_id=TASK_ID)
    seed_pending_ask(db_path, third_ask, third_id)
    assert call_transition(task_telemetry, third_id, "running", "task.input_received")[0] == "ok"
    assert status(third_ask) == "pending", "the answer path (-> running) leaves asks alone"
    capsys.readouterr()


# ---------------------------------------------------------------------------
# AI-234: sanitizeSuggestedItems regex sync — the Python twin in
# task_complete.py must match the TS canonical in
# projects/telegram-bot/src/logic.ts byte-for-byte. Builder A owns the TS
# version; this test is the shared seam. When Builder A's logic.ts has not
# landed yet, the cross-language assertion skips (the Python pin still runs).
# ---------------------------------------------------------------------------

# The exact regex pattern string transcribed from the AI-234 spec definition:
# backticks, braces, brackets, angle, =, |, //, \\, file extensions at word
# edge, http, 0x/hex runs.
EXPECTED_SUGGESTED_ITEM_NONPLAIN_PATTERN = (
    r"[`{}[\]<>|=]"
    r"|\/\/"
    r"|\\"
    r"|\.\w{1,4}\b"
    r"|http"
    r"|0x[0-9a-fA-F]+"
)

LOGIC_TS = REPO / "projects" / "telegram-bot" / "src" / "logic.ts"


def _extract_suggested_item_nonplain_pattern_py() -> str:
    """Extract the raw regex pattern string from task_complete.py's
    SUGGESTED_ITEM_NONPLAIN_RE compiled regex."""
    return task_complete.SUGGESTED_ITEM_NONPLAIN_RE.pattern


def _extract_suggested_item_nonplain_pattern_ts() -> str | None:
    """Extract the raw regex pattern string from logic.ts's
    sanitizeSuggestedItems. Returns None when Builder A has not landed it."""
    if not LOGIC_TS.exists():
        return None
    text = LOGIC_TS.read_text(encoding="utf-8")
    # The TS canonical defines the regex as a RegExp literal or via new RegExp.
    # Match a RegExp literal: /pattern/flags  — capture the pattern source.
    match = re.search(r"SUGGESTED_ITEM_NONPLAIN_RE\s*=\s*/((?:[^/\\]|\\.)*)/", text)
    if match:
        return match.group(1)
    # Fallback: new RegExp("pattern", "flags")
    match = re.search(r'SUGGESTED_ITEM_NONPLAIN_RE\s*=\s*new RegExp\(\s*"((?:[^"\\]|\\.)*)"', text)
    if match:
        return match.group(1).replace(r"\\" , "\\")
    return None


def test_suggested_items_regex_pinned_to_spec():
    """The Python regex pattern equals the spec's definition exactly."""
    py_pattern = _extract_suggested_item_nonplain_pattern_py()
    assert py_pattern == EXPECTED_SUGGESTED_ITEM_NONPLAIN_PATTERN, (
        f"Python SUGGESTED_ITEM_NONPLAIN_RE pattern drifted from the spec:\n"
        f"  expected: {EXPECTED_SUGGESTED_ITEM_NONPLAIN_PATTERN!r}\n"
        f"  got:      {py_pattern!r}"
    )


def test_suggested_items_regex_syncs_with_ts_logic():
    """The Python regex pattern is byte-equal to the TS canonical in logic.ts.
    Skips when Builder A's sanitizeSuggestedItems has not landed yet."""
    ts_pattern = _extract_suggested_item_nonplain_pattern_ts()
    if ts_pattern is None:
        pytest.skip("Builder A's SUGGESTED_ITEM_NONPLAIN_RE not yet landed in "
                    "projects/telegram-bot/src/logic.ts — cross-language sync "
                    "test will activate when it lands")
    py_pattern = _extract_suggested_item_nonplain_pattern_py()
    assert py_pattern == ts_pattern, (
        f"sanitizeSuggestedItems regex drifted between Python and TS:\n"
        f"  python: {py_pattern!r}\n"
        f"  ts:     {ts_pattern!r}"
    )


def test_suggested_items_caps_sync():
    """The 4/40 caps match between Python and the spec."""
    assert task_complete.SUGGESTED_ITEM_MAX == 4
    assert task_complete.SUGGESTED_ITEM_LABEL_MAX == 40


def test_sanitize_suggested_items_drops_non_plain():
    """The Python twin drops code symbols, paths, URLs; keeps plain prose."""
    sanitize = task_complete.sanitize_suggested_items
    # Plain prose survives
    assert sanitize(["Tell me more", "Show the details"]) == ["Tell me more", "Show the details"]
    # Backticks, braces, brackets, angle, =, |, //, \\, file ext, http, 0x all drop
    assert sanitize(["`code`"]) == []
    assert sanitize(["{json}"]) == []
    assert sanitize(["[array]"]) == []
    assert sanitize(["<tag>"]) == []
    assert sanitize(["key=value"]) == []
    assert sanitize(["a|b"]) == []
    assert sanitize(["a//b"]) == []
    assert sanitize(["a\\b"]) == []
    assert sanitize(["file.pdf"]) == []
    assert sanitize(["http://example.com"]) == []
    assert sanitize(["0xDEADBEEF"]) == []
    # Mixed: plain survives, non-plain drops
    assert sanitize(["Tell me more", "`code`", "Show the details"]) == ["Tell me more", "Show the details"]
    # Empty / whitespace / too long drop
    assert sanitize(["", "   ", "x" * 41]) == []
    # Caps at 4
    assert sanitize(["a", "b", "c", "d", "e"]) == ["a", "b", "c", "d"]
    # Dedup
    assert sanitize(["Tell me more", "Tell me more"]) == ["Tell me more"]
    # None / empty input
    assert sanitize(None) == []
    assert sanitize([]) == []


def test_missing_ledger_refuses_and_creates_nothing(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    proc = run_script("task_complete.py", "--task", TASK_ID, "--summary", "done",
                      pa_home=tmp_path)
    payload = expect_fail(proc, LEDGER_MISSING_MSG)
    assert payload == {"ok": False, "error": LEDGER_MISSING_MSG}
    assert not (tmp_path / "voice-inbox" / "ledger.sqlite").exists()


def test_schemaless_ledger_refuses(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    (tmp_path / "voice-inbox").mkdir(parents=True)
    (tmp_path / "voice-inbox" / "ledger.sqlite").write_bytes(b"")
    shot = tmp_path / "shot.png"  # task_blocker_ask copies this before its child refuses
    shot.write_bytes(b"x")
    cases = [
        ("route_task.py", ["--task", TASK_ID, "--topic", TOPIC_KEY, "--reason", "r"]),
        ("task_telemetry.py", ["start", "--task", TASK_ID]),
        ("task_input.py", ["create", "--task", TASK_ID, "--kind", "text", "--prompt", "ok"]),
        ("task_complete.py", ["--task", TASK_ID, "--summary", "done"]),
        ("task_transcribe.py", ["--task", TASK_ID, "--transcript", "hello"]),
        ("task_blocker_ask.py", ["--task", TASK_ID, "--screenshot", str(shot), "--prompt", "p"]),
    ]
    for name, argv in cases:
        expect_fail(run_script(name, *argv, pa_home=tmp_path), LEDGER_MISSING_MSG)


# ---------------------------------------------------------------------------
# route_task.py
# ---------------------------------------------------------------------------


def test_route_happy_path_from_received(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch)
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "reports fit here", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["ok"] is True
    assert payload["task_id"] == TASK_ID
    assert payload["state"] == "routed"
    assert payload["routed_to"] == TOPIC_KEY
    assert payload["steer_outcome"] == "not-requested"

    task = fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["state"] == "routed"
    assert task["routed_to"] == TOPIC_KEY
    assert task["routing_reason"] == "reports fit here"

    event = fetch_one(
        db_path,
        "SELECT * FROM events WHERE task_id = ? AND kind = 'task.routed'", (TASK_ID,))
    assert event["ref_id"] == payload["ref_id"]
    assert re.fullmatch(r"s-[0-9a-f]{12}", event["ref_id"])
    # No steer_mode on this task: the payload deep-equals exactly {routed_to,
    # reason} — no steer keys.
    assert json.loads(event["payload_json"]) == {"routed_to": TOPIC_KEY, "reason": "reports fit here"}
    assert event["tenant_id"] == TENANT_ID
    assert re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z", event["ts"])

    entries = read_queue(tmp_path)
    assert len(entries) == 1
    entry = entries[0]
    assert list(entry.keys()) == ["q_id", "ts", "task_id", "tenant_id", "chat_id",
                                  "thread_id", "text", "ref_id"]
    assert re.fullmatch(r"rq-[0-9a-f]{12}", entry["q_id"])
    assert entry["task_id"] == TASK_ID
    assert entry["tenant_id"] == TENANT_ID
    assert entry["chat_id"] == CHAT_ID and isinstance(entry["chat_id"], int)
    assert entry["thread_id"] == THREAD_ID and isinstance(entry["thread_id"], int)
    assert entry["ref_id"] == payload["ref_id"]


def test_route_queue_text_matches_contract(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch)
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "reports fit here", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    repo = REPO.resolve().as_posix()
    expected = EXPECTED_TARGET_TEXT.format(
        task_id=TASK_ID, reason="reports fit here", request_text=REQUEST_TEXT, repo=repo,
        briefing="", framing="", attachments="", device_segment="", work_contract=route_task.ORIGINAL_WORK_CONTRACT, **OPERATOR_SLOT_KWARGS)
    entries = read_queue(tmp_path)
    assert len(entries) == 1
    assert entries[0]["text"] == expected
    # Brief case 3 (2026-10-25): a plain work order renders byte-identically
    # to the pre-change text — the feedback contract never leaks in.
    assert route_task.FEEDBACK_TURN_CONTRACT not in entries[0]["text"]

# ---------------------------------------------------------------------------
# sys-typed-route-escalated (2026-10-26, vi-d78ee96d2e4d / vi-753b8f4976a2):
# a mangled mid-wave route_task.py edit killed EVERY typed-route dispatch for
# ~2 h (why=script-exit-1, scriptExit count 40 in the detector window) and the
# crashes left NO structured output — the typed-route drain captures stdout
# next to the exit code, but a bare traceback renders nothing there, so the
# failure took an hour of forensics. Two pins:
#   1. the recorded drain invocation (continuation + brain carry + resume
#      answer, conversation with prior turns) routes clean — a red here means
#      the tree's route_task.py is broken again and the wave must not land;
#   2. ANY unhandled crash still renders the standard {"ok": false} line on
#      stdout (guarded_main), so the next mangle is diagnosable from the logs.
# ---------------------------------------------------------------------------

CARRY_TEST_ID = "vi-" + "cd" * 6
ANCHOR_TEST_ID = "vi-" + "ef" * 6


def test_route_continuation_carry_and_resume_recorded_shape(tmp_path, monkeypatch):
    """Replay of the recorded 2026-10-26 drain invocation: --continues into a
    conversation with prior turns, --decision-json carry, --resume-answer.
    The mangled mid-wave tree exited 1 on exactly this shape; at HEAD it must
    route (exit 0) with the carry + resume keys on the queue line and the
    briefing head present (F1 gate satisfied)."""
    db_path = make_case(tmp_path, monkeypatch)
    seed_task(db_path, task_id=ANCHOR_TEST_ID, state="done",
              request_text="earlier turn of the same conversation",
              conversation_id=ANCHOR_TEST_ID)
    carry = ('{"v":1,"tier":"standard","score":3,"chain":["agy"],'
             '"hops":[{"worker":"agy"}],"confidence":"high",'
             '"effort_proj":"applied"}')
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "Placed in Reports automatically: it continues the conversation.",
                      "--continues", ANCHOR_TEST_ID,
                      "--decision-json", carry,
                      "--resume-answer", "fresh", pa_home=tmp_path)
    assert proc.returncode == 0, f"stderr={proc.stderr}"
    payload = out_json(proc)
    assert payload["ok"] is True and payload["state"] == "routed"

    entries = read_queue(tmp_path)
    assert len(entries) == 1
    entry = entries[0]
    # The brain carry rides the line (contract v6) so the destination never
    # re-asks, and the resume answer rides non-steer entries (contract v7).
    assert entry["decision"]["v"] == 1
    assert entry["decision"]["tier"] == "standard"
    assert entry["decision"]["hops"] == [{"worker": "agy"}]
    assert entry["resume"] == "fresh"
    # F1: the continuation's entry carries the full briefing head for the
    # joined conversation — a contextless continuation must be impossible.
    assert route_task.carries_own_briefing_head(entry["text"], ANCHOR_TEST_ID)


def test_route_crash_renders_structured_failure(monkeypatch, capsys):
    """An unhandled crash inside main() must still print the standard
    {"ok": false} failure line on stdout (what the typed-route drain captures)
    and the traceback on stderr, then exit 1. Against the unguarded entry the
    stdout line is absent — that absence is what made the 2026-10-26 incident
    invisible."""
    def boom():
        raise RuntimeError("mangled mid-wave edit")
    monkeypatch.setattr(route_task, "main", boom)
    with pytest.raises(SystemExit) as excinfo:
        route_task.guarded_main()
    assert excinfo.value.code == 1
    captured = capsys.readouterr()
    payload = json.loads(captured.out.strip().splitlines()[-1])
    assert payload["ok"] is False
    assert "RuntimeError" in payload["error"]
    assert "mangled mid-wave edit" in payload["error"]
    assert "Traceback" in captured.err


def test_route_guarded_main_lets_fail_exit_through(monkeypatch, capsys):
    """fail() communicates via SystemExit(code) + its own stdout line; the
    guard must pass it through byte-identically, never double-print or
    re-wrap it."""
    def refuse():
        print(json.dumps({"ok": False, "error": "task not found: vi-x"}))
        raise SystemExit(1)
    monkeypatch.setattr(route_task, "main", refuse)
    with pytest.raises(SystemExit) as excinfo:
        route_task.guarded_main()
    assert excinfo.value.code == 1
    captured = capsys.readouterr()
    assert json.loads(captured.out.strip().splitlines()[-1]) == {
        "ok": False, "error": "task not found: vi-x"}


def test_route_unhandled_crash_renders_structured_failure_end_to_end(tmp_path, monkeypatch):
    """The recorded 2026-10-26 signature, reproduced as a real process: an
    unhandled exception inside route_task.py (here: the topics registry path is
    a directory, so resolve_topic's open() raises OSError) exited 1 with an
    EMPTY stdout and only a bare traceback — which is exactly the
    typed-route-script-failed line the drain logged with no reason. The same
    crash must now render the standard {"ok": false} line naming the exception
    before exiting 1."""
    make_case(tmp_path, monkeypatch)
    topics = tmp_path / "telegram-topic-names.json"
    topics.unlink()
    topics.mkdir()
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "Placed in Reports automatically.", pa_home=tmp_path)
    assert proc.returncode == 1
    payload = out_json(proc)
    assert payload["ok"] is False
    assert re.match(r"unhandled \w*Error: ", payload["error"]), payload
    assert "Traceback" in proc.stderr


# ---------------------------------------------------------------------------
# Device segment (schema v19, 2026-09-30) — python twin of bridge-writer.ts
# buildDeviceSegment; goldens shared with the TS suite (spec §2.4).
# ---------------------------------------------------------------------------

DEVICE_SEGMENT_ROW1 = (
    "Asked from the operator's device: Android, the installed app (not the browser), "
    "timezone Asia/Kolkata, locale en-IN. "
)


def test_device_segment_golden():
    """The §2.4 golden vectors against the live build_device_segment."""
    assert route_task.build_device_segment(
        "Android", "app", "Asia/Kolkata", "en-IN") == DEVICE_SEGMENT_ROW1
    assert route_task.build_device_segment(
        "iOS", "browser", "Europe/Paris", "fr-FR") == (
        "Asked from the operator's device: iOS, the browser (not an installed app), "
        "timezone Europe/Paris, locale fr-FR. ")
    assert route_task.build_device_segment(
        "Windows", None, "Asia/Kolkata", None) == (
        "Asked from the operator's device: Windows, timezone Asia/Kolkata. ")
    assert route_task.build_device_segment(None, None, None, None) == ""


def test_device_segment_member_golden():
    """WP-7 (member-tenant leak fence): a member-class segment says "the
    requester's device" — never the operator framing. All-absent still
    renders '' for either role."""
    assert route_task.build_device_segment(
        "Android", "app", "Asia/Kolkata", "en-IN", role="member") == (
        "Asked from the requester's device: Android, the installed app (not the browser), "
        "timezone Asia/Kolkata, locale en-IN. ")
    assert route_task.build_device_segment(
        "Windows", None, "Asia/Kolkata", None, role="member") == (
        "Asked from the requester's device: Windows, timezone Asia/Kolkata. ")
    assert route_task.build_device_segment(None, None, None, None, role="member") == ""


def test_route_queue_text_carries_device_segment(tmp_path, monkeypatch):
    """The real route_task.py subprocess renders the device segment of a task
    seeded WITH the four metadata values (§2.4 row 1) exactly once."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_task(db_path, device_os="Android", device_install="app",
              device_timezone="Asia/Kolkata", device_locale="en-IN")
    seed_topics(tmp_path)
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "reports fit here", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    entries = read_queue(tmp_path)
    assert len(entries) == 1
    assert entries[0]["text"].count(DEVICE_SEGMENT_ROW1) == 1


def test_route_queue_text_without_device_is_byte_unchanged(tmp_path, monkeypatch):
    """A task seeded without device fields renders byte-identically to the
    pre-v19 text — the absent-render '' rule, proven python-side."""
    make_case(tmp_path, monkeypatch)
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "reports fit here", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    repo = REPO.resolve().as_posix()
    expected = EXPECTED_TARGET_TEXT.format(
        task_id=TASK_ID, reason="reports fit here", request_text=REQUEST_TEXT, repo=repo,
        briefing="", framing="", attachments="", device_segment="", work_contract=route_task.ORIGINAL_WORK_CONTRACT, **OPERATOR_SLOT_KWARGS)
    entries = read_queue(tmp_path)
    assert len(entries) == 1
    assert entries[0]["text"] == expected


# ---------------------------------------------------------------------------
# --self-reroute: mid-task topic move (2026-09-25)
# ---------------------------------------------------------------------------

TOPIC_KEY_A = TOPIC_KEY
TOPIC_KEY_B = f"{CHAT_ID}_{THREAD_ID + 1}"
ROOT_ID = "vi-ROOT"
WORK_ID = "vi-WORK"
COMPOSITE_SUFFIX = " (task moved here mid-task — continue the running work, do not start over)"


def seed_two_topics(pa_home: Path) -> None:
    """Both legs of the self-reroute pair (A = home, B = destination) in the
    topic registry, so resolve_topic accepts either key."""
    (pa_home / "telegram-topic-names.json").write_text(json.dumps({
        str(CHAT_ID): {
            str(THREAD_ID): {"name": "Reports", "description": "report tasks"},
            str(THREAD_ID + 1): {"name": "Archive", "description": "overflow"},
        },
    }), encoding="utf-8")


def seed_self_reroute_case(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """A done skill-root home task vi-ROOT at A plus the running work turn
    vi-WORK executing under it, also at A; topics A and B both resolvable."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_task(db_path, task_id=ROOT_ID, source="skill", state="done", routed_to=TOPIC_KEY_A)
    seed_task(db_path, task_id=WORK_ID, state="running", routed_to=TOPIC_KEY_A,
              conversation_id=ROOT_ID, worker_dispatch_id="a1b2c3d4e5f6")
    seed_two_topics(tmp_path)
    return db_path


def test_self_reroute_moves_running_task_and_updates_root_home(tmp_path, monkeypatch):
    db_path = seed_self_reroute_case(tmp_path, monkeypatch)
    before = fetch_one(db_path, "SELECT worker_resource, worker_dispatch_id FROM tasks"
                                " WHERE task_id = ?", (WORK_ID,))
    proc = run_script("route_task.py", "--task", WORK_ID, "--topic", TOPIC_KEY_B,
                      "--reason", "better fit", "--self-reroute", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    composite = "better fit" + COMPOSITE_SUFFIX
    assert payload["ok"] is True
    assert payload["task_id"] == WORK_ID
    assert payload["state"] == "running"
    assert payload["moved"] is True
    assert payload["from"] == TOPIC_KEY_A
    assert payload["routed_to"] == TOPIC_KEY_B
    assert payload["queue_append"] == "appended"
    assert payload["conversation_id"] == ROOT_ID
    assert payload["root_moved"] is True

    task = fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (WORK_ID,))
    assert task["state"] == "running"
    assert task["routed_to"] == TOPIC_KEY_B
    assert task["routing_reason"] == composite
    assert task["worker_resource"] == before["worker_resource"]
    assert task["worker_dispatch_id"] == before["worker_dispatch_id"] == "a1b2c3d4e5f6"

    root = fetch_one(db_path, "SELECT routed_to FROM tasks WHERE task_id = ?", (ROOT_ID,))
    assert root["routed_to"] == TOPIC_KEY_B

    events = fetch_all(db_path, "SELECT * FROM events WHERE task_id = ?"
                                " AND kind = 'task.rerouted'", (WORK_ID,))
    assert len(events) == 1
    event = events[0]
    assert json.loads(event["payload_json"]) == {
        "from": TOPIC_KEY_A, "to": TOPIC_KEY_B, "reason": composite,
        "conversation_id": ROOT_ID,
    }
    assert event["ref_id"] == payload["ref_id"]

    entries = read_queue(tmp_path)
    assert len(entries) == 1
    entry = entries[0]
    assert list(entry.keys()) == ["q_id", "ts", "task_id", "tenant_id", "chat_id",
                                  "thread_id", "text", "ref_id"]
    assert "lean_text" not in entry
    assert entry["task_id"] == WORK_ID
    assert entry["tenant_id"] == TENANT_ID
    assert entry["chat_id"] == CHAT_ID and isinstance(entry["chat_id"], int)
    assert entry["thread_id"] == THREAD_ID + 1 and isinstance(entry["thread_id"], int)
    assert entry["ref_id"] == event["ref_id"]


def test_self_reroute_refuses_member_task_and_writes_nothing(tmp_path, monkeypatch):
    """Member gates (verifier 2026-11-23): the worker prompt invites a
    self-reroute, so a MEMBER-class task asking to move into another topic is
    refused deterministically on the LEDGER role — no routed_to change (task or
    root home), no task.rerouted event, no queue line. The operator control is
    test_self_reroute_moves_running_task_and_updates_root_home above."""
    db_path = seed_self_reroute_case(tmp_path, monkeypatch)
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute("UPDATE tenants SET role = 'member' WHERE tenant_id = ?", (TENANT_ID,))
    conn.close()
    proc = run_script("route_task.py", "--task", WORK_ID, "--topic", TOPIC_KEY_B,
                      "--reason", "better fit", "--self-reroute", pa_home=tmp_path)
    payload = expect_fail(proc, "can't be moved to another topic")
    assert payload["error"] == "This request stays in this account's inbox and can't be moved to another topic."
    task = fetch_one(db_path, "SELECT state, routed_to FROM tasks WHERE task_id = ?", (WORK_ID,))
    assert task == {"state": "running", "routed_to": TOPIC_KEY_A}
    root = fetch_one(db_path, "SELECT routed_to FROM tasks WHERE task_id = ?", (ROOT_ID,))
    assert root["routed_to"] == TOPIC_KEY_A
    assert fetch_all(db_path, "SELECT * FROM events WHERE kind = 'task.rerouted'") == []
    vi = tmp_path / "voice-inbox"
    assert not (vi / "route-queue.jsonl").exists() and not (vi / "route-queue-pwa.jsonl").exists()


def test_self_reroute_keeps_worker_identity_and_state(tmp_path, monkeypatch):
    db_path = seed_self_reroute_case(tmp_path, monkeypatch)
    before = fetch_one(db_path, "SELECT state, worker_resource, worker_dispatch_id,"
                                " worker_cli, worker_model, worker_effort"
                                " FROM tasks WHERE task_id = ?", (WORK_ID,))
    proc = run_script("route_task.py", "--task", WORK_ID, "--topic", TOPIC_KEY_B,
                      "--reason", "better fit", "--self-reroute", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    after = fetch_one(db_path, "SELECT state, worker_resource, worker_dispatch_id,"
                               " worker_cli, worker_model, worker_effort"
                               " FROM tasks WHERE task_id = ?", (WORK_ID,))
    assert after == before
    assert after["state"] == "running"
    kinds = [row["kind"] for row in fetch_all(
        db_path, "SELECT kind FROM events WHERE task_id = ?", (WORK_ID,))]
    assert kinds == ["task.rerouted"]


def test_self_reroute_queue_text_is_the_standard_target_text(tmp_path, monkeypatch):
    """Minimal seeding — no prior turns in the conversation — so the briefing
    is '' and the rendered entry is byte-pinnable against the transcribed
    EXPECTED_TARGET_TEXT, composite reason included."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_task(db_path, state="running", routed_to=TOPIC_KEY_A)
    seed_two_topics(tmp_path)
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY_B,
                      "--reason", "better fit", "--self-reroute", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    composite = "better fit" + COMPOSITE_SUFFIX
    entries = read_queue(tmp_path)
    assert len(entries) == 1
    assert entries[0]["text"] == EXPECTED_TARGET_TEXT.format(
        task_id=TASK_ID, reason=composite, request_text=REQUEST_TEXT,
        repo=REPO.resolve().as_posix(), briefing="", framing="", attachments="", device_segment="", work_contract=route_task.ORIGINAL_WORK_CONTRACT, **OPERATOR_SLOT_KWARGS)


def test_self_reroute_same_topic_redelivery_is_deduped(tmp_path, monkeypatch):
    db_path = seed_self_reroute_case(tmp_path, monkeypatch)
    argv = ("--task", WORK_ID, "--topic", TOPIC_KEY_B, "--reason", "better fit",
            "--self-reroute")
    first = run_script("route_task.py", *argv, pa_home=tmp_path)
    assert first.returncode == 0, first.stderr
    assert out_json(first)["moved"] is True

    event = fetch_one(db_path, "SELECT * FROM events WHERE task_id = ?"
                               " AND kind = 'task.rerouted'", (WORK_ID,))
    second = run_script("route_task.py", *argv, pa_home=tmp_path)
    assert second.returncode == 0, second.stderr
    second_payload = out_json(second)
    assert second_payload["ok"] is True
    assert second_payload["moved"] is False
    assert second_payload["queue_append"] == "skipped-duplicate"
    assert second_payload["ref_id"] == event["ref_id"]
    assert second_payload["routed_to"] == TOPIC_KEY_B
    assert "q_id" not in second_payload

    assert len(fetch_all(db_path, "SELECT * FROM events WHERE task_id = ?"
                                  " AND kind = 'task.rerouted'", (WORK_ID,))) == 1
    entries = read_queue(tmp_path)
    assert len(entries) == 1
    assert entries[0]["ref_id"] == event["ref_id"]

    # Sub-case: a same-topic call with NO prior move history is caller
    # confusion, not a delivery — nothing is appended and no q_id exists.
    case2 = tmp_path / "case2"
    db2 = make_ledger(case2)
    seed_task(db2, state="running", routed_to=TOPIC_KEY_B)
    seed_two_topics(case2)
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY_B,
                      "--reason", "r", "--self-reroute", pa_home=case2)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["moved"] is False
    assert payload["queue_append"] == "none"
    assert "q_id" not in payload
    assert not (case2 / "voice-inbox" / "route-queue.jsonl").exists()


@pytest.mark.parametrize(
    "seed_state,seed_routed_to,fragment",
    [
        ("received", None,
         f"task {TASK_ID} is received; --self-reroute moves a running task only"),
        ("routed", TOPIC_KEY_A,
         f"task {TASK_ID} is routed; --self-reroute moves a running task only"),
        ("awaiting_input", TOPIC_KEY_A,
         f"task {TASK_ID} is awaiting_input; it is waiting on the operator's answer — withdraw"
         f" the question (task_input.py cancel --task {TASK_ID}) or wait for the answer,"
         f" then --self-reroute"),
        ("done", TOPIC_KEY_A,
         f"task {TASK_ID} is done; --self-reroute moves a running task only"),
        ("cancelled", TOPIC_KEY_A,
         f"task {TASK_ID} is cancelled; --self-reroute moves a running task only"),
        ("transcribe_failed", None,
         f"task {TASK_ID} is transcribe_failed; --self-reroute moves a running task only"),
        ("running", None,
         f"task {TASK_ID} is running with no topic yet; route it normally"
         f" (route_task.py without --self-reroute)"),
    ],
)
def test_self_reroute_refuses_non_running_unplaced_and_terminal(
        tmp_path, monkeypatch, seed_state, seed_routed_to, fragment):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_task(db_path, state=seed_state, routed_to=seed_routed_to)
    seed_two_topics(tmp_path)
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY_B,
                      "--reason", "r", "--self-reroute", pa_home=tmp_path)
    expect_fail(proc, fragment)
    task = fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["state"] == seed_state
    assert task["routed_to"] == seed_routed_to
    assert task["routing_reason"] is None
    assert fetch_all(db_path, "SELECT * FROM events") == []
    assert not (tmp_path / "voice-inbox" / "route-queue.jsonl").exists()


def test_self_reroute_refuses_unresolvable_target_and_flag_conflicts(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_task(db_path, state="running", routed_to=TOPIC_KEY_A)
    seed_two_topics(tmp_path)
    for bad_topic, fragment in (
            ("not-a-topic-key", "invalid topic key"),
            ("-1009999999999_9999", "unknown topic")):
        proc = run_script("route_task.py", "--task", TASK_ID, "--topic", bad_topic,
                          "--reason", "r", "--self-reroute", pa_home=tmp_path)
        expect_fail(proc, fragment)
    task = fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["state"] == "running"
    assert task["routed_to"] == TOPIC_KEY_A
    assert fetch_all(db_path, "SELECT * FROM events") == []
    assert not (tmp_path / "voice-inbox" / "route-queue.jsonl").exists()

    # --topic-name rides with --create-topic: bare --topic-name is caught by
    # the earlier "--topic-name is only valid with --create-topic" parser
    # check, and the conflict loop then names --create-topic first.
    for flag_argv in (
            ("--continues", ROOT_ID),
            ("--create-topic",),
            ("--create-topic", "--topic-name", "Formed"),
            ("--title", "New title"),
            ("--reroute",),
            ("--resume-answer", "fresh")):
        proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY_B,
                          "--reason", "r", "--self-reroute", *flag_argv, pa_home=tmp_path)
        assert proc.returncode == 2, (flag_argv, proc.returncode, proc.stderr)
        assert "--self-reroute cannot be combined with" in proc.stderr


def test_target_template_leaves_briefing_headroom():
    """The growth gate: the target template plus the briefing floor must stay
    inside the steer-limit budget; a future sentence that overgrows it fails
    here visibly (computed, never hardcoded)."""
    base = route_task.TARGET_INJECTION_TEMPLATE.format(
        task_id="vi-aaaaaaaaaaaa", reason="r",
        request_text="Write a Strava caption for today's workout",
        repo=REPO.resolve().as_posix(), briefing="", framing="", attachments="", device_segment="", work_contract=route_task.ORIGINAL_WORK_CONTRACT, **OPERATOR_SLOT_KWARGS)
    assert len(base) + route_task.CONVERSATION_BRIEFING_MIN <= route_task.ROUTE_TEXT_MAX


def test_target_template_leaves_briefing_headroom_device():
    """Worst-case device metadata (schema v19, 2026-09-30): even the maximal
    segment (os at the 32-char cap, timezone at 64, locale at 34, install
    'app') must leave the briefing floor inside ROUTE_TEXT_MAX."""
    base = route_task.TARGET_INJECTION_TEMPLATE.format(
        task_id="vi-aaaaaaaaaaaa", reason="r",
        request_text="Write a Strava caption for today's workout",
        repo=REPO.resolve().as_posix(), briefing="", framing="",
        attachments="",
        device_segment=route_task.build_device_segment(
            "Aa Bb Cc Dd Ee Ff Gg Hh Ii Jj Kl", "app", "A/" + "b" * 62,
            "en-" + "x" * 31),
        work_contract=route_task.ORIGINAL_WORK_CONTRACT, **OPERATOR_SLOT_KWARGS)
    assert len(base) + route_task.CONVERSATION_BRIEFING_MIN <= route_task.ROUTE_TEXT_MAX


# ---------------------------------------------------------------------------
# Briefing-budget guarantee (WP-2, 2026-10-15): the shrink + clamp contract.
# The incident (t-148/t-161): a ~450-char voice request on a continuation turn
# drove the computed briefing budget to 127 < CONVERSATION_BRIEFING_MIN, so
# the Conversation-so-far segment was silently dropped. The template shrink
# plus build_route_base's request clamp must keep the briefing alive.
# ---------------------------------------------------------------------------

# Pinned representative request, exactly 450 chars (the incident shape).
REQ_450 = ("Write a Strava caption for today's workout and keep it short. "
           * 8)[:450]
assert len(REQ_450) == 450


def test_target_template_budget_guard_survives_incident_shape():
    """WP-2 budget guard, re-pinned 2026-10-19 (WP-D): c26d443's
    dispatch-primacy prompt reorder spent the +200 headroom the 2026-10-15
    shrink had left — the incident-shaped 450-char request now rides
    build_route_base's clamp (word-boundary truncate + task_request.py
    pointer, itself pinned below), and the guard binds to the harm the
    incident actually caused: the computed budget must keep the briefing
    FLOOR. A template that overgrows again turns this red."""
    assert len(REQ_450) == 450
    base, _clamped = route_task.build_route_base(
        "vi-aaaaaaaaaaaa", "r", REQ_450, REPO.resolve().as_posix(), "", "", "")
    budget = route_task.ROUTE_TEXT_MAX - len(base)
    assert budget >= route_task.CONVERSATION_BRIEFING_MIN, (
        f"briefing budget {budget} fell below the floor "
        f"({route_task.CONVERSATION_BRIEFING_MIN}); the template overgrew "
        "the dispatch-primacy base (c26d443)")


def test_route_base_clamp_guarantees_briefing_budget():
    """WP-2 clamp, delta-keyed 2026-10-15: an oversized request is truncated at
    a word boundary and pointed at task_request.py show (the
    STEER_REQUEST_POINTER mechanism), so the computed briefing budget stays at
    or above the briefing builder's REAL floor (conversation_briefing_floor —
    head + lookup + short foot), not merely CONVERSATION_BRIEFING_MIN: a
    budget between the two (reproduced 202/313) passes the >= MIN gate while
    build_conversation_briefing still returns ''. Bypassing the clamp or
    keying the reserve on the bare MIN turns this red."""
    cid = "vi-" + "a" * 12
    ledger = route_task.ledger_path().replace("\\", "/")
    # Size derived from ROUTE_TEXT_MAX so template growth cannot silently unclamp:
    # base_without ~3400, floor ~313, pointer ~160 → keep = (ROUTE_TEXT_MAX - floor) - base_without - pointer - 1
    # Request = keep + 50 words (5 chars each) = (ROUTE_TEXT_MAX - floor - base_without - pointer - 1) + 250
    probe_base = route_task.TARGET_INJECTION_TEMPLATE.format(
        task_id=cid, reason="r", request_text="", repo=REPO.resolve().as_posix(),
        briefing="", framing="", attachments="", device_segment="",
        work_contract=route_task.ORIGINAL_WORK_CONTRACT, **OPERATOR_SLOT_KWARGS)
    base_without = len(probe_base)
    floor = route_task.conversation_briefing_floor(cid, ledger)
    pointer = route_task.STEER_REQUEST_POINTER.format(repo=REPO.resolve().as_posix(), task_id=cid)
    keep = (route_task.ROUTE_TEXT_MAX - floor) - base_without - len(pointer) - 1
    request = "word " * ((keep // 5) + 50)  # 5 chars per "word ", +250 chars over keep
    base, clamped = route_task.build_route_base(
        cid, "r", request, REPO.resolve().as_posix(), "", "", "",
        conversation_id=cid, ledger_path_str=ledger)
    assert clamped != request, "an oversized request must be clamped"
    pointer = route_task.STEER_REQUEST_POINTER.format(
        repo=REPO.resolve().as_posix(), task_id=cid)
    assert clamped.endswith(" " + pointer), (
        "the clamped request must end with the STEER_REQUEST_POINTER sentence")
    # Word boundary: the kept prose ends cleanly before the pointer, never
    # mid-word or on a dangling separator.
    kept = clamped[: -(len(pointer) + 1)]
    assert kept == "" or not kept.endswith((",", ";", ":")), kept
    budget = min(route_task.CONVERSATION_BRIEFING_MAX,
                 route_task.ROUTE_TEXT_MAX - len(base))
    floor = route_task.conversation_briefing_floor(cid, ledger)
    assert budget >= floor, (
        f"clamped base leaves budget {budget} < the briefing builder's floor "
        f"{floor} — the Conversation-so-far is still dropped exactly where "
        "the guarantee matters")
    assert budget >= route_task.CONVERSATION_BRIEFING_MIN


def test_briefing_floor_is_exactly_sufficient(tmp_path, monkeypatch):
    """conversation_briefing_floor derives from the SAME head/foot literals
    build_conversation_briefing renders, so a budget equal to the floor must
    yield a NON-EMPTY briefing — the property the clamp reserve sells. If the
    helper and the builder decouple (a longer foot, a hand-copied literal),
    this goes red."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    cid = "vi-" + "cd" * 6
    seed_task(db_path, task_id="vi-" + "ee" * 6, state="done", conversation_id=cid)
    seed_task(db_path, task_id=cid, conversation_id=cid)
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        ledger = route_task.ledger_path().replace("\\", "/")
        floor = route_task.conversation_briefing_floor(cid, ledger)
        assert floor >= route_task.CONVERSATION_BRIEFING_MIN
        briefing = route_task.build_conversation_briefing(
            conn, TENANT_ID, cid, cid, ledger, floor)
    finally:
        conn.close()
    assert briefing != "", (
        "a budget equal to conversation_briefing_floor must still render a "
        "briefing — the floor and the builder have decoupled")


def test_route_base_short_request_renders_byte_identically():
    """WP-2: a short request renders byte-identically through the helper —
    the clamp no-ops, so every existing golden holds without moving from the
    clamp (they move only with the shrink)."""
    repo = REPO.resolve().as_posix()
    base, clamped = route_task.build_route_base(
        "vi-aaaaaaaaaaaa", "r", REQUEST_TEXT, repo, "", "", "")
    assert clamped == REQUEST_TEXT
    assert base == route_task.TARGET_INJECTION_TEMPLATE.format(
        task_id="vi-aaaaaaaaaaaa", reason="r", request_text=REQUEST_TEXT,
        repo=repo, briefing="", framing="", attachments="", device_segment="", work_contract=route_task.ORIGINAL_WORK_CONTRACT, **OPERATOR_SLOT_KWARGS)


def test_route_records_decision_trace(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch)
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "reports fit here", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    decisions_path = tmp_path / "decisions.sqlite"
    assert decisions_path.exists(), "decisions.sqlite was not created by the trace"
    rows = fetch_all(decisions_path, "SELECT * FROM decisions")
    assert len(rows) == 1
    row = rows[0]
    assert row["source"] == "skill"
    assert row["skill"] == "voice-inbox"
    assert row["request_excerpt"] == REQUEST_TEXT
    assert row["decision"] == f"routed to {TOPIC_KEY}"
    assert row["rationale"] == "reports fit here"
    assert re.fullmatch(r"d-\d{12}-[0-9a-f]{12}", row["decision_id"])


def test_route_rejects_unknown_or_malformed_topic(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch)
    for bad_topic in ("-1009999999999_9999", "not-a-topic-key", "-1001234567890_"):
        proc = run_script("route_task.py", "--task", TASK_ID, "--topic", bad_topic,
                          "--reason", "r", pa_home=tmp_path)
        expect_fail(proc, "topic")
    task = fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["state"] == "received"
    # No queue entry may exist for a rejected route.
    assert not (tmp_path / "voice-inbox" / "route-queue.jsonl").exists()


def test_route_rejects_wrong_state_and_missing_task(tmp_path, monkeypatch):
    # 2026-09-17: a running task is routable only while no route ever placed it
    # (routed_to NULL, OD-1) — this one was routed, so routing refuses.
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_task(db_path, state="running", routed_to=TOPIC_KEY)
    seed_topics(tmp_path)
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "r", pa_home=tmp_path)
    expect_fail(proc, "running")
    proc = run_script("route_task.py", "--task", "vi-" + "ff" * 6, "--topic", TOPIC_KEY,
                      "--reason", "r", pa_home=tmp_path)
    expect_fail(proc, "not found")
    assert fetch_all(db_path, "SELECT * FROM events") == []
    assert not (tmp_path / "voice-inbox" / "route-queue.jsonl").exists()


def test_route_accepts_a_running_task_never_routed_and_clears_worker_identity(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute("UPDATE tasks SET worker_resource = ?, worker_dispatch_id = ? WHERE task_id = ?",
                     ("topic--1001234567890_1040-th3", "a1b2c3d4e5f6", TASK_ID))
    conn.close()
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "early progress post", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    task = fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["state"] == "routed"
    assert task["routed_to"] == TOPIC_KEY
    assert task["worker_resource"] is None
    assert task["worker_dispatch_id"] is None
    assert [e["kind"] for e in fetch_all(db_path, "SELECT kind FROM events")] == ["task.routed"]
    assert len(read_queue(tmp_path)) == 1


def test_route_refuses_a_running_task_already_routed(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_task(db_path, state="running", routed_to=TOPIC_KEY)
    seed_topics(tmp_path)
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "late re-route", pa_home=tmp_path)
    expect_fail(proc, f"task {TASK_ID} is running; routing is valid from received or routed, "
                      "or from running before any route")
    task = fetch_one(db_path, "SELECT state, routed_to FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task == {"state": "running", "routed_to": TOPIC_KEY}
    assert fetch_all(db_path, "SELECT * FROM events") == []
    assert not (tmp_path / "voice-inbox" / "route-queue.jsonl").exists()


def test_route_reroute_from_routed_is_allowed(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "better fit", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    task = fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["state"] == "routed"
    assert len(fetch_all(db_path, "SELECT * FROM events WHERE kind = 'task.routed'")) == 1
    assert len(read_queue(tmp_path)) == 1


def test_route_continues_merges_conversation_and_extends_payload(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch)  # TASK_ID: conversation_id defaults to itself
    parent_id = "vi-" + "11" * 6
    # A terminal-but-not-cancelled parent is allowed on the automatic path too
    # (D2: only a cancelled newest task refuses the automatic merge).
    seed_task(db_path, task_id=parent_id, state="done", request_text="parent request")
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "reports fit here", "--continues", parent_id,
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["conversation_id"] == parent_id

    task = fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["conversation_id"] == parent_id

    event = fetch_one(
        db_path, "SELECT * FROM events WHERE task_id = ? AND kind = 'task.routed'", (TASK_ID,))
    event_payload = json.loads(event["payload_json"])
    assert event_payload["routed_to"] == TOPIC_KEY
    assert event_payload["reason"] == "reports fit here"
    assert event_payload["continues"] == parent_id
    assert event_payload["conversation_id"] == parent_id


def test_route_continues_unknown_target_fails(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch)
    unknown_id = "vi-" + "22" * 6
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "r", "--continues", unknown_id, pa_home=tmp_path)
    expect_fail(proc, f"continues target not found: {unknown_id}")
    task = fetch_one(db_path, "SELECT state, conversation_id FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["state"] == "received"
    assert task["conversation_id"] == TASK_ID
    assert fetch_all(db_path, "SELECT * FROM events") == []


def test_route_continues_cross_tenant_fails(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch)
    other_tenant = "t-999"
    other_task = "vi-" + "33" * 6
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT OR IGNORE INTO tenants"
            " (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)"
            " VALUES (?, 999, ?, 'Other', ?)",
            (other_tenant, CHAT_ID, iso_now()),
        )
        conn.execute(
            "INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text,"
            " state, created_at, updated_at, conversation_id)"
            " VALUES (?, ?, 'text', NULL, ?, 'received', ?, ?, ?)",
            (other_task, other_tenant, "other tenant's request", iso_now(), iso_now(), other_task),
        )
    conn.close()
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "r", "--continues", other_task, pa_home=tmp_path)
    expect_fail(proc, "continues target belongs to another tenant")
    task = fetch_one(db_path, "SELECT state, conversation_id FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["state"] == "received"
    assert task["conversation_id"] == TASK_ID
    assert fetch_all(db_path, "SELECT * FROM events") == []


def test_route_continues_cancelled_conversation_fails(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch)
    parent_id = "vi-" + "44" * 6
    seed_task(db_path, task_id=parent_id, state="cancelled", request_text="cancelled parent")
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "r", "--continues", parent_id, pa_home=tmp_path)
    expect_fail(proc, f"conversation of task {parent_id} was cancelled; not merging")
    task = fetch_one(db_path, "SELECT state, conversation_id FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["state"] == "received"
    assert task["conversation_id"] == TASK_ID
    assert fetch_all(db_path, "SELECT * FROM events") == []


# ---------------------------------------------------------------------------
# One live question per conversation: join time (route_task.py --continues,
# create_conversation_task.py) never supersedes; only the landing does
# (task_steer.py, covered by test_supersede_integrity.py). A joiner leaves an
# awaiting_input sibling parked with its pending ask.
# ---------------------------------------------------------------------------


def test_route_continues_keeps_awaiting_sibling(tmp_path, monkeypatch):
    """TASK_ID joins the parent's conversation via --continues: the parent
    (awaiting_input with a pending ask) stays parked — nothing supersedes at
    join time (the landing does, task_steer.py)."""
    db_path = make_case(tmp_path, monkeypatch)  # TASK_ID: received, self-rooted
    parent_id = "vi-" + "55" * 6
    seed_task(db_path, task_id=parent_id, state="awaiting_input",
              request_text="parent request")
    ask_id = "ir-" + "dd" * 6
    seed_pending_ask(db_path, ask_id, parent_id)
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "continues the parent", "--continues", parent_id,
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["conversation_id"] == parent_id
    task = fetch_one(db_path, "SELECT state, conversation_id FROM tasks WHERE task_id = ?",
                     (TASK_ID,))
    assert task["state"] == "routed"
    assert task["conversation_id"] == parent_id
    parent = fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?", (parent_id,))
    assert parent["state"] == "awaiting_input"
    ask = fetch_one(db_path, "SELECT status FROM input_requests WHERE request_id = ?", (ask_id,))
    assert ask["status"] == "pending"
    assert fetch_all(db_path, "SELECT * FROM events WHERE task_id = ?"
                     " AND kind = 'task.cancelled'", (parent_id,)) == []
    assert len(read_queue(tmp_path)) == 1


def test_route_continues_preserves_running_sibling(tmp_path, monkeypatch):
    """A join does NOT touch a running sibling — the newest task may only
    supersede questions, not in-flight work."""
    db_path = make_case(tmp_path, monkeypatch)
    parent_id = "vi-" + "66" * 6
    seed_task(db_path, task_id=parent_id, state="running", request_text="parent request")
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "continues the parent", "--continues", parent_id,
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                     (parent_id,))["state"] == "running"
    assert fetch_all(db_path, "SELECT * FROM events WHERE task_id = ? AND kind = 'task.cancelled'",
                     (parent_id,)) == []


def test_create_conversation_task_keeps_awaiting_parent(tmp_path, monkeypatch):
    """create_conversation_task joins an existing conversation without
    superseding: the parked awaiting_input parent and its pending ask stay."""
    db_path = make_case(tmp_path, monkeypatch)
    parent_id = "vi-" + "77" * 6
    seed_task(db_path, task_id=parent_id, state="awaiting_input",
              request_text="parent request")  # routed_to NULL → no subprocess
    ask_id = "ir-" + "ee" * 6
    seed_pending_ask(db_path, ask_id, parent_id)
    result = create_conversation_task.create_conversation_task(parent_id, "a new ask")
    assert result["ok"] is True, result
    parent = fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?", (parent_id,))
    assert parent["state"] == "awaiting_input"
    ask = fetch_one(db_path, "SELECT status FROM input_requests WHERE request_id = ?", (ask_id,))
    assert ask["status"] == "pending"
    assert fetch_all(db_path, "SELECT * FROM events WHERE task_id = ?"
                     " AND kind = 'task.cancelled'", (parent_id,)) == []


def queue_lock_dir(tmp_path: Path) -> Path:
    return tmp_path / "voice-inbox" / "route-queue.jsonl.lock"


def test_route_append_rejects_while_lock_held(tmp_path, monkeypatch):
    """A live holder of the shared mutex blocks the append: the script must
    fail loudly and write NOTHING — an unguarded fallback append is exactly
    the silent loss the spec §7 mutex exists to prevent."""
    make_case(tmp_path, monkeypatch)
    queue_dir = tmp_path / "voice-inbox"
    (queue_dir / "route-queue.jsonl").touch()
    lock_dir = queue_lock_dir(tmp_path)
    lock_dir.mkdir()
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "r", pa_home=tmp_path)
    expect_fail(proc, "lock")
    assert lock_dir.exists(), "a live holder's lock directory must never be removed"
    assert read_queue(tmp_path) == []


def test_route_append_steals_a_stale_lock(tmp_path, monkeypatch):
    """A lock directory older than the stale window is a dead holder's
    leftover: the append steals it, writes the line, and releases the lock
    (proper-lockfile's mtime staleness semantics, which the bot drain and
    bridge-writer both run with stale=5000)."""
    make_case(tmp_path, monkeypatch)
    queue_dir = tmp_path / "voice-inbox"
    (queue_dir / "route-queue.jsonl").touch()
    lock_dir = queue_lock_dir(tmp_path)
    lock_dir.mkdir()
    aged = time.time() - (route_task.ROUTE_QUEUE_LOCK_STALE_MS / 1000) - 5
    os.utime(lock_dir, (aged, aged))
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "r", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert not lock_dir.exists()
    assert len(read_queue(tmp_path)) == 1


def test_route_append_releases_the_lock(tmp_path, monkeypatch):
    """The happy path leaves the shared mutex unheld (os.mkdir lock, rmdir
    release — the same on-disk shape proper-lockfile leaves behind)."""
    make_case(tmp_path, monkeypatch)
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "r", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert not queue_lock_dir(tmp_path).exists()
    assert len(read_queue(tmp_path)) == 1


# --- WP-5: steer entries (D5/D9/K6/§3.5/§4) ----------------------------------


def test_route_steer_from_received_writes_a_steer_entry(tmp_path, monkeypatch):
    """A `received` task with steer_mode set writes a `kind:"steer"` queue
    line whose text is byte-identical to the plain target injection text
    (K6) — this script only writes the verb entry, it never frames it."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_task(db_path, steer_mode="interrupt")
    seed_topics(tmp_path)

    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "reports fit here", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["steer_outcome"] == "queued"

    entries = read_queue(tmp_path)
    assert len(entries) == 1
    entry = entries[0]
    # Contract v7: an operator-picked mode stamps steer_by 'operator' — the
    # provenance key rides after steer_conversation (before fallback_from).
    assert list(entry.keys()) == [
        "q_id", "ts", "task_id", "tenant_id", "chat_id", "thread_id", "text", "ref_id",
        "kind", "steer_mode", "steer_conversation", "steer_by", "lean_text",
    ]
    assert entry["kind"] == "steer"
    assert entry["steer_mode"] == "interrupt"
    assert entry["steer_conversation"] == TASK_ID  # self-rooted conversation
    assert entry["steer_by"] == "operator"
    # chat_id/thread_id still come from --topic (§3.6), same as a plain route.
    assert entry["chat_id"] == CHAT_ID and isinstance(entry["chat_id"], int)
    assert entry["thread_id"] == THREAD_ID and isinstance(entry["thread_id"], int)
    repo = REPO.resolve().as_posix()
    expected_text = EXPECTED_TARGET_TEXT.format(
        task_id=TASK_ID, reason="reports fit here", request_text=REQUEST_TEXT, repo=repo,
        briefing="", framing="", attachments="", device_segment="", work_contract=route_task.ORIGINAL_WORK_CONTRACT, **OPERATOR_SLOT_KWARGS)
    assert entry["text"] == expected_text

    event = fetch_one(
        db_path, "SELECT * FROM events WHERE task_id = ? AND kind = 'task.routed'", (TASK_ID,))
    event_payload = json.loads(event["payload_json"])
    assert event_payload["steer"] == "interrupt"
    assert event_payload["steer_conversation"] == TASK_ID
    assert event_payload["steer_outcome"] == "queued"
    assert "steer_reason" not in event_payload


def test_route_steer_continuation_carries_conversation_briefing(tmp_path, monkeypatch):
    """Red8 E2E (2026-11-03): a queued steer that CONTINUES a conversation
    with prior turns must compose, carry the briefing head, and stay under
    the steer cap. Before the degenerate-clamp fix the 2026-11-02/03 template
    growth left build_route_base's clamp at keep < 1 at production path
    lengths; the old pointer-only render then dropped the briefing floor and
    the F1 gate refused EVERY steer continuation at composition (returncode
    1). This test fails on that shape: the route must succeed and the entry
    must carry the head."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    parent_id = "vi-" + "99" * 6
    seed_task(db_path, task_id=parent_id, state="awaiting_input",
              request_text="parent request",
              created_at="2026-11-01T00:00:00.000Z")
    seed_task(db_path, task_id=TASK_ID, state="received", steer_mode="queue",
              request_text="also send the summary as a PDF",
              created_at="2026-11-02T00:00:00.000Z")
    seed_topics(tmp_path)

    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "nudge", "--continues", parent_id,
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    entries = read_queue(tmp_path)
    assert len(entries) == 1
    entry = entries[0]
    assert entry["kind"] == "steer"
    # The F1 head for the CONTINUED conversation rides the steer text —
    # a fresh headless worker's only conversation context.
    assert f"Conversation so far ({parent_id}):" in entry["text"]
    assert len(entry["lean_text"]) <= route_task.STEER_ROUTE_TEXT_MAX


def test_route_steer_reroute_does_not_refire(tmp_path, monkeypatch):
    """D5: a steer fires on first routing only. A `routed → routed` re-route
    of a task that carries steer_mode writes a PLAIN route entry (never a
    second steer) and records steer_outcome:"none" with the fixed reason."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_task(db_path, state="routed", steer_mode="queue")
    seed_topics(tmp_path)

    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "better fit", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["steer_outcome"] == "none"

    entries = read_queue(tmp_path)
    assert len(entries) == 1
    assert list(entries[0].keys()) == [
        "q_id", "ts", "task_id", "tenant_id", "chat_id", "thread_id", "text", "ref_id",
    ]

    event = fetch_one(
        db_path, "SELECT * FROM events WHERE task_id = ? AND kind = 'task.routed'", (TASK_ID,))
    event_payload = json.loads(event["payload_json"])
    assert event_payload["steer"] == "queue"
    assert event_payload["steer_outcome"] == "none"
    assert event_payload["steer_reason"] == "re-route: steering fires only on first routing"


# --- Contract v7 (routing-brain-owns-dispatch, 2026-10-19) -------------------


def test_route_steer_auto_writes_auto_entry_without_steer_by(tmp_path, monkeypatch):
    """Contract v7: a task whose steer_mode is 'auto' (the client did not
    pick) composes exactly like a picked steer — kind:"steer" with the F1
    briefing — but writes NO steer_by: the drain's routing-brain ask settles
    the mode and stamps 'router' itself; a floor settle stamps nothing."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_task(db_path, steer_mode="auto")
    seed_topics(tmp_path)

    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "reports fit here", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["steer_outcome"] == "queued"

    entries = read_queue(tmp_path)
    assert len(entries) == 1
    entry = entries[0]
    assert list(entry.keys()) == [
        "q_id", "ts", "task_id", "tenant_id", "chat_id", "thread_id", "text", "ref_id",
        "kind", "steer_mode", "steer_conversation", "lean_text",
    ]
    assert entry["kind"] == "steer"
    assert entry["steer_mode"] == "auto"
    assert "steer_by" not in entry
    assert "resume" not in entry
    event = fetch_one(
        db_path, "SELECT * FROM events WHERE task_id = ? AND kind = 'task.routed'", (TASK_ID,))
    event_payload = json.loads(event["payload_json"])
    assert event_payload["steer"] == "auto"
    assert event_payload["steer_outcome"] == "queued"


def test_route_queue_contract_v7_field_order():
    """The v7/v8 optional-field order is the shared cross-process contract: pin
    the python list AND bridge-writer's writer order (the two hand-copies of
    the line shape) in one test — steer_by/resume sit after decision /
    steer_conversation and before lean_text (v8), which sits before
    fallback_from, which stays LAST."""
    src = (SCRIPTS / "route_task.py").read_text(encoding="utf-8")
    m = re.search(r"QUEUE_OPTIONAL_FIELDS = \[(.*?)\]", src, re.S)
    assert m, "QUEUE_OPTIONAL_FIELDS not found in route_task.py"
    fields = re.findall(r'"([a-z_]+)"', m.group(1))
    assert fields == ["kind", "worker_resource", "worker_dispatch_id",
                      "steer_mode", "steer_conversation", "decision",
                      "steer_by", "resume", "lean_text", "fallback_from"]
    ts = (PROJECT / "src" / "bridge-writer.ts").read_text(encoding="utf-8")
    entry_block = re.search(r"export interface RouteQueueEntry \{(.*?)\n\}", ts, re.S)
    assert entry_block, "RouteQueueEntry not found in bridge-writer.ts"
    body = entry_block.group(1)
    # Field-declaration anchors (`name?:`), never bare names — the v7/v8 doc
    # comments above the twins legitimately mention fallback_from first.
    order = [body.index("steer_conversation?"), body.index("steer_by?:"),
             body.index("resume?:"), body.index("lean_text?:"),
             body.index("fallback_from?:")]
    assert order == sorted(order), (
        "bridge-writer.ts RouteQueueEntry tail-key order drifted from contract v7/v8 "
        "(steer_conversation < steer_by < resume < lean_text < fallback_from)"
    )


def test_route_resume_answer_writes_resume_on_plain_entries_only(tmp_path, monkeypatch):
    """--resume-answer rides the entry's 'resume' key on NON-steer entries;
    the key lands after the frozen prefix (contract v7 position, before a
    fallback_from that is absent here)."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_task(db_path)
    seed_topics(tmp_path)

    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "reports fit here", "--resume-answer", "fresh",
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    entries = read_queue(tmp_path)
    assert len(entries) == 1
    entry = entries[0]
    assert "kind" not in entry  # a plain route entry, not a steer
    assert entry["resume"] == "fresh"
    assert list(entry.keys()) == [
        "q_id", "ts", "task_id", "tenant_id", "chat_id", "thread_id", "text", "ref_id",
        "resume",
    ]


def test_route_resume_answer_never_on_steer_entries(tmp_path, monkeypatch):
    """A steer entry NEVER carries resume — the drain ask owns the steer
    mode; the operator pick still stamps steer_by 'operator'."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_task(db_path, steer_mode="queue")
    seed_topics(tmp_path)

    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "reports fit here", "--resume-answer", "resume",
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    entries = read_queue(tmp_path)
    assert len(entries) == 1
    entry = entries[0]
    assert entry["kind"] == "steer"
    assert entry["steer_mode"] == "queue"
    assert entry["steer_by"] == "operator"
    assert "resume" not in entry


# --- AI-222: conversation summary lines --------------------------------------


def test_route_title_is_initial_only(tmp_path, monkeypatch):
    """D4/C6: route_task.py --title writes only when no title is stored yet —
    the mechanism behind "a worker-set title never regresses to ASR text"."""
    db_path = make_case(tmp_path, monkeypatch)  # TASK_ID starts at 'received'
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "reports fit here", "--title", "A", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    meta = fetch_one(db_path, "SELECT * FROM conversation_meta WHERE conversation_id = ?", (TASK_ID,))
    assert meta["title"] == "A"

    # A worker then sets a real title (simulated directly — task_complete.py's
    # own write is exercised in test_conversation_meta_written_by_complete).
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute("UPDATE conversation_meta SET title = 'C' WHERE conversation_id = ?", (TASK_ID,))
    conn.close()

    # The T4 failing case: a re-route with --title B must leave the
    # worker-chosen title C untouched.
    proc2 = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                       "--reason", "better fit", "--title", "B", pa_home=tmp_path)
    assert proc2.returncode == 0, proc2.stderr
    meta2 = fetch_one(db_path, "SELECT * FROM conversation_meta WHERE conversation_id = ?", (TASK_ID,))
    assert meta2["title"] == "C"

    # The discriminating control: the same re-route DOES store B when nothing
    # is stored yet — a check that could not fail would prove nothing.
    other_id = "vi-" + "88" * 6
    seed_task(db_path, task_id=other_id, state="routed")
    proc3 = run_script("route_task.py", "--task", other_id, "--topic", TOPIC_KEY,
                       "--reason", "better fit", "--title", "B", pa_home=tmp_path)
    assert proc3.returncode == 0, proc3.stderr
    meta3 = fetch_one(db_path, "SELECT * FROM conversation_meta WHERE conversation_id = ?", (other_id,))
    assert meta3["title"] == "B"


def test_route_title_rejects_blank(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch)
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "r", "--title", "   ", pa_home=tmp_path)
    assert proc.returncode == 2
    assert "--title must not be empty" in proc.stderr


# ---------------------------------------------------------------------------
# route_task.py — route-stage topic formation (operator feature, 2026-09-14)
# ---------------------------------------------------------------------------

FORMED_NAME = "Research Solar Inverter Prices"
FORMED_REQUEST = "research solar inverter prices"

# topics.mint_policy (phase-4 WP-C): absent config reads 'fixed' — mints are
# refused. Tests that must reach the real mint path seed this into
# <PA_HOME>/config.yaml; same literal as test_route_mint_guard.py's OPEN_CONFIG
# (test files never import each other).
OPEN_CONFIG = "topics:\n  mint_policy: open\n"


class _StubTelegramHandler(http.server.BaseHTTPRequestHandler):
    """Records the createForumTopic POST and answers with the server's
    configurable `response` payload — never talks to the real API."""

    def do_POST(self):  # noqa: N802 — http.server API
        length = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(length) or b"{}") if length else {}
        self.server.payloads.append((self.path, body))
        data = json.dumps(self.server.response).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):  # keep pytest output clean
        pass


@pytest.fixture()
def stub_telegram(monkeypatch):
    """Local Telegram-API stub for rename_topics.py's frozen telegram-rename
    path: VOICE_INBOX_TELEGRAM_API_BASE is that script's only API-base seam
    (production never sets it), and the fixture never lets a test reach
    api.telegram.org. route_task.py's own mint no longer consumes the seam
    (telegram-elimination WP-09, 2026-11-14) — the fixture remains solely for
    the rename tests below and test_channel_mint.py's local twin."""

    class _StubServer(http.server.ThreadingHTTPServer):
        def __init__(self, response):
            super().__init__(("127.0.0.1", 0), _StubTelegramHandler)
            self.payloads: list = []
            self.response = response

    server = _StubServer({"ok": True, "result": {"message_thread_id": 777}})
    threading.Thread(target=server.serve_forever, daemon=True).start()
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "12345:testtoken")
    monkeypatch.setenv("VOICE_INBOX_TELEGRAM_API_BASE",
                       f"http://127.0.0.1:{server.server_address[1]}")
    yield server
    server.shutdown()
    server.server_close()


def write_topics_registry(pa_home: Path, names: dict[int, str]) -> None:
    (pa_home / "telegram-topic-names.json").write_text(json.dumps({
        str(CHAT_ID): {str(thread_id): {"name": name, "description": "d"}
                       for thread_id, name in names.items()},
    }), encoding="utf-8")


def test_derive_topic_name_edges():
    today = "2026-09-14"
    assert route_task.derive_topic_name(FORMED_REQUEST, today) == FORMED_NAME
    # Stopwords/fillers drop out; acronyms keep their case; digits survive.
    assert route_task.derive_topic_name(
        "please help me find my invoice from march", today) == "Find Invoice March"
    assert route_task.derive_topic_name(
        "fix the API rate limit bug", today) == "Fix API Rate Limit Bug"
    assert route_task.derive_topic_name("buy 42 adapters", today) == "Buy 42 Adapters"
    # Capped at 40 chars on a word boundary.
    long_name = route_task.derive_topic_name(
        "international shipping delays affecting q3 quarterly revenue forecasts", today)
    assert long_name == "International Shipping Delays Affecting"
    assert len(long_name) <= route_task.TOPIC_NAME_MAX
    # Empty or garbage transcript -> the dated fallback name.
    for garbage in ("", "   ", "...", "!!! ???", "um uh okay"):
        assert route_task.derive_topic_name(garbage, today) == f"New work {today}", garbage


def test_route_create_topic_forms_and_routes(tmp_path, monkeypatch):
    """Post telegram-elimination (WP-09, 2026-11-14): --create-topic mints a
    pwa lane — a `0_<seq>` registry entry written setup-topics-style
    (tmp+rename under the registry lock); no Telegram API call exists any
    more. The mint guard (root-only, --topic-name required, validate shape,
    same-name reuse, bucket refusals) is channel-independent and unchanged."""
    db_path = make_case(tmp_path, monkeypatch)
    (tmp_path / "config.yaml").write_text(OPEN_CONFIG, encoding="utf-8")
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute("UPDATE tasks SET request_text = ? WHERE task_id = ?",
                     (FORMED_REQUEST, TASK_ID))
    conn.close()
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "Placed by the deterministic fallback",
                      "--create-topic", "--topic-name", FORMED_NAME,
                      pa_home=tmp_path,
                      extra_env={"TELEGRAM_BOT_TOKEN": None,
                                 "VOICE_INBOX_TELEGRAM_API_BASE": None})
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["ok"] is True
    assert payload["routed_to"] == "0_0"

    # Task routed to the formed lane; the reason records the caller's
    # --reason between the name and the formation detail (2026-09-24).
    task = fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["state"] == "routed"
    assert task["routed_to"] == "0_0"
    assert task["routing_reason"] == (
        f"formed {FORMED_NAME}: Placed by the deterministic fallback "
        "(no existing topic matched by name)")

    # Registry gained the formed lane under chat '0' with a description and
    # the pwa stamp; the seeded telegram-era entries are untouched.
    registry = json.loads((tmp_path / "telegram-topic-names.json").read_text(encoding="utf-8"))
    assert registry["0"]["0"] == {"name": FORMED_NAME, "description": FORMED_REQUEST,
                                  "channel": "pwa"}
    assert set(registry[str(CHAT_ID)]) == {str(THREAD_ID)}
    assert registry[str(CHAT_ID)][str(THREAD_ID)]["name"] == "Reports"

    # No daily cap state file is written.
    assert not (tmp_path / "voice-inbox" / "topics-created.json").exists()

    # The route queue entry carries the formed lane's ids (pwa queue file).
    queued = [line for line in read_queue(tmp_path) if line["task_id"] == TASK_ID]
    assert len(queued) == 1
    assert queued[0]["chat_id"] == 0
    assert queued[0]["thread_id"] == 0

    # The name seeded the conversation title.
    meta = fetch_one(db_path, "SELECT title FROM conversation_meta WHERE conversation_id = ?",
                     (TASK_ID,))
    assert meta["title"] == FORMED_NAME


def test_route_create_topic_telegram_channel_refused(tmp_path, monkeypatch):
    """Telegram is no longer a mint channel (telegram-elimination WP-09,
    2026-11-14): a configured `default_mint_channel: 'telegram'` REFUSES the
    mint to the caller's bucket — resolve_mint_channel (the python twin of
    pa's channels.ts resolveMintChannel) resolves only 'pwa'."""
    db_path = make_case(tmp_path, monkeypatch)
    (tmp_path / "config.yaml").write_text(
        "topics:\n  mint_policy: open\n"
        "channels:\n  default_mint_channel: telegram\n", encoding="utf-8")
    pytest.importorskip("yaml", reason="channels config needs PyYAML")
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "Placed by the deterministic fallback",
                      "--create-topic", "--topic-name", "Fresh Topic",
                      pa_home=tmp_path,
                      extra_env={"TELEGRAM_BOT_TOKEN": None,
                                 "VOICE_INBOX_TELEGRAM_API_BASE": None})
    assert proc.returncode == 0, proc.stderr
    task = fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["routed_to"] == TOPIC_KEY
    assert task["routing_reason"] == (
        "Placed by the deterministic fallback "
        "(channel 'telegram' is disabled — mint refused; routed to bucket)")
    registry = json.loads((tmp_path / "telegram-topic-names.json").read_text(encoding="utf-8"))
    assert "0" not in registry, "no lane minted on a refused channel"
    assert set(registry[str(CHAT_ID)]) == {str(THREAD_ID)}


def test_route_create_topic_explicit_telegram_channel_refused(tmp_path, monkeypatch):
    """An EXPLICIT --channel telegram refuses the same way (requested-disabled
    never demotes — the literal-false doctrine's refusal arm)."""
    db_path = make_case(tmp_path, monkeypatch)
    (tmp_path / "config.yaml").write_text(OPEN_CONFIG, encoding="utf-8")
    pytest.importorskip("yaml", reason="channels config needs PyYAML")
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "r", "--create-topic", "--topic-name",
                      "Fresh Topic", "--channel", "telegram",
                      pa_home=tmp_path,
                      extra_env={"TELEGRAM_BOT_TOKEN": None,
                                 "VOICE_INBOX_TELEGRAM_API_BASE": None})
    assert proc.returncode == 0, proc.stderr
    task = fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["routed_to"] == TOPIC_KEY
    assert task["routing_reason"] == (
        "r (channel 'telegram' is disabled — mint refused; routed to bucket)")
    registry = json.loads((tmp_path / "telegram-topic-names.json").read_text(encoding="utf-8"))
    assert "0" not in registry, "no lane minted on a refused channel"


def test_route_create_topic_without_topic_name_never_derives(tmp_path, monkeypatch):
    """The 2026-09-24 mint guard retired transcript-derivation: a seedable
    transcript is NOT consulted when --topic-name is missing — 'failed' to the
    caller's bucket. The guard is channel-independent: it holds unchanged on
    the pwa-only mint path (WP-09)."""
    db_path = make_case(tmp_path, monkeypatch)
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute("UPDATE tasks SET source = 'voice', transcript = ? WHERE task_id = ?",
                     ("organize the garage shelves this weekend", TASK_ID))
    conn.close()

    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "r", "--create-topic", pa_home=tmp_path,
                      extra_env={"TELEGRAM_BOT_TOKEN": None,
                                 "VOICE_INBOX_TELEGRAM_API_BASE": None})
    assert proc.returncode == 0, proc.stderr
    task = fetch_one(db_path, "SELECT routed_to, routing_reason FROM tasks WHERE task_id = ?",
                     (TASK_ID,))
    assert task["routed_to"] == TOPIC_KEY
    assert task["routing_reason"] == "r (--create-topic requires a valid --topic-name)"
    registry = json.loads((tmp_path / "telegram-topic-names.json").read_text(encoding="utf-8"))
    assert "0" not in registry
    assert set(registry[str(CHAT_ID)]) == {str(THREAD_ID)}


def test_route_without_create_flag_never_creates(tmp_path, monkeypatch):
    """Fit-existing (no --create-topic) never touches the registry's
    new-lane path."""
    make_case(tmp_path, monkeypatch)
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "r", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert not (tmp_path / "voice-inbox" / "topics-created.json").exists()
    registry = json.loads((tmp_path / "telegram-topic-names.json").read_text(encoding="utf-8"))
    assert "0" not in registry
    assert set(registry[str(CHAT_ID)]) == {str(THREAD_ID)}


def test_route_create_topic_reuses_existing_name(tmp_path, monkeypatch):
    """A lane with the supplied --topic-name already exists in the pwa space:
    the task joins it — no mint. If the matched entry has no description, one
    is backfilled from the arriving work. The backfill lives in
    mint_pwa_lane's reuse arm, so the test opts into mint_policy: open (the
    default 'fixed' policy reuses WITHOUT backfill — pinned by
    test_route_mint_guard.test_same_name_reuse_survives_under_fixed)."""
    db_path = make_case(tmp_path, monkeypatch)
    (tmp_path / "config.yaml").write_text(OPEN_CONFIG, encoding="utf-8")
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute("UPDATE tasks SET request_text = ? WHERE task_id = ?",
                     (FORMED_REQUEST, TASK_ID))
    conn.close()
    # Seed an existing lane WITHOUT a description (string form).
    (tmp_path / "telegram-topic-names.json").write_text(json.dumps({
        "0": {
            "3001": FORMED_NAME,
        },
        str(CHAT_ID): {
            str(THREAD_ID): {"name": "Reports", "description": "report tasks"},
        },
    }), encoding="utf-8")
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "r", "--create-topic", "--topic-name", FORMED_NAME,
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    task = fetch_one(db_path := tmp_path / "voice-inbox" / "ledger.sqlite",
                     "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["routed_to"] == "0_3001"
    assert task["routing_reason"] == f"existing topic matched: {FORMED_NAME}"
    assert not (tmp_path / "voice-inbox" / "topics-created.json").exists()
    registry = json.loads((tmp_path / "telegram-topic-names.json").read_text(encoding="utf-8"))
    # The bare-string entry is promoted to the dict shape — promotion stamps
    # the channel with 'pwa' (the chat-'0' lane space's stamp).
    assert registry["0"]["3001"] == {"name": FORMED_NAME, "description": FORMED_REQUEST,
                                     "channel": "pwa"}
    assert set(registry[str(CHAT_ID)]) == {str(THREAD_ID)}


def test_route_create_topic_preserves_existing_description(tmp_path, monkeypatch):
    """A matched existing lane that already has a description keeps it (the
    registry file is left byte-identical)."""
    db_path = make_case(tmp_path, monkeypatch)
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute("UPDATE tasks SET request_text = ? WHERE task_id = ?",
                     (FORMED_REQUEST, TASK_ID))
    conn.close()
    registry_path = tmp_path / "telegram-topic-names.json"
    registry_path.write_text(json.dumps({
        "0": {
            "3001": {"name": FORMED_NAME, "description": "keep me"},
        },
        str(CHAT_ID): {
            str(THREAD_ID): {"name": "Reports", "description": "report tasks"},
        },
    }), encoding="utf-8")
    before = registry_path.read_bytes()
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "r", "--create-topic", "--topic-name", FORMED_NAME,
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    task = fetch_one(db_path := tmp_path / "voice-inbox" / "ledger.sqlite",
                     "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["routed_to"] == "0_3001"
    assert task["routing_reason"] == f"existing topic matched: {FORMED_NAME}"
    registry = json.loads(registry_path.read_text(encoding="utf-8"))
    assert registry["0"]["3001"] == {"name": FORMED_NAME, "description": "keep me"}
    # Nothing was rewritten: the described entry never pays a write.
    assert registry_path.read_bytes() == before


def test_route_create_topic_rejects_continues(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch)
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "r", "--continues", TASK_ID,
                      "--create-topic", pa_home=tmp_path)
    assert proc.returncode == 2
    assert "cannot be combined" in proc.stderr


def test_route_create_topic_dict_entry_without_description_backfilled(
        tmp_path, monkeypatch):
    """A same-named DICT lane entry missing the description key is backfilled
    too — the string-form backfill has its own test; this is the dict branch
    (mint_pwa_lane's reuse arm, pwa-stamped). Opts into mint_policy: open for
    the same reason as the string-form test."""
    db_path = make_case(tmp_path, monkeypatch)
    (tmp_path / "config.yaml").write_text(OPEN_CONFIG, encoding="utf-8")
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute("UPDATE tasks SET request_text = ? WHERE task_id = ?",
                     (FORMED_REQUEST, TASK_ID))
    conn.close()
    (tmp_path / "telegram-topic-names.json").write_text(json.dumps({
        "0": {
            "3001": {"name": FORMED_NAME},
        },
        str(CHAT_ID): {
            str(THREAD_ID): {"name": "Reports", "description": "report tasks"},
        },
    }), encoding="utf-8")
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "r", "--create-topic", "--topic-name", FORMED_NAME,
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    task = fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["routed_to"] == "0_3001"
    assert task["routing_reason"] == f"existing topic matched: {FORMED_NAME}"
    registry = json.loads((tmp_path / "telegram-topic-names.json").read_text(encoding="utf-8"))
    # The dict branch backfills ONLY the description — the channel stamp rides
    # the string-form promotion, not the dict patch (mint_pwa_lane, kept
    # byte-identical).
    assert registry["0"]["3001"] == {"name": FORMED_NAME, "description": FORMED_REQUEST}


def test_route_create_topic_empty_source_uses_supplied_name(tmp_path, monkeypatch):
    """Empty transcript AND request_text → a valid --topic-name still mints
    (placement never depends on name quality) and the registry description is
    the empty string."""
    db_path = make_case(tmp_path, monkeypatch)
    (tmp_path / "config.yaml").write_text(OPEN_CONFIG, encoding="utf-8")
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute("UPDATE tasks SET request_text = '' WHERE task_id = ?", (TASK_ID,))
    conn.close()
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "r", "--create-topic",
                      "--topic-name", "Empty Source Topic", pa_home=tmp_path,
                      extra_env={"TELEGRAM_BOT_TOKEN": None,
                                 "VOICE_INBOX_TELEGRAM_API_BASE": None})
    assert proc.returncode == 0, proc.stderr
    # The minted name is the supplied --topic-name verbatim — the retired
    # dated-name derivation is never consulted (2026-09-24 mint guard).
    task = fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["routed_to"] == "0_0"
    assert task["routing_reason"] == (
        "formed Empty Source Topic: r (no existing topic matched by name)")
    registry = json.loads((tmp_path / "telegram-topic-names.json").read_text(encoding="utf-8"))
    assert registry["0"]["0"] == {"name": "Empty Source Topic", "description": "",
                                  "channel": "pwa"}


def test_route_create_topic_never_mints_for_terminal_task(tmp_path, monkeypatch):
    """--create-topic on a task the state gate refuses (done) must not mint a
    lane first — formation runs before the transaction, so it pre-checks the
    same routable states the gate below enforces."""
    make_case(tmp_path, monkeypatch, task_state="done")
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "r", "--create-topic", pa_home=tmp_path)
    expect_fail(proc, "routing is valid from received or routed")
    registry = json.loads((tmp_path / "telegram-topic-names.json").read_text(encoding="utf-8"))
    assert "0" not in registry, "no lane minted for a refused task"
    assert set(registry[str(CHAT_ID)]) == {str(THREAD_ID)}


def test_resolve_topic_accepts_legacy_string_entry(tmp_path, monkeypatch):
    """A legacy bare-string registry entry ("<tid>": "<name>") is a valid
    --topic target — every other registry reader accepts both shapes."""
    db_path = make_case(tmp_path, monkeypatch)
    (tmp_path / "telegram-topic-names.json").write_text(json.dumps({
        str(CHAT_ID): {str(THREAD_ID): "Reports"},
    }), encoding="utf-8")
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "r", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    task = fetch_one(db_path, "SELECT routed_to FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["routed_to"] == TOPIC_KEY


# ---------------------------------------------------------------------------
# route_task.py --topic-name (2026-09-22 wave, WP-C): the worker-emitted
# Title-Case noun phrase naming a minted topic; REQUIRED since the 2026-09-24
# mint guard (deterministic transcript-derivation retired from the mint path).
# ---------------------------------------------------------------------------


def test_validate_topic_name_shapes():
    ok = ["Car Shopping", "Investment Research", "3D Printing", "Weekly Digest",
          "Buy 42 Adapters", "One", "One Two Three Four Five", "A" * 40]
    for name in ok:
        assert route_task.validate_topic_name(name), name
    bad = ["", "   ", "table wasn't user friendly", "car shopping",
           "One Two Three Four Five Six", "Car. Shopping", "Car, Shopping",
           "Car! Shopping", "Car? Shopping", "Car; Shopping", "Car: Shopping",
           "A" * 41]
    for name in bad:
        assert not route_task.validate_topic_name(name), name


def test_validate_topic_name_accepts_ampersand_seed_names():
    """92ed49b fixed BOTH validator twins (topic_consolidation.py and this
    module's route_task.py) for the '&' connective in canonical seed names
    (Family & Relationships etc.) — but the regression witness added in the
    same wave (pa/scripts/tests/test_topic_taxonomy.py) only imports and
    exercises topic_consolidation's copy. This twin had zero coverage for
    its half of that fix (wave-audit finding, 2026-09-27)."""
    for name in ("Family & Relationships", "Home & Property", "Fitness & Sport"):
        assert route_task.validate_topic_name(name), name
    assert not route_task.validate_topic_name("bad name")
    assert not route_task.validate_topic_name("Hello; world")


def test_route_create_topic_with_valid_topic_name_uses_it(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch)
    (tmp_path / "config.yaml").write_text(OPEN_CONFIG, encoding="utf-8")
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "r", "--create-topic", "--topic-name", "Car Shopping",
                      pa_home=tmp_path,
                      extra_env={"TELEGRAM_BOT_TOKEN": None,
                                 "VOICE_INBOX_TELEGRAM_API_BASE": None})
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["ok"] is True
    assert payload["routed_to"] == "0_0"
    task = fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["state"] == "routed"
    assert task["routed_to"] == "0_0"
    assert task["routing_reason"] == "formed Car Shopping: r (no existing topic matched by name)"
    registry = json.loads((tmp_path / "telegram-topic-names.json").read_text(encoding="utf-8"))
    assert registry["0"]["0"] == {"name": "Car Shopping", "description": REQUEST_TEXT,
                                  "channel": "pwa"}


def test_route_create_topic_with_invalid_topic_name_falls_back(tmp_path, monkeypatch):
    """A supplied-but-invalid --topic-name refuses the mint: 'failed' to the
    caller's bucket with the refusal detail — the transcript-derivation
    fallback is gone (2026-09-24 mint guard)."""
    db_path = make_case(tmp_path, monkeypatch)
    bad_name = "table wasn't user friendly"
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "r", "--create-topic",
                      "--topic-name", bad_name,
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    task = fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["routed_to"] == TOPIC_KEY
    assert task["routing_reason"] == (
        f"r (invalid --topic-name {bad_name!r}; "
        "--create-topic requires a valid --topic-name)")
    registry = json.loads((tmp_path / "telegram-topic-names.json").read_text(encoding="utf-8"))
    assert "0" not in registry
    assert set(registry[str(CHAT_ID)]) == {str(THREAD_ID)}


def test_route_topic_name_without_create_flag_errors(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch)
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "r", "--topic-name", "Car Shopping", pa_home=tmp_path)
    assert proc.returncode == 2
    assert "--create-topic" in proc.stderr


def test_route_create_topic_name_matching_existing_reuses(tmp_path, monkeypatch):
    """A --topic-name matching an existing lane (case-insensitively) JOINS it —
    no mint. The reuse match is scoped to the pwa lane space (chat '0')."""
    db_path = make_case(tmp_path, monkeypatch)
    (tmp_path / "telegram-topic-names.json").write_text(json.dumps({
        "0": {
            "3001": {"name": "Reports", "description": "report tasks"},
        },
        str(CHAT_ID): {
            str(THREAD_ID): {"name": "Reports", "description": "report tasks"},
        },
    }), encoding="utf-8")
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "r", "--create-topic", "--topic-name", "Reports",
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    task = fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["routed_to"] == "0_3001"
    assert task["routing_reason"] == "existing topic matched: Reports"
    registry = json.loads((tmp_path / "telegram-topic-names.json").read_text(encoding="utf-8"))
    assert registry["0"]["3001"] == {"name": "Reports", "description": "report tasks"}
    # The matched entry is unchanged (described entries never rewrite).
    assert set(registry["0"]) == {"3001"}


# ---------------------------------------------------------------------------
# rename_topics.py (2026-09-22 wave, WP-C): operator-triggered junk-topic
# rename — propose (dry listing for an LLM judgment pass) / apply.
# ---------------------------------------------------------------------------


def test_rename_propose_prints_registry(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch)
    proc = run_script("rename_topics.py", "propose", "--chat", str(CHAT_ID), pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    lines = [json.loads(line) for line in proc.stdout.strip().splitlines() if line.strip()]
    assert lines == [{"topicKey": TOPIC_KEY, "name": "Reports", "description": "report tasks"}]


def test_rename_apply_dry_run_makes_no_calls(tmp_path, monkeypatch, stub_telegram):
    make_case(tmp_path, monkeypatch)
    map_file = tmp_path / "rename-map.json"
    map_file.write_text(json.dumps({TOPIC_KEY: "Weekly Digest"}), encoding="utf-8")
    before = (tmp_path / "telegram-topic-names.json").read_bytes()
    proc = run_script("rename_topics.py", "apply", "--map", str(map_file), pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert stub_telegram.payloads == []
    assert (tmp_path / "telegram-topic-names.json").read_bytes() == before
    assert f"RENAME {TOPIC_KEY}: Reports -> Weekly Digest" in proc.stdout
    assert "DRY-RUN: 1 rename(s) planned (pass --yes to apply)" in proc.stdout


def test_rename_apply_yes_refuses_wp12_retired_arm(tmp_path, monkeypatch, stub_telegram):
    """WP-12 (2026-11-15, 9c2c416) retired the editForumTopic arm with the bot
    tree: `apply --yes` refuses EVERY rename plan loudly (telegram-keyed
    registry rows are frozen), makes no API call, writes no registry change,
    and exits 1. Re-anchored from the pre-WP-12 rename-through-stub pin the
    disarm commit never updated — the committed `continue` SyntaxError in
    rename_topics.py masked the contradiction until the parse fix."""
    db_path = make_case(tmp_path, monkeypatch)
    map_file = tmp_path / "rename-map.json"
    map_file.write_text(json.dumps({TOPIC_KEY: "Weekly Digest"}), encoding="utf-8")
    before = (tmp_path / "telegram-topic-names.json").read_bytes()
    proc = run_script("rename_topics.py", "apply", "--map", str(map_file), "--yes",
                      pa_home=tmp_path)
    assert proc.returncode == 1
    assert stub_telegram.payloads == []
    assert (tmp_path / "telegram-topic-names.json").read_bytes() == before
    assert f"FAILED {TOPIC_KEY}: WP-12 retired the forum-topic rename arm" in proc.stdout
    assert "TOPIC_RENAME_RESULT: applied=0 failed=1 skipped=0" in proc.stdout
    # Sanity: the ledger itself is untouched by a refused rename (topics are
    # not tasks; the seeded task was never routed, so its routed_to stays NULL).
    task = fetch_one(db_path, "SELECT routed_to FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["routed_to"] is None


def test_rename_apply_skips_invalid_and_colliding(tmp_path, monkeypatch, stub_telegram):
    """An invalid newName and a name colliding with a DIFFERENT existing topic
    both SKIP (no API call, no registry write); exit 0 when nothing failed."""
    make_case(tmp_path, monkeypatch)
    (tmp_path / "telegram-topic-names.json").write_text(json.dumps({
        str(CHAT_ID): {
            str(THREAD_ID): {"name": "Reports", "description": "report tasks"},
            "2002": {"name": "Errands", "description": "errand tasks"},
        },
    }), encoding="utf-8")
    map_file = tmp_path / "rename-map.json"
    map_file.write_text(json.dumps({
        TOPIC_KEY: "reports to file",    # invalid: lowercase fragment shape
        f"{CHAT_ID}_2002": "Reports",    # collides with the OTHER topic's name
    }), encoding="utf-8")
    proc = run_script("rename_topics.py", "apply", "--map", str(map_file), "--yes",
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert stub_telegram.payloads == []
    assert proc.stdout.count("SKIP ") == 2
    assert "TOPIC_RENAME_RESULT: applied=0 failed=0 skipped=2" in proc.stdout
    registry = json.loads((tmp_path / "telegram-topic-names.json").read_text(encoding="utf-8"))
    assert registry[str(CHAT_ID)][str(THREAD_ID)]["name"] == "Reports"
    assert registry[str(CHAT_ID)]["2002"]["name"] == "Errands"


# ---------------------------------------------------------------------------
# task_telemetry.py
# ---------------------------------------------------------------------------


def test_telemetry_start_moves_routed_to_running(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    proc = run_script("task_telemetry.py", "start", "--task", TASK_ID, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["kind"] == "task.progress"
    assert payload["task_state"] == "running"
    task = fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["state"] == "running"
    event = fetch_one(db_path, "SELECT * FROM events WHERE task_id = ?", (TASK_ID,))
    assert event["kind"] == "task.progress"
    assert json.loads(event["payload_json"]) == {"step": "started"}
    assert re.fullmatch(r"s-[0-9a-f]{12}", event["ref_id"])


def test_telemetry_start_honors_custom_step(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    proc = run_script("task_telemetry.py", "start", "--task", TASK_ID,
                      "--step", "pulling the data", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    event = fetch_one(db_path, "SELECT * FROM events WHERE task_id = ?", (TASK_ID,))
    assert json.loads(event["payload_json"]) == {"step": "pulling the data"}


def test_telemetry_progress_keeps_the_full_step_text(tmp_path, monkeypatch):
    """2026-10-18 progress-fulltext: a progress step is the FULL plain-language
    update (the prompt bullet forbids truncation and ellipses), so a long step
    passes through untouched. vi-812357cb75e5's word-boundary ellipsis cut
    survives only as the 2000-char runaway backstop (a pathological step still
    clamps cleanly, never exceeding the cap); a step within the cap passes
    through untouched."""
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    long_step = (
        "Verifying the delivery slots against your calendar — the 6 pm window "
        "overlaps the school run, so I am moving the order to the 7:30 pm slot "
        "and re-checking the driver note before it confirms."
    )
    assert len(long_step) > 80  # the PWA clamp threshold — this must arrive intact
    proc = run_script(
        "task_telemetry.py", "start", "--task", TASK_ID,
        "--step", long_step,
        pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    event = fetch_one(db_path, "SELECT * FROM events WHERE task_id = ?", (TASK_ID,))
    step = json.loads(event["payload_json"])["step"]
    assert step == long_step
    assert "…" not in step

    # Runaway backstop: a pathological step still clamps on a word boundary
    # with an ellipsis, never exceeding the 2000-char cap.
    runaway = "Checking deliveries " * 150
    proc2 = run_script("task_telemetry.py", "progress", "--task", TASK_ID,
                       "--step", runaway, pa_home=tmp_path)
    assert proc2.returncode == 0, proc2.stderr
    last = fetch_one(db_path,
                     "SELECT * FROM events WHERE task_id = ? ORDER BY event_id DESC LIMIT 1",
                     (TASK_ID,))
    backstop = json.loads(last["payload_json"])["step"]
    assert len(backstop) <= 2000
    assert backstop.endswith("…")
    assert backstop != runaway

    proc3 = run_script("task_telemetry.py", "progress", "--task", TASK_ID,
                       "--step", "Checked the worker passes", pa_home=tmp_path)
    assert proc3.returncode == 0, proc3.stderr
    last3 = fetch_one(db_path,
                      "SELECT * FROM events WHERE task_id = ? ORDER BY event_id DESC LIMIT 1",
                      (TASK_ID,))
    assert json.loads(last3["payload_json"]) == {"step": "Checked the worker passes"}


def test_telemetry_start_captures_worker_resource(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    proc = run_script("task_telemetry.py", "start", "--task", TASK_ID, pa_home=tmp_path,
                      extra_env={"PA_WORKER_RESOURCE": "topic--100_5-th2"})
    assert proc.returncode == 0, proc.stderr
    task = fetch_one(db_path, "SELECT worker_resource FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["worker_resource"] == "topic--100_5-th2"


def test_telemetry_start_leaves_worker_resource_null_when_unset_or_empty(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    proc = run_script("task_telemetry.py", "start", "--task", TASK_ID, pa_home=tmp_path,
                      extra_env={"PA_WORKER_RESOURCE": None})
    assert proc.returncode == 0, proc.stderr
    task = fetch_one(db_path, "SELECT worker_resource FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["worker_resource"] is None

    home2 = tmp_path / "empty-resource"
    db_path2 = make_case(home2, monkeypatch, task_state="routed")
    proc2 = run_script("task_telemetry.py", "start", "--task", TASK_ID, pa_home=home2,
                       extra_env={"PA_WORKER_RESOURCE": "   "})
    assert proc2.returncode == 0, proc2.stderr
    task2 = fetch_one(db_path2, "SELECT worker_resource FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task2["worker_resource"] is None


def test_telemetry_start_captures_worker_dispatch_id_alongside_resource(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    proc = run_script("task_telemetry.py", "start", "--task", TASK_ID, pa_home=tmp_path,
                      extra_env={"PA_WORKER_RESOURCE": "topic--100_29",
                                 "PA_WORKER_DISPATCH_ID": "a1b2c3d4e5f6"})
    assert proc.returncode == 0, proc.stderr
    task = fetch_one(db_path, "SELECT worker_resource, worker_dispatch_id FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["worker_resource"] == "topic--100_29"
    assert task["worker_dispatch_id"] == "a1b2c3d4e5f6"


def test_telemetry_start_leaves_dispatch_id_null_never_empty_when_unset(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    proc = run_script("task_telemetry.py", "start", "--task", TASK_ID, pa_home=tmp_path,
                      extra_env={"PA_WORKER_RESOURCE": "topic--100_29", "PA_WORKER_DISPATCH_ID": None})
    assert proc.returncode == 0, proc.stderr
    task = fetch_one(db_path, "SELECT worker_resource, worker_dispatch_id FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["worker_resource"] == "topic--100_29"
    assert task["worker_dispatch_id"] is None


def test_telemetry_start_captures_routing_metadata(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    proc = run_script("task_telemetry.py", "start", "--task", TASK_ID, pa_home=tmp_path,
                      extra_env={"PA_WORKER_RESOURCE": "topic--100_29",
                                 "PA_ROUTING_DECISION": "router",
                                 "PA_ROUTING_PLACEMENT": "diverted",
                                 "PA_ROUTING_TARGET": "vi-0123456789ab",
                                 "PA_ROUTING_STEER": "wait",
                                 "PA_ROUTING_STEER_BY": "operator",
                                 "PA_ROUTING_EFFORT_PROJ": "nearest",
                                 "PA_ROUTING_FAILOVERS": "2"})
    assert proc.returncode == 0, proc.stderr
    task = fetch_one(db_path, "SELECT router_decision, router_placement, router_target,"
                              " router_steer, router_steer_by, router_effort_proj, router_failovers"
                              " FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["router_decision"] == "router"
    assert task["router_placement"] == "diverted"
    assert task["router_target"] == "vi-0123456789ab"
    assert task["router_steer"] == "wait"
    assert task["router_steer_by"] == "operator"
    assert task["router_effort_proj"] == "nearest"
    assert task["router_failovers"] == 2


def test_telemetry_start_records_router_steer_by_and_leaves_it_null_when_absent(tmp_path, monkeypatch):
    """steer_by value branch: 'router' records as-is; STEER set without
    STEER_BY -> NULL (absent env is fail-open, never invented)."""
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    proc = run_script("task_telemetry.py", "start", "--task", TASK_ID, pa_home=tmp_path,
                      extra_env={"PA_WORKER_RESOURCE": "topic--100_29",
                                 "PA_ROUTING_STEER": "steer",
                                 "PA_ROUTING_STEER_BY": "router"})
    assert proc.returncode == 0, proc.stderr
    task = fetch_one(db_path, "SELECT router_steer, router_steer_by FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["router_steer"] == "steer"
    assert task["router_steer_by"] == "router"

    home2 = tmp_path / "no-steer-by"
    db_path2 = make_case(home2, monkeypatch, task_state="routed")
    proc2 = run_script("task_telemetry.py", "start", "--task", TASK_ID, pa_home=home2,
                       extra_env={"PA_WORKER_RESOURCE": "topic--100_29",
                                  "PA_ROUTING_STEER": "steer",
                                  "PA_ROUTING_STEER_BY": None})
    assert proc2.returncode == 0, proc2.stderr
    task2 = fetch_one(db_path2, "SELECT router_steer, router_steer_by FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task2["router_steer"] == "steer"
    assert task2["router_steer_by"] is None


def test_telemetry_records_router_confidence(tmp_path, monkeypatch):
    """PA_ROUTING_CONFIDENCE (schema v20) is the routing brain's
    placement-confidence label for the serving turn. The two valid words
    record as-is; anything else is NOT the vocabulary, so it stores NULL
    (fail-open, never invented) rather than the string it was handed."""
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    proc = run_script("task_telemetry.py", "start", "--task", TASK_ID, pa_home=tmp_path,
                      extra_env={"PA_WORKER_RESOURCE": "topic--100_29",
                                 "PA_ROUTING_CONFIDENCE": "low"})
    assert proc.returncode == 0, proc.stderr
    task = fetch_one(db_path, "SELECT router_confidence FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["router_confidence"] == "low"

    home2 = tmp_path / "confidence-high"
    db_path2 = make_case(home2, monkeypatch, task_state="routed")
    proc2 = run_script("task_telemetry.py", "start", "--task", TASK_ID, pa_home=home2,
                       extra_env={"PA_WORKER_RESOURCE": "topic--100_29",
                                  "PA_ROUTING_CONFIDENCE": "high"})
    assert proc2.returncode == 0, proc2.stderr
    task2 = fetch_one(db_path2, "SELECT router_confidence FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task2["router_confidence"] == "high"

    home3 = tmp_path / "confidence-medium"
    db_path3 = make_case(home3, monkeypatch, task_state="routed")
    proc3 = run_script("task_telemetry.py", "start", "--task", TASK_ID, pa_home=home3,
                       extra_env={"PA_WORKER_RESOURCE": "topic--100_29",
                                  "PA_ROUTING_CONFIDENCE": "medium"})
    assert proc3.returncode == 0, proc3.stderr
    task3 = fetch_one(db_path3, "SELECT router_confidence FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task3["router_confidence"] is None


def test_telemetry_tolerates_a_ledger_without_router_confidence(tmp_path, monkeypatch):
    """The v20 column only exists once the SERVER has migrated the ledger, and
    a worker can hold a progress event back until then (or the server is older
    than the worker). The stamp path must degrade to the pre-v20 UPDATE rather
    than crash the progress event on a missing column."""
    # The PRE-change schema text: the pinned copy minus the router_confidence
    # column line, and minus the comma that line needed on the column before it.
    pre_v20_sql = re.sub(r"^.*\brouter_confidence\s+TEXT.*\n", "", SCHEMA_SQL, flags=re.M)
    pre_v20_sql = re.sub(r"^(  device_locale\s+TEXT),(\s*--[^\n]*)?$",
                         r"\1\2", pre_v20_sql, flags=re.M)
    assert "router_confidence" not in pre_v20_sql
    assert "device_locale  TEXT" in pre_v20_sql  # the last column, no trailing comma

    monkeypatch.setenv("PA_HOME", str(tmp_path))
    vi_dir = tmp_path / "voice-inbox"
    vi_dir.mkdir(parents=True)
    db_path = vi_dir / "ledger.sqlite"
    conn = sqlite3.connect(db_path)
    conn.execute("PRAGMA journal_mode = WAL")
    conn.executescript(pre_v20_sql)
    conn.execute(f"PRAGMA user_version = {extract_ledger_schema_version()}")
    conn.commit()
    conn.close()
    seed_task(db_path, state="routed")
    seed_topics(tmp_path)

    proc = run_script("task_telemetry.py", "start", "--task", TASK_ID, pa_home=tmp_path,
                      extra_env={"PA_WORKER_RESOURCE": "topic--100_29",
                                 "PA_ROUTING_CONFIDENCE": "low"})
    assert proc.returncode == 0, proc.stderr
    task = fetch_one(db_path, "SELECT worker_resource, state FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["worker_resource"] == "topic--100_29"
    assert task["state"] == "running"


def test_telemetry_start_leaves_routing_metadata_null_when_env_absent(tmp_path, monkeypatch):
    """Fail-open branch: no PA_ROUTING_* env -> all seven columns stay NULL
    and the run is still recorded."""
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    proc = run_script("task_telemetry.py", "start", "--task", TASK_ID, pa_home=tmp_path,
                      extra_env={"PA_WORKER_RESOURCE": "topic--100_29",
                                 "PA_ROUTING_DECISION": None,
                                 "PA_ROUTING_PLACEMENT": None,
                                 "PA_ROUTING_TARGET": None,
                                 "PA_ROUTING_STEER": None,
                                 "PA_ROUTING_STEER_BY": None,
                                 "PA_ROUTING_EFFORT_PROJ": None,
                                 "PA_ROUTING_FAILOVERS": None})
    assert proc.returncode == 0, proc.stderr
    task = fetch_one(db_path, "SELECT router_decision, router_placement, router_target,"
                              " router_steer, router_steer_by, router_effort_proj, router_failovers"
                              " FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["router_decision"] is None
    assert task["router_placement"] is None
    assert task["router_target"] is None
    assert task["router_steer"] is None
    assert task["router_steer_by"] is None
    assert task["router_effort_proj"] is None
    assert task["router_failovers"] is None


def test_telemetry_progress_appends_while_running(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_telemetry.py", "progress", "--task", TASK_ID,
                      "--step", "fetching statements", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert out_json(proc)["task_state"] == "running"
    task = fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["state"] == "running"
    events = fetch_all(db_path, "SELECT * FROM events WHERE task_id = ?", (TASK_ID,))
    assert len(events) == 1
    assert json.loads(events[0]["payload_json"]) == {"step": "fetching statements"}
    proc = run_script("task_telemetry.py", "progress", "--task", TASK_ID,
                      "--step", "parsing", "--summary", "halfway there", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    events = fetch_all(db_path, "SELECT * FROM events WHERE task_id = ?", (TASK_ID,))
    assert len(events) == 2
    assert events[1]["summary"] == "halfway there"


def test_telemetry_progress_accepted_from_received(tmp_path, monkeypatch):
    # D5: a task.progress event now moves a `received` task straight to
    # `running` — the transcribed-while-worker-already-progressing shortcut.
    db_path = make_case(tmp_path, monkeypatch, task_state="received")
    for argv in (["start", "--task", TASK_ID],
                 ["progress", "--task", TASK_ID, "--step", "x"]):
        proc = run_script("task_telemetry.py", *argv, pa_home=tmp_path)
        assert proc.returncode == 0, proc.stderr
        assert out_json(proc)["task_state"] == "running"
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["state"] == "running"
    assert len(fetch_all(db_path, "SELECT * FROM events")) == 2


def test_telemetry_progress_from_received_sets_running(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="received")
    proc = run_script("task_telemetry.py", "progress", "--task", TASK_ID,
                      "--step", "starting up", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert out_json(proc)["task_state"] == "running"
    task = fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["state"] == "running"


def test_telemetry_failed_moves_to_failed(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="awaiting_input")
    proc = run_script("task_telemetry.py", "--event", "task.failed", "--task", TASK_ID,
                      "--reason", "the source site is unreachable", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert out_json(proc)["task_state"] == "failed"
    task = fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["state"] == "failed"
    event = fetch_one(db_path, "SELECT * FROM events WHERE task_id = ?", (TASK_ID,))
    assert event["kind"] == "task.failed"
    assert json.loads(event["payload_json"]) == {"reason": "the source site is unreachable"}


def test_telemetry_failed_rejected_from_terminal(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="done")
    proc = run_script("task_telemetry.py", "--event", "task.failed", "--task", TASK_ID,
                      "--reason", "r", pa_home=tmp_path)
    expect_fail(proc, "cannot fail")
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["state"] == "done"


def test_telemetry_failed_requires_reason(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_telemetry.py", "--event", "task.failed", "--task", TASK_ID,
                      pa_home=tmp_path)
    assert proc.returncode == 2
    assert "--reason is required" in proc.stderr


def test_telemetry_rejects_unknown_event_kind(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch)
    proc = run_script("task_telemetry.py", "--event", "task.completed", "--task", TASK_ID,
                      pa_home=tmp_path)
    assert proc.returncode == 2  # argparse choices: completion belongs to task_complete.py
    proc = run_script("task_telemetry.py", "--event", "task.rerouted", "--task", TASK_ID,
                      pa_home=tmp_path)
    assert proc.returncode == 2  # routing belongs to route_task.py


def test_telemetry_result_ready_appends_without_state_change(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    preview = "p" * 300
    proc = run_script("task_telemetry.py", "--event", "task.result_ready", "--task", TASK_ID,
                      "--preview", preview, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert out_json(proc)["task_state"] == "running"
    task = fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["state"] == "running"
    event = fetch_one(db_path, "SELECT * FROM events WHERE task_id = ?", (TASK_ID,))
    payload = json.loads(event["payload_json"])
    assert payload["preview"] == "p" * 199 + "…"  # word-boundary cut, ellipsis reserved inside the cap
    assert event["kind"] == "task.result_ready"


def test_telemetry_result_ready_rejected_from_terminal(tmp_path, monkeypatch):
    # 2026-09-17: failed/transcribe_failed gained the operator-only `cancelled`
    # edge, so "no outgoing edge" no longer names every state that takes no
    # further worker events — the list is explicit.
    for state in ("transcribe_failed", "done", "failed", "cancelled"):
        home = tmp_path / state
        db_path = make_case(home, monkeypatch, task_state=state)
        proc = run_script("task_telemetry.py", "--event", "task.result_ready", "--task",
                          TASK_ID, pa_home=home)
        expect_fail(proc, "no further events are accepted")
        assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                         (TASK_ID,))["state"] == state
        assert fetch_all(db_path, "SELECT * FROM events") == []


def test_telemetry_missing_task(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch, task_state="routed")
    proc = run_script("task_telemetry.py", "start", "--task", "vi-" + "ee" * 6,
                      pa_home=tmp_path)
    expect_fail(proc, "not found")


# ---------------------------------------------------------------------------
# task_input.py
# ---------------------------------------------------------------------------


# --- AI-235 WP-2: plain-language default for --prompt / --param ---------------
#
# The `--prompt` help (and the `--param` choice-option-label note) must carry a
# plain-language content rule, mirroring task_blocker_ask.py:194. The
# route-injection text that teaches workers how to call `task_input.py create`
# (bridge-writer.ts buildTargetInjectionText / route_task.py
# TARGET_INJECTION_TEMPLATE) must teach the same rule, and the two twins must
# stay byte-equal (the sync-twins.test.ts pin covers the whole template; this
# is a focused python-side pin on the plain-language sentence alone).

PLAIN_LANGUAGE_TEACHING_RE = re.compile(
    r"Phrase --prompt and choice labels in plain language"
    r".*?technical terms\.", re.S)


def test_input_create_help_prompts_plain_language(tmp_path, monkeypatch):
    """`task_input.py create --help` must name the plain-language rule for the
    --prompt question and the --param choice-option labels (AI-235 GAP 2)."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    proc = run_script("task_input.py", "create", "--help", pa_home=tmp_path)
    # argparse renders --help to stdout and exits 0 (before any ledger access).
    assert proc.returncode == 0, proc.stderr
    # argparse wraps long help lines, so collapse whitespace before substring
    # checks (a wrapped "plain\n  product language" must still match).
    flat = re.sub(r"\s+", " ", proc.stdout)
    assert "plain-language question" in flat, \
        "--prompt help lost its plain-language rule"
    assert "plain product language" in flat, \
        "--param help lost its choice-option-label plain-language note"


def test_target_injection_plain_language_teaching_twin_sync():
    """The plain-language --prompt teaching sentence in bridge-writer.ts and
    route_task.py must match byte-for-byte (AI-235 WP-2). A one-twin edit that
    drops or rewords only one side fails here."""
    ts_source = (PROJECT / "src" / "bridge-writer.ts").read_text(encoding="utf-8")
    py_source = (SCRIPTS / "route_task.py").read_text(encoding="utf-8")
    ts_match = PLAIN_LANGUAGE_TEACHING_RE.search(ts_source)
    py_match = PLAIN_LANGUAGE_TEACHING_RE.search(py_source)
    assert ts_match, "plain-language teaching sentence not found in bridge-writer.ts"
    assert py_match, "plain-language teaching sentence not found in route_task.py"
    assert ts_match.group(0) == py_match.group(0), (
        "bridge-writer.ts and route_task.py plain-language teaching sentences diverged:\n"
        f"TS:  {ts_match.group(0)!r}\nPY:  {py_match.group(0)!r}"
    )


def test_input_create_choice_happy_path(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_input.py", "create", "--task", TASK_ID, "--kind", "choice",
                      "--prompt", "Which plan should I file?",
                      "--param", 'options=["Plan A","Plan B"]',
                      "--summary", "asking which plan", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["ok"] is True
    request_id = payload["request_id"]
    assert re.fullmatch(r"ir-[0-9a-f]{12}", request_id)
    assert payload["kind"] == "choice"
    assert payload["task_state"] == "awaiting_input"

    task = fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["state"] == "awaiting_input"
    request = fetch_one(db_path, "SELECT * FROM input_requests WHERE request_id = ?",
                        (request_id,))
    assert request["task_id"] == TASK_ID
    assert request["tenant_id"] == TENANT_ID
    assert request["kind"] == "choice"
    assert request["prompt"] == "Which plan should I file?"
    assert json.loads(request["params_json"]) == {"options": ["Plan A", "Plan B"]}
    assert request["status"] == "pending"
    assert request["answer_pointer"] is None
    event = fetch_one(db_path, "SELECT * FROM events WHERE task_id = ?", (TASK_ID,))
    assert event["kind"] == "task.input_needed"
    assert json.loads(event["payload_json"]) == {"request_id": request_id, "kind": "choice"}
    assert event["summary"] == "asking which plan"


def test_input_create_from_received_rejected(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="received")
    proc = run_script("task_input.py", "create", "--task", TASK_ID, "--kind", "text",
                      "--prompt", "ok", pa_home=tmp_path)
    expect_fail(proc, "input requests are created from running")
    assert fetch_all(db_path, "SELECT * FROM input_requests") == []
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["state"] == "received"


def test_input_create_from_awaiting_input_rejected(tmp_path, monkeypatch):
    # Regression pin (2026-09-11 action-block wave): create is legal only from
    # running — a task already awaiting_input must reject a second ask until
    # its standing ask is answered or withdrawn.
    db_path = make_case(tmp_path, monkeypatch, task_state="awaiting_input")
    proc = run_script("task_input.py", "create", "--task", TASK_ID, "--kind", "text",
                      "--prompt", "ok", pa_home=tmp_path)
    expect_fail(proc, "input requests are created from running")
    assert fetch_all(db_path, "SELECT * FROM input_requests") == []
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["state"] == "awaiting_input"


def test_input_create_rejects_unknown_kind(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_input.py", "create", "--task", TASK_ID, "--kind", "widget",
                      "--prompt", "ok", pa_home=tmp_path)
    expect_fail(proc, "kind must be one of")


def test_input_create_rejects_unknown_param_keys(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch, task_state="running")
    # A model-supplied auth_url is structurally impossible: not a key of any
    # kind's param set.
    for kind, param in (("secret", "auth_url=https://x"),
                        ("oauth", "auth_url=https://x"),
                        ("text", "options=[\"a\"]")):
        proc = run_script("task_input.py", "create", "--task", TASK_ID, "--kind", kind,
                          "--prompt", "ok", "--param", param, pa_home=tmp_path)
        expect_fail(proc, "unknown field")


def test_input_create_oauth_provider_allowlist(tmp_path, monkeypatch):
    """codex (device-flow, display-only card) validates; the allowlist still
    rejects anything else, and a codex create lands a real pending row."""
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_input.py", "create", "--task", TASK_ID, "--kind", "oauth",
                      "--prompt", "ok", "--param", "provider=facebook", pa_home=tmp_path)
    expect_fail(proc, "must be one of google, codex")
    proc = run_script("task_input.py", "create", "--task", TASK_ID, "--kind", "oauth",
                      "--prompt", "ok", pa_home=tmp_path)
    expect_fail(proc, "must be one of google, codex")
    proc = run_script("task_input.py", "create", "--task", TASK_ID, "--kind", "oauth",
                      "--prompt", "ok", "--param", "provider=codex", pa_home=tmp_path)
    assert proc.returncode == 0, f"codex create failed: {proc.stdout!r} {proc.stderr!r}"
    payload = out_json(proc)
    assert payload.get("ok") is True
    assert payload.get("kind") == "oauth"
    row = fetch_one(db_path, "SELECT kind, params_json FROM input_requests WHERE task_id = ?",
                    (TASK_ID,))
    assert row and row["kind"] == "oauth"
    assert json.loads(row["params_json"]) == {"provider": "codex"}


def test_input_create_rejects_oversize_prompt(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_input.py", "create", "--task", TASK_ID, "--kind", "text",
                      "--prompt", "x" * 501, pa_home=tmp_path)
    expect_fail(proc, "prompt must be 1..500 chars")


def test_input_create_choice_options_validation(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_input.py", "create", "--task", TASK_ID, "--kind", "choice",
                      "--prompt", "ok", "--param", 'options=["1","2","3","4","5","6","7"]',
                      pa_home=tmp_path)
    expect_fail(proc, "array of 1..6 options")
    proc = run_script("task_input.py", "create", "--task", TASK_ID, "--kind", "choice",
                      "--prompt", "ok", "--param", "options=[3]", pa_home=tmp_path)
    expect_fail(proc, "options[0]")


def test_input_create_file_params_validation(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_input.py", "create", "--task", TASK_ID, "--kind", "file",
                      "--prompt", "ok", "--param", 'accept=["pdf"]', pa_home=tmp_path)
    expect_fail(proc, "dot-extension")
    proc = run_script("task_input.py", "create", "--task", TASK_ID, "--kind", "file",
                      "--prompt", "ok", "--param", "max_bytes=99999999999",
                      pa_home=tmp_path)
    expect_fail(proc, "max_bytes must be an integer of 1..26214400")


def test_input_create_text_multiline(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_input.py", "create", "--task", TASK_ID, "--kind", "text",
                      "--prompt", "Describe it", "--param", "multiline=true",
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    request_id = out_json(proc)["request_id"]
    request = fetch_one(db_path, "SELECT * FROM input_requests WHERE request_id = ?",
                        (request_id,))
    assert json.loads(request["params_json"]) == {"multiline": True}
    proc = run_script("task_input.py", "create", "--task", TASK_ID, "--kind", "text",
                      "--prompt", "Describe it", "--param", "multiline=yes",
                      pa_home=tmp_path)
    expect_fail(proc, "multiline must be a boolean")


def test_input_create_param_needs_key_value(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_input.py", "create", "--task", TASK_ID, "--kind", "text",
                      "--prompt", "ok", "--param", "novalue", pa_home=tmp_path)
    assert proc.returncode == 2
    assert "key=value" in proc.stderr


def test_input_check_pending_line(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_input.py", "create", "--task", TASK_ID, "--kind", "choice",
                      "--prompt", "Which?", "--param", 'options=["a","b"]', pa_home=tmp_path)
    request_id = out_json(proc)["request_id"]
    proc = run_script("task_input.py", "check", "--task", TASK_ID, pa_home=tmp_path)
    assert proc.returncode == 0
    assert f"Request {request_id} is still pending (kind=choice)." in proc.stdout
    assert "Answer for" not in proc.stdout
    proc = run_script("task_input.py", "check", "--task", TASK_ID,
                      "--request", request_id, pa_home=tmp_path)
    assert proc.returncode == 0
    assert request_id in proc.stdout


def test_input_check_answered_pointer_line(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_input.py", "create", "--task", TASK_ID, "--kind", "secret",
                      "--prompt", "API key?", pa_home=tmp_path)
    request_id = out_json(proc)["request_id"]
    answers_dir = tmp_path / "voice-inbox" / "answers" / TASK_ID
    answers_dir.mkdir(parents=True)
    pointer = str(answers_dir / f"{request_id}.txt")
    Path(pointer).write_text("sk-secret-value", encoding="utf-8")
    conn = sqlite3.connect(db_path)
    with conn:  # simulate the API's answer submission (WP-B owns the real path)
        conn.execute(
            "UPDATE input_requests SET status = 'answered', answer_pointer = ?, answered_at = ?"
            " WHERE request_id = ?", (pointer, iso_now(), request_id))
        conn.execute("UPDATE tasks SET state = 'running', updated_at = ? WHERE task_id = ?",
                     (iso_now(), TASK_ID))
    conn.close()
    proc = run_script("task_input.py", "check", "--task", TASK_ID, pa_home=tmp_path)
    assert proc.returncode == 0
    expected = (f"Answer for {request_id} is at {pointer}"
                " — read it; never repeat its value in chat.")
    assert expected in proc.stdout


def test_input_check_erased_pointer_line(tmp_path, monkeypatch):
    """C10: once the answer file is gone (delivered-once reaping), `check`
    must report the erased sentence, not the pointer line — and must never
    raise on the now-missing path."""
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_input.py", "create", "--task", TASK_ID, "--kind", "secret",
                      "--prompt", "API key?", pa_home=tmp_path)
    request_id = out_json(proc)["request_id"]
    # Never created on disk: simulates a pointer whose file has already been
    # erased (or one that was never materialized).
    pointer = str(tmp_path / "voice-inbox" / "answers" / TASK_ID / f"{request_id}.txt")
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "UPDATE input_requests SET status = 'answered', answer_pointer = ?, answered_at = ?"
            " WHERE request_id = ?", (pointer, iso_now(), request_id))
        conn.execute("UPDATE tasks SET state = 'running', updated_at = ? WHERE task_id = ?",
                     (iso_now(), TASK_ID))
    conn.close()
    proc = run_script("task_input.py", "check", "--task", TASK_ID, pa_home=tmp_path)
    assert proc.returncode == 0
    expected = (f"Answer for {request_id} was delivered and has been erased "
                "(answers to secret requests are kept only briefly). Ask again with "
                "task_input.py create if you still need it.")
    assert expected in proc.stdout
    assert "is at" not in proc.stdout


def test_input_create_keeps_next_action(tmp_path, monkeypatch):
    """A question leaves a standing action item alone unless --next names a
    new one (the "__keep__" sentinel path in set_conversation_meta)."""
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_input.py", "create", "--task", TASK_ID, "--kind", "text",
                      "--prompt", "What's the deadline?", "--next", "Reply with the deadline",
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    meta = fetch_one(db_path, "SELECT * FROM conversation_meta WHERE conversation_id = ?", (TASK_ID,))
    assert meta["next_action"] == "Reply with the deadline"

    # Simulate the answer landing (the API's own path is exercised elsewhere)
    # so a second create is legal from running, then omit --next: untouched.
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute("UPDATE tasks SET state = 'running' WHERE task_id = ?", (TASK_ID,))
    conn.close()
    proc2 = run_script("task_input.py", "create", "--task", TASK_ID, "--kind", "confirm",
                       "--prompt", "Proceed?", pa_home=tmp_path)
    assert proc2.returncode == 0, proc2.stderr
    meta2 = fetch_one(db_path, "SELECT * FROM conversation_meta WHERE conversation_id = ?", (TASK_ID,))
    assert meta2["next_action"] == "Reply with the deadline"

    # With --next, it replaces the standing action item.
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute("UPDATE tasks SET state = 'running' WHERE task_id = ?", (TASK_ID,))
    conn.close()
    proc3 = run_script("task_input.py", "create", "--task", TASK_ID, "--kind", "confirm",
                       "--prompt", "Sure?", "--next", "Approve the budget", pa_home=tmp_path)
    assert proc3.returncode == 0, proc3.stderr
    meta3 = fetch_one(db_path, "SELECT * FROM conversation_meta WHERE conversation_id = ?", (TASK_ID,))
    assert meta3["next_action"] == "Approve the budget"


# ---------------------------------------------------------------------------
# task_input.py cancel — withdraw the task's still-pending asks (the bot's
# reverse-clear; 2026-09-11 action-block SPEC 2b/2g).
# ---------------------------------------------------------------------------


def test_input_cancel_cancels_pending_only(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_input.py", "create", "--task", TASK_ID, "--kind", "choice",
                      "--prompt", "Which?", "--param", 'options=["a","b"]', pa_home=tmp_path)
    pending_id = out_json(proc)["request_id"]
    # A second, already-answered ask (the API's answer path, simulated).
    answered_id = "ir-" + "ee" * 6
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT INTO input_requests"
            " (request_id, task_id, tenant_id, kind, prompt, params_json, status,"
            "  answer_pointer, created_at, answered_at)"
            " VALUES (?, ?, ?, 'text', 'earlier ask', '{}', 'answered', 'p/ath', ?, ?)",
            (answered_id, TASK_ID, TENANT_ID, iso_now(), iso_now()),
        )
    conn.close()
    proc = run_script("task_input.py", "cancel", "--task", TASK_ID,
                      "--reason", "answered on Telegram", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload == {"ok": True, "task_id": TASK_ID, "cancelled": 1,
                       "task_state": "running"}
    assert fetch_one(db_path, "SELECT status FROM input_requests WHERE request_id = ?",
                     (pending_id,))["status"] == "cancelled"
    assert fetch_one(db_path, "SELECT status FROM input_requests WHERE request_id = ?",
                     (answered_id,))["status"] == "answered"
    # No event row is written for a cancel: the create's task.input_needed is
    # the only event this task carries (stdout JSON + caller log are the audit).
    assert [event["kind"] for event in
            fetch_all(db_path, "SELECT * FROM events WHERE task_id = ?", (TASK_ID,))
            ] == ["task.input_needed"]


def test_input_cancel_flips_awaiting_input_to_running(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_input.py", "create", "--task", TASK_ID, "--kind", "confirm",
                      "--prompt", "Proceed?", pa_home=tmp_path)
    assert out_json(proc)["task_state"] == "awaiting_input"
    proc = run_script("task_input.py", "cancel", "--task", TASK_ID, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["cancelled"] == 1
    assert payload["task_state"] == "running"
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["state"] == "running"


def test_input_cancel_noop_when_nothing_pending(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    other_id = "vi-" + "cd" * 6
    seed_task(db_path, task_id=other_id, state="awaiting_input")
    proc = run_script("task_input.py", "cancel", "--task", TASK_ID, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["ok"] is True
    assert payload["cancelled"] == 0
    assert payload["task_state"] == "running"
    assert fetch_all(db_path, "SELECT * FROM input_requests") == []
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["state"] == "running"
    # Zero pending flips nothing: the awaiting_input task is left as it was.
    proc = run_script("task_input.py", "cancel", "--task", other_id, pa_home=tmp_path)
    payload = out_json(proc)
    assert payload["cancelled"] == 0
    assert payload["task_state"] == "awaiting_input"
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                     (other_id,))["state"] == "awaiting_input"


def test_input_cancel_rejects_oversize_reason(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_input.py", "cancel", "--task", TASK_ID,
                      "--reason", "x" * 201, pa_home=tmp_path)
    expect_fail(proc, "--reason must be at most 200 chars")


# --- form kind (WP-PY, 2026-09-14): --steps-file + the validator mirror -----

# The seven-step questionnaire from the form-widget SPEC § Fixture, embedded
# (tests never read the scratch file); asserted to pass both validators.
FORM_SHEET_PROMPT = ("Skill outputs in the inbox — the proposal's remaining choices. One Submit "
                     "sends every answer at once; each question carries its context inline. "
                     "Question 3 is already decided and locked.")
FORM_SEVEN_STEPS = [
    {
        "id": "q1-telegram-copies",
        "title": "Telegram copies — mail brief & oracle",
        "decide": "Whether thread 29 stops receiving the mail brief and oracle copies after the ~2-week dual-run, making the inbox their primary surface.",
        "options": [
            {"label": "Retire both after the dual-run",
             "note": "The inbox card reads better; the fixed transition window keeps a fallback while trust builds."},
            {"label": "Retire oracle only, keep mail copy",
             "note": "Thread 29 keeps the mail brief text + PDF."},
            {"label": "Keep both permanently",
             "note": "Inbox becomes the reading/archive surface only."},
        ],
        "preselected": "Retire both after the dual-run",
    },
    {
        "id": "q2-paging",
        "title": "Which deliveries page you",
        "decide": "Which skill deliveries fire a web-push page and which land quietly in the Ready section for review at leisure.",
        "options": [
            {"label": "As proposed",
             "note": "Page: morning brief, reading-list guide, invoice, portfolio, every failure. Quiet: evening brief, oracle, reading pings."},
            {"label": "Page every briefing",
             "note": "Oracle and the evening brief page too."},
            {"label": "Page only failures + invoice",
             "note": "Everything else lands quietly."},
        ],
        "preselected": "As proposed",
    },
    {
        "id": "q3-one-conversation",
        "title": "One conversation per run",
        "decide": "Whether each skill run creates its own conversation, or runs merge into one conversation per day.",
        "locked": True,
        "answer": "One conversation per run — decided 2026-09-13 via the tap-through widget (task vi-5f499f8cd330).",
    },
    {
        "id": "q4-portfolio-dm",
        "title": "Portfolio DM duplicate",
        "decide": "Whether the portfolio report's direct Telegram DM stops once inbox web push is trusted.",
        "options": [
            {"label": "Retire the DM once push is trusted",
             "note": "One paging surface; inbox plus thread 29 cover reading and record."},
            {"label": "Keep the DM, retire thread-29 copy",
             "note": "The DM stays the paging surface instead."},
            {"label": "Keep all three",
             "note": "DM + thread 29 + inbox all receive it."},
        ],
        "preselected": "Retire the DM once push is trusted",
    },
    {
        "id": "q5-invoice-widget",
        "title": "Invoice approval as inbox choices (v2)",
        "decide": "Whether Tarlo invoice approval becomes approve/reject/edit choices on the invoice card, replacing the Telegram 'Send now' queue.",
        "options": [
            {"label": "Build it in v2",
             "note": "A one-tap widget action; removes a surface switch mid-approval."},
            {"label": "Keep Telegram approval",
             "note": "Approval stays a typed 'Send now' in the PA topic."},
            {"label": "Decide later",
             "note": "After inbox-primary proves out."},
        ],
        "preselected": "Build it in v2",
    },
    {
        "id": "q6-watchdog",
        "title": "Expected-deliverable-missing watchdog (v2)",
        "decide": "Whether a daily check notices a cron skill that declared inbox output but delivered nothing — the silent-death case.",
        "options": [
            {"label": "Build in v2, all contract skills",
             "note": "A ledger scan against declared skills is cheap and closes the silent gap."},
            {"label": "Rely on per-skill watchdogs",
             "note": "Coverage only where built (reading today)."},
            {"label": "Cover only the daily skills",
             "note": "Mail brief and oracle only."},
        ],
        "preselected": "Build in v2, all contract skills",
    },
    {
        "id": "q7-oracle-defect",
        "title": "Oracle double-delivery defect",
        "decide": "Whether the observed oracle double-run of 2026-09-13 gets its own defect task now, separate from this design.",
        "options": [
            {"label": "File its own task now",
             "note": "An observed same-day defect with a clean reproduction window."},
            {"label": "Fold into the retirement wave",
             "note": "Fixed when the thread-29 copies retire."},
            {"label": "Wait for a recurrence",
             "note": "The 24h duplicate guard covers the inbox door meanwhile."},
        ],
        "preselected": "File its own task now",
    },
]


def test_input_form_validator_mirror():
    """The python form validator is the exact-key BEHAVIOR twin of contracts.ts's
    checkFormSteps: the seven-step fixture passes and every contract rejection
    rejects (message TEXT is not pinned across languages; behavior is)."""
    assert task_input.validate_request("form", "p", {"steps": FORM_SEVEN_STEPS}) is None
    plain = FORM_SEVEN_STEPS[0]
    option = plain["options"][0]
    locked = FORM_SEVEN_STEPS[2]

    def bad(step: object) -> dict:
        return {"steps": [step]}

    # The 20-step hostile array trips the 1..8 count check first — with
    # FORM_STEPS_MAX=8 and every field capped, a valid form serializes to
    # ≈17k chars, under FORM_STEPS_JSON_MAX; the 20 000-char bound is
    # defense-in-depth and its error string is unreachable behind the earlier
    # checks (same spec-gap note as contracts.test.ts's oversize test).
    huge = [{**plain, "id": f"s{i}", "title": "x" * 1000} for i in range(20)]
    cases = [
        ("unknown step field", bad({**plain, "url": "https://evil.example"})),
        ("unknown option field", bad({**plain, "options": [{**option, "href": "https://evil.example"}]})),
        ("9 steps", {"steps": FORM_SEVEN_STEPS + [dict(plain), dict(plain)]}),
        ("61-char title", bad({**plain, "title": "x" * 61})),
        ("201-char decide", bad({**plain, "decide": "x" * 201})),
        ("7 options", bad({**plain, "options": [dict(option) for _ in range(7)]})),
        ("61-char label", bad({**plain, "options": [{"label": "x" * 61, "note": "n"}]})),
        ("201-char note", bad({**plain, "options": [{"label": "l", "note": "x" * 201}]})),
        ("oversize hostile array", {"steps": huge}),
        ("preselected not an option label", bad({**plain, "preselected": plain["preselected"] + " "})),
        ("duplicate ids", {"steps": [dict(plain), dict(plain)]}),
        ("id uppercase", bad({**plain, "id": "Q1"})),
        ("id leading dash", bad({**plain, "id": "-lead"})),
        ("id empty", bad({**plain, "id": ""})),
        ("id non-string", bad({**plain, "id": 42})),
        ("id 41 chars", bad({**plain, "id": "a" * 41})),
        ("locked with options", bad({**locked, "options": [dict(option)]})),
        ("locked empty answer", bad({**locked, "answer": ""})),
        ("locked missing answer", bad({k: v for k, v in locked.items() if k != "answer"})),
        ("locked false", bad({**plain, "locked": False})),
        ("non-locked with answer", bad({**plain, "answer": "decided"})),
        ("empty options", bad({**plain, "options": []})),
        ("steps not an array", {"steps": "x"}),
        ("steps empty", {"steps": []}),
        ("step not an object", bad(None)),
        ("step array", bad([42])),
        ("step with non-string id", bad({"id": {}})),
    ]
    for name, params in cases:
        error = task_input.validate_request("form", "p", params)
        assert error is not None, f"case {name!r} was accepted"
    # Hostile input never throws — every shape yields an error string.
    for hostile in ({"steps": None}, {}, {"steps": [None]}, {"steps": [42]},
                    {"steps": ["x" * 30000]}):
        assert isinstance(task_input.validate_request("form", "p", hostile), str)
    # The bound stays backstop-only: a maximal valid form (8 steps × 6
    # max-size options) stays under FORM_STEPS_JSON_MAX and is accepted.
    max_form = []
    for i in range(8):
        max_form.append({"id": f"s{i}", "title": "t" * 60, "decide": "d" * 200,
                         "options": [{"label": "L" * 60, "note": "n" * 200} for _ in range(6)],
                         "preselected": "L" * 60})
    serialized = json.dumps(max_form, ensure_ascii=False, separators=(",", ":"))
    assert len(serialized) <= task_input.INPUT_LIMITS["FORM_STEPS_JSON_MAX"]
    assert task_input.validate_request("form", "p", {"steps": max_form}) is None


def test_task_input_form_steps_file_creates_row(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    steps_path = tmp_path / "steps.json"
    steps_path.write_text(json.dumps({"sheet_prompt": FORM_SHEET_PROMPT,
                                      "steps": FORM_SEVEN_STEPS}), encoding="utf-8")
    proc = run_script("task_input.py", "create", "--task", TASK_ID, "--kind", "form",
                      "--prompt", FORM_SHEET_PROMPT, "--steps-file", str(steps_path),
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["ok"] is True
    assert payload["kind"] == "form"
    assert payload["task_state"] == "awaiting_input"
    request_id = payload["request_id"]
    request = fetch_one(db_path, "SELECT kind, params_json FROM input_requests")
    assert request["kind"] == "form"
    assert json.loads(request["params_json"])["steps"] == FORM_SEVEN_STEPS
    task = fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["state"] == "awaiting_input"
    event = fetch_one(db_path, "SELECT * FROM events WHERE task_id = ?", (TASK_ID,))
    assert event["kind"] == "task.input_needed"
    assert json.loads(event["payload_json"]) == {"request_id": request_id, "kind": "form"}


def test_task_input_form_steps_file_errors(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="running")

    def form_proc(*argv: str) -> subprocess.CompletedProcess:
        return run_script("task_input.py", "create", "--task", TASK_ID,
                          "--prompt", "p", *argv, pa_home=tmp_path)

    # Every rejection below fails BEFORE the ledger opens — side-effect-free.
    expect_fail(form_proc("--kind", "form", "--steps-file", str(tmp_path / "nope.json")),
                "cannot be read")
    bad_json = tmp_path / "bad.json"
    bad_json.write_text("{not json", encoding="utf-8")
    expect_fail(form_proc("--kind", "form", "--steps-file", str(bad_json)), "not valid JSON")
    expect_fail(form_proc("--kind", "choice", "--steps-file", "x"), "only valid with --kind form")
    expect_fail(form_proc("--kind", "form", "--param", "steps=1", "--steps-file", "x"),
                "--steps-file")
    dup = tmp_path / "dup.json"
    dup.write_text(json.dumps([dict(FORM_SEVEN_STEPS[0]), dict(FORM_SEVEN_STEPS[0])]),
                   encoding="utf-8")
    expect_fail(form_proc("--kind", "form", "--steps-file", str(dup)), "invalid input request")
    # The state gate is intact: forms are created from running, like every kind.
    other = "vi-" + "cd" * 6
    seed_task(db_path, task_id=other, state="received")
    valid = tmp_path / "valid.json"
    valid.write_text(json.dumps(FORM_SEVEN_STEPS), encoding="utf-8")
    expect_fail(run_script("task_input.py", "create", "--task", other, "--prompt", "p",
                           "--kind", "form", "--steps-file", str(valid), pa_home=tmp_path),
                "input requests are created from running")
    # The wrapper is optional: a bare-array steps file is accepted.
    proc = form_proc("--kind", "form", "--steps-file", str(valid))
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["ok"] is True
    assert payload["task_state"] == "awaiting_input"
    request = fetch_one(db_path, "SELECT kind FROM input_requests WHERE request_id = ?",
                        (payload["request_id"],))
    assert request["kind"] == "form"


# ---------------------------------------------------------------------------
# task_complete.py
# ---------------------------------------------------------------------------


def test_complete_happy_path_from_running(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "Filed the Q3 summary; two anomalies flagged",
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["state"] == "done"
    task = fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["state"] == "done"
    assert task["result_summary"] == "Filed the Q3 summary; two anomalies flagged"
    event = fetch_one(db_path, "SELECT * FROM events WHERE task_id = ?", (TASK_ID,))
    assert event["kind"] == "task.completed"
    assert json.loads(event["payload_json"]) == {
        "result_chars": len("Filed the Q3 summary; two anomalies flagged")}
    assert re.fullmatch(r"s-[0-9a-f]{12}", event["ref_id"])


def test_complete_refused_from_awaiting_input_and_from_received(tmp_path, monkeypatch):
    # 2026-09-17: awaiting_input -> done is gone (closing dropped the question);
    # received -> done was never legal (a task must be routed first).
    db_path = make_case(tmp_path, monkeypatch, task_state="awaiting_input")
    seed_task(db_path, task_id="vi-" + "cd" * 6, state="received")
    proc = run_script("task_complete.py", "--task", TASK_ID, "--summary", "resolved",
                      pa_home=tmp_path)
    expect_fail(proc, "withdraw the question first")
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["state"] == "awaiting_input"
    proc = run_script("task_complete.py", "--task", "vi-" + "cd" * 6, "--summary", "resolved",
                      pa_home=tmp_path)
    expect_fail(proc, "illegal task state transition: received -> done")
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                     ("vi-" + "cd" * 6,))["state"] == "received"
    assert fetch_all(db_path, "SELECT * FROM events") == []


def test_complete_rejected_from_terminal(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="cancelled")
    proc = run_script("task_complete.py", "--task", TASK_ID, "--summary", "again",
                      pa_home=tmp_path)
    expect_fail(proc, "illegal task state transition: cancelled -> done")
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["state"] == "cancelled"


def test_complete_requires_summary(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_complete.py", "--task", TASK_ID, pa_home=tmp_path)
    assert proc.returncode == 2
    proc = run_script("task_complete.py", "--task", TASK_ID, "--summary", "   ",
                      pa_home=tmp_path)
    assert proc.returncode == 2


# ---------------------------------------------------------------------------
# Flat-prose presentation guard (2026-09-23, incident vi-4399b3419c50): the
# answer card renders markdown — blank lines, ### headings, **bold**, - lists,
# pipe tables — and the renderer cannot invent structure a flat summary lacks.
# A LONG summary written as ONE unbroken paragraph lands as a prose wall. The
# guard mirrors migrate_answer_format.py's needs_migration shape rule (the
# 2026-09-09 answer-format standard); short answers never fire.
# ---------------------------------------------------------------------------
FLAT_PROSE_WALL = (
    "Found the real bug — the earlier check was wrong, it only looked for empty values, "
    "not for filler text. Your conversation had the literal word None saved as if it were "
    "an outstanding action, which is what kept lighting up the flag even though there was "
    "genuinely nothing to do. A second conversation had the exact same problem. I cleared "
    "both right now, and fixed the underlying code so a stray filler value can never get "
    "saved as a real action again — this can't recur."
)


def test_flat_prose_guard_fires_only_on_long_unstructured_summaries():
    assert len(FLAT_PROSE_WALL) > task_complete.FLAT_PROSE_MAX_CHARS
    refusal = task_complete.flat_prose_refusal(FLAT_PROSE_WALL)
    assert refusal is not None and "unbroken" in refusal
    # Short answers never fire, however plain.
    assert task_complete.flat_prose_refusal("Deployed; the fix is live.") is None
    assert task_complete.flat_prose_refusal("") is None
    assert task_complete.flat_prose_refusal(None) is None
    # Blank-line paragraphing alone passes THIS tier (the 2026-09-09 standard),
    # even long. The 2026-11-06 two-tier standard sits above it: <=1200 chars
    # of paragraphs-only prose is still fine, but past 1200 a real rich marker
    # is required (wall_of_paragraphs_refusal below) — this fixture is ~330
    # chars, so the wall tier never sees it.
    paragraphed = ("First point, made in a full sentence with enough words to matter for "
                   "the length cap, because the guard only ever inspects long summaries.\n\n"
                   "Second point, also a full sentence long enough that the whole summary "
                   "sits well past the flat-prose character cap while staying perfectly "
                   "readable as two paragraphs, which is exactly the 2026-09-09 standard.")
    assert len(paragraphed) > task_complete.FLAT_PROSE_MAX_CHARS
    assert task_complete.flat_prose_refusal(paragraphed) is None
    # Any one rich marker signals formatting intent and passes: heading and
    # dash-bullet promote alone in the renderer; **bold** is inline; a single
    # pipe line is accepted as intent even though a one-row table renders as
    # prose (a false pass here is cosmetic, a false refusal blocks the close).
    for marker in ("### ", "- ", "**", "| a | b |\n"):
        assert task_complete.flat_prose_refusal(marker + FLAT_PROSE_WALL) is None
    # Numbered items need TWO line-start marks to render as a list, matching
    # the renderer's line-digit rule (a lone "1) ..." line reads as prose).
    assert task_complete.flat_prose_refusal("1) " + FLAT_PROSE_WALL) is not None
    two_items = "1) First item\n2) " + FLAT_PROSE_WALL
    assert task_complete.flat_prose_refusal(two_items) is None
    # CRLF-only separators normalize: a CRLF-paragraphed summary passes.
    crlf = paragraphed.replace("\n\n", "\r\n\r\n")
    assert task_complete.flat_prose_refusal(crlf) is None


def test_complete_refuses_long_flat_prose_then_accepts_rich(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_complete.py", "--task", TASK_ID, "--summary", FLAT_PROSE_WALL,
                      pa_home=tmp_path)
    assert proc.returncode == 2, f"stdout={proc.stdout!r} stderr={proc.stderr!r}"
    assert "unbroken" in proc.stderr
    # Nothing written: state unchanged, no events, no summary.
    assert fetch_one(db_path, "SELECT state, result_summary FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["state"] == "running"
    assert fetch_all(db_path, "SELECT * FROM events") == []
    # The SAME length class, formatted rich, completes normally — length is
    # never the trigger, missing structure is.
    rich = ("### Found the real bug\n\nThe earlier check only looked for empty values, "
            "not for filler text, so a stray filler value stuck as a real action.\n\n"
            "- **Cleared both conversations** right now\n"
            "- **Fixed the underlying code** so filler can never stick as an action again\n\n"
            "This cannot recur — the guard refuses a flat summary before it can land.")
    assert len(rich) > task_complete.FLAT_PROSE_MAX_CHARS
    proc2 = run_script("task_complete.py", "--task", TASK_ID, "--summary", rich,
                       pa_home=tmp_path)
    assert proc2.returncode == 0, proc2.stderr
    assert fetch_one(db_path, "SELECT result_summary FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["result_summary"] == rich



# ---------------------------------------------------------------------------
# Paragraph-wall guard (2026-11-06, incident vi-f3f855d81f78): the TERMINAL
# completion gate is two-tier. The flat guard above only refuses ONE unbroken
# block; past WALL_PROSE_MAX_CHARS a blank-line paragraph break is no longer
# structure, because three dense paragraphs of 700 characters each still land
# as a wall on a phone card. This fixture is the operator-visible turn-3
# summary verbatim — it passed the 2026-09-23 guard and still read horribly.
# Deliberately --task only: --create keeps its accept-shaped-bodies contract
# (the DLQ transport reshapes into bare paragraphs).
# ---------------------------------------------------------------------------
WALL_PROSE_PARAGRAPH_ONLY = """The automatic check on the routing repair ran, and the repair is genuine — and as of tonight it is actually running, not just built. I verified it from the ground up instead of trusting any builder's report: read the code change itself (before a follow-up is sent, the delivery code now checks the live topic list, and when a conversation's original topic was folded away during a cleanup, it places the message in the chat's default topic with a plain note, instead of retrying a dead address forever), re-ran the repair's own test suites fresh — all pass, including the safety-net suite that inherits the fix — and confirmed the code file matches the exact fingerprint left after the earlier proof that deliberately disabled the fix and watched the right tests go red, so that proof was fully undone.

One real gap surfaced: the repair had been built and copied to every place it lives on disk, but none of the running services had loaded it — all were started before the build finished. I restarted the two background services that actually deliver follow-up messages (the message router, and the five-minute safety net that catches stuck messages); both came back up healthy with the repair active. A third host, the inbox app's own server, turned out to be running and serving fine despite a status glitch claiming it was offline — that glitch (a status probe that cannot see the server's process) is flagged for a small follow-up fix. Even in the short window where that one host could still hold old code, the now-fixed safety net catches and re-delivers anything it strands within about five minutes.

Still open, both already queued and being built by the overnight job right now: re-pointing old conversations when a topic is folded away in the first place (so they land in their true home rather than the default topic), and the separate bug where an overly long routing note can crowd out conversation history and block delivery. The repair's code files themselves await their formal commit, which the building session owns."""


def test_wall_of_paragraphs_refusal_is_the_second_tier():
    assert len(WALL_PROSE_PARAGRAPH_ONLY) > task_complete.WALL_PROSE_MAX_CHARS
    refusal = task_complete.wall_of_paragraphs_refusal(WALL_PROSE_PARAGRAPH_ONLY)
    assert refusal is not None and "wall of bare paragraphs" in refusal
    # The 2026-09-23 tier passes it — blank-line paragraphing counts as
    # structure there. That gap is exactly what the second tier closes.
    assert task_complete.flat_prose_refusal(WALL_PROSE_PARAGRAPH_ONLY) is None
    # Boundary: a <=WALL_PROSE_MAX_CHARS paragraphed markerless body passes.
    short_paragraphed = "A" * 600 + "\n\n" + "B" * 500
    assert len(short_paragraphed) <= task_complete.WALL_PROSE_MAX_CHARS
    assert task_complete.wall_of_paragraphs_refusal(short_paragraphed) is None
    # Boundary: one **bold** substring clears a long paragraphed body.
    bolded = WALL_PROSE_PARAGRAPH_ONLY.replace(
        "The automatic check", "**The automatic check**", 1)
    assert len(bolded) > task_complete.WALL_PROSE_MAX_CHARS
    assert task_complete.wall_of_paragraphs_refusal(bolded) is None
    # The same rich-marker vocabulary the flat guard recognises, one tier up.
    for marker in ("### ", "- ", "| a | b |\n"):
        assert task_complete.wall_of_paragraphs_refusal(
            marker + WALL_PROSE_PARAGRAPH_ONLY) is None
    assert task_complete.wall_of_paragraphs_refusal(
        "1) " + WALL_PROSE_PARAGRAPH_ONLY) is not None
    two_items = "1) First item\n2) " + WALL_PROSE_PARAGRAPH_ONLY
    assert task_complete.wall_of_paragraphs_refusal(two_items) is None
    # Short plain answers never fire, however plain.
    assert task_complete.wall_of_paragraphs_refusal("Deployed; the fix is live.") is None
    assert task_complete.wall_of_paragraphs_refusal("") is None
    assert task_complete.wall_of_paragraphs_refusal(None) is None
    # CRLF separators normalize the same way.
    crlf = WALL_PROSE_PARAGRAPH_ONLY.replace("\n\n", "\r\n\r\n")
    assert task_complete.wall_of_paragraphs_refusal(crlf) is not None


def test_complete_refuses_paragraph_wall_then_accepts_rich(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", WALL_PROSE_PARAGRAPH_ONLY, pa_home=tmp_path)
    assert proc.returncode == 2, f"stdout={proc.stdout!r} stderr={proc.stderr!r}"
    assert "wall of bare paragraphs" in proc.stderr
    # Nothing written: state unchanged, no events, no summary.
    row = fetch_one(db_path, "SELECT state, result_summary FROM tasks WHERE task_id = ?",
                    (TASK_ID,))
    assert row["state"] == "running"
    assert row["result_summary"] is None
    assert fetch_all(db_path, "SELECT * FROM events") == []
    # The SAME content with a ### heading and two - **bold** bullets completes
    # normally — length is never the trigger, the missing marker is.
    rich = ("### Routing repair verified and running\n\n"
            + WALL_PROSE_PARAGRAPH_ONLY
            + "\n\n- **Both delivery services restarted** with the repair active\n"
            "- **Two follow-ups queued** for the overnight job")
    assert len(rich) > task_complete.WALL_PROSE_MAX_CHARS
    proc2 = run_script("task_complete.py", "--task", TASK_ID, "--summary", rich,
                       pa_home=tmp_path)
    assert proc2.returncode == 0, proc2.stderr
    assert fetch_one(db_path, "SELECT result_summary FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["result_summary"] == rich


def test_create_still_accepts_a_long_paragraphed_markerless_body(tmp_path, monkeypatch):
    # The shaper contract (pa/tests/flat-prose-shaper.test.ts): a skill
    # deliverable reshaped by the DLQ transport into bare paragraphs must still
    # land. Refusing it here would re-create the 2026-09-28 quarantine storm.
    db_path = make_case(tmp_path, monkeypatch, task_state="done")
    proc = run_script(
        "task_complete.py", "--create", "--skill", "digest",
        "--title", "Routing repair", "--short", "The repair is live",
        "--long", WALL_PROSE_PARAGRAPH_ONLY, "--quiet",
        pa_home=tmp_path,
        extra_env={"PA_VOICE_INBOX_TENANT": None, "PA_OPERATOR_USER_ID": None},
    )
    assert proc.returncode == 0, f"stdout={proc.stdout!r} stderr={proc.stderr!r}"
    payload = out_json(proc)
    stored = fetch_one(db_path, "SELECT result_summary FROM tasks WHERE task_id = ?",
                       (payload["task_id"],))
    assert stored["result_summary"] == WALL_PROSE_PARAGRAPH_ONLY


def test_conversation_meta_written_by_complete(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_complete.py", "--task", TASK_ID, "--summary", "done",
                      "--title", "Q3 report", "--recap", "Filed and reviewed.",
                      "--next", "Await sign-off", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    meta = fetch_one(db_path, "SELECT * FROM conversation_meta WHERE conversation_id = ?", (TASK_ID,))
    assert meta["title"] == "Q3 report"
    assert meta["recap"] == "Filed and reviewed."
    assert meta["next_action"] == "Await sign-off"

    # A sibling task in the SAME conversation, completed with --summary only:
    # title/recap stay intact, and next_action is cleared (D3's exception —
    # a completed conversation has no pending action item).
    sibling_id = "vi-" + "77" * 6
    seed_task(db_path, task_id=sibling_id, state="running", conversation_id=TASK_ID,
              request_text="follow-up in the same conversation")
    proc2 = run_script("task_complete.py", "--task", sibling_id, "--summary", "resolved",
                       pa_home=tmp_path)
    assert proc2.returncode == 0, proc2.stderr
    meta2 = fetch_one(db_path, "SELECT * FROM conversation_meta WHERE conversation_id = ?", (TASK_ID,))
    assert meta2["title"] == "Q3 report"
    assert meta2["recap"] == "Filed and reviewed."
    assert meta2["next_action"] is None


def test_conversation_meta_clamps(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_complete.py", "--task", TASK_ID, "--summary", "done",
                      "--title", "x" * 61, "--recap", "y" * 401, "--next", "z" * 201,
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    meta = fetch_one(db_path, "SELECT * FROM conversation_meta WHERE conversation_id = ?", (TASK_ID,))
    assert len(meta["title"]) == 60
    assert len(meta["recap"]) == 400
    assert len(meta["next_action"]) == 200


# ---------------------------------------------------------------------------
# None-leading --next normalization (waiting-band cleanup, 2026-09-23): a
# stored none-leading next_action ("None.", "None — verified", "n/a", "no
# action needed - …") paints an already-done conversation Needs You forever —
# nothing else ever clears it. The write side stores NULL for the whole none
# family EXCEPT the "Nothing urgent — <real action>" carve-out, which keeps a
# real dated ask verbatim. Agent-work asks ("Say push when…") still store
# verbatim — the read side suppresses their chip; the record stays honest.
# ---------------------------------------------------------------------------


def test_next_action_filler_normalizes_to_null(tmp_path, monkeypatch):
    for index, value in enumerate(
            ["None.", "None", "Undefined.", "undefined — verified in the app.",
             "NULL", "Nothing outstanding.",
             "N/A", "no action needed - retried automatically"]):
        home = tmp_path / f"case-{index}"
        db_path = make_case(home, monkeypatch, task_state="running")
        proc = run_script("task_complete.py", "--task", TASK_ID, "--summary", "done",
                          "--next", value, pa_home=home)
        assert proc.returncode == 0, (value, proc.stderr)
        meta = fetch_one(db_path, "SELECT next_action FROM conversation_meta"
                                  " WHERE conversation_id = ?", (TASK_ID,))
        assert meta["next_action"] is None, value


def test_next_action_filler_keeps_urgent_and_real(tmp_path, monkeypatch):
    for index, value in enumerate(
            ["Nothing urgent — cancel the mandate before it renews.",
             "Await sign-off"]):
        home = tmp_path / f"case-{index}"
        db_path = make_case(home, monkeypatch, task_state="running")
        proc = run_script("task_complete.py", "--task", TASK_ID, "--summary", "done",
                          "--next", value, pa_home=home)
        assert proc.returncode == 0, (value, proc.stderr)
        meta = fetch_one(db_path, "SELECT next_action FROM conversation_meta"
                                  " WHERE conversation_id = ?", (TASK_ID,))
        assert meta["next_action"] == value


def test_next_action_filler_via_input_create(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_input.py", "create", "--task", TASK_ID, "--kind", "text",
                      "--prompt", "What's the deadline?", "--next", "None.",
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    meta = fetch_one(db_path, "SELECT next_action FROM conversation_meta"
                              " WHERE conversation_id = ?", (TASK_ID,))
    assert meta["next_action"] is None

    # Simulate the answer landing so a second create is legal from running;
    # a real ask still stores verbatim.
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute("UPDATE tasks SET state = 'running' WHERE task_id = ?", (TASK_ID,))
    conn.close()
    proc = run_script("task_input.py", "create", "--task", TASK_ID, "--kind", "confirm",
                      "--prompt", "Sure?", "--next", "Reply with the deadline",
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    meta = fetch_one(db_path, "SELECT next_action FROM conversation_meta"
                              " WHERE conversation_id = ?", (TASK_ID,))
    assert meta["next_action"] == "Reply with the deadline"


def test_complete_title_recap_reject_blank(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_complete.py", "--task", TASK_ID, "--summary", "done",
                      "--title", "   ", pa_home=tmp_path)
    assert proc.returncode == 2
    assert "--title must not be empty" in proc.stderr
    proc = run_script("task_complete.py", "--task", TASK_ID, "--summary", "done",
                      "--recap", "   ", pa_home=tmp_path)
    assert proc.returncode == 2
    assert "--recap must not be empty" in proc.stderr


def test_complete_with_short_stores_it_uncapped(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_task(db_path, task_id=TASK_ID, state="running",
              created_at="2026-09-01T00:00:00.000Z")
    # Paragraphed so the flat-prose presentation guard passes it: the pin here
    # is the UNCAPPED short, never a license for a flat prose-wall summary.
    long_summary = "Full answer.\n\n" + "Detail line. " * 30
    short = "s" * 500  # deliberately far past any historical cap
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", long_summary, "--short", short,
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    row = sqlite3.connect(db_path).execute(
        "SELECT state, result_summary, result_short FROM tasks WHERE task_id = ?",
        (TASK_ID,)).fetchone()
    assert row == ("done", long_summary, short)  # byte-exact, NOT clamped


def test_complete_without_short_leaves_null(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_task(db_path, task_id=TASK_ID, state="running",
              created_at="2026-09-01T00:00:00.000Z")
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "Plain outcome.", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    row = sqlite3.connect(db_path).execute(
        "SELECT result_short FROM tasks WHERE task_id = ?", (TASK_ID,)).fetchone()
    assert row == (None,)


def test_complete_rejects_blank_short(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_task(db_path, task_id=TASK_ID, state="running",
              created_at="2026-09-01T00:00:00.000Z")
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "Plain outcome.", "--short", "   ",
                      pa_home=tmp_path)
    # argparse validation (neighboring idiom — parser.error exits 2 with the
    # message on stderr, unlike the JSON-on-stdout ledger refusals)
    assert proc.returncode == 2
    assert "--short must not be empty" in proc.stderr
    # refused completions write nothing
    state = sqlite3.connect(db_path).execute(
        "SELECT state FROM tasks WHERE task_id = ?", (TASK_ID,)).fetchone()
    assert state == ("running",)


def test_complete_refuses_receipt_summaries(tmp_path, monkeypatch):
    """Summary-shape guard (2026-09-14): routing receipts are process, not the
    operator-facing outcome. Receipt verb + command-output markers (the
    observed junk shapes) and the markers alone all refuse with the standard
    named; a refusal writes nothing. argparse idiom: parser.error exits 2 with
    the message on stderr (same family as the blank-summary refusal)."""
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    receipts = [
        'Routed and verified. **Command output** (exit 0): ```json\n{"ok": true}\n```',
        'Done. Task routed to the reports topic. Command output: 0',
        'Transcribed and routed. ```json {"ok": true} ```',
        'The route command completed. {"ok": true, "topic": "reports"}',
        'Routed and verified. exit 0.',
    ]
    for text in receipts:
        proc = run_script("task_complete.py", "--task", TASK_ID, "--summary", text,
                          pa_home=tmp_path)
        assert proc.returncode == 2, (text, proc.stdout, proc.stderr)
        assert "outcome for the operator" in proc.stderr, text
        # refused completions write nothing
        assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                         (TASK_ID,))["state"] == "running", text


def test_complete_refuses_template_placeholder(tmp_path, monkeypatch):
    """Placeholder guard (2026-11-28, incident vi-baf9f1da78df): a bare
    template slot copied verbatim from a dispatch prompt's example command is
    process, not the operator-facing answer. Only a text that is ENTIRELY one
    <...> slot fires. argparse idiom: parser.error exits 2 with the message on
    stderr; a refusal writes nothing."""
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    for text in ("<the complete answer>", "  <the real answer>  ", "<verdict>"):
        proc = run_script("task_complete.py", "--task", TASK_ID, "--summary", text,
                          pa_home=tmp_path)
        assert proc.returncode == 2, (text, proc.stdout, proc.stderr)
        assert "template placeholder" in proc.stderr, text
        # refused completions write nothing
        assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                         (TASK_ID,))["state"] == "running", text
    # the guard covers --short too, with a real summary alongside
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "The report is ready and sent.",
                      "--short", "<the verdict, not the reasoning>",
                      pa_home=tmp_path)
    assert proc.returncode == 2, (proc.stdout, proc.stderr)
    assert "--short is a template placeholder" in proc.stderr


def test_complete_accepts_angle_brackets_inside_real_text(tmp_path, monkeypatch):
    """False-refusal control: angle brackets INSIDE a real sentence are
    ordinary text (key names, comparisons) and must close normally."""
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "Use the <Enter> key to send; the queue is empty.",
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert out_json(proc)["state"] == "done"


def test_complete_refuses_link_claim_without_link(tmp_path, monkeypatch):
    """Link-claim guard (2026-11-28, incident vi-f59f32b8dfe5): a summary that
    CLAIMS a link was made (a provision verb before a link noun) but carries
    no URL is process narration, not the operator-facing outcome — two turns
    closed claiming a WhatsApp link was generated with no link at all.
    argparse idiom: parser.error exits 2 with the message on stderr (same
    family as the receipt-summary refusal); a refusal writes nothing."""
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    claims = [
        "I generated the WhatsApp link for you and it is ready.",
        "Shared the wa.me link with the plumber.",
        "Provided the booking URL in the chat.",
    ]
    for text in claims:
        proc = run_script("task_complete.py", "--task", TASK_ID, "--summary", text,
                          pa_home=tmp_path)
        assert proc.returncode == 2, (text, proc.stdout, proc.stderr)
        assert "claims a link was provided but carries no link" in proc.stderr, text
        # refused completions write nothing
        assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                         (TASK_ID,))["state"] == "running", text


def test_complete_accepts_link_claim_with_real_link(tmp_path, monkeypatch):
    """False-refusal controls: (a) a summary that claims a link AND carries
    the real URL closes normally; (b) a link noun with no provision verb
    before it is ordinary text and closes normally; (c) "made" before a link
    noun with no URL is an honest outcome (a booking whose confirmation will
    arrive by email), not a link claim, and closes normally. Fresh case per
    closing call (separate tmp subdirs) so each task starts running."""
    # (a) claim + real link
    make_case(tmp_path / "a", monkeypatch, task_state="running")
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary",
                      "I created the WhatsApp link: https://wa.me/910000000000",
                      pa_home=tmp_path / "a")
    assert proc.returncode == 0, proc.stderr
    assert out_json(proc)["state"] == "done"
    # (b) link noun, no provision verb — ordinary text
    db_b = make_case(tmp_path / "b", monkeypatch, task_state="running")
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary",
                      "The link in your old email has expired; book again from "
                      "the clinic site.",
                      pa_home=tmp_path / "b")
    assert proc.returncode == 0, proc.stderr
    assert out_json(proc)["state"] == "done"
    assert fetch_one(db_b, "SELECT state FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["state"] == "done"
    # (c) "made" + link noun, no URL — an honest outcome, not a link claim
    db_c = make_case(tmp_path / "c", monkeypatch, task_state="running")
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary",
                      "I made a booking; a confirmation link will arrive by "
                      "email.",
                      pa_home=tmp_path / "c")
    assert proc.returncode == 0, proc.stderr
    assert out_json(proc)["state"] == "done"
    assert fetch_one(db_c, "SELECT state FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["state"] == "done"


GLANCE_LINK_NARRATION = (
    "The records show three things:\n"
    "- The card sent around 12:18 IST expired at 12:48 IST before its link was opened.\n"
    "- Newer messages cancelled the retries."
)


def test_glance_close_stores_the_link_narration_the_same_text_refused_without(
        tmp_path, monkeypatch):
    """Reader-answer close shape (2026-12-01, incident vi-a22d5deef5eb): the
    follow-up engine's reader answers "why is sending a new link not working"
    with the OUTCOME — "the card sent around 12:18 IST … before its link was
    opened" — which the link-claim branch reads as a claim to have produced a
    link. A --glance close has no worker present to reformat a refusal, so that
    branch (and the flat-prose / paragraph-wall tiers) stand down there; the
    engine's blind fallback then stored a 199-char cut copy of the refusal.
    The SAME text without --glance is still refused, so the guard is intact
    for workers."""
    text = GLANCE_LINK_NARRATION
    short = "The card expired before its link was opened."
    # (a) --glance: closes, and stores the text EXACTLY (never a cut copy).
    db_glance = make_case(tmp_path / "glance", monkeypatch, task_state="running")
    proc = run_script("task_complete.py", "--task", TASK_ID, "--glance",
                      "--summary", text, "--short", short,
                      pa_home=tmp_path / "glance")
    assert proc.returncode == 0, proc.stderr
    assert out_json(proc)["state"] == "done"
    stored = fetch_one(db_glance,
                       "SELECT state, result_summary, result_short"
                       " FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert stored["state"] == "done"
    assert stored["result_summary"] == text, stored["result_summary"]
    assert stored["result_short"] == short
    # (b) the same text WITHOUT --glance is still refused by the link-claim
    # guard, and the refusal writes nothing.
    db_worker = make_case(tmp_path / "worker", monkeypatch, task_state="running")
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", text, "--short", short,
                      pa_home=tmp_path / "worker")
    assert proc.returncode == 2, (proc.stdout, proc.stderr)
    assert "claims a link was provided but carries no link" in proc.stderr
    assert fetch_one(db_worker, "SELECT state FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["state"] == "running"


def test_glance_still_refuses_command_output_and_flat_prose_stays_worker_only(
        tmp_path, monkeypatch):
    """The exact scope of the --glance stand-down: the receipt guard's
    command-output-marker branch and the placeholder guard still fire, so a
    glance close can never store process output; a long flat prose answer only
    passes BECAUSE it is a glance close (control below)."""
    db_path = make_case(tmp_path / "receipt", monkeypatch, task_state="running")
    proc = run_script("task_complete.py", "--task", TASK_ID, "--glance",
                      "--summary", 'Done. Command output: {"ok": true}',
                      pa_home=tmp_path / "receipt")
    assert proc.returncode == 2, (proc.stdout, proc.stderr)
    assert "outcome for the operator" in proc.stderr
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["state"] == "running"
    # Flat prose: refused for a worker, accepted as a glance close.
    flat = "The records show that " + ("the card expired before its link was opened and newer messages cancelled every retry. " * 6)
    make_case(tmp_path / "flat-glance", monkeypatch, task_state="running")
    proc = run_script("task_complete.py", "--task", TASK_ID, "--glance",
                      "--summary", flat, pa_home=tmp_path / "flat-glance")
    assert proc.returncode == 0, proc.stderr
    make_case(tmp_path / "flat-worker", monkeypatch, task_state="running")
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", flat, pa_home=tmp_path / "flat-worker")
    assert proc.returncode == 2, (proc.stdout, proc.stderr)
    assert "one unbroken block of prose" in proc.stderr


def test_complete_accepts_fenced_real_outcome(tmp_path, monkeypatch):
    """False-refusal control: a fenced block wrapping real answer content is
    legitimate answer-card formatting (the route injection teaches it; the
    card renders it) and must close normally."""
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    good = ("You asked for this week's due reports.\n\n```text\n3 reports\n```\n\n"
            "Three are due Friday: the ops digest, the alert census and the "
            "backlog review.")
    proc = run_script("task_complete.py", "--task", TASK_ID, "--summary", good,
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert out_json(proc)["state"] == "done"
    row = fetch_one(db_path, "SELECT result_summary FROM tasks WHERE task_id = ?",
                    (TASK_ID,))
    assert "```" in row["result_summary"]


def test_complete_refuses_transcript_repaste(tmp_path, monkeypatch):
    """Structural clause: a transcript re-paste (2+ verbatim request sentences)
    is process, not the answer. Ledger-refusal idiom: fail() exits 1 with the
    JSON error on stdout."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    request = ("Please look into why the nightly digest arrived late yesterday and "
               "tell me whether the mail queue backed up again. Also check the "
               "retry counters. If the queue backed up, restart the relay for me.")
    seed_task(db_path, task_id=TASK_ID, state="running", request_text=request,
              created_at="2026-09-01T00:00:00.000Z")
    repaste = "Done. Here is your request back verbatim: " + request
    proc = run_script("task_complete.py", "--task", TASK_ID, "--summary", repaste,
                      pa_home=tmp_path)
    expect_fail(proc, "re-pastes the request transcript")
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["state"] == "running"


def test_complete_accepts_single_sentence_quote(tmp_path, monkeypatch):
    """False-refusal control: quoting ONE sentence of the request (a normal
    'you asked X' answer) never fires — only 2+ verbatim sentences refuse."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    request = ("Please look into why the nightly digest arrived late yesterday and "
               "tell me whether the mail queue backed up again. Also check the "
               "retry counters. If the queue backed up, restart the relay for me.")
    seed_task(db_path, task_id=TASK_ID, state="running", request_text=request,
              created_at="2026-09-01T00:00:00.000Z")
    answer = ("You asked whether the mail queue backed up again. It did not — the "
              "lateness was the relay restart, and the retry counters stayed at zero.")
    proc = run_script("task_complete.py", "--task", TASK_ID, "--summary", answer,
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr


def test_complete_refuses_an_asking_task_and_keeps_its_question(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_input.py", "create", "--task", TASK_ID, "--kind", "choice",
                      "--prompt", "Which?", "--param", 'options=["a","b"]', pa_home=tmp_path)
    request_id = out_json(proc)["request_id"]
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "resolved without waiting for an answer",
                      pa_home=tmp_path)
    expect_fail(proc, f"task {TASK_ID} is awaiting_input; it is waiting on the operator's answer")
    assert fetch_one(db_path, "SELECT status FROM input_requests WHERE request_id = ?",
                     (request_id,))["status"] == "pending"
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["state"] == "awaiting_input"
    assert fetch_all(db_path, "SELECT * FROM events WHERE kind = 'task.completed'") == []


def test_complete_sweeps_only_its_own_stray_pending_ask(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    own_ask = "ir-" + "aa" * 6
    seed_pending_ask(db_path, own_ask, TASK_ID)
    proc = run_script("task_complete.py", "--task", TASK_ID, "--summary", "Filed it.",
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert out_json(proc)["cancelled_pending_inputs"] == 1
    assert fetch_one(db_path, "SELECT status FROM input_requests WHERE request_id = ?",
                     (own_ask,))["status"] == "cancelled"


def test_complete_never_cancels_another_tasks_question(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_topics(tmp_path)
    asking_id = "vi-" + "cd" * 6
    seed_task(db_path, task_id=asking_id, state="awaiting_input",
              created_at="2026-09-17T08:00:00.000Z")
    seed_task(db_path, task_id=TASK_ID, state="running", conversation_id=asking_id,
              created_at="2026-09-17T09:00:00.000Z")
    other_ask = "ir-" + "bb" * 6
    seed_pending_ask(db_path, other_ask, asking_id)
    proc = run_script("task_complete.py", "--task", TASK_ID, "--summary", "Answered the newer request.",
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert out_json(proc)["cancelled_pending_inputs"] == 0
    assert fetch_one(db_path, "SELECT status FROM input_requests WHERE request_id = ?",
                     (other_ask,))["status"] == "pending"
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                     (asking_id,))["state"] == "awaiting_input"


def test_complete_by_an_older_task_keeps_the_newer_tasks_next_action(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_topics(tmp_path)
    older, newer = TASK_ID, "vi-" + "cd" * 6
    seed_task(db_path, task_id=older, state="running", created_at="2026-09-17T08:00:00.000Z")
    seed_task(db_path, task_id=newer, state="awaiting_input", conversation_id=older,
              created_at="2026-09-17T09:00:00.000Z")
    seed_conversation_meta(db_path, older, next_action="Reply with the deadline")
    proc = run_script("task_complete.py", "--task", older, "--summary", "Filed the older request.",
                      "--next", "Something else", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    meta = fetch_one(db_path, "SELECT next_action FROM conversation_meta WHERE conversation_id = ?", (older,))
    assert meta["next_action"] == "Reply with the deadline"
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute("UPDATE tasks SET state = 'running' WHERE task_id = ?", (newer,))
    conn.close()
    proc = run_script("task_complete.py", "--task", newer, "--summary", "Answered the newer request.",
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    meta = fetch_one(db_path, "SELECT next_action FROM conversation_meta WHERE conversation_id = ?", (older,))
    assert meta["next_action"] is None, "the newest task's completion clears it"


def test_complete_sweep_leaves_answered_row_alone(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_input.py", "create", "--task", TASK_ID, "--kind", "text",
                      "--prompt", "Describe it", pa_home=tmp_path)
    request_id = out_json(proc)["request_id"]
    conn = sqlite3.connect(db_path)
    with conn:  # simulate the API's answer submission
        conn.execute(
            "UPDATE input_requests SET status = 'answered', answer_pointer = ?, answered_at = ?"
            " WHERE request_id = ?", ("p/ath", iso_now(), request_id))
        conn.execute("UPDATE tasks SET state = 'running', updated_at = ? WHERE task_id = ?",
                     (iso_now(), TASK_ID))
    conn.close()
    proc = run_script("task_complete.py", "--task", TASK_ID, "--summary", "done",
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["cancelled_pending_inputs"] == 0
    assert fetch_one(db_path, "SELECT status FROM input_requests WHERE request_id = ?",
                     (request_id,))["status"] == "answered"


# --- duplicate-close guard (2026-09-12, the vi-499aac51e800 incident) --------
# Verbatim incident texts replayed from the ledger: the operator's 09:21Z
# request (dropped), the logo-consistency request sent 22 seconds later (the
# WRONG cover a worker could point at), and the close-out summary that ended
# the task with no covering work. A summary claiming coverage elsewhere must
# name --covered-by a task the LEDGER shows carries the same request. Every
# refusal below is a shape of the real incident; the succeed case and the
# regex/overlap pins are the discriminating controls that prove the gate can
# both fail (it must) and open (for genuine duplicates).

INCIDENT_REQUEST = (" I think the mic button in the main page should be exactly in the "
                    "middle and tap to record  should be a small subtext at the bottom "
                    "or just record in the center or just not have  that just put the "
                    "icon of the mic there I think that should be enough no text is "
                    "required.")
INCIDENT_WRONG_COVER_REQUEST = ("and actually make the mic button logo consistent "
                                "across all the places, yeah even inside the thread as "
                                "well, keep the button the same")
INCIDENT_SUMMARY = ("Feedback: the mic button on the voice-inbox main page should be "
                    "centered, with no tap-to-record subtext — just the mic icon by "
                    "itself is enough. This was already transcribed and routed to the "
                    "voice-inbox topic as UI feedback; this dispatch closes out a "
                    "duplicate/stale ledger entry for the same task.")
COVER_ID = "vi-" + "5a" * 6


def make_incident_case(tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
                       cover_state: str | None = None,
                       cover_request: str | None = None) -> Path:
    """Fresh case: TASK_ID running with the incident request, optionally a
    covering task in `cover_state` carrying `cover_request`."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_task(db_path, state="running", request_text=INCIDENT_REQUEST)
    seed_topics(tmp_path)
    if cover_state is not None:
        seed_task(db_path, task_id=COVER_ID, state=cover_state,
                  request_text=cover_request if cover_request is not None
                  else INCIDENT_REQUEST)
    return db_path


def test_complete_incident_replay_duplicate_close_refused(tmp_path, monkeypatch):
    """The known-bad case, verbatim: the exact summary that closed the
    operator's request on 2026-09-12 with no covering task. The gate must
    refuse it and leave the task untouched — had this gate existed, the
    request could not have silently vanished."""
    db_path = make_incident_case(tmp_path, monkeypatch)
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", INCIDENT_SUMMARY, pa_home=tmp_path)
    expect_fail(proc, "duplicate-close guard")
    task = fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["state"] == "running"
    assert task["result_summary"] is None
    assert fetch_all(db_path, "SELECT * FROM events WHERE task_id = ?", (TASK_ID,)) == []


def test_complete_covered_by_unknown_task_refused(tmp_path, monkeypatch):
    db_path = make_incident_case(tmp_path, monkeypatch)
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "Duplicate of an earlier task; already handled there.",
                      "--covered-by", "vi-" + "ee" * 6, pa_home=tmp_path)
    expect_fail(proc, "covering task not found")
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["state"] == "running"


def test_complete_covered_by_self_refused(tmp_path, monkeypatch):
    """The degenerate cover: naming the task ITSELF. It exists, shares the
    tenant, is 'running' (passes the progression floor) and overlaps 100% —
    every other check would pass, so the self-reference needs its own gate."""
    db_path = make_incident_case(tmp_path, monkeypatch)
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "Duplicate of an earlier task; already handled there.",
                      "--covered-by", TASK_ID, pa_home=tmp_path)
    expect_fail(proc, "cannot cover itself")
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["state"] == "running"


def test_complete_covered_by_wrong_request_refused(tmp_path, monkeypatch):
    """The historically-adjacent variant: naming the logo-consistency task
    (done, real, 22 seconds later) as the cover — the exact wrong cover the
    incident's worker treated as covering. Different request => refused."""
    db_path = make_incident_case(tmp_path, monkeypatch, cover_state="done",
                                 cover_request=INCIDENT_WRONG_COVER_REQUEST)
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "closes out a duplicate of the earlier mic task",
                      "--covered-by", COVER_ID, pa_home=tmp_path)
    expect_fail(proc, "requests different work")
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["state"] == "running"


def test_complete_covered_by_unprogressed_task_refused(tmp_path, monkeypatch):
    """A same-request cover that is still `received` has not actually done
    anything — closing against it reproduces the incident with one indirection
    (both tasks then sit unworked). Refused until it progresses."""
    db_path = make_incident_case(tmp_path, monkeypatch, cover_state="received")
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "Duplicate of the earlier task; already routed there.",
                      "--covered-by", COVER_ID, pa_home=tmp_path)
    expect_fail(proc, "still 'received'")
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["state"] == "running"


def test_complete_covered_by_same_request_succeeds(tmp_path, monkeypatch):
    """The discriminating control: a genuine duplicate (a PARAPHRASE, not a
    byte-copy, so the overlap floor's pass side is exercised) named with
    --covered-by completes normally. A gate that only ever refused would
    prove nothing — this is it opening."""
    db_path = make_incident_case(tmp_path, monkeypatch, cover_state="done",
                                 cover_request="remove the tap to record caption under "
                                               "the big mic button")
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "Duplicate of the earlier task; the same request "
                                   "is already handled there.",
                      "--covered-by", COVER_ID, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["state"] == "done"
    task = fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["state"] == "done"
    assert task["result_summary"].startswith("Duplicate of the earlier task")


def test_guard_regex_fires_only_on_closeout_phrasing():
    """Tuned against all 259 real completion summaries in the ledger: the
    close-out anchors fire; ordinary prose that merely mentions duplicates,
    'the same task system', or things 'already sent' must not (bare-word
    matching would have falsely refused 17% of real completions)."""
    fires = [
        INCIDENT_SUMMARY,
        "This exact build is already under way. The same request went through "
        "the normal path in the feature-recommendations topic.",
        "This route was a stale duplicate: the original voice request sat "
        "unrouted for about 33 hours.",
    ]
    silent = [
        "I traced the duplicate Swiggy OTP prompts to two voice notes sent 14 "
        "seconds apart.",
        "Completion of both is tracked through the same task and backlog system.",
        "The cancellation email was already sent, so no further action is needed.",
        "Filed the Q3 summary; two anomalies flagged",
        "That closes out the full subscriptions audit: the ZEE5 refund was sent.",
    ]
    for text in fires:
        assert task_complete.DUPLICATE_CLAIM_RE.search(text), text
    for text in silent:
        assert not task_complete.DUPLICATE_CLAIM_RE.search(text), text


def test_covered_by_overlap_calibration_pins_the_incident_gap():
    """The floor (0.15) must stay inside the measured gap: the incident's
    wrong cover scores ~0.07, a paraphrased true duplicate ~0.24. If a future
    edit to the stopwords or tokenizer moves either side across the floor,
    this pin forces a conscious re-calibration instead of silent drift."""
    wrong = task_complete.request_overlap(INCIDENT_REQUEST, INCIDENT_WRONG_COVER_REQUEST)
    right = task_complete.request_overlap(
        INCIDENT_REQUEST, "remove the tap to record caption under the big mic button")
    assert wrong < task_complete.COVERED_BY_MIN_OVERLAP < right, (wrong, right)


# task_complete.py --attach (AI-244): result artifacts stage into
# files/<task_id>/ under the SAME copy semantics as task_blocker_ask.py's
# screenshot — sanitized basename, `result-` prefix (never audio.*/tmp-*),
# -N de-conflict, tmp-* staging then rename. The dir listing IS the
# registration; the task.completed event carries the stored names.


def complete_attach_artifact(tmp_path: Path, name: str = "report.pdf") -> Path:
    artifact = tmp_path / name
    artifact.write_bytes(b"%PDF-result-artifact")
    return artifact


def test_complete_attach_copies_result_file(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    artifact = complete_attach_artifact(tmp_path)
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "Built the Q3 report PDF",
                      "--attach", str(artifact), pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["state"] == "done"
    assert payload["attachments"] == ["result-report.pdf"]
    stored_path = Path(payload["attachment_paths"][0])
    task_dir = tmp_path / "voice-inbox" / "files" / TASK_ID
    assert stored_path.parent == task_dir
    assert stored_path.read_bytes() == artifact.read_bytes()
    # No tmp-* residue; the copy is the registration — nothing else to call.
    assert [e.name for e in task_dir.iterdir()] == ["result-report.pdf"]
    event = fetch_one(db_path, "SELECT * FROM events WHERE task_id = ?", (TASK_ID,))
    assert event["kind"] == "task.completed"
    assert json.loads(event["payload_json"]) == {
        "result_chars": len("Built the Q3 report PDF"),
        "attachments": ["result-report.pdf"]}


def test_complete_attach_repeatable_and_deconflicts(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    task_dir = tmp_path / "voice-inbox" / "files" / TASK_ID
    task_dir.mkdir(parents=True)
    (task_dir / "result-report.pdf").write_bytes(b"earlier")  # forces -2
    first = complete_attach_artifact(tmp_path, "report.pdf")
    second = complete_attach_artifact(tmp_path, "chart.png")
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "Report and chart generated",
                      "--attach", str(first), "--attach", str(second),
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["attachments"] == ["result-report-2.pdf", "result-chart.png"]
    assert (task_dir / "result-report.pdf").read_bytes() == b"earlier"
    assert (task_dir / "result-report-2.pdf").read_bytes() == first.read_bytes()
    assert (task_dir / "result-chart.png").read_bytes() == second.read_bytes()


def test_complete_attach_sanitizes_reserved_and_weird_names(tmp_path, monkeypatch):
    """The result- prefix is the registration guarantee: a source named
    `audio.mp3` or `tmp-x.txt` can never land under an invisible/excluded
    name, and non-[A-Za-z0-9._-] chars collapse to _ (sanitizeUploadName)."""
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    audio = tmp_path / "audio.mp3"
    audio.write_bytes(b"mp3-bytes")
    tmp = tmp_path / "tmp-x.txt"
    tmp.write_bytes(b"tmp-bytes")
    weird = tmp_path / "my chart (final).png"
    weird.write_bytes(b"png-bytes")
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "Three artifacts produced",
                      "--attach", str(audio), "--attach", str(tmp),
                      "--attach", str(weird), pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["attachments"] == [
        "result-audio.mp3", "result-tmp-x.txt", "result-my_chart__final_.png"]
    task_dir = tmp_path / "voice-inbox" / "files" / TASK_ID
    # The listing's exclusions are ^audio\. and ^tmp- — every stored name
    # survives them, so all three would render on the card.
    assert all(not re.match(r"^(audio\.|tmp-)", n, re.IGNORECASE)
               for n in payload["attachments"])
    assert (task_dir / "result-my_chart__final_.png").read_bytes() == b"png-bytes"
    event = fetch_one(db_path, "SELECT payload_json FROM events WHERE task_id = ?",
                      (TASK_ID,))
    assert json.loads(event["payload_json"])["attachments"] == payload["attachments"]


def test_complete_attach_dash_prefixed_path_value(tmp_path, monkeypatch):
    """A --attach value starting with a single dash is joined into
    --flag=value form by normalize_argv (the shared VALUE_FLAGS pin)."""
    make_case(tmp_path, monkeypatch, task_state="running")
    # A bare `-draft.png` value would be eaten by argparse as an option string
    # (exit 2) without the normalize_argv join; with it, the flag parses and the
    # isfile check fails cleanly (no such file in the subprocess's CWD).
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "Attached a dash-named file",
                      "--attach", "-draft.png", pa_home=tmp_path)
    assert proc.returncode == 1
    assert "attachment not found: -draft.png" in out_json(proc)["error"]


def test_complete_attach_missing_file_fails_clean(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    ok_file = complete_attach_artifact(tmp_path, "chart.png")
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "done", "--attach", str(ok_file),
                      "--attach", str(tmp_path / "nope.png"), pa_home=tmp_path)
    expect_fail(proc, "attachment not found")
    # All paths checked before the first copy: nothing staged, task untouched.
    assert not (tmp_path / "voice-inbox" / "files").exists()
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["state"] == "running"
    assert fetch_all(db_path, "SELECT * FROM events") == []


def test_complete_attach_refusal_keeps_evidence(tmp_path, monkeypatch):
    """A ledger-stage refusal (here: received -> done is illegal) keeps the
    copied artifacts — they are the produced results, and a corrected re-run
    de-conflicts the names (task_blocker_ask.py's create-refusal semantics)."""
    db_path = make_case(tmp_path, monkeypatch, task_state="received")
    artifact = complete_attach_artifact(tmp_path)
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "done", "--attach", str(artifact),
                      pa_home=tmp_path)
    expect_fail(proc, "illegal task state transition: received -> done")
    task_dir = tmp_path / "voice-inbox" / "files" / TASK_ID
    assert [e.name for e in task_dir.iterdir()] == ["result-report.pdf"]
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["state"] == "received"
    assert fetch_all(db_path, "SELECT * FROM events") == []


# ---------------------------------------------------------------------------
# AI-234: --suggest quick-reply chips (task_complete.py)
# ---------------------------------------------------------------------------

def test_complete_with_suggest_stores_items(tmp_path, monkeypatch):
    """--suggest writes a JSON array to tasks.suggested_items."""
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "The answer is ready.",
                      "--suggest", "Tell me more",
                      "--suggest", "Show the details",
                      pa_home=tmp_path)
    out = out_json(proc)
    assert out["state"] == "done"
    assert out["suggested_items"] == ["Tell me more", "Show the details"]
    row = fetch_one(db_path, "SELECT suggested_items FROM tasks WHERE task_id = ?",
                    (TASK_ID,))
    assert row["suggested_items"] is not None
    assert json.loads(row["suggested_items"]) == ["Tell me more", "Show the details"]


def test_complete_with_suggest_in_event_payload(tmp_path, monkeypatch):
    """The task.completed event payload carries suggested_items (audit parity
    with attachments)."""
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    run_script("task_complete.py", "--task", TASK_ID,
               "--summary", "The answer is ready.",
               "--suggest", "Tell me more",
               pa_home=tmp_path)
    events = fetch_all(db_path,
                       "SELECT payload_json FROM events WHERE kind = 'task.completed'")
    assert len(events) == 1
    payload = json.loads(events[0]["payload_json"])
    assert payload["suggested_items"] == ["Tell me more"]


def test_complete_suggest_drops_non_plain_keeps_survivors(tmp_path, monkeypatch):
    """The plain-language guard drops code/symbols but keeps plain entries;
    the answer still writes."""
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "The answer is ready.",
                      "--suggest", "Tell me more",
                      "--suggest", "`code snippet`",
                      "--suggest", "Show the details",
                      "--suggest", "http://evil.com",
                      pa_home=tmp_path)
    out = out_json(proc)
    assert out["state"] == "done"
    assert out["suggested_items"] == ["Tell me more", "Show the details"]
    row = fetch_one(db_path, "SELECT suggested_items FROM tasks WHERE task_id = ?",
                    (TASK_ID,))
    assert json.loads(row["suggested_items"]) == ["Tell me more", "Show the details"]


def test_complete_suggest_all_dropped_exits_nonzero_but_writes_summary(tmp_path, monkeypatch):
    """When every --suggest entry is non-plain, the script exits non-zero so
    the worker sees it — but the completion still lands (state=done, summary
    written, event emitted). Chips never block the answer."""
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "The answer is ready.",
                      "--suggest", "`code`",
                      "--suggest", "{json}",
                      pa_home=tmp_path)
    assert proc.returncode != 0
    # The completion still landed.
    row = fetch_one(db_path, "SELECT state, result_summary, suggested_items FROM tasks WHERE task_id = ?",
                    (TASK_ID,))
    assert row["state"] == "done"
    assert row["result_summary"] == "The answer is ready."
    assert row["suggested_items"] is None
    events = fetch_all(db_path,
                       "SELECT payload_json FROM events WHERE kind = 'task.completed'")
    assert len(events) == 1
    payload = json.loads(events[0]["payload_json"])
    assert "suggested_items" not in payload


def test_complete_without_suggest_leaves_null(tmp_path, monkeypatch):
    """No --suggest means the column stays NULL and the payload omits the key."""
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "The answer is ready.",
                      pa_home=tmp_path)
    out = out_json(proc)
    assert out["state"] == "done"
    assert "suggested_items" not in out
    row = fetch_one(db_path, "SELECT suggested_items FROM tasks WHERE task_id = ?",
                    (TASK_ID,))
    assert row["suggested_items"] is None


def test_complete_suggest_caps_at_four(tmp_path, monkeypatch):
    """More than 4 plain suggestions are capped at 4."""
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "The answer is ready.",
                      "--suggest", "one", "--suggest", "two",
                      "--suggest", "three", "--suggest", "four",
                      "--suggest", "five",
                      pa_home=tmp_path)
    out = out_json(proc)
    assert out["suggested_items"] == ["one", "two", "three", "four"]
    row = fetch_one(db_path, "SELECT suggested_items FROM tasks WHERE task_id = ?",
                    (TASK_ID,))
    assert json.loads(row["suggested_items"]) == ["one", "two", "three", "four"]


# ---------------------------------------------------------------------------
# P1: --structured validation (task_complete.py)
# ---------------------------------------------------------------------------

def test_complete_with_structured_stores_json(tmp_path, monkeypatch):
    """A valid comparison JSON passes validation and stores in result_structured."""
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    struct_path = tmp_path / "comparison.json"
    struct_path.write_text(json.dumps({
        "type": "comparison",
        "title": "Used 7-seater shortlist",
        "recommendation": "Ertiga for mileage",
        "items": [
            {"name": "Maruti Ertiga", "attributes": {"Price": "12 lakh", "Mileage": "18 km/l"},
             "actions": [{"label": "Call seller", "kind": "call", "value": "+91..."}]}
        ]
    }), encoding="utf-8")
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "Here is the comparison",
                      "--structured", str(struct_path), pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    task = fetch_one(db_path, "SELECT result_structured FROM tasks WHERE task_id = ?", (TASK_ID,))
    stored = json.loads(task["result_structured"])
    assert stored["type"] == "comparison"
    assert stored["items"][0]["name"] == "Maruti Ertiga"


def test_complete_structured_malformed_json_rejected(tmp_path, monkeypatch):
    """Malformed JSON in the --structured file exits non-zero."""
    make_case(tmp_path, monkeypatch, task_state="running")
    struct_path = tmp_path / "bad.json"
    struct_path.write_text("{not valid json", encoding="utf-8")
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "done", "--structured", str(struct_path),
                      pa_home=tmp_path)
    expect_fail(proc, "invalid JSON")


def test_complete_structured_unknown_type_rejected(tmp_path, monkeypatch):
    """An unknown type value exits non-zero."""
    make_case(tmp_path, monkeypatch, task_state="running")
    struct_path = tmp_path / "bad.json"
    struct_path.write_text(json.dumps({"type": "unknown", "items": []}), encoding="utf-8")
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "done", "--structured", str(struct_path),
                      pa_home=tmp_path)
    expect_fail(proc, "must be one of")


def test_complete_structured_item_missing_name_rejected(tmp_path, monkeypatch):
    """An item without a name exits non-zero."""
    make_case(tmp_path, monkeypatch, task_state="running")
    struct_path = tmp_path / "bad.json"
    struct_path.write_text(json.dumps({
        "type": "listing", "items": [{"attributes": {}}]
    }), encoding="utf-8")
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "done", "--structured", str(struct_path),
                      pa_home=tmp_path)
    expect_fail(proc, "name must be a non-empty string")


def test_complete_structured_oversized_rejected(tmp_path, monkeypatch):
    """JSON over 64KB exits non-zero."""
    make_case(tmp_path, monkeypatch, task_state="running")
    struct_path = tmp_path / "big.json"
    # >64KB while staying under the 20-item cap (item-count validation runs
    # before the size cap, so a huge item count would fail on "max 20" first —
    # a big attribute value is what actually exercises the byte ceiling).
    struct_path.write_text(json.dumps({
        "type": "listing",
        "items": [{"name": "item", "attributes": {"blob": "x" * 70000}}]
    }), encoding="utf-8")
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "done", "--structured", str(struct_path),
                      pa_home=tmp_path)
    expect_fail(proc, "exceeds")


def test_complete_structured_too_many_items_rejected(tmp_path, monkeypatch):
    """Over 20 items exits non-zero."""
    make_case(tmp_path, monkeypatch, task_state="running")
    struct_path = tmp_path / "many.json"
    items = [{"name": f"item-{i}"} for i in range(21)]
    struct_path.write_text(json.dumps({"type": "listing", "items": items}),
                           encoding="utf-8")
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "done", "--structured", str(struct_path),
                      pa_home=tmp_path)
    expect_fail(proc, "max 20")


def test_complete_without_structured_leaves_null(tmp_path, monkeypatch):
    """Absent --structured leaves result_structured NULL."""
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "done", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    task = fetch_one(db_path, "SELECT result_structured FROM tasks WHERE task_id = ?",
                     (TASK_ID,))
    assert task["result_structured"] is None


def test_complete_structured_form_set_uses_steps(tmp_path, monkeypatch):
    """form-set type requires steps, not items."""
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    struct_path = tmp_path / "form.json"
    struct_path.write_text(json.dumps({
        "type": "form-set",
        "steps": [{"id": "s1", "prompt": "What?", "type": "text"}]
    }), encoding="utf-8")
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "Fill this form",
                      "--structured", str(struct_path), pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    task = fetch_one(db_path, "SELECT result_structured FROM tasks WHERE task_id = ?", (TASK_ID,))
    stored = json.loads(task["result_structured"])
    assert stored["type"] == "form-set"


def test_complete_structured_unknown_action_kind_rejected(tmp_path, monkeypatch):
    """An action with unknown kind exits non-zero."""
    make_case(tmp_path, monkeypatch, task_state="running")
    struct_path = tmp_path / "bad.json"
    struct_path.write_text(json.dumps({
        "type": "comparison", "items": [
            {"name": "X", "actions": [{"label": "Do", "kind": "unknown"}]}
        ]
    }), encoding="utf-8")
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "done", "--structured", str(struct_path),
                      pa_home=tmp_path)
    expect_fail(proc, "kind must be one of")


def test_complete_structured_nonfinite_number_rejected(tmp_path, monkeypatch):
    """A NaN/Infinity value exits non-zero — Python's json.loads reads them,
    but the stored JSON would be unparseable by the PWA's JSON.parse and would
    silently fall back to markdown."""
    make_case(tmp_path, monkeypatch, task_state="running")
    struct_path = tmp_path / "nan.json"
    struct_path.write_text(
        '{"type": "listing", "items": [{"name": "X", '
        '"attributes": {"score": NaN}}]}', encoding="utf-8")
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "done", "--structured", str(struct_path),
                      pa_home=tmp_path)
    expect_fail(proc, "non-finite")


def test_complete_structured_nonobject_rejected(tmp_path, monkeypatch):
    """A JSON array (not object) in --structured exits non-zero."""
    make_case(tmp_path, monkeypatch, task_state="running")
    struct_path = tmp_path / "arr.json"
    struct_path.write_text(json.dumps(["not", "an", "object"]), encoding="utf-8")
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "done", "--structured", str(struct_path),
                      pa_home=tmp_path)
    expect_fail(proc, "JSON object")


def test_complete_structured_missing_file_rejected(tmp_path, monkeypatch):
    """A --structured path that does not exist exits non-zero."""
    make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "done",
                      "--structured", str(tmp_path / "nope.json"),
                      pa_home=tmp_path)
    expect_fail(proc, "cannot read")


def test_complete_structured_help_names_per_kind_action_fields(tmp_path, monkeypatch):
    """`task_complete.py --help` is THE shape reference the injection guidance
    names ("--structured <json> (task_complete.py --help)"), so it must name
    the per-kind target fields the PWA's renderActionButton requires — the
    server validator checks label+kind only, and an action missing its target
    field renders NO control. A documented shape of just {label, kind} lets a
    worker emit a call/link that validates yet paints nothing (P3 recheck)."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    proc = run_script("task_complete.py", "--help", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    flat = re.sub(r"\s+", " ", proc.stdout)
    for fragment in ('"value"', '"url"', '"prompt"'):
        assert fragment in flat, \
            f"--structured help lost the per-kind action field {fragment}"
    assert "call" in flat and "link" in flat and "task" in flat, \
        "--structured help lost an action kind"


# ---------------------------------------------------------------------------
# P4: --structured form-set validation (task_complete.py)
# ---------------------------------------------------------------------------

def _structured_error(payload):
    """Run validate_structured, return 'ok' or the fail() message."""
    import io, contextlib
    buf = io.StringIO()
    try:
        with contextlib.redirect_stdout(buf):
            task_complete.validate_structured(payload, "case.json")
    except SystemExit:
        pass
    out = buf.getvalue().strip()
    if not out:
        return "ok"
    row = json.loads(out.splitlines()[-1])
    return row.get("error", "ok") if row.get("ok") is False else "ok"


def _fs(**kw):
    base = {"type": "form-set",
            "steps": [{"id": "a", "prompt": "A?", "options": ["x", "y"]}]}
    base.update(kw)
    return base


def test_structured_formset_accepts_the_full_shape():
    ok = [
        _fs(),                                                        # minimal
        _fs(steps=[{"id": "s", "title": "Pick", "options": ["A", "B"]}]),
        _fs(steps=[{"id": "ok", "prompt": "Proceed?", "type": "confirm"}]),
        _fs(steps=[{"id": "t", "prompt": "T?", "type": "text", "preselected": "d"}]),
        _fs(steps=[{"id": "l", "prompt": "K", "locked": True, "answer": "v"},
                   {"id": "q", "prompt": "Q?", "options": ["a"]}]),
        _fs(steps=[{"id": "a", "prompt": "A?", "options": ["y", "n"],
                    "branch": {"y": "c"}},
                   {"id": "b", "prompt": "B?", "options": ["x"]},
                   {"id": "c", "prompt": "C?", "options": ["x"]}]),
        _fs(submit="update-conversation", submit_early=True),
        _fs(submit="save-only"),
        _fs(steps=[{"id": f"s{i}", "prompt": f"Q{i}?", "options": ["x"]}
                   for i in range(20)]),
        {"type": "comparison", "items": [{"name": "a"}]},               # unaffected
    ]
    for payload in ok:
        assert _structured_error(payload) == "ok", payload


def test_structured_formset_rejects_step_shape_errors():
    cases = [
        (_fs(steps="nope"), "'steps' must be an array"),
        (_fs(steps=[]), "'steps' has 0 entries"),
        (_fs(steps=[{"id": f"s{i}", "prompt": "p", "options": ["x"]}
                    for i in range(21)]), "max 20"),
        (_fs(steps=[42]), "must be an object"),
        (_fs(steps=[{"prompt": "p", "options": ["x"]}]), "id must match"),
        (_fs(steps=[{"id": "BAD!", "prompt": "p", "options": ["x"]}]), "id must match"),
        (_fs(steps=[{"id": "a", "prompt": "p", "options": ["x"]},
                    {"id": "a", "prompt": "p2", "options": ["y"]}]), "not unique"),
        (_fs(steps=[{"id": "a", "options": ["x"]}]), "non-empty 'prompt' or 'title'"),
        (_fs(steps=[{"id": "a", "prompt": "p", "locked": True}]),
         "answer must be a non-empty"),
        (_fs(steps=[{"id": "a", "prompt": "p", "type": "weird", "options": ["x"]}]),
         "type must be one of"),
        (_fs(steps=[{"id": "a", "prompt": "p"}]), "options must be a non-empty array"),
        (_fs(steps=[{"id": "a", "prompt": "p", "options": [{"note": "n"}]}]),
         "non-empty label"),
        (_fs(steps=[{"id": "a", "prompt": "p", "options": ["x", "x"]}]),
         "labels must be unique"),
        (_fs(steps=[{"id": "a", "prompt": "p", "options": ["x"],
                     "preselected": "ghost"}]), "preselected must equal one option label"),
        (_fs(steps=[{"id": "f", "prompt": "p", "type": "file", "preselected": "x.pdf"}]),
         "preselected needs an answerable"),
    ]
    for payload, fragment in cases:
        assert fragment in str(_structured_error(payload)), payload


def test_structured_formset_rejects_submit_errors():
    assert "'submit' must be one of" in str(_structured_error(_fs(submit="teleport")))
    assert "submit_early' must be a boolean" in str(_structured_error(_fs(submit_early="yes")))
    assert "save-only" in str(_structured_error(
        _fs(submit="save-only",
            steps=[{"id": "a", "prompt": "p", "options": ["x"]},
                   {"id": "f", "prompt": "Attach", "type": "file"}])))


def test_structured_formset_rejects_branch_errors():
    bad = [
        (_fs(steps=[{"id": "a", "prompt": "p", "options": ["x"], "branch": "b"}]),
         "branch must be an object"),
        (_fs(steps=[{"id": "t", "prompt": "p", "type": "text", "branch": {"x": "b"}},
                    {"id": "b", "prompt": "B?", "options": ["x"]}]),
         "option/answer-keyed"),
        (_fs(steps=[{"id": "a", "prompt": "p", "options": ["x"],
                     "branch": {"x": "ghost"}}]), "declared step id"),
        (_fs(steps=[{"id": "a", "prompt": "p", "options": ["x"],
                     "branch": {"x": "a"}}]), "must not point at its own step"),
        (_fs(steps=[{"id": "a", "prompt": "p", "options": ["x"],
                     "branch": {"ghost": "b"}},
                    {"id": "b", "prompt": "B?", "options": ["y"]}]),
         "must match an option label"),
        (_fs(steps=[{"id": "l", "prompt": "p", "locked": True, "answer": "hit",
                     "branch": {"miss": "b"}},
                    {"id": "b", "prompt": "B?", "options": ["x"]}]),
         "locked step's answer"),
    ]
    for payload, fragment in bad:
        assert fragment in str(_structured_error(payload)), payload


def test_structured_formset_branch_good_cases_accept():
    good = [
        _fs(steps=[{"id": "a", "prompt": "A?", "type": "confirm", "branch": {"No": "e"}},
                   {"id": "e", "prompt": "E?", "options": ["x"]}]),
        _fs(steps=[{"id": "l", "prompt": "K", "locked": True, "answer": "hit",
                    "branch": {"hit": "b"}},
                   {"id": "b", "prompt": "B?", "options": ["x"]}]),
        # A confirm without options answers Yes/No on the client — a key on
        # either implicit label is real (P4 recheck: labels used to stay
        # empty, so every key was unchecked).
        _fs(steps=[{"id": "a", "prompt": "A?", "type": "confirm",
                    "branch": {"Yes": "b"}},
                   {"id": "b", "prompt": "B?", "options": ["x"]}]),
        _fs(steps=[{"id": "a", "prompt": "A?", "type": "confirm",
                    "preselected": "Yes"}]),
    ]
    for payload in good:
        assert _structured_error(payload) == "ok", payload


def test_structured_formset_confirm_implicit_labels_reject_ghosts():
    # The same implicit Yes/No set rejects what can never be an answer.
    bad = [
        (_fs(steps=[{"id": "a", "prompt": "A?", "type": "confirm",
                     "branch": {"Maybe": "b"}},
                    {"id": "b", "prompt": "B?", "options": ["x"]}]),
         "must match an option label"),
        (_fs(steps=[{"id": "a", "prompt": "A?", "type": "confirm",
                     "preselected": "Maybe"}]),
         "preselected must equal one option label"),
    ]
    for payload, fragment in bad:
        assert fragment in str(_structured_error(payload)), payload


def test_route_lock_retries_until_acquire_on_vanish(tmp_path, monkeypatch):
    """Regression (deep-recheck pass-4): the original bounded for-loop could
    exhaust and yield UNLOCKED when the holder released during the final
    retry (stat FileNotFoundError / stale-steal 'continue' paths skipped the
    budget check) — the exact silent-loss window the mutex exists to close.
    The lock must keep retrying until mkdir actually succeeds, and release
    must still remove the directory."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    (tmp_path / "voice-inbox").mkdir(parents=True)
    lock = tmp_path / "voice-inbox" / "route-queue.jsonl.lock"
    real_mkdir = os.mkdir
    real_stat = os.stat
    state = {"mkdirs": 0}
    flaky_max = route_task.ROUTE_QUEUE_LOCK_RETRIES + 3

    def flaky_mkdir(path, *args, **kwargs):
        if os.fspath(path) == str(lock) and state["mkdirs"] < flaky_max:
            state["mkdirs"] += 1
            raise FileExistsError(11, "held")
        return real_mkdir(path, *args, **kwargs)

    def gone_stat(path, *args, **kwargs):
        raise FileNotFoundError(2, "vanished", os.fspath(path))

    monkeypatch.setattr(route_task.os, "mkdir", flaky_mkdir)
    monkeypatch.setattr(route_task.os, "stat", gone_stat)
    monkeypatch.setattr(route_task.time, "sleep", lambda s: None)

    def held_via_real_stat() -> bool:
        # pathlib's is_dir()/exists() route through the PATCHED os.stat, whose
        # FileNotFoundError they swallow into a False — assert via the real one.
        try:
            real_stat(lock)
            return True
        except FileNotFoundError:
            return False

    with route_task.route_queue_lock():
        assert held_via_real_stat(), "must hold the mkdir lock inside the context"
    assert not held_via_real_stat(), "release must remove the lock directory"


class _OsStandIn:
    """A module's view of `os` with a chosen name and mkdir. Patching the real
    os.name would leak into pathlib and every other module in the process."""

    def __init__(self, name, mkdir):
        self.name = name
        self.mkdir = mkdir

    def __getattr__(self, attr):
        return getattr(os, attr)


def _patch_route_lock_os(monkeypatch, name, mkdir):
    """route_task does the mkdir; the shared refusal helper reads
    dir_lock_refusal's `os.name`, so both modules see the same stand-in."""
    stand_in = _OsStandIn(name, mkdir)
    monkeypatch.setattr(route_task, "os", stand_in)
    monkeypatch.setattr(dir_lock_refusal, "os", stand_in)


def _lock_cases(tmp_path):
    return [
        (route_task.route_queue_lock, tmp_path / "voice-inbox" / "route-queue.jsonl.lock"),
        (route_task.topic_registry_lock, tmp_path / "telegram-topic-names.json.lock"),
    ]


@pytest.mark.parametrize("which", [0, 1], ids=["route_queue", "topic_registry"])
def test_lock_waits_out_windows_access_denied_on_mkdir(tmp_path, monkeypatch, which):
    """Windows answers mkdir with access-denied while the previous holder's
    rmdir is still pending: that is a lock being released, so wait and retry."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    (tmp_path / "voice-inbox").mkdir(parents=True)
    lock_fn, lock = _lock_cases(tmp_path)[which]
    calls, sleeps = [], []

    def denied_once(path, *args, **kwargs):
        calls.append(path)
        if len(calls) == 1:
            raise PermissionError(13, "Access is denied")
        return os.mkdir(path, *args, **kwargs)

    _patch_route_lock_os(monkeypatch, "nt", denied_once)
    monkeypatch.setattr(route_task.time, "sleep", sleeps.append)

    with lock_fn():
        assert lock.is_dir(), "must hold the mkdir lock inside the context"
    assert not lock.exists(), "release must remove the lock directory"
    assert len(calls) == 2
    assert len(sleeps) == 1, "a denied mkdir must back off before retrying"


@pytest.mark.parametrize("which", [0, 1], ids=["route_queue", "topic_registry"])
def test_lock_fails_loudly_when_access_denied_persists(tmp_path, monkeypatch, which):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    lock_fn, _ = _lock_cases(tmp_path)[which]
    calls = []

    def always_denied(path, *args, **kwargs):
        calls.append(path)
        raise PermissionError(13, "Access is denied")

    _patch_route_lock_os(monkeypatch, "nt", always_denied)
    monkeypatch.setattr(route_task.time, "sleep", lambda s: None)

    with pytest.raises(SystemExit):
        with lock_fn():
            pytest.fail("must never run unlocked")
    assert len(calls) == route_task.ROUTE_QUEUE_LOCK_RETRIES + 1


@pytest.mark.parametrize("which", [0, 1], ids=["route_queue", "topic_registry"])
def test_lock_permission_error_propagates_off_windows(tmp_path, monkeypatch, which):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    lock_fn, _ = _lock_cases(tmp_path)[which]
    calls = []

    def always_denied(path, *args, **kwargs):
        calls.append(path)
        raise PermissionError(13, "Permission denied")

    _patch_route_lock_os(monkeypatch, "posix", always_denied)

    with pytest.raises(PermissionError):
        with lock_fn():
            pytest.fail("must never run unlocked")
    assert len(calls) == 1


def _patch_rename_lock_os(monkeypatch, name, mkdir):
    """rename_topics does the mkdir; the shared refusal helper reads
    dir_lock_refusal's `os.name`, so both modules see the same stand-in."""
    import rename_topics

    stand_in = _OsStandIn(name, mkdir)
    monkeypatch.setattr(rename_topics, "os", stand_in)
    monkeypatch.setattr(dir_lock_refusal, "os", stand_in)
    return rename_topics


def test_rename_lock_waits_out_windows_access_denied_on_mkdir(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    lock = tmp_path / "telegram-topic-names.json.lock"
    calls, sleeps = [], []

    def denied_once(path, *args, **kwargs):
        calls.append(path)
        if len(calls) == 1:
            raise PermissionError(13, "Access is denied")
        return os.mkdir(path, *args, **kwargs)

    rename_topics = _patch_rename_lock_os(monkeypatch, "nt", denied_once)
    monkeypatch.setattr(rename_topics.time, "sleep", sleeps.append)

    with rename_topics.topic_registry_lock():
        assert lock.is_dir(), "must hold the mkdir lock inside the context"
    assert not lock.exists(), "release must remove the lock directory"
    assert len(calls) == 2
    assert len(sleeps) == 1, "a denied mkdir must back off before retrying"


def test_rename_lock_fails_loudly_when_access_denied_persists(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    calls = []

    def always_denied(path, *args, **kwargs):
        calls.append(path)
        raise PermissionError(13, "Access is denied")

    rename_topics = _patch_rename_lock_os(monkeypatch, "nt", always_denied)
    monkeypatch.setattr(rename_topics.time, "sleep", lambda s: None)

    with pytest.raises(RuntimeError, match="locked by another writer"):
        with rename_topics.topic_registry_lock():
            pytest.fail("must never run unlocked")
    assert len(calls) == rename_topics.TOPIC_REGISTRY_LOCK_RETRIES + 1


def test_rename_lock_permission_error_propagates_off_windows(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    calls = []

    def always_denied(path, *args, **kwargs):
        calls.append(path)
        raise PermissionError(13, "Permission denied")

    rename_topics = _patch_rename_lock_os(monkeypatch, "posix", always_denied)

    with pytest.raises(PermissionError):
        with rename_topics.topic_registry_lock():
            pytest.fail("must never run unlocked")
    assert len(calls) == 1


# ---------------------------------------------------------------------------
# task_transcribe.py
# ---------------------------------------------------------------------------


def test_transcribe_success_moves_transcribing_to_received(tmp_path, monkeypatch):
    db_path = make_voice_case(tmp_path, monkeypatch)
    transcript = "Please summarize the Q3 report"
    proc = run_script("task_transcribe.py", "--task", TASK_ID,
                      "--transcript", transcript, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["ok"] is True
    assert payload["task_id"] == TASK_ID
    assert payload["state"] == "received"
    assert re.fullmatch(r"s-[0-9a-f]{12}", payload["ref_id"])

    task = fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["state"] == "received"
    assert task["transcript"] == transcript
    assert task["request_text"] == transcript  # request text becomes the transcript

    event = fetch_one(db_path, "SELECT * FROM events WHERE task_id = ?", (TASK_ID,))
    assert event["kind"] == "task.transcribed"
    assert event["ref_id"] == payload["ref_id"]
    assert re.fullmatch(r"s-[0-9a-f]{12}", event["ref_id"])
    assert event["summary"] is None
    assert event["tenant_id"] == TENANT_ID
    assert json.loads(event["payload_json"]) == {"chars": len(transcript)}
    assert re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z", event["ts"])


def test_transcribe_records_engine_in_payload(tmp_path, monkeypatch):
    db_path = make_voice_case(tmp_path, monkeypatch)
    proc = run_script("task_transcribe.py", "--task", TASK_ID,
                      "--transcript", "hello there", "--engine", "groq", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert out_json(proc)["state"] == "received"
    event = fetch_one(db_path, "SELECT * FROM events WHERE task_id = ?", (TASK_ID,))
    assert json.loads(event["payload_json"]) == {"chars": len("hello there"), "engine": "groq"}
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["state"] == "received"


def test_transcribe_fail_moves_to_transcribe_failed(tmp_path, monkeypatch):
    db_path = make_voice_case(tmp_path, monkeypatch)
    proc = run_script("task_transcribe.py", "--task", TASK_ID, "--fail",
                      "--reason", "no transcription key configured", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["ok"] is True
    assert payload["task_id"] == TASK_ID
    assert payload["state"] == "transcribe_failed"
    assert re.fullmatch(r"s-[0-9a-f]{12}", payload["ref_id"])

    task = fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["state"] == "transcribe_failed"
    assert task["transcript"] is None
    assert task["request_text"] == task_transcribe.VOICE_PLACEHOLDER  # failure path never invents a request

    event = fetch_one(db_path, "SELECT * FROM events WHERE task_id = ?", (TASK_ID,))
    assert event["kind"] == "task.failed"
    assert json.loads(event["payload_json"]) == {"reason": "no transcription key configured"}
    assert re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z", event["ts"])


def test_transcribe_rejects_non_transcribing_states(tmp_path, monkeypatch):
    for state in ("received", "routed", "running", "done"):
        home = tmp_path / state
        db_path = make_case(home, monkeypatch, task_state=state)
        proc = run_script("task_transcribe.py", "--task", TASK_ID,
                          "--transcript", "hello", pa_home=home)
        expect_fail(proc, "valid only from transcribing")
        assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                         (TASK_ID,))["state"] == state
        assert fetch_all(db_path, "SELECT * FROM events") == []


def test_transcribe_missing_task(tmp_path, monkeypatch):
    db_path = make_voice_case(tmp_path, monkeypatch)
    proc = run_script("task_transcribe.py", "--task", "vi-" + "ee" * 6,
                      "--transcript", "hello", pa_home=tmp_path)
    expect_fail(proc, "not found")
    assert fetch_all(db_path, "SELECT * FROM events") == []


def test_transcribe_rejects_empty_transcript(tmp_path, monkeypatch):
    db_path = make_voice_case(tmp_path, monkeypatch)
    for transcript in ("", "   "):
        proc = run_script("task_transcribe.py", "--task", TASK_ID,
                          "--transcript", transcript, pa_home=tmp_path)
        expect_fail(proc, "transcript must be a non-empty string")
    task = fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["state"] == "transcribing"  # nothing written
    assert task["transcript"] is None
    assert fetch_all(db_path, "SELECT * FROM events") == []


def test_transcribe_fail_requires_reason(tmp_path, monkeypatch):
    make_voice_case(tmp_path, monkeypatch)
    proc = run_script("task_transcribe.py", "--task", TASK_ID, "--fail", pa_home=tmp_path)
    assert proc.returncode == 2
    assert "--reason is required with --fail" in proc.stderr


def test_transcribe_fail_with_code_appends_code_last(tmp_path, monkeypatch):
    """AI-223: --code is additive, reason text unchanged, key order is
    reason-then-code (existing keys first)."""
    db_path = make_voice_case(tmp_path, monkeypatch)
    proc = run_script("task_transcribe.py", "--task", TASK_ID, "--fail",
                      "--reason", "audio file is 100 bytes, under the 8192-byte floor",
                      "--code", "too_short", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert out_json(proc)["state"] == "transcribe_failed"

    event = fetch_one(db_path, "SELECT * FROM events WHERE task_id = ?", (TASK_ID,))
    assert event["kind"] == "task.failed"
    payload = json.loads(event["payload_json"])
    assert payload == {"reason": "audio file is 100 bytes, under the 8192-byte floor",
                        "code": "too_short"}
    assert list(payload.keys()) == ["reason", "code"]  # existing keys first, code last


def test_transcribe_fail_without_code_omits_it(tmp_path, monkeypatch):
    """A genuine transcription/infra error (no --code passed) must NOT gain a
    code key — only the classified too_short shapes do."""
    db_path = make_voice_case(tmp_path, monkeypatch)
    proc = run_script("task_transcribe.py", "--task", TASK_ID, "--fail",
                      "--reason", "transcription failed (network_error): timeout",
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    event = fetch_one(db_path, "SELECT * FROM events WHERE task_id = ?", (TASK_ID,))
    payload = json.loads(event["payload_json"])
    assert payload == {"reason": "transcription failed (network_error): timeout"}
    assert "code" not in payload


def test_transcribe_code_requires_fail(tmp_path, monkeypatch):
    make_voice_case(tmp_path, monkeypatch)
    proc = run_script("task_transcribe.py", "--task", TASK_ID,
                      "--transcript", "hello", "--code", "too_short", pa_home=tmp_path)
    assert proc.returncode == 2
    assert "--code is only valid with --fail" in proc.stderr


def test_voice_lifecycle_transcribe_then_route(tmp_path, monkeypatch):
    """End-to-end voice flow: transcribing -> received (write-back) -> routed,
    and the queue entry's target text carries the transcript as request_text."""
    db_path = make_voice_case(tmp_path, monkeypatch)
    transcript = "Voice: file the expense report"
    proc = run_script("task_transcribe.py", "--task", TASK_ID,
                      "--transcript", transcript, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "expenses fit here", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr

    entries = read_queue(tmp_path)
    assert len(entries) == 1
    assert entries[0]["text"] == EXPECTED_TARGET_TEXT.format(
        task_id=TASK_ID, reason="expenses fit here", request_text=transcript,
        repo=REPO.resolve().as_posix(), briefing="", framing="", attachments="", device_segment="", work_contract=route_task.ORIGINAL_WORK_CONTRACT, **OPERATOR_SLOT_KWARGS)

    task = fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["state"] == "routed"
    assert task["routed_to"] == TOPIC_KEY
    assert task["request_text"] == transcript


# --- AI-conversation-context WP-2: the conversation briefing --------------------


def test_conversation_briefing_golden(tmp_path):
    """The python twin renders WP-1 fixture A byte-identically to the TS
    golden implementation (`src/tests/conversation-briefing.test.ts`'s
    GOLDEN_A) — the cross-language pin, §7.2 G4."""
    db_path = make_ledger(tmp_path)
    seed_task(db_path, task_id="vi-aaaaaaaaaaaa", conversation_id="vi-aaaaaaaaaaaa",
              request_text="Write a Strava caption for today's workout",
              result_summary="Here are three caption options for the tempo run.",
              state="done", created_at="2026-09-09T10:00:00.000Z")
    seed_task(db_path, task_id="vi-bbbbbbbbbbbb", conversation_id="vi-aaaaaaaaaaaa",
              request_text="Make it shorter", state="running",
              created_at="2026-09-09T11:00:00.000Z")
    seed_task(db_path, task_id="vi-cccccccccccc", conversation_id="vi-aaaaaaaaaaaa",
              request_text="Not Rava. Strava.", state="routed",
              created_at="2026-09-10T09:00:00.000Z")
    seed_conversation_meta(
        db_path, "vi-aaaaaaaaaaaa",
        title="Strava caption for today's workout",
        recap="Three caption drafts are on the table; the operator wants a shorter one.",
        next_action="Pick one of the three captions.",
    )
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        result = route_task.build_conversation_briefing(
            conn, TENANT_ID, "vi-aaaaaaaaaaaa", "vi-cccccccccccc",
            "C:/tmp/pa/voice-inbox/ledger.sqlite", 1200)
    finally:
        conn.close()
    assert result == GOLDEN_BRIEFING


def test_conversation_briefing_cancelled_predecessor_renders_line(tmp_path):
    """A conversation whose newest prior task is cancelled renders the
    'Last turn (cancelled before it ran)' line after the optional fields and
    before the lookup line — byte-identical twin of TS fixture I."""
    db_path = make_ledger(tmp_path)
    seed_task(db_path, task_id="vi-aaaaaaaaaaaa", conversation_id="vi-cancelled-test",
              request_text="Write a Strava caption for today's workout",
              result_summary=None, state="done",
              created_at="2026-09-09T10:00:00.000Z")
    seed_task(db_path, task_id="vi-bbbbbbbbbbbb", conversation_id="vi-cancelled-test",
              request_text="Make it shorter",
              state="cancelled",
              created_at="2026-09-09T11:00:00.000Z")
    seed_task(db_path, task_id="vi-cccccccccccc", conversation_id="vi-cancelled-test",
              request_text="Not Rava. Strava.",
              state="routed",
              created_at="2026-09-10T09:00:00.000Z")
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        result = route_task.build_conversation_briefing(
            conn, TENANT_ID, "vi-cancelled-test", "vi-cccccccccccc",
            "C:/tmp/pa/voice-inbox/ledger.sqlite", 1200)
    finally:
        conn.close()
    assert "Last turn (cancelled before it ran): Make it shorter" in result
    cancelled_idx = result.index("Last turn (cancelled before it ran):")
    lookup_idx = result.index("Full turn-by-turn record:")
    assert cancelled_idx < lookup_idx


def test_conversation_briefing_done_predecessor_no_line(tmp_path):
    """A conversation whose newest prior task is done renders NO cancelled line."""
    db_path = make_ledger(tmp_path)
    seed_task(db_path, task_id="vi-aaaaaaaaaaaa", conversation_id="vi-done-test",
              request_text="Write a Strava caption", state="done",
              created_at="2026-09-09T10:00:00.000Z")
    seed_task(db_path, task_id="vi-bbbbbbbbbbbb", conversation_id="vi-done-test",
              request_text="Make it shorter", state="done",
              created_at="2026-09-09T11:00:00.000Z")
    seed_task(db_path, task_id="vi-cccccccccccc", conversation_id="vi-done-test",
              request_text="Not Rava. Strava.", state="routed",
              created_at="2026-09-10T09:00:00.000Z")
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        result = route_task.build_conversation_briefing(
            conn, TENANT_ID, "vi-done-test", "vi-cccccccccccc",
            "C:/tmp/pa/voice-inbox/ledger.sqlite", 1200)
    finally:
        conn.close()
    assert "Last turn (cancelled before it ran):" not in result


def test_conversation_briefing_cancelled_request_clamped(tmp_path):
    """A cancelled predecessor with a long request is clamped at
    CONVERSATION_BRIEFING_FIELD_MAX with the trim marker — twin of TS fixture K."""
    db_path = make_ledger(tmp_path)
    seed_task(db_path, task_id="vi-aaaaaaaaaaaa", conversation_id="vi-clamp-test",
              request_text="Write a caption", state="done",
              created_at="2026-09-09T10:00:00.000Z")
    seed_task(db_path, task_id="vi-bbbbbbbbbbbb", conversation_id="vi-clamp-test",
              request_text="B" * 500, state="cancelled",
              created_at="2026-09-09T11:00:00.000Z")
    seed_task(db_path, task_id="vi-cccccccccccc", conversation_id="vi-clamp-test",
              request_text="follow-up", state="routed",
              created_at="2026-09-10T09:00:00.000Z")
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        result = route_task.build_conversation_briefing(
            conn, TENANT_ID, "vi-clamp-test", "vi-cccccccccccc",
            "C:/tmp/pa/voice-inbox/ledger.sqlite", 1200)
    finally:
        conn.close()
    assert "Last turn (cancelled before it ran):" in result
    assert route_task.BRIEFING_TRIM_MARKER in result
    field_text = result.split("Last turn (cancelled before it ran):")[1].split("\n")[0].strip()
    assert len(field_text) == route_task.CONVERSATION_BRIEFING_FIELD_MAX + len(route_task.BRIEFING_TRIM_MARKER)


def test_conversation_briefing_cancelled_line_last_survivor(tmp_path):
    """Under progressive degradation with the priority-first algorithm, the
    cancelled line (priority 3) is the last optional field dropped."""
    db_path = make_ledger(tmp_path)
    seed_task(db_path, task_id="vi-aaaaaaaaaaaa", conversation_id="vi-cancelled-surv",
              request_text="Write a caption", state="done",
              created_at="2026-09-09T10:00:00.000Z")
    seed_task(db_path, task_id="vi-bbbbbbbbbbbb", conversation_id="vi-cancelled-surv",
              request_text="Make it shorter", state="cancelled",
              created_at="2026-09-09T11:00:00.000Z")
    seed_conversation_meta(db_path, "vi-cancelled-surv",
                           next_action="Pick one")
    seed_task(db_path, task_id="vi-cccccccccccc", conversation_id="vi-cancelled-surv",
              request_text="follow-up", state="routed",
              created_at="2026-09-10T09:00:00.000Z")
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        full = route_task.build_conversation_briefing(
            conn, TENANT_ID, "vi-cancelled-surv", "vi-cccccccccccc",
            "C:/tmp/pa/voice-inbox/ledger.sqlite", 1200)
        # Drop Next (priority 1) first; the cancelled line (priority 3) survives.
        degraded = route_task.build_conversation_briefing(
            conn, TENANT_ID, "vi-cancelled-surv", "vi-cccccccccccc",
            "C:/tmp/pa/voice-inbox/ledger.sqlite", len(full) - 1)
    finally:
        conn.close()
    assert "Next:" not in degraded
    assert "Last turn (cancelled before it ran):" in degraded


def test_conversation_briefing_never_exceeds_max_chars(tmp_path):
    """Fixture C/D: across a wide maxChars sweep the briefing never exceeds
    the requested budget — the never-overflows guarantee, §7.2 G5."""
    db_path = make_ledger(tmp_path)
    turn_ids = [
        "vi-aaaaaaaaaaaa",
        "vi-d00000000002",
        "vi-d00000000003",
        "vi-d00000000004",
        "vi-d00000000005",
        "vi-d00000000006",
        "vi-d00000000007",
        "vi-d00000000008",
    ]
    for i, task_id in enumerate(turn_ids):
        seed_task(db_path, task_id=task_id, conversation_id="vi-aaaaaaaaaaaa",
                  request_text=f"turn {i + 1}", state="done",
                  created_at=f"2026-09-01T{i:02d}:00:00.000Z")
    seed_task(db_path, task_id="vi-cccccccccccc", conversation_id="vi-aaaaaaaaaaaa",
              request_text="the current follow-up", state="routed",
              created_at="2026-09-01T08:00:00.000Z")
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        for max_chars in [0, 50, 100, 199, 200, 320, 600, 1200]:
            result = route_task.build_conversation_briefing(
                conn, TENANT_ID, "vi-aaaaaaaaaaaa", "vi-cccccccccccc",
                "C:/tmp/pa/voice-inbox/ledger.sqlite", max_chars)
            assert len(result) <= max_chars, (
                f"maxChars={max_chars} produced length {len(result)}: {result}")
    finally:
        conn.close()


def test_conversation_briefing_progressive_degradation_typed_feedback(tmp_path):
    """Gate test for the 2026-09-25 briefing drop: when budget is squeezed to
    391 chars (the real typed-feedback continuation budget for vi-e532f7e05c7b),
    progressive degradation drops the longest meta fields and preserves the
    briefing instead of returning empty."""
    db_path = make_ledger(tmp_path)
    seed_task(db_path, task_id="vi-91566a2946cf", conversation_id="vi-91566a2946cf",
              request_text="Prior message", state="done",
              created_at="2026-09-25T10:00:00.000Z")
    seed_conversation_meta(
        db_path, "vi-91566a2946cf",
        title="Cross-channel mirroring: confirmed not built yet",
        recap="Confirmed: cross-channel mirroring into voice-inbox conversations is still an unbuilt, open backlog item — the bug-fix task does not appear here.",
    )
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        # On unpatched code, full briefing is ~605 chars > 391, returning "".
        # With progressive degradation, recap is dropped, title is dropped if needed,
        # and the non-empty floor briefing is returned.
        result = route_task.build_conversation_briefing(
            conn, TENANT_ID, "vi-91566a2946cf", "vi-e532f7e05c7b",
            "C:/Users/user/.pa/voice-inbox/ledger.sqlite", 391)
        assert result != "", "briefing was silently dropped under tight budget"
        assert "Conversation so far (vi-91566a2946cf)" in result
        assert "Full turn-by-turn record" in result
        assert len(result) <= 391
    finally:
        conn.close()


def test_route_injects_the_conversation_briefing(tmp_path, monkeypatch):
    """A real route_task.py invocation against fixture A's conversation
    injects the exact GOLDEN_BRIEFING between the routing header and the
    request text — the python-side sibling of G9, and G4 exercised through
    the real CLI rather than a direct function call."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_task(db_path, task_id="vi-aaaaaaaaaaaa", conversation_id="vi-aaaaaaaaaaaa",
              request_text="Write a Strava caption for today's workout",
              result_summary="Here are three caption options for the tempo run.",
              state="done", created_at="2026-09-09T10:00:00.000Z")
    seed_task(db_path, task_id="vi-bbbbbbbbbbbb", conversation_id="vi-aaaaaaaaaaaa",
              request_text="Make it shorter", state="running",
              created_at="2026-09-09T11:00:00.000Z")
    seed_task(db_path, task_id="vi-cccccccccccc", conversation_id="vi-aaaaaaaaaaaa",
              request_text="Not Rava. Strava.", state="routed",
              created_at="2026-09-10T09:00:00.000Z")
    seed_conversation_meta(
        db_path, "vi-aaaaaaaaaaaa",
        title="Strava caption for today's workout",
        recap="Three caption drafts are on the table; the operator wants a shorter one.",
        next_action="Pick one of the three captions.",
    )
    seed_topics(tmp_path)

    proc = run_script("route_task.py", "--task", "vi-cccccccccccc", "--topic", TOPIC_KEY,
                      "--reason", "reroute for briefing", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr

    entries = read_queue(tmp_path)
    assert len(entries) == 1
    repo = REPO.resolve().as_posix()
    # 2026-09-25 --self-reroute sentence: the template's growth shrank the
    # briefing budget below the full golden briefing, so the builder's
    # progressive degradation now picks what survives. The golden briefing as
    # a whole no longer fits; the expected briefing is therefore computed by
    # the real builder under the script's own budget math (the full-foot
    # golden itself stays pinned by test_conversation_briefing_golden at
    # fixed max_chars). Which optional fields survive depends on the tmp
    # ledger path's length, so it must not be hand-pinned here.
    base = EXPECTED_TARGET_TEXT.format(
        task_id="vi-cccccccccccc", reason="reroute for briefing",
        request_text="Not Rava. Strava.", repo=repo,
        briefing="", framing="", attachments="", device_segment="", work_contract=route_task.ORIGINAL_WORK_CONTRACT, **OPERATOR_SLOT_KWARGS)
    budget = min(route_task.CONVERSATION_BRIEFING_MAX, route_task.ROUTE_TEXT_MAX - len(base))
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        golden_briefing = route_task.build_conversation_briefing(
            conn, TENANT_ID, "vi-aaaaaaaaaaaa", "vi-cccccccccccc",
            db_path.as_posix(), budget)
    finally:
        conn.close()
    assert golden_briefing != ""
    assert "Full turn-by-turn record" in golden_briefing
    expected = EXPECTED_TARGET_TEXT.format(
        task_id="vi-cccccccccccc", reason="reroute for briefing",
        request_text="Not Rava. Strava.", repo=repo, briefing=golden_briefing,
        framing="", attachments="", device_segment="", work_contract=route_task.ORIGINAL_WORK_CONTRACT, **OPERATOR_SLOT_KWARGS)
    assert entries[0]["text"] == expected
    assert len(entries[0]["text"]) <= route_task.ROUTE_TEXT_MAX


def test_steer_message_limit_matches_the_bot():
    """Cross-package pin (§7.2 G7): route_task.py's hand-copy of the bot's
    STEER_MESSAGE_MAX must move together with it."""
    source = (REPO / "pa" / "src" / "lib" / "voice-inbox-entries.ts").read_text(
        encoding="utf-8")
    match = re.search(r"export const STEER_MESSAGE_MAX = (\d+);", source)
    assert match, "STEER_MESSAGE_MAX not found in pa/src/lib/voice-inbox-entries.ts"
    assert int(match.group(1)) == route_task.STEER_MESSAGE_LIMIT, (
        "the bot's STEER_MESSAGE_MAX moved; update STEER_MESSAGE_LIMIT and ROUTE_TEXT_MAX "
        "in conversation-briefing.ts and route_task.py"
    )


def test_route_text_stays_under_the_steer_limit(tmp_path, monkeypatch):
    """G6: a real steer render stays under the bot's 4000-character
    thread-lane limit even with long prior turns (now irrelevant to briefing
    size, since the briefing is a fixed-ish-size lookup reference rather than
    an inlined dump) and a long current request — the gate a fixed-size
    fixture cannot see (§1.6)."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    conversation_id = "vi-eeeeeeeeeeee"
    for i in range(5):
        seed_task(db_path, task_id=f"vi-e0000000000{i}", conversation_id=conversation_id,
                  request_text=f"prior request {i}", result_summary="x" * 2000,
                  state="done", created_at=f"2026-09-01T0{i}:00:00.000Z")
    # Boundary-calibrated: the request embeds verbatim in the route text, so
    # the fixture's size is bounded by ROUTE_TEXT_MAX minus template overhead
    # (which grew ~150 chars with the 2026-09-23 --next scoping clause, and
    # ~132 chars with the 2026-09-25 whole-conversation summary-lines clause,
    # and ~330 chars with the 2026-09-25 --self-reroute sentence; the request
    # shrinks by the same amount to keep the render at the edge). The
    # 2026-11-02/03 anti-anchoring + live-lines clauses added another ~312
    # chars, and they also pushed the base past the clamp-trip threshold in
    # this tmp-path environment (unclamped budget < floor for any request
    # over ~140 chars) — a larger request would trip the WP-2 clamp's
    # degenerate zone (build_route_base, red8: hard truncate, no pointer,
    # floor rides) instead of embedding verbatim. 130 keeps the render
    # verbatim and under the cap; the clamp itself stays covered by
    # test_route_queue_clamped_long_request_stays_in_budget and the G3 lean
    # test.
    long_request = "y" * 130
    seed_task(db_path, task_id="vi-eeeeeeeeeeed", conversation_id=conversation_id,
              request_text=long_request, state="received",
              created_at="2026-09-01T09:00:00.000Z")
    seed_topics(tmp_path)

    proc = run_script("route_task.py", "--task", "vi-eeeeeeeeeeed", "--topic", TOPIC_KEY,
                      "--reason", "long content stress test", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr

    entries = read_queue(tmp_path)
    assert len(entries) == 1
    assert len(entries[0]["text"]) <= route_task.ROUTE_TEXT_MAX


def test_route_queue_clamped_long_request_stays_in_budget(tmp_path, monkeypatch):
    """WP-2 end-to-end: the REAL subprocess with an oversized voice transcript
    renders a queue entry that stays under ROUTE_TEXT_MAX and carries the
    task_request.py show pointer in place of the truncated tail — the clamp
    wired through the main route path, not just the helper. Delta
    2026-10-15: a prior sibling turn exists, so the entry must carry a
    NON-EMPTY Conversation-so-far briefing — the shipped budget >= MIN test
    passed at budget 202 while the builder's 313-char floor still dropped the
    briefing, which is the exact failure the guarantee exists to prevent.
    Size derived from ROUTE_TEXT_MAX (2026-11-04, WP-1): the old 4000 chars no
    longer clamps at the 8000 ceiling — keyed off the constant so the next
    template growth cannot silently unclamp this either."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    long_request = ("Explain the numbers in the attached spreadsheet and draft "
                    "a plain-language note for the team about them. " * 200)
    long_request = long_request[: route_task.ROUTE_TEXT_MAX + 500]
    assert len(long_request) == route_task.ROUTE_TEXT_MAX + 500
    seed_task(db_path, request_text=long_request)
    seed_task(db_path, task_id="vi-" + "cd" * 6, state="done", conversation_id=TASK_ID)
    seed_topics(tmp_path)
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "r", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    entries = read_queue(tmp_path)
    assert len(entries) == 1
    text = entries[0]["text"]
    assert len(text) <= route_task.ROUTE_TEXT_MAX
    assert "Conversation so far (" in text, (
        "the clamped entry dropped the Conversation-so-far briefing — the "
        "budget guarantee failed at the builder's real floor")
    assert ('task_request.py" show --task ' + TASK_ID) in text, (
        "the clamped entry must carry the STEER_REQUEST_POINTER sentence")


# --- Feedback framing (schema v7, 2026-09-13) ------------------------------------


def _expected_route_briefing(db_path: Path, briefing_conversation_id: str,
                             task_id: str, reason: str, request_text: str,
                             framing: str, attachments: str,
                             device_segment: str = "") -> str:
    """The briefing production emits for these inputs, computed through the
    SAME call route_task.py makes (~line 1940), never a pinned literal: the
    budget — min(CONVERSATION_BRIEFING_MAX, ROUTE_TEXT_MAX - len(base)) with
    `base` embedding repo_root(), i.e. the absolute checkout path — varies
    with where the repo lives, so whether a briefing fits at all and which
    progressively-degraded form survives is path-length-dependent. A literal
    golden only holds under one checkout-path length; exact-match still
    applies — the assertion pins whatever production computes for THESE
    inputs."""
    base = route_task.TARGET_INJECTION_TEMPLATE.format(
        task_id=task_id, reason=reason, request_text=request_text,
        repo=route_task.repo_root(), briefing="", framing=framing,
        attachments=attachments, device_segment=device_segment,
        work_contract=route_task.work_contract_for_framing(framing), **OPERATOR_SLOT_KWARGS)
    budget = min(route_task.CONVERSATION_BRIEFING_MAX,
                 route_task.route_text_max_for_framing(framing) - len(base))
    # The production gate is the builder's REAL floor (2026-10-19 F1), not
    # CONVERSATION_BRIEFING_MIN — mirror it here.
    floor = route_task.conversation_briefing_floor(
        briefing_conversation_id, route_task.ledger_path().replace("\\", "/"))
    if budget < floor:
        return ""
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        # ledger_path().replace("\\","/") is production's exact construction;
        # under the seeded PA_HOME it resolves to this same db_path.
        return route_task.build_conversation_briefing(
            conn, TENANT_ID, briefing_conversation_id, task_id,
            route_task.ledger_path().replace("\\", "/"), budget)
    finally:
        conn.close()


def test_route_feedback_conversation_framing(tmp_path, monkeypatch):
    """A feedback task whose feedback_about names the conversation ROOT
    renders conversation-level framing (title from conversation_meta). The
    expected briefing is computed dynamically — its budget (route_task.py
    ~line 1938) depends on repo_root()'s length, i.e. the checkout path."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_task(db_path, task_id="vi-aaaaaaaaaaaa", conversation_id="vi-aaaaaaaaaaaa",
              state="done", created_at="2026-09-01T00:00:00.000Z")
    seed_task(db_path, task_id=TASK_ID, state="received",
              feedback_about="vi-aaaaaaaaaaaa")
    seed_conversation_meta(db_path, "vi-aaaaaaaaaaaa", title="Strava caption")
    seed_topics(tmp_path)

    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "reports fit here", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr

    entries = read_queue(tmp_path)
    assert len(entries) == 1
    framing = (route_task.build_feedback_framing(
        "vi-aaaaaaaaaaaa", "Strava caption", "conversation")
        + " " + route_task.FEEDBACK_TURN_CONTRACT)
    # Feedback now carries the referenced conversation's briefing (a lookup
    # reference, not inlined turns) so the worker has context about what the
    # feedback is about. Computed dynamically (see _expected_route_briefing):
    # the budget shrinks with the checkout path embedded in `base`, so a
    # literal golden flips between "short foot" and "" across checkouts.
    attachments = route_task.build_attachments_segment(
        route_task.attachments_display_paths(
            os.path.join(route_task.pa_home(), "voice-inbox", "files", TASK_ID)))
    briefing = _expected_route_briefing(
        db_path, "vi-aaaaaaaaaaaa", task_id=TASK_ID,
        reason="reports fit here", request_text=REQUEST_TEXT,
        framing=framing, attachments=attachments, device_segment="")
    expected = EXPECTED_TARGET_TEXT.format(
        task_id=TASK_ID, reason="reports fit here", request_text=REQUEST_TEXT,
        repo=REPO.resolve().as_posix(), briefing=briefing, framing=framing,
        attachments=attachments, device_segment="",
        work_contract=route_task.FEEDBACK_TURN_CONTRACT, **OPERATOR_SLOT_KWARGS)
    assert entries[0]["text"] == expected
    assert ('(operator feedback about voice-inbox conversation vi-aaaaaaaaaaaa,'
            ' "Strava caption")') in entries[0]["text"]
    assert "Execute exactly" not in entries[0]["text"]


def test_route_feedback_task_framing(tmp_path, monkeypatch):
    """A feedback task whose feedback_about names a MID-CONVERSATION turn
    renders task-level framing (§3 level-resolution rule). The expected
    briefing is computed dynamically — its budget (route_task.py ~line 1938)
    depends on repo_root()'s length, i.e. the checkout path."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_task(db_path, task_id="vi-aaaaaaaaaaaa", conversation_id="vi-aaaaaaaaaaaa",
              state="done", created_at="2026-09-01T00:00:00.000Z")
    seed_task(db_path, task_id="vi-bbbbbbbbbbbb", conversation_id="vi-aaaaaaaaaaaa",
              state="done", created_at="2026-09-01T01:00:00.000Z")
    seed_task(db_path, task_id=TASK_ID, state="received",
              feedback_about="vi-bbbbbbbbbbbb")
    seed_conversation_meta(db_path, "vi-aaaaaaaaaaaa", title="Say \"hi\" <again>")
    seed_topics(tmp_path)

    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "reports fit here", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr

    entries = read_queue(tmp_path)
    assert len(entries) == 1
    framing = (route_task.build_feedback_framing(
        "vi-bbbbbbbbbbbb", "Say \"hi\" <again>", "task")
        + " " + route_task.FEEDBACK_TURN_CONTRACT)
    # Feedback now carries the referenced conversation's briefing (a lookup
    # reference, not inlined turns) so the worker has context about what the
    # feedback is about. Computed dynamically (see _expected_route_briefing):
    # the budget shrinks with the checkout path embedded in `base`, so a
    # literal golden flips between "short foot" and "" across checkouts.
    attachments = route_task.build_attachments_segment(
        route_task.attachments_display_paths(
            os.path.join(route_task.pa_home(), "voice-inbox", "files", TASK_ID)))
    briefing = _expected_route_briefing(
        db_path, "vi-aaaaaaaaaaaa", task_id=TASK_ID,
        reason="reports fit here", request_text=REQUEST_TEXT,
        framing=framing, attachments=attachments, device_segment="")
    expected = EXPECTED_TARGET_TEXT.format(
        task_id=TASK_ID, reason="reports fit here", request_text=REQUEST_TEXT,
        repo=REPO.resolve().as_posix(), briefing=briefing, framing=framing,
        attachments=attachments, device_segment="",
        work_contract=route_task.FEEDBACK_TURN_CONTRACT, **OPERATOR_SLOT_KWARGS)
    assert entries[0]["text"] == expected
    assert ('(operator feedback about voice-inbox task vi-bbbbbbbbbbbb,'
            ' "Say \'hi\' <again>")') in entries[0]["text"]
    assert "Execute exactly" not in entries[0]["text"]


def test_attachments_segment_twin_golden():
    assert route_task.build_attachments_segment([]) == ""
    assert route_task.build_attachments_segment(
        ["D:/pa/voice-inbox/files/vi-aaaaaaaaaaaa/shot.png",
         "D:/pa/voice-inbox/files/vi-aaaaaaaaaaaa/note.mp4"]
    ) == (
        "Attachments (2): "
        "D:/pa/voice-inbox/files/vi-aaaaaaaaaaaa/shot.png; "
        "D:/pa/voice-inbox/files/vi-aaaaaaaaaaaa/note.mp4."
        " Open them from disk when the task needs them; audio or video attachments "
        "can be transcribed with transcribe_voice.py. "
    )


def test_lean_entry_text_golden():
    """build_lean_entry_text golden vectors — twin of buildLeanEntryText in
    sync-twins.test.ts (WP-1, 2026-10-21; G2 adds the close-protocol suffix).
    The attachments and device segments are pre-rendered strings (the output
    of build_attachments_segment / build_device_segment — already
    twin-pinned). Expected bytes derived from the new builder itself."""
    assert route_task.build_lean_entry_text(
        "vi-0123456789ab", "hello world", "<repo>") == (
        '[Voice task vi-0123456789ab] hello world. Same voice-task protocol as '
        'before, for this task id: run python '
        '"<repo>/projects/voice-inbox/scripts/task_telemetry.py" start --task '
        'vi-0123456789ab first, post a plain progress update at least every few '
        'minutes while you work (python '
        '"<repo>/projects/voice-inbox/scripts/task_telemetry.py" progress --task '
        'vi-0123456789ab --step "<what just landed, in plain words>"), and finish '
        'with python "<repo>/projects/voice-inbox/scripts/task_complete.py" --task '
        'vi-0123456789ab under the same --summary/--short contract.')

    assert route_task.build_lean_entry_text(
        "vi-0123456789ab", "hello world", "<repo>", framing="urgent") == (
        '[Voice task vi-0123456789ab] hello world. urgent Same voice-task '
        'protocol as before, for this task id: run python '
        '"<repo>/projects/voice-inbox/scripts/task_telemetry.py" start --task '
        'vi-0123456789ab first, post a plain progress update at least every few '
        'minutes while you work (python '
        '"<repo>/projects/voice-inbox/scripts/task_telemetry.py" progress --task '
        'vi-0123456789ab --step "<what just landed, in plain words>"), and finish '
        'with python "<repo>/projects/voice-inbox/scripts/task_complete.py" --task '
        'vi-0123456789ab under the same --summary/--short contract.')

    assert route_task.build_lean_entry_text(
        "vi-0123456789ab", "hello world", "<repo>",
        attachments=route_task.build_attachments_segment(["D:/x/a.png"]),
        device_segment=route_task.build_device_segment(
            "Android", "app", "Asia/Kolkata", "en-IN"),
        framing="urgent") == (
        '[Voice task vi-0123456789ab] hello world. urgent '
        'Attachments (1): D:/x/a.png. Open them from disk when the task needs '
        'them; audio or video attachments can be transcribed with transcribe_voice.py. '
        "Asked from the operator's device: Android, the installed app (not the browser), "
        'timezone Asia/Kolkata, locale en-IN. Same voice-task protocol as '
        'before, for this task id: run python '
        '"<repo>/projects/voice-inbox/scripts/task_telemetry.py" start --task '
        'vi-0123456789ab first, post a plain progress update at least every few '
        'minutes while you work (python '
        '"<repo>/projects/voice-inbox/scripts/task_telemetry.py" progress --task '
        'vi-0123456789ab --step "<what just landed, in plain words>"), and finish '
        'with python "<repo>/projects/voice-inbox/scripts/task_complete.py" --task '
        'vi-0123456789ab under the same --summary/--short contract.')
    assert route_task.build_lean_entry_text(
        "vi-0123456789ab", "hello world", "<repo>", framing="",
        attachments="", device_segment="") == (
        '[Voice task vi-0123456789ab] hello world. Same voice-task protocol as '
        'before, for this task id: run python '
        '"<repo>/projects/voice-inbox/scripts/task_telemetry.py" start --task '
        'vi-0123456789ab first, post a plain progress update at least every few '
        'minutes while you work (python '
        '"<repo>/projects/voice-inbox/scripts/task_telemetry.py" progress --task '
        'vi-0123456789ab --step "<what just landed, in plain words>"), and finish '
        'with python "<repo>/projects/voice-inbox/scripts/task_complete.py" --task '
        'vi-0123456789ab under the same --summary/--short contract.')


# ---------------------------------------------------------------------------
# WP8 (2026-10-21) — lean-payload gaps at the route writer. G1: a non-steer
# entry carries lean_text only when this conversation already ran in the
# target topic (a topic has ONE session across all conversations). G3: the
# lean request is the UNCLAMPED request — the clamp only makes room for the
# briefing, which lean never carries.
# ---------------------------------------------------------------------------


def test_route_lean_text_present_when_conversation_ran_in_target_topic(tmp_path, monkeypatch):
    """G1(a): a continuation routed to the SAME topic as an earlier task of
    its conversation carries the lean payload (and its close protocol)."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    parent_id = "vi-" + "55" * 6
    seed_task(db_path, task_id=parent_id, state="done", routed_to=TOPIC_KEY)
    seed_task(db_path, task_id=TASK_ID, state="received",
              request_text="what did we decide about the report")
    seed_topics(tmp_path)
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "continues here", "--continues", parent_id,
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    entry = read_queue(tmp_path)[0]
    assert "lean_text" in entry
    assert entry["lean_text"].startswith(
        f"[Voice task {TASK_ID}] what did we decide about the report.")
    assert "Same voice-task protocol as before, for this task id" in entry["lean_text"]
    assert f"--task {TASK_ID} under the same --summary/--short contract." in entry["lean_text"]


def test_route_lean_text_omitted_when_conversation_never_ran_in_target_topic(tmp_path, monkeypatch):
    """G1(b): a continuation routed to a DIFFERENT topic than every earlier
    task of its conversation omits lean_text entirely (the full `text`, which
    still carries the briefing head, is the safe arm)."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    parent_id = "vi-" + "66" * 6
    seed_task(db_path, task_id=parent_id, state="done", routed_to=TOPIC_KEY_A)
    seed_task(db_path, task_id=TASK_ID, state="received",
              request_text="what did we decide about the report")
    seed_two_topics(tmp_path)
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY_B,
                      "--reason", "continues elsewhere", "--continues", parent_id,
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    entry = read_queue(tmp_path)[0]
    assert "lean_text" not in entry
    assert f"Conversation so far ({parent_id})" in entry["text"]


def test_route_lean_text_omitted_when_earlier_task_still_queued(tmp_path, monkeypatch):
    """G1(a): an earlier task of the conversation routed to the SAME topic but
    still state='routed' (queued, never started) must NOT cause the new
    continuation to carry lean_text — that task never reached the topic's
    worker session."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    parent_id = "vi-" + "cc" * 6
    seed_task(db_path, task_id=parent_id, state="routed", routed_to=TOPIC_KEY)
    seed_task(db_path, task_id=TASK_ID, state="received",
              request_text="what did we decide about the report")
    seed_topics(tmp_path)
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "queued then continued", "--continues", parent_id,
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    entry = read_queue(tmp_path)[0]
    assert "lean_text" not in entry
    assert f"Conversation so far ({parent_id})" in entry["text"]


def test_route_root_task_omits_lean_text(tmp_path, monkeypatch):
    """G1(c): a root task has no earlier routed turn in any topic."""
    make_case(tmp_path, monkeypatch)
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "reports fit here", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    entry = read_queue(tmp_path)[0]
    assert "lean_text" not in entry
    assert entry["text"].startswith(REQUEST_TEXT + ". ")


def test_route_lean_text_uses_the_unclamped_request(tmp_path, monkeypatch):
    """G3: the lean payload carries the FULL request; only `text` (which
    carries the briefing) is clamped to make room for it."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    parent_id = "vi-" + "77" * 6
    # Size derived from ROUTE_TEXT_MAX so template growth cannot silently unclamp:
    # base_without ~3400, floor ~313 → available for request = ROUTE_TEXT_MAX - base_without - floor
    # Request = available + 50 words (5 chars each) = (ROUTE_TEXT_MAX - base_without - floor) + 250
    probe_base = route_task.TARGET_INJECTION_TEMPLATE.format(
        task_id=TASK_ID, reason="r", request_text="", repo=REPO.resolve().as_posix(),
        briefing="", framing="", attachments="", device_segment="",
        work_contract=route_task.ORIGINAL_WORK_CONTRACT, **OPERATOR_SLOT_KWARGS)
    base_without = len(probe_base)
    cid = TASK_ID
    ledger = str(db_path).replace("\\", "/")
    floor = route_task.conversation_briefing_floor(cid, ledger)
    available = route_task.ROUTE_TEXT_MAX - base_without - floor
    long_request = "word " * ((available // 5) + 50)
    seed_task(db_path, task_id=parent_id, state="done", routed_to=TOPIC_KEY)
    seed_task(db_path, task_id=TASK_ID, state="received", request_text=long_request)
    seed_topics(tmp_path)
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "long follow-up", "--continues", parent_id,
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    entry = read_queue(tmp_path)[0]
    assert "lean_text" in entry
    assert long_request.strip() in entry["lean_text"]
    pointer = route_task.STEER_REQUEST_POINTER.format(
        repo=REPO.resolve().as_posix(), task_id=TASK_ID)
    assert pointer not in entry["lean_text"]
    # With ROUTE_TEXT_MAX=8000 the clamp engages but the degenerate zone (pointer
    # dropped) is not reached for plain routes — the clamp keeps the pointer.
    # The key semantic: `text` is clamped (no full request), `lean_text` is not.
    assert long_request.strip() not in entry["text"]
    assert pointer in entry["text"], "clamped text must carry the pointer"


def test_attachments_dir_listing_excludes_audio_and_tmp(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    task_dir = tmp_path / "voice-inbox" / "files" / "vi-aaaaaaaaaaaa"
    task_dir.mkdir(parents=True)
    (task_dir / "b.mp4").write_bytes(b"x")
    (task_dir / "a.png").write_bytes(b"x")
    (task_dir / "audio.webm").write_bytes(b"x")
    (task_dir / "tmp-partial.attach").write_bytes(b"x")
    (task_dir / "subdir").mkdir()
    paths = route_task.task_attachment_paths(str(task_dir))
    assert [p.replace("\\", "/").rsplit("/", 1)[1] for p in paths] == ["a.png", "b.mp4"]
    assert all(p.startswith(str(task_dir).replace("\\", "/")) for p in paths)


def test_attachments_dir_listing_excludes_transcribe_attempts_sidecar(tmp_path, monkeypatch):
    """The auto-written transcribe-attempts.jsonl diagnostic is not an operator
    attachment: listing it starves the conversation briefing of budget."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    task_dir = tmp_path / "voice-inbox" / "files" / "vi-aaaaaaaaaaaa"
    task_dir.mkdir(parents=True)
    (task_dir / "transcribe-attempts.jsonl").write_text("{}\n")
    (task_dir / "Transcribe-Attempts.JSONL.bak").write_text("keep: not the exact name")
    (task_dir / "a.png").write_bytes(b"x")
    names = [p.rsplit("/", 1)[1] for p in route_task.task_attachment_paths(str(task_dir))]
    assert names == ["Transcribe-Attempts.JSONL.bak", "a.png"]
    (task_dir / "Transcribe-Attempts.JSONL.bak").unlink()
    assert [p.rsplit("/", 1)[1] for p in route_task.task_attachment_paths(str(task_dir))] == ["a.png"]

    only = tmp_path / "voice-inbox" / "files" / "vi-bbbbbbbbbbbb"
    only.mkdir(parents=True)
    (only / "TRANSCRIBE-ATTEMPTS.jsonl").write_text("{}\n")  # case-insensitive
    assert route_task.task_attachment_paths(str(only)) == []
    assert route_task.build_attachments_segment(route_task.attachments_display_paths(str(only))) ==         route_task.build_attachments_segment([])


def test_route_voice_followup_with_sidecar_keeps_conversation_briefing(tmp_path, monkeypatch):
    """E2E regression: a voice follow-up whose files dir holds only the
    system transcribe-attempts.jsonl must still carry the conversation
    briefing. Before the fix the sidecar was listed as 'Attachments (1)' and
    its ~215 chars pushed the briefing budget below the minimum, so the
    briefing was silently dropped."""
    # A SHORT PA_HOME (like the real ~/.pa): the briefing's runnable lookup line embeds
    # the ledger path, and pytest's deep tmp_path alone would starve the budget.
    home = Path(tempfile.mkdtemp())
    try:
        _route_voice_followup_with_sidecar(home, monkeypatch)
    finally:
        shutil.rmtree(home, ignore_errors=True)


def _route_voice_followup_with_sidecar(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    parent_id = "vi-" + "11" * 6
    seed_task(db_path, task_id=parent_id, state="done", source="voice",
              request_text="Find me a good used car under ten lakhs",
              created_at="2026-09-01T00:00:00.000Z",
              result_summary="Three shortlisted options.")
    seed_task(db_path, task_id=TASK_ID, state="received", source="voice",
              request_text="Okay and which of those three has the lowest yearly running cost, fuel and service",
              device_os="Android", device_install="app",
              device_timezone="Asia/Calcutta", device_locale="en-IN")
    task_dir = tmp_path / "voice-inbox" / "files" / TASK_ID
    task_dir.mkdir(parents=True)
    (task_dir / "transcribe-attempts.jsonl").write_text('{"attempt": 1, "ok": true}\n' * 3)
    seed_topics(tmp_path)

    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "follow-up on the car search", "--continues", parent_id,
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    text = read_queue(tmp_path)[0]["text"]
    assert "Conversation so far (" in text
    assert "Full turn-by-turn record: sqlite3" in text
    assert "Attachments (" not in text
    assert "transcribe-attempts" not in text
    assert "Asked from the operator's device: Android" in text


def test_attachments_dir_overflow_caps_at_ten_paths(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    task_dir = tmp_path / "voice-inbox" / "files" / "vi-aaaaaaaaaaaa"
    task_dir.mkdir(parents=True)
    for i in range(12):
        (task_dir / f"f{i:02d}.png").write_bytes(b"x")
    display = route_task.attachments_display_paths(str(task_dir))
    assert len(display) == 11
    assert display[-1] == f"… and 2 more in {str(task_dir).replace(chr(92), '/')}"
    segment = route_task.build_attachments_segment(display)
    assert segment.startswith("Attachments (11): ")
    assert segment.startswith("Attachments (11): " + "; ".join(display[:10]))
    assert segment.count("; ") == 11  # 10 join separators + "; audio" in the pinned suffix


def test_route_task_with_attachments_on_disk(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_task(db_path, task_id=TASK_ID, state="received")
    seed_topics(tmp_path)
    task_dir = tmp_path / "voice-inbox" / "files" / TASK_ID
    task_dir.mkdir(parents=True)
    (task_dir / "shot.png").write_bytes(b"x")
    (task_dir / "note.mp4").write_bytes(b"x")
    (task_dir / "audio.webm").write_bytes(b"x")
    (task_dir / "tmp-partial.attach").write_bytes(b"x")

    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "reports fit here", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr

    entries = read_queue(tmp_path)
    assert len(entries) == 1
    seg_paths = [
        str(task_dir / "note.mp4").replace("\\", "/"),
        str(task_dir / "shot.png").replace("\\", "/"),
    ]
    golden = dict(task_id=TASK_ID, reason="reports fit here", request_text=REQUEST_TEXT,
                  repo=REPO.resolve().as_posix(), briefing="", framing="",
                  device_segment="",
                  work_contract=route_task.ORIGINAL_WORK_CONTRACT, **OPERATOR_SLOT_KWARGS)
    # WP-2 degenerate-base rule (2026-10-19): the route drops the attachments
    # segment when the base cannot fit the briefing floor. Mirror that gate
    # with the same module functions and the same inputs the subprocess saw,
    # so the expectation follows the floor for ANY tmp path length.
    segment = route_task.build_attachments_segment(seg_paths)
    # floor=0 mirrors the script (2026-11-03 red8): this fixture's
    # conversation has no prior turns, so the script passes the no-reserve
    # floor and the clamp never fires here.
    base_with, _ = route_task.build_route_base(
        TASK_ID, "reports fit here", REQUEST_TEXT, REPO.resolve().as_posix(),
        "", segment, "", conversation_id=TASK_ID,
        ledger_path_str=str(db_path).replace("\\", "/"), floor=0)
    floor = route_task.conversation_briefing_floor(TASK_ID, str(db_path).replace("\\", "/"))
    dropped = min(route_task.CONVERSATION_BRIEFING_MAX,
                  route_task.ROUTE_TEXT_MAX - len(base_with)) < floor
    expected = EXPECTED_TARGET_TEXT.format(
        **golden, attachments="" if dropped else segment)
    assert entries[0]["text"] == expected
    assert ("Attachments (2): " in entries[0]["text"]) is not dropped


def test_route_attachments_dropped_when_base_cannot_fit_briefing_floor(tmp_path, monkeypatch):
    """WP-2 degenerate-base rule (2026-10-19): when the rendered base cannot
    fit the conversation-briefing floor, the attachments segment is dropped so
    the briefing block can ride. Driven through a tiny route-text ceiling via
    build_route_base's own inputs so the gate fires deterministically."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_task(db_path, task_id=TASK_ID, state="received")
    seed_topics(tmp_path)
    task_dir = tmp_path / "voice-inbox" / "files" / TASK_ID
    task_dir.mkdir(parents=True)
    (task_dir / "shot.png").write_bytes(b"x")

    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "reports fit here", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr

    entry = read_queue(tmp_path)[0]
    # The gate must have fired for this fixture: prove the fixture is inside
    # the drop region before pinning the drop (a check that cannot fail is
    # inert — here the floor is enormous next to the ceiling by construction).
    segment = route_task.build_attachments_segment(
        [str(task_dir / "shot.png").replace("\\", "/")])
    # floor=0 mirrors the script (2026-11-03 red8): self-rooted fixture, no
    # prior turns, no clamp reserve.
    base_with, _ = route_task.build_route_base(
        TASK_ID, "reports fit here", REQUEST_TEXT, REPO.resolve().as_posix(),
        "", segment, "", conversation_id=TASK_ID,
        ledger_path_str=str(db_path).replace("\\", "/"), floor=0)
    floor = route_task.conversation_briefing_floor(TASK_ID, str(db_path).replace("\\", "/"))
    assert min(route_task.CONVERSATION_BRIEFING_MAX,
               route_task.ROUTE_TEXT_MAX - len(base_with)) < floor
    assert "Attachments (" not in entry["text"]
    assert "shot.png" not in entry["text"]


def test_route_attachments_dropped_when_base_cannot_fit_briefing_floor(tmp_path, monkeypatch):
    """WP-2 degenerate-base rule (2026-10-19): when the rendered base cannot
    fit the conversation-briefing floor, the attachments segment is dropped so
    the briefing block can ride. Pinned with a tiny route-text ceiling so the
    gate fires deterministically regardless of tmp path length."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    monkeypatch.setenv("PA_ROUTE_TEXT_MAX", "10")
    monkeypatch.setattr(route_task, "ROUTE_TEXT_MAX", 10)
    db_path = make_ledger(tmp_path)
    seed_task(db_path, task_id=TASK_ID, state="received")
    seed_topics(tmp_path)
    task_dir = tmp_path / "voice-inbox" / "files" / TASK_ID
    task_dir.mkdir(parents=True)
    (task_dir / "shot.png").write_bytes(b"x")

    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "reports fit here", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr

    entry = read_queue(tmp_path)[0]
    assert "Attachments (" not in entry["text"]
    assert "shot.png" not in entry["text"]


def test_route_feedback_no_title(tmp_path, monkeypatch):
    """No conversation_meta row → the framing renders in the no-title form."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_task(db_path, task_id="vi-aaaaaaaaaaaa", conversation_id="vi-aaaaaaaaaaaa",
              state="done", created_at="2026-09-01T00:00:00.000Z")
    seed_task(db_path, task_id=TASK_ID, state="received",
              feedback_about="vi-aaaaaaaaaaaa")
    seed_topics(tmp_path)

    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "reports fit here", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr

    entries = read_queue(tmp_path)
    assert len(entries) == 1
    # Dispatch primacy (2026-10-19): the request text leads; the briefing
    # follows, and the feedback framing sits between the briefing's foot and
    # the surface sentence.
    text = entries[0]["text"]
    assert text.startswith("Summarize the Q3 report. ")
    assert "Conversation so far (vi-aaaaaaaaaaaa): 1 earlier turn(s), oldest first." in text
    assert text.index("Summarize the Q3 report.") < text.index("Conversation so far")
    assert "(operator feedback about voice-inbox conversation vi-aaaaaaaaaaaa)" in text
    assert "[Voice task vi-abababababab routed from inbox — reason: reports fit here] This task arrives" in text


def test_route_nonfeedback_has_no_framing(tmp_path, monkeypatch):
    """A normal (non-feedback) task's routed text carries NO framing at all —
    the framing slot renders '' when feedback_about is NULL."""
    make_case(tmp_path, monkeypatch)
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "reports fit here", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    entry = read_queue(tmp_path)[0]
    assert "operator feedback" not in entry["text"]


def test_feedback_bracket_regex_discriminates(tmp_path, monkeypatch):
    """Known-bad persistence (§4.8): the real framing render is never in a
    `[Voice …]` bracketed form — and the negative regex is proven to
    discriminate by feeding it the bracketed twin, which MUST match."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_task(db_path, task_id="vi-aaaaaaaaaaaa", conversation_id="vi-aaaaaaaaaaaa",
              state="done", created_at="2026-09-01T00:00:00.000Z")
    seed_task(db_path, task_id=TASK_ID, state="received",
              feedback_about="vi-aaaaaaaaaaaa")
    seed_conversation_meta(db_path, "vi-aaaaaaaaaaaa", title="T")
    seed_topics(tmp_path)

    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "reports fit here", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr

    text = read_queue(tmp_path)[0]["text"]
    paren = route_task.build_feedback_framing("vi-aaaaaaaaaaaa", "T", "conversation")
    assert paren in text
    assert re.search(r"\[Voice[^\]\n]*vi-[0-9a-f]{12}[^\]\n]*operator feedback",
                     text) is None
    bracketed = text.replace(paren, "[Voice task vi-aaaaaaaaaaaa operator feedback]")
    assert re.search(r"\[Voice[^\]\n]*vi-[0-9a-f]{12}[^\]\n]*operator feedback",
                     bracketed) is not None


def test_route_feedback_carries_referenced_conversation_briefing(tmp_path, monkeypatch):
    """Feedback about a routed conversation must carry THAT conversation's
    briefing (context) so the worker knows what the feedback is about. The
    routing topic is NOT changed — feedback can be processed in any topic
    the caller chooses. Regression pin for the 2026-09-15 stuck thread:
    'Table wasn't user friendly' feedback had no context, looping 33
    reroutes."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    # The car conversation, already routed to its own topic.
    seed_task(db_path, task_id="vi-aaaaaaaaaaaa", conversation_id="vi-aaaaaaaaaaaa",
              state="done", created_at="2026-09-01T00:00:00.000Z",
              routed_to=f"{CHAT_ID}_9999",
              result_summary="The shortlist with the table.")
    # The feedback task references it.
    seed_task(db_path, task_id=TASK_ID, state="received",
              feedback_about="vi-aaaaaaaaaaaa")
    seed_conversation_meta(db_path, "vi-aaaaaaaaaaaa", title="Used 7-seater shortlist")
    seed_topics(tmp_path)

    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "no existing topic matched by name", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr

    entries = read_queue(tmp_path)
    assert len(entries) == 1
    # The routing topic is the CALLER's --topic, NOT the referenced
    # conversation's topic — feedback can be processed in any topic.
    assert entries[0]["thread_id"] == THREAD_ID
    # The framing line is present (the link to the original conversation).
    assert "(operator feedback about voice-inbox conversation vi-aaaaaaaaaaaa" in entries[0]["text"]
    # The briefing is built from the REFERENCED conversation (vi-aaaaaaaaaaaa,
    # the target_conv re-pointing in route_task.py), not the feedback task's
    # own conversation_id — the regression this test protects. It now carries
    # a lookup reference rather than inlined turns; the lookup line's
    # conversation_id clause must name the referenced conversation.
    assert "Used 7-seater shortlist" in entries[0]["text"]
    assert "Conversation so far (vi-aaaaaaaaaaaa)" in entries[0]["text"]
    assert "conversation_id = 'vi-aaaaaaaaaaaa' ORDER BY created_at ASC" in entries[0]["text"]
    assert f"conversation_id = '{TASK_ID}'" not in entries[0]["text"]


def test_route_feedback_unrouted_reference_uses_caller_topic(tmp_path, monkeypatch):
    """When the referenced conversation was never routed (no routed_to), the
    feedback falls back to the caller's --topic — same behavior as today."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_task(db_path, task_id="vi-aaaaaaaaaaaa", conversation_id="vi-aaaaaaaaaaaa",
              state="done", created_at="2026-09-01T00:00:00.000Z",
              routed_to=None)
    seed_task(db_path, task_id=TASK_ID, state="received",
              feedback_about="vi-aaaaaaaaaaaa")
    seed_conversation_meta(db_path, "vi-aaaaaaaaaaaa", title="Unrouted conv")
    seed_topics(tmp_path)

    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "no existing topic matched by name", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr

    entries = read_queue(tmp_path)
    assert len(entries) == 1
    assert entries[0]["thread_id"] == THREAD_ID


# ---------------------------------------------------------------------------
# Conversation forks (schema v30, 2026-12-07): a fork's FIRST turn is a normal
# work order briefed from its PARENT conversation, framed with
# FORK_TURN_CONTRACT in the {framing} slot only (the standing work order
# stays). TS twin pins: sync-twins.test.ts + bridge-writer.test.ts.
# ---------------------------------------------------------------------------


def test_fork_framing_vectors():
    """build_fork_framing's pinned vectors (the bridge-writer.test.ts set,
    plus the self-reroute lookup form folded INTO the parenthetical)."""
    assert route_task.build_fork_framing("vi-abcdef123456", "ACS pack") == (
        '(this conversation was forked by the operator from voice-inbox'
        ' conversation vi-abcdef123456, "ACS pack")')
    assert route_task.build_fork_framing("vi-abcdef123456", None) == (
        "(this conversation was forked by the operator from voice-inbox"
        " conversation vi-abcdef123456)")
    assert route_task.build_fork_framing("vi-abcdef123456", 'Say "hi"  <again>') == (
        '(this conversation was forked by the operator from voice-inbox'
        ' conversation vi-abcdef123456, "Say \'hi\' <again>")')
    assert route_task.build_fork_framing(
        "vi-aaaaaaaaaaaa", "T", "Full record: sqlite3 x\n") == (
        '(this conversation was forked by the operator from voice-inbox'
        ' conversation vi-aaaaaaaaaaaa, "T"; that conversation\'s record:'
        ' Full record: sqlite3 x)')


def test_fork_framing_text_max():
    """The fork contract appears ONCE (framing only), so it earns back its own
    bytes and the {work_contract} slot keeps the standing order."""
    framing = (route_task.build_fork_framing("vi-aaaaaaaaaaaa", "T")
               + " " + route_task.FORK_TURN_CONTRACT)
    assert (route_task.route_text_max_for_framing(framing)
            == route_task.ROUTE_TEXT_MAX + len(route_task.FORK_TURN_CONTRACT))
    assert route_task.work_contract_for_framing(framing) == route_task.ORIGINAL_WORK_CONTRACT


def test_forked_from_of(tmp_path):
    """forked_from_of: the fork lineage reads only on a fork conversation's
    ROOT task and fail-opens to '' on a ledger without the column."""
    monkeypatch_free_db = make_ledger(tmp_path)
    seed_task(monkeypatch_free_db, task_id="vi-aaaaaaaaaaaa",
              conversation_id="vi-aaaaaaaaaaaa", state="done")
    seed_task(monkeypatch_free_db, task_id="vi-bbbbbbbbbbbb",
              conversation_id="vi-aaaaaaaaaaaa", state="done")
    seed_conversation_meta(monkeypatch_free_db, "vi-aaaaaaaaaaaa", title="parent")
    db_path = monkeypatch_free_db
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    with conn:
        conn.execute(
            "UPDATE conversation_meta SET forked_from = 'vi-999999999999'"
            " WHERE conversation_id = 'vi-aaaaaaaaaaaa'")
    root = dict(conn.execute(
        "SELECT * FROM tasks WHERE task_id = 'vi-aaaaaaaaaaaa'").fetchone())
    later = dict(conn.execute(
        "SELECT * FROM tasks WHERE task_id = 'vi-bbbbbbbbbbbb'").fetchone())
    assert route_task.forked_from_of(conn, root) == "vi-999999999999"
    assert route_task.forked_from_of(conn, later) == ""
    conn.close()
    # A ledger whose conversation_meta lacks the column reads '' (never a
    # crash): ALTER it off a copy — the fail-open a pre-v30 ledger exercises.
    legacy_path = tmp_path / "legacy" / "voice-inbox"
    legacy_path.mkdir(parents=True)
    legacy_db = legacy_path / "ledger.sqlite"
    shutil.copyfile(db_path, legacy_db)
    conn2 = sqlite3.connect(legacy_db)
    conn2.row_factory = sqlite3.Row
    conn2.execute("ALTER TABLE conversation_meta DROP COLUMN forked_from")
    row = conn2.execute(
        "SELECT * FROM tasks WHERE task_id = 'vi-aaaaaaaaaaaa'").fetchone()
    assert route_task.forked_from_of(conn2, dict(row)) == ""
    conn2.close()


def _seed_fork_fixture(db_path: Path) -> None:
    """The shared fork fixture: parent conversation vi-aaaaaaaaaaaa (done root
    + title) and the routed task as a self-rooted fork conversation whose meta
    row names the parent via forked_from."""
    seed_task(db_path, task_id="vi-aaaaaaaaaaaa",
              conversation_id="vi-aaaaaaaaaaaa", state="done",
              created_at="2026-09-01T00:00:00.000Z")
    seed_conversation_meta(db_path, "vi-aaaaaaaaaaaa", title="Strava caption")
    seed_task(db_path, task_id=TASK_ID, state="received")
    seed_conversation_meta(db_path, TASK_ID)
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "UPDATE conversation_meta SET forked_from = 'vi-aaaaaaaaaaaa'"
            " WHERE conversation_id = ?", (TASK_ID,))
    conn.close()


def test_route_fork_root_framing(tmp_path, monkeypatch):
    """A fork conversation's root task routes as a NORMAL work order framed
    from its PARENT conversation (framing + FORK_TURN_CONTRACT in the framing
    slot, standing work order kept, the parent's briefing, no lean_text)."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    _seed_fork_fixture(db_path)
    seed_topics(tmp_path)

    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "reports fit here", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr

    entries = read_queue(tmp_path)
    assert len(entries) == 1
    framing = (route_task.build_fork_framing("vi-aaaaaaaaaaaa", "Strava caption")
               + " " + route_task.FORK_TURN_CONTRACT)
    attachments = route_task.build_attachments_segment(
        route_task.attachments_display_paths(
            os.path.join(route_task.pa_home(), "voice-inbox", "files", TASK_ID)))
    briefing = _expected_route_briefing(
        db_path, "vi-aaaaaaaaaaaa", task_id=TASK_ID,
        reason="reports fit here", request_text=REQUEST_TEXT,
        framing=framing, attachments=attachments, device_segment="")
    expected = EXPECTED_TARGET_TEXT.format(
        task_id=TASK_ID, reason="reports fit here", request_text=REQUEST_TEXT,
        repo=REPO.resolve().as_posix(), briefing=briefing, framing=framing,
        attachments=attachments, device_segment="",
        work_contract=route_task.ORIGINAL_WORK_CONTRACT, **OPERATOR_SLOT_KWARGS)
    assert entries[0]["text"] == expected
    assert "Conversation so far (vi-aaaaaaaaaaaa)" in entries[0]["text"]
    assert route_task.FEEDBACK_TURN_CONTRACT not in entries[0]["text"]
    assert "lean_text" not in entries[0]


def test_route_fork_root_is_not_feedback_shaped(tmp_path, monkeypatch):
    """A fork root whose request text is feedback-shaped still routes as a
    fork: the fork framing wins over the unmarked feedback shape and the
    standing work order stays."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    _seed_fork_fixture(db_path)
    shaped = "the feedback on this conversation was wrong"
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute("UPDATE tasks SET request_text = ? WHERE task_id = ?",
                     (shaped, TASK_ID))
    conn.close()
    seed_topics(tmp_path)

    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "reports fit here", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr

    entries = read_queue(tmp_path)
    assert len(entries) == 1
    framing = (route_task.build_fork_framing("vi-aaaaaaaaaaaa", "Strava caption")
               + " " + route_task.FORK_TURN_CONTRACT)
    attachments = route_task.build_attachments_segment(
        route_task.attachments_display_paths(
            os.path.join(route_task.pa_home(), "voice-inbox", "files", TASK_ID)))
    briefing = _expected_route_briefing(
        db_path, "vi-aaaaaaaaaaaa", task_id=TASK_ID,
        reason="reports fit here", request_text=shaped,
        framing=framing, attachments=attachments, device_segment="")
    expected = EXPECTED_TARGET_TEXT.format(
        task_id=TASK_ID, reason="reports fit here", request_text=shaped,
        repo=REPO.resolve().as_posix(), briefing=briefing, framing=framing,
        attachments=attachments, device_segment="",
        work_contract=route_task.ORIGINAL_WORK_CONTRACT, **OPERATOR_SLOT_KWARGS)
    assert entries[0]["text"] == expected
    assert route_task.FEEDBACK_TURN_CONTRACT not in entries[0]["text"]


def test_route_fork_follow_up_is_an_ordinary_turn(tmp_path, monkeypatch):
    """A LATER turn of a fork conversation (task_id != conversation_id,
    --continues the fork root) is an ordinary turn: its OWN conversation's
    briefing, standing work order, no fork framing."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    # The fork root, already dispatched and done.
    seed_task(db_path, task_id=TASK_ID, conversation_id=TASK_ID, state="done",
              request_text="parent request",
              created_at="2026-09-01T00:00:00.000Z", routed_to=TOPIC_KEY)
    seed_conversation_meta(db_path, TASK_ID)
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "UPDATE conversation_meta SET forked_from = 'vi-aaaaaaaaaaaa'"
            " WHERE conversation_id = ?", (TASK_ID,))
    conn.close()
    follow_id = "vi-cccccccccccc"
    seed_task(db_path, task_id=follow_id, conversation_id=TASK_ID,
              state="received")
    seed_topics(tmp_path)

    proc = run_script("route_task.py", "--task", follow_id, "--topic", TOPIC_KEY,
                      "--reason", "reports fit here", "--continues", TASK_ID,
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr

    entries = read_queue(tmp_path)
    assert len(entries) == 1
    attachments = route_task.build_attachments_segment(
        route_task.attachments_display_paths(
            os.path.join(route_task.pa_home(), "voice-inbox", "files", follow_id)))
    briefing = _expected_route_briefing(
        db_path, TASK_ID, task_id=follow_id,
        reason="reports fit here", request_text=REQUEST_TEXT,
        framing="", attachments=attachments, device_segment="")
    expected = EXPECTED_TARGET_TEXT.format(
        task_id=follow_id, reason="reports fit here", request_text=REQUEST_TEXT,
        repo=REPO.resolve().as_posix(), briefing=briefing, framing="",
        attachments=attachments, device_segment="",
        work_contract=route_task.ORIGINAL_WORK_CONTRACT, **OPERATOR_SLOT_KWARGS)
    assert entries[0]["text"] == expected
    assert route_task.FORK_TURN_CONTRACT not in entries[0]["text"]
    assert route_task.FEEDBACK_TURN_CONTRACT not in entries[0]["text"]


# ---------------------------------------------------------------------------
# task_blocker_ask.py — blocker escalation (screenshot attach + question card,
# 2026-09-14). The script never opens the ledger: the copy into the task's
# files dir IS the registration (the app lists attachments from that
# directory), and the request goes through the real `task_input.py create`
# as a subprocess — the ONLY creator, its refusals relayed verbatim.
# ---------------------------------------------------------------------------


def blocker_screenshot(tmp_path: Path) -> Path:
    shot = tmp_path / "page.png"
    shot.write_bytes(b"\x89PNG-blocker-evidence")
    return shot


def test_blocker_ask_attaches_and_creates_choice(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    shot = blocker_screenshot(tmp_path)
    proc = run_script(
        "task_blocker_ask.py", "--task", TASK_ID, "--screenshot", str(shot),
        "--prompt", "The sign-in page wants a password — which account?",
        "--options", "Personal|Work", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["ok"] is True
    assert payload["kind"] == "choice"
    assert payload["task_state"] == "awaiting_input"

    # The copy is the registration: stored under files/<task_id>/, blocker-
    # prefixed (never a reserved audio.*/tmp-* name), byte-identical to the
    # source screenshot.
    task_dir = tmp_path / "voice-inbox" / "files" / TASK_ID
    stored_path = Path(payload["attachment_path"])
    assert stored_path.parent == task_dir
    assert payload["attachment"].startswith("blocker-")
    assert stored_path.read_bytes() == shot.read_bytes()

    # The request is real: the ledger row, the state move and the event were
    # all written by the child task_input.py create.
    request = fetch_one(db_path, "SELECT * FROM input_requests WHERE request_id = ?",
                        (payload["request_id"],))
    assert request["task_id"] == TASK_ID
    assert request["kind"] == "choice"
    assert json.loads(request["params_json"]) == {"options": ["Personal", "Work"]}
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["state"] == "awaiting_input"
    event = fetch_one(db_path, "SELECT * FROM events WHERE task_id = ?", (TASK_ID,))
    assert event["kind"] == "task.input_needed"
    assert json.loads(event["payload_json"]) == {"request_id": payload["request_id"],
                                                 "kind": "choice"}


def test_blocker_ask_defaults_to_text_and_deconflicts(tmp_path, monkeypatch):
    """No --options -> a free-text answer field; a second ask with the same
    screenshot name de-conflicts to -2 (storedAttachmentName's loop)."""
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    shot = blocker_screenshot(tmp_path)
    proc = run_script("task_blocker_ask.py", "--task", TASK_ID, "--screenshot", str(shot),
                      "--prompt", "The consent dialog is up — proceed?", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    first = out_json(proc)
    assert first["kind"] == "text"
    assert first["attachment"] == "blocker-page.png"

    # The answer lands (the API's answer path, simulated) so a second ask is
    # legal from running, then the same-named screenshot is escalated again.
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "UPDATE input_requests SET status = 'answered', answer_pointer = ?, answered_at = ?"
            " WHERE request_id = ?", ("p/ath", iso_now(), first["request_id"]))
        conn.execute("UPDATE tasks SET state = 'running', updated_at = ? WHERE task_id = ?",
                     (iso_now(), TASK_ID))
    conn.close()
    proc = run_script("task_blocker_ask.py", "--task", TASK_ID, "--screenshot", str(shot),
                      "--prompt", "It is asking again — proceed?", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    second = out_json(proc)
    assert second["attachment"] == "blocker-page-2.png"
    task_dir = tmp_path / "voice-inbox" / "files" / TASK_ID
    assert (task_dir / "blocker-page.png").exists()
    assert (task_dir / "blocker-page-2.png").exists()
    request = fetch_one(db_path, "SELECT kind, params_json FROM input_requests"
                        " WHERE request_id = ?", (second["request_id"],))
    assert request["kind"] == "text"
    assert json.loads(request["params_json"]) == {}


def test_blocker_ask_missing_screenshot_fails_clean(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_blocker_ask.py", "--task", TASK_ID,
                      "--screenshot", str(tmp_path / "nope.png"),
                      "--prompt", "p", pa_home=tmp_path)
    expect_fail(proc, "screenshot not found")
    assert not (tmp_path / "voice-inbox" / "files" / TASK_ID).exists()
    assert fetch_all(db_path, "SELECT * FROM input_requests") == []
    assert fetch_all(db_path, "SELECT * FROM events") == []


def test_blocker_ask_rejects_bad_options_before_any_side_effect(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_blocker_ask.py", "--task", TASK_ID,
                      "--screenshot", str(tmp_path / "nope.png"),
                      "--prompt", "p", "--options", "a|b|c|d|e|f|g", pa_home=tmp_path)
    expect_fail(proc, "1..6")
    assert not (tmp_path / "voice-inbox" / "files" / TASK_ID).exists()


def test_blocker_ask_create_refusal_keeps_evidence_and_relays(tmp_path, monkeypatch):
    """A create refusal (here: wrong state) is relayed verbatim and the
    screenshot copy deliberately stays — the evidence of the blocked page."""
    db_path = make_case(tmp_path, monkeypatch, task_state="received")
    shot = blocker_screenshot(tmp_path)
    proc = run_script("task_blocker_ask.py", "--task", TASK_ID, "--screenshot", str(shot),
                      "--prompt", "p", pa_home=tmp_path)
    expect_fail(proc, "created from running")
    task_dir = tmp_path / "voice-inbox" / "files" / TASK_ID
    assert [entry.name for entry in task_dir.iterdir()] == ["blocker-page.png"]
    assert fetch_all(db_path, "SELECT * FROM input_requests") == []
    assert fetch_all(db_path, "SELECT * FROM events") == []


# ---------------------------------------------------------------------------
# P5: --structured per-type item fields (task_complete.py)
# ---------------------------------------------------------------------------

def test_structured_item_fields_accept():
    """The P5 conventions validate when present — permissive fields, never
    required (unknown fields still pass)."""
    ok = [
        {"type": "listing", "items": [{"name": "a", "summary": "s"}]},
        {"type": "listing", "items": [{"name": "a", "description": "d"}]},
        {"type": "guide", "items": [{"name": "s1", "done": True},
                                    {"name": "s2", "done": False}]},
        {"type": "guide", "items": [{"name": "s", "points": ["a", "b"]}]},
        {"type": "summary", "items": [{"name": "sec", "points": ["p"],
                                       "attributes": {"k": "v"}}]},
        {"type": "guide", "items": [{"name": "a", "points": []}]},
        {"type": "guide", "items": [{"name": "a", "bogus": 5}]},
    ]
    for payload in ok:
        assert _structured_error(payload) == "ok", payload


def test_structured_item_fields_reject():
    bad = [
        ({"type": "listing", "items": [{"name": "a", "summary": 5}]},
         "summary must be a string"),
        ({"type": "listing", "items": [{"name": "a", "description": ["x"]}]},
         "description must be a string"),
        ({"type": "guide", "items": [{"name": "a", "points": "nope"}]},
         "points must be an array"),
        ({"type": "guide", "items": [{"name": "a", "points": ["ok", 3]}]},
         "points[1] must be a non-empty string"),
        ({"type": "guide", "items": [{"name": "a", "points": [" "]}]},
         "points[0] must be a non-empty string"),
        ({"type": "guide", "items": [{"name": "a", "done": "yes"}]},
         "done must be a boolean"),
    ]
    for payload, fragment in bad:
        err = _structured_error(payload)
        assert fragment in str(err), (payload, err)


# ---------------------------------------------------------------------------
# task_request.py (2026-09-16)
# ---------------------------------------------------------------------------

RAW = "umm so book the uh dentist for friday"


def _transcribe_first(tmp_path: Path) -> None:
    proc = run_script("task_transcribe.py", "--task", TASK_ID, "--transcript", RAW,
                       pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr


def test_task_request_show_prints_state_transcript_and_request_text(tmp_path, monkeypatch):
    db_path = make_voice_case(tmp_path, monkeypatch)
    _transcribe_first(tmp_path)
    proc = run_script("task_request.py", "show", "--task", TASK_ID, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload == {"ok": True, "task_id": TASK_ID, "state": "received", "source": "voice",
                        "transcript": RAW, "request_text": RAW}


def test_task_request_show_missing_task_fails(tmp_path, monkeypatch):
    make_voice_case(tmp_path, monkeypatch)
    proc = run_script("task_request.py", "show", "--task", "vi-" + "ee" * 6, pa_home=tmp_path)
    expect_fail(proc, "task not found")


def test_task_request_clean_rewrites_request_text_and_keeps_transcript_immutable(tmp_path, monkeypatch):
    db_path = make_voice_case(tmp_path, monkeypatch)
    _transcribe_first(tmp_path)
    proc = run_script("task_request.py", "clean", "--task", TASK_ID,
                       "--text", "Book the dentist for Friday", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["changed"] is True
    row = fetch_one(db_path, "SELECT request_text, transcript FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert row["request_text"] == "Book the dentist for Friday"
    assert row["transcript"] == RAW


def test_task_request_clean_bumps_updated_at_and_writes_no_event(tmp_path, monkeypatch):
    db_path = make_voice_case(tmp_path, monkeypatch)
    _transcribe_first(tmp_path)
    before = fetch_one(db_path, "SELECT updated_at FROM tasks WHERE task_id = ?", (TASK_ID,))
    before_events = len(fetch_all(db_path, "SELECT * FROM events WHERE task_id = ?", (TASK_ID,)))
    time.sleep(0.01)
    proc = run_script("task_request.py", "clean", "--task", TASK_ID,
                       "--text", "Book the dentist for Friday", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    after_events = len(fetch_all(db_path, "SELECT * FROM events WHERE task_id = ?", (TASK_ID,)))
    after = fetch_one(db_path, "SELECT updated_at FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert after_events == before_events
    assert after["updated_at"] != before["updated_at"]


def test_task_request_clean_refuses_non_received_states(tmp_path, monkeypatch):
    # (a) not yet transcribed: still sitting in transcribing
    db_path = make_voice_case(tmp_path, monkeypatch)
    proc = run_script("task_request.py", "clean", "--task", TASK_ID,
                       "--text", "Book the dentist for Friday", pa_home=tmp_path)
    expect_fail(proc, "valid only from received")
    row = fetch_one(db_path, "SELECT request_text FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert row["request_text"] == task_transcribe.VOICE_PLACEHOLDER

    # (b) fresh home: transcribed then routed, so clean is refused post-routing
    fresh_home = tmp_path / "fresh"
    fresh_home.mkdir()
    monkeypatch.setenv("PA_HOME", str(fresh_home))
    fresh_db_path = make_ledger(fresh_home)
    seed_task(fresh_db_path, source="voice", state="transcribing",
              request_text=task_transcribe.VOICE_PLACEHOLDER)
    seed_topics(fresh_home)
    proc = run_script("task_transcribe.py", "--task", TASK_ID, "--transcript", RAW,
                       pa_home=fresh_home)
    assert proc.returncode == 0, proc.stderr
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                       "--reason", "fits", pa_home=fresh_home)
    assert proc.returncode == 0, proc.stderr
    proc = run_script("task_request.py", "clean", "--task", TASK_ID,
                       "--text", "Book the dentist for Friday", pa_home=fresh_home)
    expect_fail(proc, "valid only from received")
    row = fetch_one(fresh_db_path, "SELECT request_text FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert row["request_text"] == RAW


def test_task_request_clean_refuses_text_tasks(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch, task_state="received")
    proc = run_script("task_request.py", "clean", "--task", TASK_ID,
                       "--text", "cleaned", pa_home=tmp_path)
    expect_fail(proc, "valid only for voice tasks")


def test_task_request_clean_refuses_blank_text(tmp_path, monkeypatch):
    make_voice_case(tmp_path, monkeypatch)
    _transcribe_first(tmp_path)
    proc = run_script("task_request.py", "clean", "--task", TASK_ID,
                       "--text", "   ", pa_home=tmp_path)
    assert proc.returncode == 2, proc.stderr
    assert "must be a non-empty string" in proc.stderr


def test_task_request_clean_refuses_growth_past_the_cap(tmp_path, monkeypatch):
    db_path = make_voice_case(tmp_path, monkeypatch)
    _transcribe_first(tmp_path)
    text = "x" * (2 * len(RAW) + 201)
    proc = run_script("task_request.py", "clean", "--task", TASK_ID,
                       "--text", text, pa_home=tmp_path)
    expect_fail(proc, "cleanup must not add content")
    row = fetch_one(db_path, "SELECT request_text FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert row["request_text"] == RAW


def test_task_request_clean_unchanged_text_writes_nothing(tmp_path, monkeypatch):
    db_path = make_voice_case(tmp_path, monkeypatch)
    _transcribe_first(tmp_path)
    before = fetch_one(db_path, "SELECT updated_at FROM tasks WHERE task_id = ?", (TASK_ID,))
    time.sleep(0.01)
    proc = run_script("task_request.py", "clean", "--task", TASK_ID,
                       "--text", RAW, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["changed"] is False
    after = fetch_one(db_path, "SELECT updated_at FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert after["updated_at"] == before["updated_at"]


def test_task_request_clean_accepts_a_value_starting_with_a_dash(tmp_path, monkeypatch):
    db_path = make_voice_case(tmp_path, monkeypatch)
    _transcribe_first(tmp_path)
    text = "-5 degrees is the Friday forecast"
    proc = run_script("task_request.py", "clean", "--task", TASK_ID,
                       "--text", text, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["changed"] is True
    row = fetch_one(db_path, "SELECT request_text FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert row["request_text"] == text


def test_task_request_ledger_missing_fails(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    proc = run_script("task_request.py", "show", "--task", TASK_ID, pa_home=tmp_path)
    expect_fail(proc, "ledger missing: start the server first")


# --- phase-4 (2026-09-26): the topic-registry lock constants are hand-synced
# across THREE python writers (route_task.py, rename_topics.py locally, and
# pa/scripts/topic_consolidation.py across the tree boundary — no cross-tree
# import is allowed). The values must interlock with pa's
# topic-registry-lock.ts proper-lockfile DIR lock; a one-file drift breaks
# the mutual exclusion silently, so the pin is textual (behavioral per-file
# tests cannot see a cross-file mismatch).

TOPIC_REGISTRY_LOCK_FILES = [
    SCRIPTS / "route_task.py",
    SCRIPTS / "rename_topics.py",
    REPO / "pa" / "scripts" / "topic_consolidation.py",
]


def test_topic_registry_lock_constants_synced_across_writers():
    for path in TOPIC_REGISTRY_LOCK_FILES:
        text = path.read_text(encoding="utf-8")
        assert re.search(r"^TOPIC_REGISTRY_LOCK_STALE_MS = 5_000\b", text, re.M), \
            f"{path.name}: stale window must stay 5_000 (the TS writers' value)"
        assert re.search(r"^TOPIC_REGISTRY_LOCK_RETRIES = 5\b", text, re.M), \
            f"{path.name}: retry budget must stay 5"
        assert "TOPIC_REGISTRY_LOCK_RETRIES * 3" in text, \
            f"{path.name}: the vanish ceiling RETRIES*3 is missing"
        assert ".lock" in text, \
            f"{path.name}: the '<registry>.lock' DIR lock shape is missing"


# ---------------------------------------------------------------------------
# Chase-up detector (WP-3, vi-visibility wave 2026-10-15): a status-shaped
# turn ("status", "any update", …) JOINS a conversation and forces a progress
# report — it never supersedes-cancels anything. Detection is EXACT-match
# after normalization in BOTH twins (scripts/route_task.py's
# is_status_chase_text + src/status-chase.ts, pinned list-equal by
# sync-twins.test.ts); a near-miss like "update my calendar" must never match.
# ---------------------------------------------------------------------------


def _set_request_text(db_path: Path, task_id: str, request_text: str) -> None:
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute("UPDATE tasks SET request_text = ? WHERE task_id = ?",
                     (request_text, task_id))
    conn.close()


def test_chase_route_entry_carries_progress_framing(tmp_path, monkeypatch):
    """A chase-shaped plain-path entry carries the pinned progress framing in
    its {framing} slot; a non-chase entry never does (goldens unaffected)."""
    db_path = make_case(tmp_path, monkeypatch)
    _set_request_text(db_path, TASK_ID, "what is happening")
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "chase", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    entries = read_queue(tmp_path)
    assert len(entries) == 1, entries
    chase_text = entries[0]["text"]
    assert ("The operator asks for a progress update — reply with a short plain-language"
            " status of the running work; do not restart or cancel it, and keep any"
            " question you asked the operator open.") in chase_text, chase_text[:600]

    # Non-chase turn: no chase framing anywhere (fresh isolated case —
    # make_case's ledger mkdir cannot reuse the same tmp_path twice).
    second_home = tmp_path / "non_chase"
    second_home.mkdir()
    make_case(second_home, monkeypatch)
    proc2 = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                       "--reason", "plain", pa_home=second_home)
    assert proc2.returncode == 0, proc2.stderr
    entries2 = read_queue(second_home)
    assert len(entries2) == 1, entries2
    assert "do not restart or cancel it" not in entries2[0]["text"]


# ---------------------------------------------------------------------------
# Feedback-turn contract (2026-10-25, vi-c98d2401f334): a feedback turn is a
# problem report, never a work order — its rendered entry swaps the standing
# "Execute exactly" sentence for FEEDBACK_TURN_CONTRACT (in the {work_contract}
# slot) AND carries the same contract inside the {framing} segment (which the
# lean entry inherits verbatim). Detection: stored feedback_about wins; an
# unmarked feedback-shaped request_text (is_feedback_shaped_text) carries the
# bare contract; anything else keeps today's chase/execute behavior.
# ---------------------------------------------------------------------------


def test_is_feedback_shaped_text_vectors():
    """The shape detector's pinned table: 'feedback' AND a system word, each at
    case-insensitive word boundaries — a resume-review request must NOT match."""
    cases = [
        ("feedback on the thread", True),
        ("When I give feedback on some thread, it starts doing the work "
         "of the thread instead of diagnosing", True),
        ("feedback about the worker output", True),
        ("FEEDBACK on this conversation", True),
        ("some feedback for the prompt", True),
        ("feedback on routing", True),
        ("give me feedback on my resume draft", False),
        ("feedback", False),
        ("the thread needs work", False),
        ("feedbackful thread", False),
        ("is it done?", False),
        ("", False),
        (None, False),
    ]
    for text, expected in cases:
        assert route_task.is_feedback_shaped_text(text) is expected, text


def test_work_contract_for_framing():
    """The slot derives from the framing segment so a caller can never render
    a contract/framing mismatch: feedback framings (which end in the contract)
    get the contract; every other framing gets the standing order."""
    assert (route_task.work_contract_for_framing(route_task.FEEDBACK_TURN_CONTRACT)
            is route_task.FEEDBACK_TURN_CONTRACT)
    assert (route_task.work_contract_for_framing(
        "(operator feedback about voice-inbox conversation vi-aaaaaaaaaaaa) "
        + route_task.FEEDBACK_TURN_CONTRACT) is route_task.FEEDBACK_TURN_CONTRACT)
    assert (route_task.work_contract_for_framing("")
            is route_task.ORIGINAL_WORK_CONTRACT)
    assert (route_task.work_contract_for_framing(route_task.STATUS_CHASE_FRAMING)
            is route_task.ORIGINAL_WORK_CONTRACT)


def test_unmarked_feedback_shaped_route_entry_carries_contract(tmp_path, monkeypatch):
    """Brief case 2: an unmarked voice-note-shaped feedback turn renders the
    bare contract in BOTH slots — and the standing execution order is gone
    (the exact regression reported: the dispatched worker must diagnose, not
    execute the thread's work)."""
    db_path = make_case(tmp_path, monkeypatch)
    _set_request_text(
        db_path, TASK_ID,
        "When I give feedback on some thread, it starts doing the work "
        "of the thread instead of diagnosing")
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "feedback turn", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    entries = read_queue(tmp_path)
    assert len(entries) == 1
    text = entries[0]["text"]
    contract = route_task.FEEDBACK_TURN_CONTRACT
    # Framing segment: bare contract after the request (no parenthetical).
    assert ("instead of diagnosing. " + contract
            + "[Voice task vi-abababababab routed from inbox — reason: feedback turn] This task arrives") in text
    # Work-contract slot: the same contract where the execute order stood.
    assert contract + "Run first:" in text
    # Exactly twice — once per slot.
    assert text.count(contract) == 2
    assert "Execute exactly" not in text
    assert "operator feedback about" not in text


def test_unmarked_feedback_lean_text_carries_contract(tmp_path, monkeypatch):
    """The contract rides the {framing} seam into lean_text (WP-1) — a resumed
    turn in a topic this conversation already ran in must still diagnose."""
    db_path = make_case(tmp_path, monkeypatch)
    parent_id = "vi-" + "9d" * 6
    seed_task(db_path, task_id=parent_id, state="done", routed_to=TOPIC_KEY,
              request_text="the earlier work turn")
    _set_request_text(
        db_path, TASK_ID,
        "feedback on the conversation: it repeated the whole answer twice")
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "feedback turn", "--continues", parent_id,
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    entries = read_queue(tmp_path)
    assert len(entries) == 1
    entry = entries[0]
    assert "lean_text" in entry
    assert route_task.FEEDBACK_TURN_CONTRACT in entry["lean_text"]
    assert "Execute exactly" not in entry["lean_text"]


def test_status_chase_keeps_original_work_contract(tmp_path, monkeypatch):
    """Brief case 4: a status chase keeps the progress framing AND the standing
    execute order — the feedback contract must not appear. The detector is
    exact-match, so this uses a phrase pinned in STATUS_CHASE_PHRASES."""
    db_path = make_case(tmp_path, monkeypatch)
    _set_request_text(db_path, TASK_ID, "what is happening")
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "chase", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    entries = read_queue(tmp_path)
    assert len(entries) == 1
    text = entries[0]["text"]
    assert ("The operator asks for a progress update — reply with a short plain-language"
            " status of the running work; do not restart or cancel it, and keep any"
            " question you asked the operator open.") in text
    assert "Execute exactly the operator's request text" in text
    assert "This turn is operator feedback" not in text


def test_resume_feedback_request_keeps_execute_order(tmp_path, monkeypatch):
    """Brief case 5: 'give me feedback on my resume' names no system word —
    it is a work order and keeps the execute contract byte-for-byte."""
    db_path = make_case(tmp_path, monkeypatch)
    _set_request_text(db_path, TASK_ID, "give me feedback on my resume draft")
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "resume review", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    entries = read_queue(tmp_path)
    assert len(entries) == 1
    text = entries[0]["text"]
    assert "Execute exactly the operator's request text" in text
    assert "This turn is operator feedback" not in text


def test_self_reroute_preserves_feedback_turn_contract(tmp_path, monkeypatch):
    """A mid-task --self-reroute must not silently downgrade a feedback turn
    back into a work order — byte-parity with the API reroute path
    (rerouteHandler → buildTargetInjectionText), which renders the same
    parenthetical framing + contract for the same task row."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_task(db_path, state="running", routed_to=TOPIC_KEY_A,
              feedback_about="vi-aaaaaaaaaaaa")
    seed_task(db_path, task_id="vi-aaaaaaaaaaaa",
              conversation_id="vi-aaaaaaaaaaaa", state="done",
              created_at="2026-09-01T00:00:00.000Z")
    seed_two_topics(tmp_path)
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY_B,
                      "--reason", "better fit", "--self-reroute", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    entries = read_queue(tmp_path)
    assert len(entries) == 1
    text = entries[0]["text"]
    contract = route_task.FEEDBACK_TURN_CONTRACT
    assert ("(operator feedback about voice-inbox conversation vi-aaaaaaaaaaaa) "
            + contract
            + "[Voice task vi-abababababab routed from inbox — reason: better fit (task moved here mid-task — continue the running work, do not start over)] This task arrives") in text
    assert contract + "Run first:" in text
    assert "Execute exactly" not in text


def test_self_reroute_preserves_unmarked_feedback_contract(tmp_path, monkeypatch):
    """The unmarked shape survives a self-reroute too: bare contract, no
    parenthetical (same path as the marked case, minus the stored marker)."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_task(db_path, state="running", routed_to=TOPIC_KEY_A,
              request_text="feedback on the worker: it skipped verification")
    seed_two_topics(tmp_path)
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY_B,
                      "--reason", "better fit", "--self-reroute", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    entries = read_queue(tmp_path)
    assert len(entries) == 1
    text = entries[0]["text"]
    contract = route_task.FEEDBACK_TURN_CONTRACT
    assert "operator feedback about" not in text
    assert contract + "Run first:" in text
    assert text.count(contract) == 2
    assert "Execute exactly" not in text

# --- AI-265: notification body carries latest answer first ---

def test_notif_latest_answer_with_short(tmp_path, monkeypatch):
    """Test that attention_body carries the --short verdict first, then recap.
    Brief WP1: notification must lead with the latest answer."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    log_file = tmp_path / "attention.log"
    monkeypatch.setenv("PA_ATTENTION_LOG", str(log_file))
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script(
        "task_complete.py",
        "--task", TASK_ID,
        "--title", "Car shopping",
        "--recap", "Comparing three SUVs for the family",
        "--short", "Go with the Hyundai Creta — cheapest to run",
        "--summary", "# Q3 Summary\nThe Q3 report highlighted key metrics.\n- Revenue up 10%\n- Costs down 5%",
        pa_home=tmp_path,
    )
    assert proc.returncode == 0, proc.stderr
    # Read the logged JSON written by fire_attention_ping seam
    assert log_file.exists(), "attention.log should have been created"
    log_content = log_file.read_text(encoding="utf-8").strip()
    log_entries = [line for line in log_content.splitlines() if line.strip()]
    assert len(log_entries) >= 1, f"Expected at least 1 log entry, got {len(log_entries)}"
    import json
    logged = json.loads(log_entries[-1])
    title = logged.get("title", "")
    body = logged.get("body", "")
    assert title == "Car shopping", f"expected title Car shopping, got {title!r}"
    assert body.startswith("Go with the Hyundai Creta"), f"body must start with answer, got: {body!r}"
    assert "Comparing three SUVs" in body, f"body must contain recap, got: {body!r}"
    assert len(body) <= 140, f"body must be <=140 chars, got {len(body)}"


def test_notif_latest_answer_long_short_with_recap(tmp_path, monkeypatch):
    """Test that long --short with recap is clipped with ellipsis."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    log_file = tmp_path / "attention.log"
    monkeypatch.setenv("PA_ATTENTION_LOG", str(log_file))
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    # Long short (200+ chars) + recap should clip recap, body = answer only with ellipsis
    long_short = "This is a very long short answer that exceeds the normal length significantly to test clipping behavior and should result in the recap being dropped from the notification body entirely because the answer alone exceeds the reasonable threshold for combining with recap"
    proc = run_script(
        "task_complete.py",
        "--task", TASK_ID,
        "--title", "Test Task",
        "--recap", "Some recap text here",
        "--short", long_short,
        "--summary", "Some summary",
        pa_home=tmp_path,
    )
    assert proc.returncode == 0, proc.stderr
    assert log_file.exists(), "attention.log should have been created"
    log_content = log_file.read_text(encoding="utf-8").strip()
    log_entries = [line for line in log_content.splitlines() if line.strip()]
    assert len(log_entries) >= 1, f"Expected at least 1 log entry, got {len(log_entries)}"
    import json
    logged = json.loads(log_entries[-1])
    body = logged.get("body", "")
    # Body should be just the answer (recap clipped because short is long)
    assert not "Some recap" in body, f"recap should be clipped when short is long, got: {body!r}"
    # Body should be clipped to 140 chars with ellipsis
    assert body.endswith("…"), f"body must end with ellipsis, got: {body!r}"
    assert len(body) <= 140, f"body must be <=140 chars, got {len(body)}"


def test_notif_latest_answer_no_short_from_summary(tmp_path, monkeypatch):
    """Test that without --short, body derives from summary's first sentence."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    log_file = tmp_path / "attention.log"
    monkeypatch.setenv("PA_ATTENTION_LOG", str(log_file))
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script(
        "task_complete.py",
        "--task", TASK_ID,
        "--title", "No Short Task",
        "--recap", "Old recap text",
        "--summary", "**Bold** text with # markers and more content.",
        pa_home=tmp_path,
    )
    assert proc.returncode == 0, proc.stderr
    assert log_file.exists(), "attention.log should have been created"
    log_content = log_file.read_text(encoding="utf-8").strip()
    log_entries = [line for line in log_content.splitlines() if line.strip()]
    assert len(log_entries) >= 1, f"Expected at least 1 log entry, got {len(log_entries)}"
    import json
    logged = json.loads(log_entries[-1])
    body = logged.get("body", "")
    # Body should derive from summary's first sentence with markers stripped
    assert "Bold" in body, f"body should have stripped bold, got: {body!r}"
    assert "#" not in body, f"markers should be stripped, got: {body!r}"
    # Should not contain the old recap as leading content
    assert not body.startswith("Old recap"), f"body should not start with old recap, got: {body!r}"


def test_route_clamp_incident_2026_11_04_voice_ask_rides_in_full():
    """Can-fail regression for 2026-11-04 incident: a 604-char voice ask must
    ride into the route entry in full — the old ROUTE_TEXT_MAX (STEER_MESSAGE_LIMIT - 50 = 3950)
    left ~74 request chars after the ~3400-char template overhead and the 313-char
    briefing floor, clamping the 604-char ask to ~34 chars. With ROUTE_TEXT_MAX = 8000
    the full request must ride byte-identically."""
    import json
    fx_path = PROJECT / "tests" / "fixtures" / "route-clamp-incident-2026-11-04.json"
    fx = json.load(open(fx_path, encoding="utf-8"))
    repo = REPO.resolve().as_posix()
    cid = "vi-" + "a" * 12
    ledger = route_task.ledger_path().replace("\\", "/")
    for task_id, text in fx.items():
        if task_id == "_provenance":
            continue
        base, clamped = route_task.build_route_base(
            task_id, "continues the conversation it came from", text, repo, "", "", "",
            conversation_id=cid, ledger_path_str=ledger)
        # (a) clamped request equals the full fixture text (byte-identical)
        assert clamped == text, f"{task_id}: still clamped: {clamped!r}"
        # (b) base contains the fixture's LAST sentence
        last_sentence = text.strip().split(".")[-2] + "."
        assert last_sentence in base, f"{task_id}: last sentence missing from base"
        # (c) base length <= ROUTE_TEXT_MAX
        assert len(base) <= route_task.ROUTE_TEXT_MAX, f"{task_id}: base {len(base)} > ROUTE_TEXT_MAX {route_task.ROUTE_TEXT_MAX}"
        # (d) no STEER_REQUEST_POINTER in the clamped request
        pointer = route_task.STEER_REQUEST_POINTER.format(repo=repo, task_id=task_id)
        assert pointer not in clamped, f"{task_id}: pointer leaked into clamped request"
