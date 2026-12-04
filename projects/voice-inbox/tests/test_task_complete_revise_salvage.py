#!/usr/bin/env python3
"""SR1 salvage/repair revision tests — 6 tests per SR1FIX.md §Tests first.

Reuses test_worker_scripts fixtures exactly like test_task_complete_routing_receipt.py does.
"""

from __future__ import annotations

import json
import os
import sqlite3
from pathlib import Path

import pytest

import test_worker_scripts as tws

ANSWER = "The Q3 report shows revenue up 12% over Q2, led by the services line."
SHORT = "Revenue grew 12% from last quarter, mostly from services."

# 6 dispatch IDs used across the test suite
REPLACE_DISPATCH = "d-replace-000000000001"
ROUTER_DISPATCH = "d-router-000000000001"
OTHER_ROUTER_DISPATCH = "d-router-000000000002"
DEST_DISPATCH = "d-dest-000000000001"
THIRD_DISPATCH = "d-third-000000000001"


def _make_ledger_and_task(tmp_path, task_state: str = "running", suffix: str = "") -> tuple:
    """Create an isolated ledger with a task in the given state.

    A per-call ``suffix`` keeps each sub-test in its own PA_HOME so completions
    from one sub-test never bleed into another (3a/3b share a test fn)."""
    pa_home = os.path.join(str(tmp_path), "salvage_test" + suffix)
    os.makedirs(pa_home, exist_ok=True)
    # The ledger must live UNDER pa_home (PA_HOME/voice-inbox/ledger.sqlite is
    # where task_complete.py looks for it).
    from test_worker_scripts import make_ledger, seed_task
    db_path = make_ledger(Path(pa_home))
    seed_task(db_path, state=task_state)
    return db_path, pa_home


def _seed_event(db_path, task_id: str, kind: str, payload: dict, ref_id: str) -> None:
    """Direct events-table insert."""
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)"
            " VALUES (?, ?, ?, ?, ?, ?, ?)",
            (tws.TENANT_ID, task_id, ref_id, kind, None,
             json.dumps(payload, ensure_ascii=False), tws.iso_now()),
        )
    conn.close()


# ---------------------------------------------------------------------------
# Test 1: --create + --revise-summary → exit 2, message names --task
# ---------------------------------------------------------------------------


def test_1_create_revise_summary_exit2(tmp_path):
    """--create with --revise-summary must fail (exit 2) because --revise-summary
    is only valid with --task."""
    pa_home = os.path.join(str(tmp_path), "test1")
    os.makedirs(pa_home, exist_ok=True)
    result = tws.run_script(
        "task_complete.py", "--create", "--revise-summary", "--task", "vi-ab" * 6,
        pa_home=pa_home,
    )
    assert result.returncode == 2, result.stdout + result.stderr
    assert "--task" in (result.stdout or "") + (result.stderr or "")


# ---------------------------------------------------------------------------
# Test 2: --task + --summary + --revise-summary on a running task → exit 0
# ---------------------------------------------------------------------------

def test_2_task_revise_summary_rewrite(tmp_path):
    """--task + --summary + --short + --title + --revise-summary on a running
    task → exit 0, AND a stored sticky title IS rewritten (force flows past the
    sticky gate — without --revise-summary the same write would be suppressed)."""
    db_path, pa_home = _make_ledger_and_task(tmp_path, task_state="running")
    # Seed a sticky conversation_meta: a title_updated_at that is *recent* so the
    # age gate would suppress a rewrite. --revise-summary must bypass it (force=True).
    conn = sqlite3.connect(str(db_path))
    with conn:
        conn.execute(
            "INSERT INTO conversation_meta"
            " (conversation_id, tenant_id, title, recap, next_action, updated_at, title_updated_at, recap_updated_at)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (tws.TASK_ID, tws.TENANT_ID, "Old sticky title", "Old sticky recap", None,
             tws.iso_now(), tws.iso_now(), tws.iso_now()),
        )
    conn.close()

    result = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", ANSWER, "--short", SHORT,
        "--title", "Rewritten title", "--recap", "Rewritten recap",
        "--revise-summary", pa_home=pa_home,
    )
    assert result.returncode == 0, result.stderr + result.stdout
    task = tws.fetch_one(db_path, "SELECT state, result_short FROM tasks WHERE task_id = ?",
                         (tws.TASK_ID,))
    assert task["state"] == "done"
    assert task["result_short"] == SHORT
    # Force rewrote the sticky title/recap (the age gate would have suppressed it).
    meta = tws.fetch_one(db_path, "SELECT title, recap FROM conversation_meta WHERE conversation_id = ?",
                         (tws.TASK_ID,))
    assert meta["title"] == "Rewritten title", f"force did not flow: title={meta['title']!r}"
    assert meta["recap"] == "Rewritten recap", f"force did not flow: recap={meta['recap']!r}"


