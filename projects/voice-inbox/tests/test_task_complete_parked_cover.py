#!/usr/bin/env python3
"""A reply that answers a WAITING (parked follow-up) message closes it
(2026-12-01, operator incident "why does it show queued when it looks
addressed").

Incident shape: message B arrived while A's turn was running; the
follow-up engine parked B (`received`, a `followups` row in a waiting
state, an untaken item on the conversation's lane record — the app showed
B as Queued). A's worker saw B in the conversation record, answered A and
B in ONE reply and closed with `--covers B`. But `--covers` only understood
batched-turn members (tasks sharing A's `turn_group` marker), so B stayed
`received`/Queued although the reply had answered it — and B was then
started as its own turn and answered a second time.

Under test: `--covers <id>` also accepts a PARKED FOLLOW-UP — a message of
the SAME conversation still waiting behind the closing turn: state
`received` or `routed`, `worker_dispatch_id` NULL (no worker ever started
on it), and a `followups` row in a waiting state (`new`, `deciding`,
`decided`, `queued`, `redirect_waiting`). It closes `done` with the closing
task's answer, exactly like a batch member: the coverage marker, the
copied answer columns, `answered_in` + `covered_while_parked` on its
`task.completed` payload. The caller's own payload and stdout gain
`parked_covered` (never `turn_tasks` — that key keeps meaning "members of
the batched turn"), `--covers-all` never touches parked follow-ups, and a
message answered inside another task's reply does not count as the
conversation's newest message for `--next` purposes.
"""

from __future__ import annotations

import importlib.util
import json
import sqlite3

import pytest

import test_task_complete_turn_group as tg
import test_worker_scripts as tws

CALLER = tg.CALLER
ANSWER = tg.ANSWER
SHORT = tg.SHORT

B = "vi-" + "b1" * 6            # the parked follow-up
OTHER = "vi-" + "0a" * 6        # a task of ANOTHER conversation
OTHER_CONV = "vi-" + "77" * 6

NEXT_TEXT = "Open any app with a text box."


def _seed_caller(tmp_path, monkeypatch, *, caller_state="running"):
    """The closing task A: running, fixed created_at so send order is
    deterministic (B seeded later is the NEWER message)."""
    db_path = tws.make_case(tmp_path, monkeypatch, task_state=caller_state)
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute("UPDATE tasks SET created_at = ? WHERE task_id = ?",
                     ("2026-12-01T09:00:00.000Z", CALLER))
    conn.close()
    return db_path


def _seed_message(db_path, task_id, *, state="received",
                  conversation_id=CALLER,
                  created_at="2026-12-01T09:00:01.000Z",
                  worker_dispatch_id=None):
    tws.seed_task(db_path, task_id=task_id, state=state,
                  request_text=f"a message waiting behind the turn ({task_id})",
                  conversation_id=conversation_id,
                  created_at=created_at,
                  worker_dispatch_id=worker_dispatch_id)


def _seed_followup(db_path, task_id, *, state="queued",
                   conversation_id=CALLER, tenant_id=tws.TENANT_ID, seq=1):
    """One followups row, plain SQL (the fixture ledger carries the table;
    see CREATE TABLE followups in test_worker_scripts.py)."""
    ts = "2026-12-01T09:00:02.000Z"
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT INTO followups (task_id, tenant_id, conversation_id, seq,"
            " requested, state, created_at, updated_at)"
            " VALUES (?, ?, ?, ?, 'queue', ?, ?, ?)",
            (task_id, tenant_id, conversation_id, seq, state, ts, ts))
    conn.close()


def _seed_parked(db_path, task_id=B, *, state="received", followup_state="queued"):
    _seed_message(db_path, task_id, state=state)
    _seed_followup(db_path, task_id, state=followup_state)


def _complete(tmp_path, *extra):
    return tg._complete(tmp_path, CALLER, *extra)


def _coverage_markers(db_path, task_id, caller_id):
    markers = []
    for row in tg._events(db_path, task_id, "task.progress"):
        payload = json.loads(row["payload_json"])
        if payload.get("coverage_declared_by") == caller_id:
            markers.append(payload)
    return markers


def _next_action(db_path):
    row = tws.fetch_one(
        db_path,
        "SELECT next_action FROM conversation_meta WHERE conversation_id = ?",
        (CALLER,))
    return row.get("next_action")


