#!/usr/bin/env python3
"""Feedback thread title fix (fb1, 2026-10-22).

Tests that feedback tasks get proper titles:
1. Feedback about a conversation with title "ACS document sweep" + routed with --title "Remote job options beyond example-work-platform" → stored title is "Feedback: ACS document sweep"
2. Feedback about a conversation with NO title → falls back to "Feedback: " + first 40 chars of target task's request_text
3. Non-feedback task → args.title still wins
"""

from __future__ import annotations

import json
import os
import re
import sqlite3
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parent
SCRIPTS = PROJECT / "scripts"
LEDGER_TS = PROJECT / "src" / "ledger.ts"

TENANT_ID = "t-fb1"
CHAT_ID = -1001234567890
THREAD_ID = 1040
TOPIC_KEY = f"{CHAT_ID}_{THREAD_ID}"
TASK_ID = "vi-fb1task12"
TARGET_TASK_ID = "vi-target123"
TARGET_TASK_ID_2 = "vi-target456"
REQUEST_TEXT = "This is the feedback request text for the task"
TARGET_REQUEST_TEXT = "ACS document sweep needs to be reviewed"
TARGET_REQUEST_TEXT_LONG = "This is a very long request text that exceeds forty characters for testing fallback"
TARGET_TITLE = "ACS document sweep"
WRONG_ROUTE_TITLE = "Remote job options beyond example-work-platform"
EXPECTED_TITLE = "Feedback: ACS document sweep"
# "Feedback: " + first 40 chars of collapsed request_text
EXPECTED_FALLBACK = "Feedback: This is a very long request text that ex"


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


def seed_task(db_path: Path, task_id: str, request_text: str, state: str = "received",
              conversation_id: str | None = None, feedback_about: str | None = None) -> None:
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT OR IGNORE INTO tenants"
            " (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)"
            " VALUES (?, 42, ?, 'Operator', ?)",
            (TENANT_ID, CHAT_ID, iso_now()),
        )
        cols = ["task_id", "tenant_id", "source", "transcript", "request_text",
                "state", "created_at", "updated_at", "conversation_id"]
        vals = [task_id, TENANT_ID, "text", None, request_text, state, iso_now(), iso_now(),
                conversation_id if conversation_id is not None else task_id]
        sql = "INSERT INTO tasks ({}) VALUES ({})".format(
            ", ".join(cols), ", ".join("?" * len(cols)))
        if feedback_about is not None:
            cols.append("feedback_about")
            vals.append(feedback_about)
            sql = "INSERT INTO tasks ({}) VALUES ({})".format(
                ", ".join(cols), ", ".join("?" * len(cols)))
        conn.execute(sql, vals)
    conn.close()


def seed_conversation_meta(db_path: Path, conversation_id: str, title: str | None = None) -> None:
    conn = sqlite3.connect(db_path)
    with conn:
        if title is not None:
            conn.execute(
                "INSERT INTO conversation_meta (conversation_id, tenant_id, title, updated_at, viewed_at, title_updated_at, recap_updated_at)"
                " VALUES (?, ?, ?, ?, NULL, ?, NULL)",
                (conversation_id, TENANT_ID, title, iso_now(), iso_now()),
            )
        else:
            conn.execute(
                "INSERT INTO conversation_meta (conversation_id, tenant_id, updated_at, viewed_at, title_updated_at, recap_updated_at)"
                " VALUES (?, ?, ?, NULL, ?, NULL)",
                (conversation_id, TENANT_ID, iso_now(), iso_now()),
            )
    conn.close()


def seed_topics(pa_home: Path) -> None:
    (pa_home / "telegram-topic-names.json").write_text(json.dumps({
        str(CHAT_ID): {
            str(THREAD_ID): {"name": "Inbox", "description": "the inbox topic"},
        },
    }), encoding="utf-8")


def run_script(name: str, *argv: str, pa_home: Path) -> subprocess.CompletedProcess:
    env = {k: v for k, v in os.environ.items() if k != "PA_WORKER_DISPATCH_ID"}
    env["PA_HOME"] = str(pa_home)
    env["PA_NOTIFY_DISABLED"] = "1"
    return subprocess.run(
        [sys.executable, str(SCRIPTS / name), *argv],
        capture_output=True, encoding="utf-8", errors="replace", env=env, timeout=60,
        cwd=str(PROJECT),
    )


def get_conversation_title(db_path: Path, conversation_id: str) -> str | None:
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    row = conn.execute(
        "SELECT title FROM conversation_meta WHERE conversation_id = ? AND tenant_id = ?",
        (conversation_id, TENANT_ID),
    ).fetchone()
    conn.close()
    return row["title"] if row else None


@pytest.fixture()
def env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    db_path = make_ledger(tmp_path)
    seed_topics(tmp_path)
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    return {"pa_home": tmp_path, "db": db_path}


def test_feedback_thread_gets_proper_title_from_target_conversation(env):
    """Feedback task about a titled conversation gets 'Feedback: <target title>'."""
    # Seed target conversation with title
    seed_task(env["db"], TARGET_TASK_ID, TARGET_REQUEST_TEXT, conversation_id=TARGET_TASK_ID)
    seed_conversation_meta(env["db"], TARGET_TASK_ID, TARGET_TITLE)

    # Seed feedback task pointing to target
    seed_task(env["db"], TASK_ID, REQUEST_TEXT, feedback_about=TARGET_TASK_ID)

    # Route with a WRONG title (should be ignored for feedback)
    routed = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                        "--reason", "feedback test", "--title", WRONG_ROUTE_TITLE,
                        pa_home=env["pa_home"])
    assert routed.returncode == 0, routed.stderr

    # Check stored conversation title
    stored_title = get_conversation_title(env["db"], TASK_ID)
    assert stored_title == EXPECTED_TITLE, f"Expected '{EXPECTED_TITLE}', got '{stored_title}'"


def test_feedback_thread_falls_back_to_request_text_when_no_target_title(env):
    """Feedback task about a conversation with NO title falls back to request_text."""
    # Seed target conversation WITHOUT title
    seed_task(env["db"], TARGET_TASK_ID_2, TARGET_REQUEST_TEXT_LONG, conversation_id=TARGET_TASK_ID_2)
    seed_conversation_meta(env["db"], TARGET_TASK_ID_2, title=None)

    # Seed feedback task pointing to target
    seed_task(env["db"], TASK_ID, REQUEST_TEXT, feedback_about=TARGET_TASK_ID_2)

    # Route with a WRONG title (should be ignored for feedback)
    routed = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                        "--reason", "feedback test", "--title", WRONG_ROUTE_TITLE,
                        pa_home=env["pa_home"])
    assert routed.returncode == 0, routed.stderr

    # Check stored conversation title uses fallback
    stored_title = get_conversation_title(env["db"], TASK_ID)
    assert stored_title == EXPECTED_FALLBACK, f"Expected '{EXPECTED_FALLBACK}', got '{stored_title}'"


def test_non_feedback_task_uses_args_title(env):
    """Non-feedback task still uses the provided --title."""
    # Seed regular task (no feedback_about)
    seed_task(env["db"], TASK_ID, REQUEST_TEXT)

    # Route with a title
    routed = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                        "--reason", "regular test", "--title", WRONG_ROUTE_TITLE,
                        pa_home=env["pa_home"])
    assert routed.returncode == 0, routed.stderr

    # Check stored conversation title is the provided one
    stored_title = get_conversation_title(env["db"], TASK_ID)
    assert stored_title == WRONG_ROUTE_TITLE, f"Expected '{WRONG_ROUTE_TITLE}', got '{stored_title}'"