# ---------------------------------------------------------------------------
# Test 3: Salvage stamp with PA_VOICE_SALVAGE_CLOSE env
# ---------------------------------------------------------------------------

def test_3_salvage_stamp_with_env(tmp_path):
    """Completion with env PA_VOICE_SALVAGE_CLOSE=late-sweep writes
    salvage_close; without the env, neither key writes. A >128-char env
    value is stored truncated to 128 (SR-verify attack 2)."""
    # Sub-test 3a: with env set
    db_path_a, pa_home_a = _make_ledger_and_task(tmp_path, task_state="running", suffix="_a")
    result = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", ANSWER, "--short", SHORT,
        extra_env={"PA_VOICE_SALVAGE_CLOSE": "late-sweep", "PA_WORKER_DISPATCH_ID": None}, pa_home=pa_home_a,
    )
    assert result.returncode == 0, result.stderr + result.stdout
    task_a = tws.fetch_one(db_path_a, "SELECT state, result_summary, result_short FROM tasks WHERE task_id = ?",
                           (tws.TASK_ID,))
    assert task_a["state"] == "done"
    assert task_a["result_summary"] == ANSWER
    events_a = tws.fetch_all(db_path_a, "SELECT kind, payload_json FROM events WHERE task_id = ? ORDER BY event_id",
                             (tws.TASK_ID,))
    completed_a = [e for e in events_a if e["kind"] == "task.completed"]
    assert len(completed_a) > 0
    payload_a = json.loads(completed_a[-1]["payload_json"])
    assert payload_a.get("salvage_close") == "late-sweep"
    assert payload_a.get("closed_by_dispatch") is None

    # Sub-test 3b: without the env (fresh task) → neither key writes
    db_path_b, pa_home_b = _make_ledger_and_task(tmp_path, task_state="running", suffix="_b")
    result2 = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", ANSWER, "--short", SHORT,
        pa_home=pa_home_b, extra_env={"PA_WORKER_DISPATCH_ID": None},
    )
    assert result2.returncode == 0, result2.stderr + result2.stdout
    task_b = tws.fetch_one(db_path_b, "SELECT state, result_summary, result_short FROM tasks WHERE task_id = ?",
                           (tws.TASK_ID,))
    assert task_b["state"] == "done"
    events_b = tws.fetch_all(db_path_b, "SELECT kind, payload_json FROM events WHERE task_id = ? ORDER BY event_id",
                             (tws.TASK_ID,))
    completed_b = [e for e in events_b if e["kind"] == "task.completed"]
    assert len(completed_b) > 0
    payload_b = json.loads(completed_b[-1]["payload_json"])
    assert payload_b.get("salvage_close") is None
    assert payload_b.get("closed_by_dispatch") is None

    # Sub-test 3c: >128-char env value is stored truncated to 128 (cap + strip)
    db_path_c, pa_home_c = _make_ledger_and_task(tmp_path, task_state="running", suffix="_c")
    long_val = "  " + "x" * 200 + "  "  # 200 chars with surrounding junk whitespace
    result3 = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", ANSWER, "--short", SHORT,
        extra_env={"PA_VOICE_SALVAGE_CLOSE": long_val, "PA_WORKER_DISPATCH_ID": None}, pa_home=pa_home_c,
    )
    assert result3.returncode == 0, result3.stderr + result3.stdout
    events_c = tws.fetch_all(db_path_c, "SELECT kind, payload_json FROM events WHERE task_id = ? ORDER BY event_id",
                             (tws.TASK_ID,))
    completed_c = [e for e in events_c if e["kind"] == "task.completed"]
    payload_c = json.loads(completed_c[-1]["payload_json"])
    stored = payload_c.get("salvage_close", "")
    assert len(stored) == 128, f"expected 128 chars, got {len(stored)}: {stored!r}"
    assert stored == "x" * 128, "whitespace stripped before truncation, then capped to 128"


# ---------------------------------------------------------------------------
# Test 4: Salvage repair + second replace refusal (Fix B regression)
# ---------------------------------------------------------------------------