def _load_task_complete_module():
    spec = importlib.util.spec_from_file_location(
        "task_complete_under_test", tws.SCRIPTS / "task_complete.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


# ---------------------------------------------------------------------------
# P1 — the incident: --covers on a parked follow-up closes it with the reply
# ---------------------------------------------------------------------------

def test_p1_parked_followup_closes_with_the_reply(tmp_path, monkeypatch):
    db_path = _seed_caller(tmp_path, monkeypatch)
    _seed_parked(db_path)

    proc = _complete(tmp_path, "--covers", B)
    assert proc.returncode == 0, proc.stdout + proc.stderr

    assert tg._state(db_path, CALLER) == "done"
    assert tg._state(db_path, B) == "done"

    b_payload = tg._newest_payload(db_path, B, "task.completed")
    assert b_payload["answered_in"] == CALLER
    assert b_payload["covered_while_parked"] is True
    assert "turn_group" not in b_payload

    b_row = tws.fetch_one(
        db_path, "SELECT result_summary, result_short FROM tasks WHERE task_id = ?",
        (B,))
    assert b_row["result_summary"] == ANSWER
    assert b_row["result_short"] == SHORT

    # exactly one worker-authored coverage marker on B, declared by A
    assert len(_coverage_markers(db_path, B, CALLER)) == 1

    a_payload = tg._newest_payload(db_path, CALLER, "task.completed")
    assert a_payload["parked_covered"] == [B]
    assert "turn_tasks" not in a_payload

    assert tws.out_json(proc)["parked_covered"] == [B]
    assert "ignored" not in proc.stderr


# ---------------------------------------------------------------------------
# P2 — control: without --covers the parked message is untouched
# ---------------------------------------------------------------------------

def test_p2_without_covers_the_parked_message_stays_received(tmp_path, monkeypatch):
    db_path = _seed_caller(tmp_path, monkeypatch)
    _seed_parked(db_path)

    proc = _complete(tmp_path)
    assert proc.returncode == 0, proc.stdout + proc.stderr

    assert tg._state(db_path, CALLER) == "done"
    assert tg._state(db_path, B) == "received"
    # not one event row lands on B
    assert tws.fetch_all(
        db_path, "SELECT event_id FROM events WHERE task_id = ?", (B,)) == []
    a_payload = tg._newest_payload(db_path, CALLER, "task.completed")
    assert "parked_covered" not in a_payload


# ---------------------------------------------------------------------------
# P3 — --next survives: a message answered inside another reply is not the
# conversation's newest message (parked AND batched member alike)
# ---------------------------------------------------------------------------

def test_p3_next_is_kept_after_a_parked_cover_close(tmp_path, monkeypatch):
    db_path = _seed_caller(tmp_path, monkeypatch)
    _seed_parked(db_path)

    proc = _complete(tmp_path, "--covers", B, "--next", NEXT_TEXT)
    assert proc.returncode == 0, proc.stdout + proc.stderr

    assert _next_action(db_path) == NEXT_TEXT


def test_p3b_next_is_kept_after_a_batched_cover_close(tmp_path, monkeypatch):
    """The batched twin: the member is newer than the anchor, yet the
    anchor's --next still lands because the member was answered_in."""
    db_path = tg._seed_turn_case(tmp_path, monkeypatch)
    assert tg._mark_turn(tmp_path, CALLER, tg.MEMBER).returncode == 0

    proc = _complete(tmp_path, "--covers", tg.MEMBER, "--next", NEXT_TEXT)
    assert proc.returncode == 0, proc.stdout + proc.stderr

    assert tg._state(db_path, tg.MEMBER) == "done"
    assert _next_action(db_path) == NEXT_TEXT


# ---------------------------------------------------------------------------
# P4 — not parked: never closed, the id is named on stderr, A still closes
# ---------------------------------------------------------------------------

def _assert_named_and_untouched(db_path, proc, task_id, prior_state):
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert tg._state(db_path, CALLER) == "done"
    assert tg._state(db_path, task_id) == prior_state
    assert tg._events(db_path, task_id, "task.completed") == []
    assert task_id in proc.stderr, proc.stderr


def test_p4a_waiting_task_of_another_conversation_is_not_covered(tmp_path, monkeypatch):
    db_path = _seed_caller(tmp_path, monkeypatch)
    _seed_message(db_path, OTHER, conversation_id=OTHER_CONV)
    _seed_followup(db_path, OTHER, conversation_id=OTHER_CONV)

    proc = _complete(tmp_path, "--covers", OTHER)
    _assert_named_and_untouched(db_path, proc, OTHER, "received")


def test_p4b_running_task_is_not_covered(tmp_path, monkeypatch):
    db_path = _seed_caller(tmp_path, monkeypatch)
    _seed_message(db_path, B, state="running")
    _seed_followup(db_path, B)

    proc = _complete(tmp_path, "--covers", B)
    _assert_named_and_untouched(db_path, proc, B, "running")


def test_p4c_done_task_is_not_covered(tmp_path, monkeypatch):
    db_path = _seed_caller(tmp_path, monkeypatch)
    _seed_message(db_path, B, state="done")
    _seed_followup(db_path, B)

    proc = _complete(tmp_path, "--covers", B)
    _assert_named_and_untouched(db_path, proc, B, "done")


def test_p4d_transcribing_task_is_not_covered(tmp_path, monkeypatch):
    db_path = _seed_caller(tmp_path, monkeypatch)
    _seed_message(db_path, B, state="transcribing")
    _seed_followup(db_path, B)

    proc = _complete(tmp_path, "--covers", B)
    _assert_named_and_untouched(db_path, proc, B, "transcribing")


def test_p4e_received_task_without_a_followups_row_is_not_covered(tmp_path, monkeypatch):
    db_path = _seed_caller(tmp_path, monkeypatch)
    _seed_message(db_path, B, state="received")  # no followups row at all

    proc = _complete(tmp_path, "--covers", B)
    _assert_named_and_untouched(db_path, proc, B, "received")


@pytest.mark.parametrize("followup_state", ["picked_up", "answered", "redirected"])
def test_p4f_received_task_whose_followup_already_moved_is_not_covered(
        tmp_path, monkeypatch, followup_state):
    db_path = _seed_caller(tmp_path, monkeypatch)
    _seed_message(db_path, B, state="received")
    _seed_followup(db_path, B, state=followup_state)

    proc = _complete(tmp_path, "--covers", B)
    _assert_named_and_untouched(db_path, proc, B, "received")


def test_p4g_task_of_another_tenant_is_not_covered(tmp_path, monkeypatch):
    """A task of ANOTHER tenant that carries the SAME conversation id is never
    a parked follow-up of this close: the tenant must match the caller's."""
    db_path = _seed_caller(tmp_path, monkeypatch)
    XTASK = "vi-" + "5e" * 6
    XTENANT = "t-99"
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT OR IGNORE INTO tenants"
            " (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)"
            " VALUES (?, 42, ?, 'Other operator', ?)",
            (XTENANT, tws.CHAT_ID, "2026-12-01T09:00:00.000Z"))
        conn.execute(
            "INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text,"
            " state, result_summary, created_at, updated_at, conversation_id)"
            " VALUES (?, ?, 'text', NULL, 'a message waiting behind the turn',"
            " 'received', NULL, ?, ?, ?)",
            (XTASK, XTENANT, "2026-12-01T09:00:01.000Z",
             "2026-12-01T09:00:01.000Z", CALLER))
    conn.close()
    _seed_followup(db_path, XTASK, conversation_id=CALLER, tenant_id=XTENANT)

    proc = _complete(tmp_path, "--covers", XTASK)
    _assert_named_and_untouched(db_path, proc, XTASK, "received")


