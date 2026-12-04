#!/usr/bin/env python3
"""One completion closes the turn (phase-B D8, 2026-10-21).

A multi-id dispatch writes a turn marker on every member (``task_steer.py
turn``: a ``task.progress`` row carrying ``{"turn_group", "turn_tasks"}``).
The worker answers all of them in ONE reply, so its single
``task_complete.py --task <caller>`` closes the whole turn:

  * every OTHER member still in ``routed|running`` moves to ``done`` in the
    SAME transaction, with a ``task.completed`` payload
    ``{"answered_in": <caller>, "turn_group": <group>}``;
  * the caller's own payload gains ``"turn_tasks": [<ids closed here>]``;
  * OD-4 (a): the answer is copied onto each member ROW
    (``result_summary``/``result_short``/``result_structured``/
    ``suggested_items``) so stale shells, list previews, the Telegram mirror
    and the share page show the answer without re-reading the anchor;
  * an ``awaiting_input`` member is never closed (its question would be
    dropped) and an already-answered member exits 0 without writing.

Fixtures reuse ``test_worker_scripts`` (isolated ``PA_HOME``, the real
ledger schema, real producer subprocesses) and the markers are written by
the real ``task_steer.py turn`` writer, never hand-inserted.
"""

from __future__ import annotations

import json
import sqlite3
import pytest

import test_worker_scripts as tws

CALLER = tws.TASK_ID
MEMBER = "vi-" + "cd" * 6
TURN_ID = "tg-test-turn-1"

ANSWER = "Both of your messages are answered: the Q3 report shows revenue up 12% over Q2."
SHORT = "Revenue grew 12% from last quarter, mostly from services."


def _seed_turn_case(tmp_path, monkeypatch, *, member_state: str = "running",
                    caller_state: str = "running") -> object:
    """Caller + one member in ONE conversation, with fixed created_at stamps
    so the marker's send order ((created_at, task_id)) is deterministic: the
    caller was sent first, the member second."""
    db_path = tws.make_case(tmp_path, monkeypatch, task_state=caller_state)
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute("UPDATE tasks SET created_at = ? WHERE task_id = ?",
                     ("2026-10-21T09:00:00.000Z", CALLER))
    conn.close()
    tws.seed_task(db_path, task_id=MEMBER, state=member_state,
                  request_text="Now compare that with Q2",
                  conversation_id=CALLER,
                  created_at="2026-10-21T09:00:01.000Z")
    return db_path


def _mark_turn(pa_home, *task_ids: str, turn_id: str = TURN_ID):
    """Write the turn marker with the real writer (`task_steer.py turn`)."""
    argv: list[str] = ["turn"]
    for task_id in task_ids:
        argv += ["--task", task_id]
    argv += ["--turn-id", turn_id]
    return tws.run_script("task_steer.py", *argv, pa_home=pa_home)


def _complete(pa_home, task_id: str, *extra: str):
    return tws.run_script("task_complete.py", "--task", task_id,
                          "--summary", ANSWER, "--short", SHORT, *extra,
                          pa_home=pa_home)


def _state(db_path, task_id: str) -> str:
    row = tws.fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                        (task_id,))
    return row.get("state")


def _events(db_path, task_id: str, kind: str) -> list[dict]:
    return tws.fetch_all(
        db_path,
        "SELECT payload_json FROM events WHERE task_id = ? AND kind = ?"
        " ORDER BY event_id ASC", (task_id, kind))


def _newest_payload(db_path, task_id: str, kind: str) -> dict:
    rows = tws.fetch_all(
        db_path,
        "SELECT payload_json FROM events WHERE task_id = ? AND kind = ?"
        " ORDER BY event_id DESC LIMIT 1", (task_id, kind))
    assert rows, f"no {kind} event for {task_id}"
    return json.loads(rows[0]["payload_json"])


def _coverage_note(pa_home, task_id: str, step_text: str):
    """Post a real worker step row (task.progress with step) via the real
    task_telemetry.py writer. The member must be 'running' at that point."""
    return tws.run_script("task_telemetry.py", "progress", "--task", task_id,
                          "--step", step_text, pa_home=pa_home)