def test_4_salvage_repair_then_refuse_second_replace(tmp_path):
    """Seed a done task; first replace with PA_WORKER_DISPATCH_ID succeeds,
    then second replace by third dispatch is refused (Fix B)."""
    db_path, pa_home = _make_ledger_and_task(tmp_path, task_state="done")
    # Seed a done task with a task.completed having no closed_by_dispatch
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "UPDATE tasks SET state = ?, result_summary = ?, result_short = ?"
            " WHERE task_id = ?",
            ("done", ANSWER, SHORT, tws.TASK_ID),
        )
        # Seed task.completed with salvage shape (no closed_by_dispatch)
        conn.execute(
            "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)"
            " VALUES (?, ?, ?, ?, ?, ?, ?)",
            (tws.TENANT_ID, tws.TASK_ID, "e1", "task.completed",
             None, json.dumps({"result_chars": len(SHORT)}), tws.iso_now()),
        )
    conn.close()

    # First replace with PA_WORKER_DISPATCH_ID should succeed
    result = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", ANSWER, "--short", SHORT,
        "--replace-routing-receipt", pa_home=pa_home,
        extra_env={"PA_WORKER_DISPATCH_ID": REPLACE_DISPATCH},
    )
    assert result.returncode == 0, result.stderr + result.stdout

    # Second replace by a third dispatch should be refused
    result2 = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", "A third answer.",
        "--short", "Third short.", "--replace-routing-receipt", pa_home=pa_home,
        extra_env={"PA_WORKER_DISPATCH_ID": THIRD_DISPATCH},
    )
    tws.expect_fail(result2, "automatic salvage closure")
    task = tws.fetch_one(db_path, "SELECT result_summary FROM tasks WHERE task_id = ?",
                         (tws.TASK_ID,))
    assert task["result_summary"] == ANSWER, "the first replace's answer must survive untouched"


# ---------------------------------------------------------------------------
# Test 5: Negative — a done task closed by a real dispatch still refuses
# --replace-routing-receipt
# ---------------------------------------------------------------------------

def test_5_negative_real_dispatch_refuses_replace(tmp_path):
    """A done task closed by a real dispatch still refuses --replace-routing-receipt."""
    db_path, pa_home = _make_ledger_and_task(tmp_path, task_state="done")
    # Seed a task.completed with closed_by_dispatch (real dispatch closure)
    _seed_event(db_path, tws.TASK_ID, "task.completed",
                {"result_chars": len(SHORT), "closed_by_dispatch": OTHER_ROUTER_DISPATCH},
                "s-" + "33" * 6)

    refused = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", "A second answer.",
        "--short", "Another short.", "--replace-routing-receipt", pa_home=pa_home,
        extra_env={"PA_WORKER_DISPATCH_ID": "d-someone-else"},
    )
    tws.expect_fail(refused, "automatic salvage closure")
    task = tws.fetch_one(db_path, "SELECT result_summary FROM tasks WHERE task_id = ?",
                         (tws.TASK_ID,))
    assert task["result_summary"] is None, "the untouched completion must survive with its original (null) summary"


# ---------------------------------------------------------------------------
# Test 6: --replace-routing-receipt with no caller dispatch identity → refused
# ---------------------------------------------------------------------------

def test_6_replace_no_dispatch_identity(tmp_path):
    """--replace-routing-receipt with no caller dispatch identity → still refused."""
    db_path, pa_home = _make_ledger_and_task(tmp_path, task_state="done")
    # Seed a minimal task.completed without closed_by_dispatch
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)"
            " VALUES (?, ?, ?, ?, ?, ?, ?)",
            (tws.TENANT_ID, tws.TASK_ID, "e1", "task.completed",
             None, json.dumps({"result_chars": 10}), tws.iso_now()),
        )
    conn.close()

     # Run without PA_WORKER_DISPATCH_ID (deleted explicitly to prevent host-env leak)
    refused = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", "An answer.",
        "--short", "short", "--replace-routing-receipt", pa_home=pa_home,
        extra_env={"PA_WORKER_DISPATCH_ID": None},
    )
    tws.expect_fail(refused, "dispatch")
    task = tws.fetch_one(db_path, "SELECT result_summary FROM tasks WHERE task_id = ?",
                         (tws.TASK_ID,))
    assert task["result_summary"] is None, "the untouched completion must survive with its original (null) summary"