# ---------------------------------------------------------------------------
# P5 — --covers-all never covers parked follow-ups (explicit ids only)
# ---------------------------------------------------------------------------

def test_p5_covers_all_leaves_the_parked_followup_received(tmp_path, monkeypatch):
    db_path = _seed_caller(tmp_path, monkeypatch)
    _seed_parked(db_path)

    proc = _complete(tmp_path, "--covers-all")
    assert proc.returncode == 0, proc.stdout + proc.stderr

    assert tg._state(db_path, CALLER) == "done"
    assert tg._state(db_path, B) == "received"
    assert tg._events(db_path, B, "task.completed") == []
    assert tws.fetch_all(
        db_path, "SELECT event_id FROM events WHERE task_id = ?", (B,)) == []


# ---------------------------------------------------------------------------
# P6 — `routed` is accepted too (the parked wait, not the state, is the gate)
# ---------------------------------------------------------------------------

def test_p6_routed_parked_followup_closes_with_the_reply(tmp_path, monkeypatch):
    db_path = _seed_caller(tmp_path, monkeypatch)
    _seed_parked(db_path, state="routed")

    proc = _complete(tmp_path, "--covers", B)
    assert proc.returncode == 0, proc.stdout + proc.stderr

    assert tg._state(db_path, B) == "done"
    b_payload = tg._newest_payload(db_path, B, "task.completed")
    assert b_payload["answered_in"] == CALLER
    assert b_payload["covered_while_parked"] is True
    assert tws.out_json(proc)["parked_covered"] == [B]