# ---------------------------------------------------------------------------
# TG1 — ONE call closes both; member payload names the caller, caller payload
# names the members it closed
# ---------------------------------------------------------------------------

def test_tg1_one_completion_closes_the_whole_turn(tmp_path, monkeypatch):
    db_path = _seed_turn_case(tmp_path, monkeypatch)
    marked = _mark_turn(tmp_path, CALLER, MEMBER)
    assert marked.returncode == 0, marked.stderr
    assert tws.out_json(marked)["turn"] is True

    # Coverage notes for both caller and member (required for coverage-verified closure)
    _coverage_note(tmp_path, CALLER, "Answered the Q3 revenue question")
    _coverage_note(tmp_path, MEMBER, "Answered the Q2 comparison")

    proc = _complete(tmp_path, CALLER)
    assert proc.returncode == 0, proc.stderr
    assert tws.out_json(proc)["state"] == "done"

    assert _state(db_path, CALLER) == "done"
    assert _state(db_path, MEMBER) == "done"

    member_payload = _newest_payload(db_path, MEMBER, "task.completed")
    assert member_payload["answered_in"] == CALLER
    assert member_payload["turn_group"] == TURN_ID

    caller_payload = _newest_payload(db_path, CALLER, "task.completed")
    assert caller_payload["turn_tasks"] == [MEMBER]

    # Exactly ONE task.completed per task: the member's own completion wrote
    # nothing extra and the caller closed itself once.
    assert len(_events(db_path, MEMBER, "task.completed")) == 1
    assert len(_events(db_path, CALLER, "task.completed")) == 1


# ---------------------------------------------------------------------------
# TG2 — an awaiting_input member is NEVER closed (its question would be lost)
# ---------------------------------------------------------------------------

def test_tg2_awaiting_input_member_left_untouched(tmp_path, monkeypatch):
    db_path = _seed_turn_case(tmp_path, monkeypatch)
    assert _mark_turn(tmp_path, CALLER, MEMBER).returncode == 0
    # The member parked on a question after the dispatch marker landed.
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute("UPDATE tasks SET state = 'awaiting_input' WHERE task_id = ?",
                     (MEMBER,))
    conn.close()

    proc = _complete(tmp_path, CALLER)
    assert proc.returncode == 0, proc.stderr

    assert _state(db_path, CALLER) == "done"
    assert _state(db_path, MEMBER) == "awaiting_input"
    assert _events(db_path, MEMBER, "task.completed") == []
    assert "turn_tasks" not in _newest_payload(db_path, CALLER, "task.completed")


# ---------------------------------------------------------------------------
# TG3 — a second completion on the already-answered member is a no-op success
# ---------------------------------------------------------------------------

