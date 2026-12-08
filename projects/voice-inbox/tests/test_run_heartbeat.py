"""`task_telemetry.py heartbeat` (schema v30): stamps tasks.last_heartbeat_at
and nothing else; real progress events stamp it too."""
from __future__ import annotations

import sqlite3

import pytest

import test_worker_scripts as tws


def _snapshot(db):
    row = tws.fetch_one(db, "SELECT state, updated_at, last_heartbeat_at FROM tasks WHERE task_id = ?",
                        (tws.TASK_ID,))
    events = tws.fetch_one(db, "SELECT COUNT(*) AS n FROM events")["n"]
    return row["state"], row["updated_at"], row["last_heartbeat_at"], events


def _case(tmp_path, state):
    db = tws.make_ledger(tmp_path)
    tws.seed_task(db, state=state)
    return db


def _run(tmp_path, *argv):
    proc = tws.run_script("task_telemetry.py", *argv, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    return proc


@pytest.mark.parametrize("state", ["routed", "running"])
def test_heartbeat_sets_column_only(tmp_path, state):
    db = _case(tmp_path, state)
    before = _snapshot(db)
    assert before[2] is None
    proc = _run(tmp_path, "heartbeat", "--task", tws.TASK_ID)
    after = _snapshot(db)
    assert proc.stdout == ""
    assert after[2] is not None and after[2].endswith("Z")
    assert (after[0], after[1], after[3]) == (before[0], before[1], before[3])


@pytest.mark.parametrize("state", ["done", "failed", "cancelled", "transcribe_failed"])
def test_heartbeat_leaves_terminal_task_untouched(tmp_path, state):
    db = _case(tmp_path, state)
    before = _snapshot(db)
    _run(tmp_path, "heartbeat", "--task", tws.TASK_ID)
    assert _snapshot(db) == before


def test_heartbeat_unknown_task_is_silent(tmp_path):
    _case(tmp_path, "running")
    assert _run(tmp_path, "heartbeat", "--task", "vi-0000000000ff").stdout == ""


def test_heartbeat_on_a_ledger_without_the_column_exits_zero(tmp_path):
    db = _case(tmp_path, "running")
    conn = sqlite3.connect(db)
    with conn:
        conn.execute("ALTER TABLE tasks DROP COLUMN last_heartbeat_at")
    conn.close()
    assert _run(tmp_path, "heartbeat", "--task", tws.TASK_ID).stdout == ""
    # progress still works on the old file
    _run(tmp_path, "progress", "--task", tws.TASK_ID, "--step", "Building the thing")


@pytest.mark.parametrize("state", ["routed", "running"])
def test_progress_event_sets_last_heartbeat_at(tmp_path, state):
    db = _case(tmp_path, state)
    _run(tmp_path, "progress", "--task", tws.TASK_ID, "--step", "Building the thing")
    assert _snapshot(db)[2] is not None
