#!/usr/bin/env python3
"""Supersede-pointer integrity (2026-11-02, fulfillment audit AI-539/AI-540).

Supersede pointers are NOT a tasks column — they live in `task.cancelled`
events.payload_json under `superseded_by` / `started_instead_as` /
`redirected_by`. Two invariants are pinned here:

  1. A cancel whose pointer names the CANCELLING task itself is repaired at
     write time: the self-naming key is dropped and a named
     `supersede_self_reference_stripped` warning is printed. A live instance
     (vi-c41422d7f746, 2026-10-19) dead-ends every chain-following consumer —
     reproduced here through the REAL writer that produced it
     (`task_steer.py land --claimed-at`, serial mode, where the landed batch
     head itself is discarded from the keep set and then superseded by
     ids[0] — itself).
  2. The failed→done turn-member closure edge (`allow_failed_turn_member`)
     exists ONLY through that explicit opt-in and ONLY for a move to done —
     the static transition table stays untouched.

Fixtures reuse `test_worker_scripts` (isolated PA_HOME, the real ledger
schema, real producer subprocesses); nothing here can touch live state.
"""

from __future__ import annotations

import json

import test_worker_scripts as tws

ROOT = "vi-" + "11" * 6
HEAD = "vi-" + "22" * 6
PLAIN = "vi-" + "33" * 6
ASKING = "vi-" + "44" * 6

ASK_BEFORE = "2026-11-02T10:00:00.000Z"
CLAIM_AT = "2026-11-02T11:00:00.000Z"

SERIAL_CONFIG = "voice_inbox:\n  inbox_topic: 0_0\n"

POINTER_KEYS = ("superseded_by", "started_instead_as", "redirected_by")


def _write_serial_config(pa_home, body: str = SERIAL_CONFIG) -> None:
    (pa_home / "config.yaml").write_text(body, encoding="utf-8")


def _latest_cancel(db_path, task_id: str) -> dict:
    rows = tws.fetch_all(
        db_path,
        "SELECT summary, payload_json FROM events WHERE task_id = ?"
        " AND kind = 'task.cancelled' ORDER BY event_id DESC LIMIT 1",
        (task_id,))
    assert rows, f"no task.cancelled event for {task_id}"
    return {"summary": rows[0]["summary"],
            "payload": json.loads(rows[0]["payload_json"])}


# ---------------------------------------------------------------------------
# SP1 — the live incident: a landed batch head whose stale ask discards it
# from the keep set is superseded BY ITSELF; the write path strips the
# self-naming pointer and warns instead of dead-ending every chain consumer.
# ---------------------------------------------------------------------------

def test_sp1_self_referencing_supersede_pointer_is_stripped(tmp_path, monkeypatch):
    db_path = tws.make_ledger(tmp_path)
    tws.seed_task(db_path, task_id=ROOT, state="done", request_text="root request")
    tws.seed_task(db_path, task_id=HEAD, state="awaiting_input",
                  conversation_id=ROOT, request_text="the head's own question")
    tws.seed_pending_ask(db_path, "ir-stale-head", HEAD)
    # The head's ask predates the claim instant.
    conn = tws.sqlite3.connect(db_path)
    with conn:
        conn.execute("UPDATE input_requests SET created_at = ? WHERE request_id = ?",
                     (ASK_BEFORE, "ir-stale-head"))
    conn.close()
    _write_serial_config(tmp_path)

    proc = tws.run_script("task_steer.py", "land", "--task", HEAD,
                          "--claimed-at", CLAIM_AT, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr

    # The stale-ask head IS cancelled (AI-475 semantics kept) …
    assert tws.fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                         (HEAD,))["state"] == "cancelled"
    cancel = _latest_cancel(db_path, HEAD)
    assert cancel["summary"] == "Superseded by a newer request in this conversation."
    # … but its pointer no longer names the cancelled task itself.
    for key in POINTER_KEYS:
        assert key not in cancel["payload"], (key, cancel["payload"])
    # The repair names itself on stderr.
    assert "supersede_self_reference_stripped" in proc.stderr, proc.stderr
    assert HEAD in proc.stderr


def test_sp2_pointer_to_another_task_is_untouched(tmp_path, monkeypatch):
    """The repair is surgical: a pointer naming a DIFFERENT task survives
    byte-for-byte and prints no warning (the L2 shape)."""
    db_path = tws.make_ledger(tmp_path)
    tws.seed_task(db_path, task_id=ROOT, state="done", request_text="root request")
    tws.seed_task(db_path, task_id=PLAIN, state="routed", conversation_id=ROOT,
                  request_text="do the thing")
    tws.seed_task(db_path, task_id=ASKING, state="awaiting_input",
                  conversation_id=ROOT, request_text="a question from the operator")
    tws.seed_pending_ask(db_path, "ir-stale-asking", ASKING)
    conn = tws.sqlite3.connect(db_path)
    with conn:
        conn.execute("UPDATE input_requests SET created_at = ? WHERE request_id = ?",
                     (ASK_BEFORE, "ir-stale-asking"))
    conn.close()
    _write_serial_config(tmp_path)

    proc = tws.run_script("task_steer.py", "land", "--task", PLAIN, "--task", ASKING,
                          "--claimed-at", CLAIM_AT, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr

    cancel = _latest_cancel(db_path, ASKING)
    assert cancel["payload"] == {"superseded_by": PLAIN}, cancel["payload"]
    assert "supersede_self_reference_stripped" not in proc.stderr, proc.stderr


# ---------------------------------------------------------------------------
# SP3/SP4 — the failed→done turn-member closure edge is opt-in only.
# ---------------------------------------------------------------------------

def test_sp3_allow_failed_turn_member_flips_only_a_failed_row_to_done(tmp_path, monkeypatch):
    db_path = tws.make_case(tmp_path, monkeypatch, task_state="failed")

    outcome, ref_id = tws.call_transition(
        tws.task_complete, tws.TASK_ID, "done", "task.completed",
        allow_failed_turn_member=True)
    assert outcome == "ok"
    assert ref_id is not None
    assert tws.fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                         (tws.TASK_ID,))["state"] == "done"
    kinds = [e["kind"] for e in tws.fetch_all(db_path, "SELECT kind FROM events")]
    assert kinds == ["task.completed"]

    # The static gate is unchanged: without the opt-in the pinned matrix
    # already proves failed is terminal — the same call without the flag
    # stays refused and writes nothing.
    db_path2 = tws.make_case(tmp_path / "no-flag", monkeypatch, task_state="failed")
    outcome, _ = tws.call_transition(
        tws.task_complete, tws.TASK_ID, "done", "task.completed")
    assert outcome == "refused"
    assert tws.fetch_one(db_path2, "SELECT state FROM tasks WHERE task_id = ?",
                         (tws.TASK_ID,))["state"] == "failed"
    assert tws.fetch_all(db_path2, "SELECT kind FROM events") == []


def test_sp4_allow_failed_turn_member_refused_for_other_targets(tmp_path, monkeypatch):
    """The opt-in never widens any target other than done — a failed row can
    still leave only by the operator's cancel."""
    db_path = tws.make_case(tmp_path, monkeypatch, task_state="failed")

    outcome, _ = tws.call_transition(
        tws.task_complete, tws.TASK_ID, "cancelled", "task.cancelled",
        allow_failed_turn_member=True)
    assert outcome == "refused"
    assert tws.fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                         (tws.TASK_ID,))["state"] == "failed"
    assert tws.fetch_all(db_path, "SELECT kind FROM events") == []