# ---------------------------------------------------------------------------
# P7 — a second task_complete on the parked-closed task writes nothing
# ---------------------------------------------------------------------------

def test_p7_second_close_on_the_parked_task_writes_nothing(tmp_path, monkeypatch):
    db_path = _seed_caller(tmp_path, monkeypatch)
    _seed_parked(db_path)
    assert _complete(tmp_path, "--covers", B).returncode == 0

    before = tg._events(db_path, B, "task.completed")
    assert len(before) == 1

    proc = tws.run_script("task_complete.py", "--task", B,
                          "--summary", "A second, different answer.",
                          "--short", "Different.",
                          pa_home=tmp_path)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    out = tws.out_json(proc)
    assert out["written"] is False
    assert out["answered_in"] == CALLER
    assert tg._events(db_path, B, "task.completed") == before


# ---------------------------------------------------------------------------
# P8 — batch member and parked follow-up close in ONE completion
# ---------------------------------------------------------------------------

def test_p8_batch_member_and_parked_followup_in_one_close(tmp_path, monkeypatch):
    db_path = _seed_caller(tmp_path, monkeypatch)
    # a batched member M (running, same conversation, newer than A)
    member = tg.MEMBER
    _seed_message(db_path, member, state="running",
                  created_at="2026-12-01T09:00:01.500Z")
    # and a parked follow-up B (received, waiting)
    _seed_parked(db_path)
    assert tg._mark_turn(tmp_path, CALLER, member).returncode == 0

    proc = _complete(tmp_path, "--covers", member, "--covers", B)
    assert proc.returncode == 0, proc.stdout + proc.stderr

    assert tg._state(db_path, CALLER) == "done"
    assert tg._state(db_path, member) == "done"
    assert tg._state(db_path, B) == "done"

    m_payload = tg._newest_payload(db_path, member, "task.completed")
    assert m_payload["answered_in"] == CALLER
    assert m_payload["turn_group"] == tg.TURN_ID
    assert "covered_while_parked" not in m_payload

    b_payload = tg._newest_payload(db_path, B, "task.completed")
    assert b_payload["answered_in"] == CALLER
    assert b_payload["covered_while_parked"] is True
    assert "turn_group" not in b_payload

    a_payload = tg._newest_payload(db_path, CALLER, "task.completed")
    assert a_payload["turn_tasks"] == [member]
    assert a_payload["parked_covered"] == [B]

    out = tws.out_json(proc)
    assert out["parked_covered"] == [B]


# ---------------------------------------------------------------------------
# P9 — the transition_task edge flag itself
# ---------------------------------------------------------------------------

def test_p9_parked_edge_flag_gates_received_to_done(tmp_path, monkeypatch):
    db_path = tws.make_case(tmp_path, monkeypatch, task_state="received")
    module = _load_task_complete_module()

    conn = sqlite3.connect(db_path)
    try:
        # received -> done is refused WITHOUT the flag
        with pytest.raises(SystemExit):
            module.transition_task(conn, tws.TASK_ID, "done",
                                   "task.completed", {"answered_in": "x"})
        conn.rollback()
        assert tg._state(db_path, tws.TASK_ID) == "received"

        # the flag refuses every target other than done
        with pytest.raises(SystemExit):
            module.transition_task(conn, tws.TASK_ID, "routed",
                                   "task.routed", {},
                                   allow_parked_followup=True)
        conn.rollback()

        # received -> done succeeds WITH the flag
        module.transition_task(conn, tws.TASK_ID, "done", "task.completed",
                               {"answered_in": "x"},
                               allow_parked_followup=True)
        conn.commit()
    finally:
        conn.close()
    assert tg._state(db_path, tws.TASK_ID) == "done"


