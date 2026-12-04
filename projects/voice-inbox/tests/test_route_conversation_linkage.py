#!/usr/bin/env python3
"""Conversation-linkage regression gate (AI-346 Piece A case (a), 2026-09-25).

The settled rule (plan §3.1, verified working on the 90-minute incident):
routing a task to another topic NEVER re-homes its conversation. The
destination worker closes the SAME task row (`task_complete.py` is legal from
`routed`/`running`), so the result shows up under the ORIGINATING
`conversation_id` — the app renders conversations by `conversation_id`, never
by topic.

This file pins that end to end over a scratch ledger:
  1. seed a task whose conversation is itself;
  2. route it to a different topic (`route_task.py`);
  3. complete it under that topic (`task_complete.py`);
  4. assert the conversation-scoped read (the app's view) still shows the
     done row with the result.

The second test is the discriminating half of the gate: it completes a task
belonging to a DIFFERENT conversation and asserts the first conversation's
view does NOT show it — proving the check can fail (a conversation-scoped read
that could not distinguish a wrong-id completion would be theatre).

Helpers are self-contained copies of test_route_home_lane.py's (same isolated
PA_HOME + real extracted TS schema + real subprocess pattern) — no cross-file
imports.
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

TENANT_ID = "t-42"
CHAT_ID = -1001234567890
THREAD_ID = 1040
TOPIC_KEY = f"{CHAT_ID}_{THREAD_ID}"
DEST_THREAD_ID = 2077
DEST_TOPIC_KEY = f"{CHAT_ID}_{DEST_THREAD_ID}"
TASK_ID = "vi-" + "ab" * 6
OTHER_TASK_ID = "vi-" + "ef" * 6
REQUEST_TEXT = "Rebuild the invoice exporter for July"
OTHER_REQUEST = "A different conversation's request"


# ---------------------------------------------------------------------------
# Extraction + environment helpers (verbatim copies from test_route_home_lane.py)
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
              conversation_id: str | None = None) -> None:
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
            " state, created_at, updated_at, conversation_id)"
            " VALUES (?, ?, 'text', NULL, ?, ?, ?, ?, ?)",
            (task_id, TENANT_ID, request_text, state, iso_now(), iso_now(),
             conversation_id if conversation_id is not None else task_id),
        )
    conn.close()


def seed_topics(pa_home: Path) -> None:
    (pa_home / "telegram-topic-names.json").write_text(json.dumps({
        str(CHAT_ID): {
            str(THREAD_ID): {"name": "Inbox", "description": "the inbox topic"},
            str(DEST_THREAD_ID): {"name": "Reports", "description": "report tasks"},
        },
    }), encoding="utf-8")


def run_script(name: str, *argv: str, pa_home: Path) -> subprocess.CompletedProcess:
    # Drop the parent session's worker identity: this gate simulates the
    # destination worker / late-closure sweep, and the routed-ask loopback
    # guard (2026-09-27) refuses a completion whose PA_WORKER_DISPATCH_ID
    # matches the routing dispatch's — which is exactly what happens when the
    # test runs inside a dispatched worker that routed nothing itself.
    env = {k: v for k, v in os.environ.items() if k != "PA_WORKER_DISPATCH_ID"}
    env["PA_HOME"] = str(pa_home)
    env["PA_NOTIFY_DISABLED"] = "1"
    return subprocess.run(
        [sys.executable, str(SCRIPTS / name), *argv],
        capture_output=True, encoding="utf-8", errors="replace", env=env, timeout=60,
    )


def conversation_view(db_path: Path, conversation_id: str) -> list[sqlite3.Row]:
    """The app's conversation read: every task row of one conversation."""
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    rows = conn.execute(
        "SELECT task_id, state, routed_to, result_summary FROM tasks"
        " WHERE conversation_id = ? ORDER BY created_at ASC",
        (conversation_id,),
    ).fetchall()
    conn.close()
    return rows


@pytest.fixture()
def env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    # PA_HOME is the tmp root itself: the scripts resolve
    # `$PA_HOME/voice-inbox/ledger.sqlite` (make_ledger's exact layout), and
    # the topic registry lives at `$PA_HOME/telegram-topic-names.json`
    # (test_route_home_lane.py's fixture shape).
    db_path = make_ledger(tmp_path)
    seed_topics(tmp_path)
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    return {"pa_home": tmp_path, "db": db_path}


def test_routed_task_completion_stays_in_its_conversation(env):
    """Route X→Y, complete under Y: the originating conversation shows the result."""
    seed_task(env["db"], TASK_ID, REQUEST_TEXT)

    routed = run_script("route_task.py", "--task", TASK_ID, "--topic", DEST_TOPIC_KEY,
                        "--reason", "Reports owns exporter work", pa_home=env["pa_home"])
    assert routed.returncode == 0, routed.stderr
    conn = sqlite3.connect(env["db"])
    state, routed_to, conv = conn.execute(
        "SELECT state, routed_to, conversation_id FROM tasks WHERE task_id = ?", (TASK_ID,)
    ).fetchone()
    conn.close()
    assert state == "routed"
    assert routed_to == DEST_TOPIC_KEY
    assert conv == TASK_ID, "routing must never re-home the conversation"

    done = run_script("task_complete.py", "--task", TASK_ID,
                      "--summary", "The July exporter was rebuilt and verified.",
                      "--short", "Exporter rebuilt.",
                      pa_home=env["pa_home"])
    assert done.returncode == 0, done.stderr

    view = conversation_view(env["db"], TASK_ID)
    assert len(view) == 1, "the conversation read must find the task"
    row = view[0]
    assert row["state"] == "done"
    assert row["routed_to"] == DEST_TOPIC_KEY
    assert "rebuilt" in (row["result_summary"] or ""), "the result must show in the conversation"


def test_the_gate_discriminates_a_foreign_completion(env):
    """Known-bad case: a completion in ANOTHER conversation must not appear here.

    This is the discriminating half — if the conversation read could not tell a
    wrong-id completion apart, the gate above would pass regardless of where
    the result landed.
    """
    seed_task(env["db"], TASK_ID, REQUEST_TEXT)
    seed_task(env["db"], OTHER_TASK_ID, OTHER_REQUEST, state="running")

    other_done = run_script("task_complete.py", "--task", OTHER_TASK_ID,
                            "--summary", "An unrelated conversation finished its work.",
                            "--short", "Unrelated work done.",
                            pa_home=env["pa_home"])
    assert other_done.returncode == 0, other_done.stderr

    view = conversation_view(env["db"], TASK_ID)
    assert len(view) == 1
    assert view[0]["state"] == "received", "the untouched task must stay untouched"
    assert not any(r["task_id"] == OTHER_TASK_ID for r in view), (
        "a completion in another conversation must NOT appear in this conversation's view"
    )
