#!/usr/bin/env python3
"""Glance ephemerality in the conversation briefing (brief 01-glance-core,
verified 2026-10-31). A glance-completed turn (task.completed payload
glance:true) is skipped by build_conversation_briefing by default and included
only while it is part of the conversation's TRAILING glance run — the
"you told me something is wrong, check it" escalation arrives right after the
glance answer(s). The observable is the turn COUNT in the pinned briefing head
(`Conversation so far (<conv>): <n> earlier turn(s)`): an excluded glance turn
must not be counted, an included one must.

The original twin implementation tested `incoming.conversation_id ==
glance.task_id`; conversation_id always names the conversation's ROOT task
(schema v3) so that predicate could never fire — see the twin docstrings.
Schema/extraction helpers are verbatim copies of
test_steer_continuation_briefing.py's (no cross-file imports).
"""

from __future__ import annotations

import json
import os
import re
import sqlite3
import sys
from datetime import datetime, timezone
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parent
REPO = PROJECT.parents[1]
SCRIPTS = PROJECT / "scripts"
LEDGER_TS = PROJECT / "src" / "ledger.ts"

sys.path.insert(0, str(SCRIPTS))
import route_task  # noqa: E402

TENANT_ID = "t-42"
CONVERSATION_ID = "vi-" + "aa" * 6
GLANCE_REQUEST = "what's happening"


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


def iso_at(minute: int) -> str:
    base = datetime(2026, 10, 31, 12, 0, 0, tzinfo=timezone.utc)
    return datetime.fromtimestamp(
        base.timestamp() + minute * 60, tz=timezone.utc
    ).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def make_ledger(tmp_path: Path) -> Path:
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


def seed_task(db_path: Path, task_id: str, state: str, request_text: str,
              created_at: str, conversation_id: str = CONVERSATION_ID,
              source: str = "text", result_summary: str | None = None) -> None:
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT OR IGNORE INTO tenants"
            " (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)"
            " VALUES (?, 42, -1001234567890, 'Operator', ?)",
            (TENANT_ID, iso_at(0)),
        )
        conn.execute(
            "INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text,"
            " state, result_summary, created_at, updated_at, conversation_id)"
            " VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)",
            (task_id, TENANT_ID, source, request_text, state, result_summary,
             created_at, created_at, conversation_id),
        )
    conn.close()


def seed_glance_completion(db_path: Path, task_id: str) -> None:
    """Stamp the glance marker exactly the way task_complete.py --glance does:
    glance:true in the task.completed event's payload_json."""
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)"
            " VALUES (?, ?, ?, 'task.completed', ?, ?, ?)",
            (TENANT_ID, task_id, f"ref-{task_id}", "glance answer",
             json.dumps({"glance": True, "result_chars": 40}), iso_at(1)),
        )
    conn.close()


def briefing_turn_count(db_path: Path, exclude_task_id: str) -> int | None:
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        text = route_task.build_conversation_briefing(
            conn, TENANT_ID, CONVERSATION_ID, exclude_task_id,
            str(db_path).replace("\\", "/"), 4000)
    finally:
        conn.close()
    if text == "":
        return None
    match = re.search(r"Conversation so far \([^)]*\): (\d+) earlier turn\(s\)", text)
    assert match, f"briefing head not found in: {text[:200]}"
    return int(match.group(1))


def test_immediate_reply_after_one_glance_answer_includes_it(tmp_path: Path) -> None:
    db = make_ledger(tmp_path)
    seed_task(db, "vi-root00000001", "done", "do the thing", iso_at(0))
    seed_task(db, "vi-glance000001", "done", GLANCE_REQUEST, iso_at(1))
    seed_glance_completion(db, "vi-glance000001")
    seed_task(db, "vi-incoming00001", "received", "check", iso_at(2))
    # The reply arrives right after the glance answer: the trailing glance
    # turn rides along (warm handoff, design rule 5).
    assert briefing_turn_count(db, "vi-incoming00001") == 2


def test_trailing_glance_run_is_included_on_escalation(tmp_path: Path) -> None:
    db = make_ledger(tmp_path)
    seed_task(db, "vi-root00000002", "done", "do the thing", iso_at(0))
    seed_task(db, "vi-glance000002", "done", GLANCE_REQUEST, iso_at(1))
    seed_glance_completion(db, "vi-glance000002")
    seed_task(db, "vi-glance000003", "done", "still there?", iso_at(2))
    seed_glance_completion(db, "vi-glance000003")
    seed_task(db, "vi-incoming00002", "received", "check", iso_at(3))
    # The reply arrives right after two glance answers: the trailing glance
    # run rides along (warm handoff, design rule 5).
    assert briefing_turn_count(db, "vi-incoming00002") == 3


def test_buried_glance_turn_stays_excluded(tmp_path: Path) -> None:
    db = make_ledger(tmp_path)
    seed_task(db, "vi-root00000003", "done", "do the thing", iso_at(0))
    seed_task(db, "vi-glance000004", "done", GLANCE_REQUEST, iso_at(1))
    seed_glance_completion(db, "vi-glance000004")
    seed_task(db, "vi-work00000002", "done", "the real work after the glance", iso_at(2))
    seed_task(db, "vi-incoming00003", "received", "check", iso_at(3))
    # A real worker turn after the glance answer breaks the trailing run: the
    # escalation continues the WORK thread, not the glance exchange.
    assert briefing_turn_count(db, "vi-incoming00003") == 2