# ---------------------------------------------------------------------------
# P10 — the batched-turn guard is kept: a non-member id still fails the close
# ---------------------------------------------------------------------------

def test_p10_non_member_id_in_a_batched_turn_still_fails(tmp_path, monkeypatch):
    db_path = tg._seed_turn_case(tmp_path, monkeypatch)
    assert tg._mark_turn(tmp_path, CALLER, tg.MEMBER).returncode == 0

    # an id that is NOT a member and NOT a parked follow-up (another
    # conversation's waiting task)
    OTHER2 = "vi-" + "99" * 6
    _seed_message(db_path, OTHER2, conversation_id=OTHER_CONV,
                  created_at="2026-10-21T09:00:05.000Z")
    _seed_followup(db_path, OTHER2, conversation_id=OTHER_CONV)

    proc = _complete(tmp_path, "--covers", OTHER2)
    tws.expect_fail(proc, "not a member of this batched turn")
    assert OTHER2 in tws.out_json(proc)["error"]
    assert tg._state(db_path, CALLER) == "running"
    assert tg._state(db_path, OTHER2) == "received"


# ---------------------------------------------------------------------------
# P11 — a receipt replacement keeps the coverage keys (verify-04 F3, 2026-12-02)
# ---------------------------------------------------------------------------

REPLACE_DISPATCH = "d-replace-1"


def _seed_done_with_completed(db_path, task_id, *, payload, summary="old answer.",
                              short="Old."):
    """Hand-set `task_id` done with ONE task.completed event of `payload`."""
    _seed_message(db_path, task_id)
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "UPDATE tasks SET state = 'done', result_summary = ?, result_short = ?"
            " WHERE task_id = ?", (summary, short, task_id))
        conn.execute(
            "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary,"
            " payload_json, ts) VALUES (?, ?, ?, 'task.completed', NULL, ?, ?)",
            (tws.TENANT_ID, task_id, "s-" + "e1" * 6, json.dumps(payload),
             "2026-12-01T09:05:00.000Z"))
    conn.close()


def test_p11a_replace_on_a_covered_task_keeps_the_coverage_keys(tmp_path, monkeypatch):
    """A covered task's receipt replacement carries `answered_in` and
    `covered_while_parked` into the new payload: a receipt replacement says
    nothing about who answered the message."""
    db_path = tws.make_case(tmp_path, monkeypatch)
    _seed_done_with_completed(
        db_path, B,
        payload={"answered_in": CALLER, "covered_while_parked": True})

    proc = tws.run_script(
        "task_complete.py", "--task", B, "--summary", "Replaced answer.",
        "--short", "Replaced.", "--replace-routing-receipt", pa_home=tmp_path,
        extra_env={"PA_WORKER_DISPATCH_ID": REPLACE_DISPATCH})
    assert proc.returncode == 0, proc.stdout + proc.stderr

    payload = tg._newest_payload(db_path, B, "task.completed")
    assert payload["receipt_replaced"] is True
    assert payload["answered_in"] == CALLER
    assert payload["covered_while_parked"] is True

    # The duplicate-close guard reads the newest payload: the second close is
    # still the written:false no-op, not a second completion.
    again = tws.run_script("task_complete.py", "--task", B, "--summary",
                           "A second, different answer.", "--short", "Different.",
                           pa_home=tmp_path)
    assert again.returncode == 0, again.stdout + again.stderr
    assert tws.out_json(again)["written"] is False
    assert tws.out_json(again)["answered_in"] == CALLER