def test_tg3_second_completion_on_member_exits_zero_without_writing(tmp_path, monkeypatch):
    db_path = _seed_turn_case(tmp_path, monkeypatch)
    assert _mark_turn(tmp_path, CALLER, MEMBER).returncode == 0

    # Coverage notes for both caller and member (required for coverage-verified closure)
    _coverage_note(tmp_path, CALLER, "Answered the Q3 revenue question")
    _coverage_note(tmp_path, MEMBER, "Answered the Q2 comparison")

    assert _complete(tmp_path, CALLER).returncode == 0

    before_events = len(_events(db_path, MEMBER, "task.completed"))
    before_row = tws.fetch_one(db_path, "SELECT state, result_summary FROM tasks"
                                        " WHERE task_id = ?", (MEMBER,))

    proc = tws.run_script("task_complete.py", "--task", MEMBER,
                          "--summary", "A different answer the member might send.",
                          "--short", "Different short.",
                          pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    out = tws.out_json(proc)
    assert out["state"] == "done"
    assert out["answered_in"] == CALLER
    assert out["written"] is False

    assert len(_events(db_path, MEMBER, "task.completed")) == before_events
    after_row = tws.fetch_one(db_path, "SELECT state, result_summary FROM tasks"
                                      " WHERE task_id = ?", (MEMBER,))
    assert after_row == before_row


# ---------------------------------------------------------------------------
# TG6 — a FAILED member whose own newest turn marker carries the SAME group is
# closed done at the anchor's completion (2026-11-02, fulfillment audit).
# A member the single merged reply answered but whose own dispatch failed
# first used to stay state=failed forever under the "Answered together…"
# marker — every consumer reading failed as "user unanswered" overcounted.
# The closure moves it to done with answered_in (a task.completed EVENT is
# new history; nothing old is rewritten). After this, state=failed on a
# turn-group member means genuinely unanswered.
# ---------------------------------------------------------------------------

def _fail_member(db_path, task_id: str = MEMBER) -> None:
    """Hand-set the member's failure (the TG2 hand-update pattern: the member's
    own dispatch died between the turn marker and the anchor's completion)."""
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute("UPDATE tasks SET state = 'failed' WHERE task_id = ?",
                     (task_id,))
    conn.close()


def _marker_group(db_path, task_id: str, group: str) -> None:
    """Rewrite the task's turn-marker payload to a DIFFERENT group (proves the
    same-group guard, not just the state check)."""
    conn = sqlite3.connect(db_path)
    with conn:
        row = conn.execute(
            "SELECT event_id, payload_json FROM events WHERE task_id = ?"
            " AND kind = 'task.progress' AND payload_json LIKE '%\"turn_group\"%'"
            " ORDER BY event_id DESC LIMIT 1", (task_id,)).fetchone()
        payload = json.loads(row[1])
        payload["turn_group"] = group
        conn.execute("UPDATE events SET payload_json = ? WHERE event_id = ?",
                     (json.dumps(payload), row[0]))
    conn.close()


def test_tg6_failed_member_of_the_same_group_is_closed_done(tmp_path, monkeypatch):
    db_path = _seed_turn_case(tmp_path, monkeypatch)
    assert _mark_turn(tmp_path, CALLER, MEMBER).returncode == 0

    # FRESH coverage note for the member (after marker, while still running)
    _coverage_note(tmp_path, MEMBER, "Answered the Q2 comparison")

    # Then the member's dispatch fails
    _fail_member(db_path)

    proc = _complete(tmp_path, CALLER)
    assert proc.returncode == 0, proc.stderr

    assert _state(db_path, CALLER) == "done"
    assert _state(db_path, MEMBER) == "done"

    member_payload = _newest_payload(db_path, MEMBER, "task.completed")
    assert member_payload["answered_in"] == CALLER
    assert member_payload["turn_group"] == TURN_ID

    # OD-4 (a): the answer is copied onto the failed member's row too.
    member_row = tws.fetch_one(db_path, "SELECT result_summary FROM tasks"
                                        " WHERE task_id = ?", (MEMBER,))
    assert member_row["result_summary"] == ANSWER

    # Exactly ONE task.completed on the member — new history, none rewritten.
    assert len(_events(db_path, MEMBER, "task.completed")) == 1
    # The caller's payload names the member it closed.
    assert _newest_payload(db_path, CALLER, "task.completed")["turn_tasks"] == [MEMBER]


def test_tg7_failed_member_marked_under_a_different_group_stays_failed(tmp_path, monkeypatch):
    """The failed→done edge is scoped to the caller's OWN turn group: a failed
    row whose newest turn marker names another group is NOT closable by this
    completion — failed stays genuinely unanswered there."""
    db_path = _seed_turn_case(tmp_path, monkeypatch)
    assert _mark_turn(tmp_path, CALLER, MEMBER).returncode == 0
    _fail_member(db_path)
    _marker_group(db_path, MEMBER, "tg-some-other-turn")

    proc = _complete(tmp_path, CALLER)
    assert proc.returncode == 0, proc.stderr

    assert _state(db_path, CALLER) == "done"
    assert _state(db_path, MEMBER) == "failed"
    assert _events(db_path, MEMBER, "task.completed") == []
    assert "turn_tasks" not in _newest_payload(db_path, CALLER, "task.completed")


def test_tg8_failed_task_outside_the_turn_group_is_untouched(tmp_path, monkeypatch):
    """A failed conversation sibling the turn group never covered is not
    swept by the closure — only the marker's own turn_tasks are reachable."""
    db_path = _seed_turn_case(tmp_path, monkeypatch)
    OUTSIDER = "vi-" + "ef" * 6
    tws.seed_task(db_path, task_id=OUTSIDER, state="failed",
                  request_text="an unrelated earlier failure",
                  conversation_id=CALLER,
                  created_at="2026-10-21T08:00:00.000Z")
    assert _mark_turn(tmp_path, CALLER, MEMBER).returncode == 0

    # FRESH coverage note for the member (after marker, while still running)
    _coverage_note(tmp_path, MEMBER, "Answered the Q2 comparison")

    # Then the member's dispatch fails
    _fail_member(db_path)

    proc = _complete(tmp_path, CALLER)
    assert proc.returncode == 0, proc.stderr

    assert _state(db_path, MEMBER) == "done"
    assert _state(db_path, OUTSIDER) == "failed"
    assert _events(db_path, OUTSIDER, "task.completed") == []


# ---------------------------------------------------------------------------
# TG4 — no turn marker: today's behaviour, member untouched
# ---------------------------------------------------------------------------

def test_tg4_no_marker_keeps_todays_behaviour(tmp_path, monkeypatch):
    db_path = _seed_turn_case(tmp_path, monkeypatch)

    proc = _complete(tmp_path, CALLER)
    assert proc.returncode == 0, proc.stderr

    assert _state(db_path, CALLER) == "done"
    assert _state(db_path, MEMBER) == "running"
    assert _events(db_path, MEMBER, "task.completed") == []
    assert "turn_tasks" not in _newest_payload(db_path, CALLER, "task.completed")


# ---------------------------------------------------------------------------
# TG5 — OD-4 (a): the answer is copied onto the member ROW, column for column
# ---------------------------------------------------------------------------

def test_tg5_od4_answer_copied_onto_member_row(tmp_path, monkeypatch):
    db_path = _seed_turn_case(tmp_path, monkeypatch)
    assert _mark_turn(tmp_path, CALLER, MEMBER).returncode == 0

    # Coverage notes for both caller and member (required for coverage-verified closure)
    _coverage_note(tmp_path, CALLER, "Answered the Q3 revenue question")
    _coverage_note(tmp_path, MEMBER, "Answered the Q2 comparison")

    structured_path = tmp_path / "structured.json"
    structured_path.write_text(json.dumps({
        "type": "comparison",
        "title": "Q2 vs Q3",
        "recommendation": "Q3 leads on services",
        "items": [{"name": "Q3", "attributes": {"Revenue": "+12%"}}],
    }), encoding="utf-8")

    proc = _complete(tmp_path, CALLER,
                     "--structured", str(structured_path),
                     "--suggest", "Tell me more",
                     "--suggest", "Show the details")
    assert proc.returncode == 0, proc.stderr

    columns = ("result_summary, result_short, result_structured, suggested_items")
    caller_row = tws.fetch_one(db_path, f"SELECT {columns} FROM tasks WHERE task_id = ?",
                               (CALLER,))
    member_row = tws.fetch_one(db_path, f"SELECT {columns} FROM tasks WHERE task_id = ?",
                               (MEMBER,))

    assert member_row["result_summary"] == ANSWER
    assert member_row["result_short"] == SHORT
    assert json.loads(member_row["result_structured"])["type"] == "comparison"
    assert json.loads(member_row["suggested_items"]) == ["Tell me more", "Show the details"]
    # "the caller's values", not a re-derived shape: the two rows agree.
    assert member_row == caller_row


# ---------------------------------------------------------------------------
# NEW — uncovered member: coverage note for head only; member 2 fails honestly
# ---------------------------------------------------------------------------

def _assert_close_refused(db_path, proc, member=MEMBER):
    """Batch-coverage refusal (2026-11-09): the close names the uncovered live
    member and writes NOTHING - no caller completion, no member failure."""
    tws.expect_fail(proc, "not covered")
    err = tws.out_json(proc)["error"]
    assert member in err and "--covers" in err and "--uncovered" in err
    assert _state(db_path, CALLER) == "running"
    assert _state(db_path, member) in ("routed", "running")
    assert _events(db_path, CALLER, "task.completed") == []
    assert _events(db_path, member, "task.completed") == []
    assert _events(db_path, member, "task.failed") == []


def test_uncovered_member_refuses_the_close(tmp_path, monkeypatch):
    """Two-member turn, coverage note ONLY for the head (caller). The close is
    REFUSED during the reply itself - the member is never failed after the fact."""
    db_path = _seed_turn_case(tmp_path, monkeypatch)
    assert _mark_turn(tmp_path, CALLER, MEMBER).returncode == 0
    _coverage_note(tmp_path, CALLER, "Answered the Q3 revenue question")
    proc = _complete(tmp_path, CALLER)
    _assert_close_refused(db_path, proc)
    assert "Now compare that with Q2" in tws.out_json(proc)["error"]


# ---------------------------------------------------------------------------
# NEW — stale coverage: step row posted BEFORE the turn marker
# ---------------------------------------------------------------------------

def test_stale_coverage_before_marker_still_refuses(tmp_path, monkeypatch):
    """Post member's step row, THEN write the turn marker (marker newer than
    the step) -> member still uncovered -> the close is refused. Proves the floor rule."""
    db_path = _seed_turn_case(tmp_path, monkeypatch)
    _coverage_note(tmp_path, MEMBER, "Answered the Q2 comparison")
    assert _mark_turn(tmp_path, CALLER, MEMBER).returncode == 0
    _coverage_note(tmp_path, CALLER, "Answered the Q3 revenue question")
    _assert_close_refused(db_path, _complete(tmp_path, CALLER))


# ---------------------------------------------------------------------------
# NEW — failed-member edge split: failed + same-group marker + FRESH coverage
#       → closed done; failed + same-group marker + NO coverage → stays failed
# ---------------------------------------------------------------------------

def test_failed_member_with_fresh_coverage_closes_done(tmp_path, monkeypatch):
    """Member failed + same-group marker + FRESH coverage note → closed done
    with answered_in (kept)."""
    db_path = _seed_turn_case(tmp_path, monkeypatch)
    assert _mark_turn(tmp_path, CALLER, MEMBER).returncode == 0

    # FRESH coverage note for the member (after marker, while still running)
    _coverage_note(tmp_path, MEMBER, "Answered the Q2 comparison")

    # Then the member's dispatch fails
    _fail_member(db_path)

    proc = _complete(tmp_path, CALLER)
    assert proc.returncode == 0, proc.stderr

    assert _state(db_path, CALLER) == "done"
    assert _state(db_path, MEMBER) == "done"

    member_payload = _newest_payload(db_path, MEMBER, "task.completed")
    assert member_payload["answered_in"] == CALLER
    assert member_payload["turn_group"] == TURN_ID

    # OD-4 (a): answer copied onto the member row
    member_row = tws.fetch_one(db_path, "SELECT result_summary FROM tasks"
                                        " WHERE task_id = ?", (MEMBER,))
    assert member_row["result_summary"] == ANSWER


def test_failed_member_same_group_no_coverage_stays_failed(tmp_path, monkeypatch):
    """Member failed + same-group marker + NO coverage → stays failed,
    stderr notes it."""
    db_path = _seed_turn_case(tmp_path, monkeypatch)
    assert _mark_turn(tmp_path, CALLER, MEMBER).returncode == 0
    _fail_member(db_path)

    # NO coverage note for the member
    _coverage_note(tmp_path, CALLER, "Answered the Q3 revenue question")

    proc = _complete(tmp_path, CALLER)
    assert proc.returncode == 0, proc.stderr

    assert _state(db_path, CALLER) == "done"
    assert _state(db_path, MEMBER) == "failed"

    # No task.completed event for member
    assert _events(db_path, MEMBER, "task.completed") == []

    # Caller payload has turn_uncovered
    caller_payload = _newest_payload(db_path, CALLER, "task.completed")
    assert caller_payload.get("turn_uncovered") == [MEMBER]


# ---------------------------------------------------------------------------
# 2026-11-08 (t68 incident) — lifecycle / system progress rows are NOT coverage
# ---------------------------------------------------------------------------

RESUME_NOTE = ("Picking this back up: the last attempt stopped before it recorded "
               "an answer, so the assistant is finishing it now.")


def _assert_member_uncovered(db_path, proc):
    _assert_close_refused(db_path, proc)


def test_started_row_only_is_not_coverage(tmp_path, monkeypatch):
    """Incident replay: the member's ONLY post-marker row is the lifecycle
    `started` row written by `task_telemetry.py start` -> uncovered."""
    # Member is still `routed` when its worker starts (as in the incident): a
    # bare `start` on an already-running task is a no-op that writes no row.
    db_path = _seed_turn_case(tmp_path, monkeypatch, member_state="routed")
    assert _mark_turn(tmp_path, CALLER, MEMBER).returncode == 0
    proc = tws.run_script("task_telemetry.py", "start", "--task", MEMBER, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    steps = [json.loads(r["payload_json"]).get("step")
             for r in _events(db_path, MEMBER, "task.progress")]
    assert "started" in steps  # the real producer wrote the row under test
    _coverage_note(tmp_path, CALLER, "Answered the Q3 revenue question")
    _assert_member_uncovered(db_path, _complete(tmp_path, CALLER))


def test_resume_note_only_is_not_coverage(tmp_path, monkeypatch):
    """The close-resume 'Picking this back up' progress note is system text."""
    db_path = _seed_turn_case(tmp_path, monkeypatch)
    assert _mark_turn(tmp_path, CALLER, MEMBER).returncode == 0
    _coverage_note(tmp_path, MEMBER, RESUME_NOTE)
    _coverage_note(tmp_path, CALLER, "Answered the Q3 revenue question")
    _assert_member_uncovered(db_path, _complete(tmp_path, CALLER))


def test_real_step_after_started_row_is_coverage(tmp_path, monkeypatch):
    """Regression pin: started row + a genuine worker step -> member done."""
    db_path = _seed_turn_case(tmp_path, monkeypatch, member_state="routed")
    assert _mark_turn(tmp_path, CALLER, MEMBER).returncode == 0
    assert tws.run_script("task_telemetry.py", "start", "--task", MEMBER,
                          pa_home=tmp_path).returncode == 0
    _coverage_note(tmp_path, MEMBER, "Checked the RustDesk config on both machines")
    _coverage_note(tmp_path, CALLER, "Answered the Q3 revenue question")
    proc = _complete(tmp_path, CALLER)
    assert proc.returncode == 0, proc.stderr
    assert _state(db_path, MEMBER) == "done"
    assert _newest_payload(db_path, MEMBER, "task.completed")["answered_in"] == CALLER


@pytest.mark.parametrize("note", [
    "Trying again on a different model: gpt-5.1.",
    "Trying again with a different helper: codex.",
    "Trying again with a different helper.",
    "handed over to the background build; will wake on completion",
])
def test_retry_and_parked_system_notes_are_not_coverage(tmp_path, monkeypatch, note):
    """Other system step writers posted to turn members (pa buildRetryProgressNote,
    the retired lane-executor parked step) are not worker answers either."""
    db_path = _seed_turn_case(tmp_path, monkeypatch)
    assert _mark_turn(tmp_path, CALLER, MEMBER).returncode == 0
    _coverage_note(tmp_path, MEMBER, note)
    _coverage_note(tmp_path, CALLER, "Answered the Q3 revenue question")
    _assert_member_uncovered(db_path, _complete(tmp_path, CALLER))


def test_worker_step_resembling_retry_note_is_still_coverage(tmp_path, monkeypatch):
    """The retry matcher is full-string: a genuine step that merely starts with
    'Trying again' stays a worker step."""
    db_path = _seed_turn_case(tmp_path, monkeypatch)
    assert _mark_turn(tmp_path, CALLER, MEMBER).returncode == 0
    _coverage_note(tmp_path, MEMBER, "Trying again with a different helper script for the RustDesk config check")
    _coverage_note(tmp_path, CALLER, "Answered the Q3 revenue question")
    proc = _complete(tmp_path, CALLER)
    assert proc.returncode == 0, proc.stderr
    assert _state(db_path, MEMBER) == "done"
