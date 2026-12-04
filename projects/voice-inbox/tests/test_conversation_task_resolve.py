"""create_conversation_task.py resolves a TASK id to its conversation
(plans/2026-10-30-answer-completeness-SPEC.md WP-E).

The watch-expiry consumer holds the id of the task it was armed from, which
for a follow-up turn is NOT the conversation root. The writer used to answer
"no task found" for such an id; it now maps task_id -> conversation_id.
Real script as subprocess, per-test PA_HOME, fixtures from test_system_origin.
"""

from __future__ import annotations

import sqlite3

import test_system_origin as so


def _conversation_of(db_path, task_id):
    conn = sqlite3.connect(db_path)
    try:
        row = conn.execute("SELECT conversation_id FROM tasks WHERE task_id = ?", (task_id,)).fetchone()
        return row[0] if row else None
    finally:
        conn.close()


def _run(tmp_path, given_id):
    proc = so.run_script("create_conversation_task.py", "--conversation-id", given_id,
                         "--text", "resume please", pa_home=tmp_path)
    return so.out_json(proc)


def test_p1_root_id_joins(tmp_path):
    db = so.make_ledger(tmp_path)
    root = so.vi_id("aa")
    so.seed_task(db, root)
    result = _run(tmp_path, root)
    assert result["ok"] is True, result
    assert _conversation_of(db, result["task_id"]) == root


def test_p2_followup_task_id_joins_its_conversation(tmp_path):
    db = so.make_ledger(tmp_path)
    root, followup = so.vi_id("aa"), so.vi_id("bb")
    so.seed_task(db, root)
    sibling = so.vi_id("dd")
    so.seed_task(db, followup, conversation_id=root)
    so.seed_task(db, sibling, state="awaiting_input", conversation_id=root)
    result = _run(tmp_path, followup)
    assert result["ok"] is True, result
    assert _conversation_of(db, result["task_id"]) == root
    # joining via the follow-up id never supersedes at create time
    conn = sqlite3.connect(db)
    try:
        assert conn.execute("SELECT state FROM tasks WHERE task_id = ?", (sibling,)).fetchone()[0] == "awaiting_input"
    finally:
        conn.close()


def test_p3_unknown_id_returns_unchanged_error(tmp_path):
    db = so.make_ledger(tmp_path)
    so.seed_task(db, so.vi_id("aa"))
    unknown = so.vi_id("cc")
    result = _run(tmp_path, unknown)
    assert result == {"ok": False, "error": f"no task found for conversation_id={unknown}"}


# ---------------------------------------------------------------------------
# manual_select snapshot (operator model select, 2026-11-13): the
# conversation's pick rides EVERY new turn — create_conversation_task.py
# copies conversation_meta.manual_select verbatim (raw JSON-TEXT, no
# parsing) onto the new task row, for BOTH origins (the pick governs
# system-origin turns too), and NULL when the conversation has no pick.
# ---------------------------------------------------------------------------

PICK_JSON = '{"cli":"zclaude","model":"glm-5.3-flash","effort":"high"}'


def _manual_select_of(db_path, task_id):
    conn = sqlite3.connect(db_path)
    try:
        row = conn.execute("SELECT manual_select FROM tasks WHERE task_id = ?", (task_id,)).fetchone()
        return row[0] if row else None
    finally:
        conn.close()


def _seed_meta(db_path, conversation_id, manual_select):
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT INTO conversation_meta (conversation_id, tenant_id, updated_at, manual_select)"
            " VALUES (?, ?, ?, ?)",
            (conversation_id, so.TENANT_ID, so.iso_now(), manual_select),
        )
    conn.close()


def test_p4_snapshots_conversation_pick_raw_system_origin(tmp_path):
    db = so.make_ledger(tmp_path)
    root = so.vi_id("aa")
    so.seed_task(db, root)
    _seed_meta(db, root, PICK_JSON)
    result = _run(tmp_path, root)
    assert result["ok"] is True, result
    # The RAW JSON-TEXT is copied verbatim — no parsing, no re-serialization.
    assert _manual_select_of(db, result["task_id"]) == PICK_JSON


def test_p5_snapshots_conversation_pick_operator_origin(tmp_path):
    db = so.make_ledger(tmp_path)
    root = so.vi_id("aa")
    so.seed_task(db, root)
    _seed_meta(db, root, PICK_JSON)
    proc = so.run_script("create_conversation_task.py", "--conversation-id", root,
                         "--text", "resume please", "--origin", "operator", pa_home=tmp_path)
    result = so.out_json(proc)
    assert result["ok"] is True, result
    assert _manual_select_of(db, result["task_id"]) == PICK_JSON


def test_p6_no_meta_row_stores_null(tmp_path):
    db = so.make_ledger(tmp_path)
    root = so.vi_id("aa")
    so.seed_task(db, root)
    result = _run(tmp_path, root)
    assert result["ok"] is True, result
    assert _manual_select_of(db, result["task_id"]) is None