def test_p11b_replace_on_an_ordinary_done_task_writes_no_stray_keys(tmp_path, monkeypatch):
    """Without covered_while_parked, the replacement payload is exactly
    today's shape — no coverage keys appear."""
    db_path = tws.make_case(tmp_path, monkeypatch)
    _seed_done_with_completed(db_path, B, payload={"result_chars": 11})

    proc = tws.run_script(
        "task_complete.py", "--task", B, "--summary", "Replaced answer.",
        "--short", "Replaced.", "--replace-routing-receipt", pa_home=tmp_path,
        extra_env={"PA_WORKER_DISPATCH_ID": REPLACE_DISPATCH})
    assert proc.returncode == 0, proc.stdout + proc.stderr

    payload = tg._newest_payload(db_path, B, "task.completed")
    assert payload["receipt_replaced"] is True
    assert payload["old_result_short"] == "Old."
    assert payload["replaced_by_dispatch"] == REPLACE_DISPATCH
    assert payload["routed_by_dispatch"] is None
    assert set(payload) == {"result_chars", "receipt_replaced", "old_result_short",
                            "replaced_by_dispatch", "routed_by_dispatch"}, payload


# ---------------------------------------------------------------------------
# P12 — the newest-message rule keeps today's edges (brief 04 rule list)
# ---------------------------------------------------------------------------

def _seed_meta_next_action(db_path, action):
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT INTO conversation_meta (conversation_id, tenant_id, title,"
            " recap, next_action, updated_at) VALUES (?, ?, 'T', '', ?, ?)",
            (CALLER, tws.TENANT_ID, action, "2026-12-01T09:00:06.000Z"))
    conn.close()


def _seed_done_newer_task(db_path, task_id, created_at):
    """A newer task already done with its own plain completion payload."""
    _seed_message(db_path, task_id, created_at=created_at)
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute("UPDATE tasks SET state = 'done' WHERE task_id = ?", (task_id,))
        conn.execute(
            "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary,"
            " payload_json, ts) VALUES (?, ?, ?, 'task.completed', NULL, ?, ?)",
            (tws.TENANT_ID, task_id, "s-" + "e2" * 6,
             json.dumps({"result_chars": 3}), "2026-12-01T09:00:07.000Z"))
    conn.close()


def test_p12a_older_task_finishing_never_rewrites_a_newer_tasks_action(
        tmp_path, monkeypatch):
    """A NEWER done task stored its own next action; the OLDER running task
    closes with --next — the stored action is unchanged."""
    db_path = _seed_caller(tmp_path, monkeypatch)  # CALLER created 09:00:00
    NEWER = "vi-" + "3c" * 6
    _seed_done_newer_task(db_path, NEWER, created_at="2026-12-01T09:00:05.000Z")
    _seed_meta_next_action(db_path, "The newer task's own next step")

    proc = _complete(tmp_path, "--next", "The older task's would-be next step")
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert _next_action(db_path) == "The newer task's own next step"


def test_p12b_a_newer_waiting_message_keeps_the_closing_task_from_counting_as_newest(
        tmp_path, monkeypatch):
    """A newer message still waiting (not covered) is the conversation's
    newest message: the closing task's --next is not stored, the stored
    action is untouched, and the waiting message stays received."""
    db_path = _seed_caller(tmp_path, monkeypatch)
    _seed_parked(db_path)  # B received + followups queued, created 09:00:01
    _seed_meta_next_action(db_path, "The stored action")

    proc = _complete(tmp_path, "--next", "Would-be new action")
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert _next_action(db_path) == "The stored action"
    assert tg._state(db_path, B) == "received"


def test_p12c_an_ordinary_batched_turn_stores_the_anchor_next(tmp_path, monkeypatch):
    """The plain D8 close (no --covers) gives the member `answered_in`; the
    member is therefore not the newest message and the anchor's --next lands."""
    db_path = tg._seed_turn_case(tmp_path, monkeypatch)
    assert tg._mark_turn(tmp_path, CALLER, tg.MEMBER).returncode == 0
    tg._coverage_note(tmp_path, CALLER, "Answered the anchor question")
    tg._coverage_note(tmp_path, tg.MEMBER, "Answered the member question")

    proc = _complete(tmp_path, "--next", NEXT_TEXT)
    assert proc.returncode == 0, proc.stdout + proc.stderr

    assert tg._state(db_path, tg.MEMBER) == "done"
    assert tg._newest_payload(db_path, tg.MEMBER, "task.completed")["answered_in"] == CALLER
    assert _next_action(db_path) == NEXT_TEXT
