#!/usr/bin/env python3
"""Batched-turn coverage is decided DURING the reply (2026-11-09).

Incident: a worker reply that answered every message of a batched turn still
left sibling members `failed` ("not covered by the batched turn's single
reply"), silently, AFTER the fact - the worker was never told. Fix under test:

  * a close with a still-live (routed|running) member that has no coverage is
    REFUSED inside the same transaction (nothing written), naming each member;
  * `--covers <id>` (repeatable) / `--covers-all` declares coverage in the same
    call (a worker-authored `task.progress` marker, then the normal close);
  * `--uncovered <id>` leaves a member live for its own answer - never failed;
  * a member whose own dispatch failed keeps the old behaviour;
  * `--repair-covers <id> --reason ...` is the sanctioned repair edge for rows
    the old behaviour falsely failed (same turn group + `uncovered:true` only).

Every fixture drives the REAL producers (`task_steer.py turn` markers,
`task_telemetry.py` notes) and the REAL consumer (`task_complete.py`).
"""

from __future__ import annotations

import json
import sqlite3

import test_task_complete_turn_group as tg
import test_worker_scripts as tws

CALLER = tg.CALLER
MEMBER = tg.MEMBER
M3 = "vi-" + "ef" * 6
TURN_ID = tg.TURN_ID


def _seed_three(tmp_path, monkeypatch, *, m3_state="running"):
    db_path = tg._seed_turn_case(tmp_path, monkeypatch)
    tws.seed_task(db_path, task_id=M3, state=m3_state,
                  request_text="Also check the Q1 numbers",
                  conversation_id=CALLER,
                  created_at="2026-10-21T09:00:02.000Z")
    assert tg._mark_turn(tmp_path, CALLER, MEMBER, M3).returncode == 0
    return db_path


def _complete_with(tmp_path, *extra):
    return tg._complete(tmp_path, CALLER, *extra)


def _all_events(db_path):
    return tws.fetch_all(db_path, "SELECT event_id FROM events ORDER BY event_id")


# --- (a) refusal writes nothing ----------------------------------------------

def test_a_uncovered_live_members_refuse_and_write_nothing(tmp_path, monkeypatch):
    db_path = _seed_three(tmp_path, monkeypatch)
    before = _all_events(db_path)
    proc = _complete_with(tmp_path)
    err = tws.expect_fail(proc, "not covered")["error"]
    # every uncovered member is named with an excerpt of its request, plus the exits
    assert MEMBER in err and "Now compare that with Q2" in err
    assert M3 in err and "Also check the Q1 numbers" in err
    assert f"--covers {MEMBER}" in err or "--covers" in err
    assert "--uncovered" in err
    assert tg._state(db_path, CALLER) == "running"
    assert tg._state(db_path, MEMBER) == "running"
    assert tg._state(db_path, M3) == "running"
    assert _all_events(db_path) == before  # not one event row, not one marker
    row = tws.fetch_one(db_path, "SELECT result_summary FROM tasks WHERE task_id = ?", (CALLER,))
    assert row["result_summary"] is None


def test_a2_partial_coverage_still_refuses_only_the_uncovered(tmp_path, monkeypatch):
    db_path = _seed_three(tmp_path, monkeypatch)
    proc = _complete_with(tmp_path, "--covers", MEMBER)
    err = tws.expect_fail(proc, "not covered")["error"]
    assert M3 in err and "Also check the Q1 numbers" in err
    assert "Now compare that with Q2" not in err
    assert tg._state(db_path, MEMBER) == "running"  # the --covers marker rolled back too
    assert tg._events(db_path, MEMBER, "task.progress").__len__() == 1  # only the turn marker


# --- (b) --covers closes members done with the copied answer -------------------

def test_b_covers_marks_coverage_and_closes_members_done(tmp_path, monkeypatch):
    db_path = _seed_three(tmp_path, monkeypatch)
    proc = _complete_with(tmp_path, "--covers", MEMBER, "--covers", M3)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert tg._state(db_path, CALLER) == "done"
    for member in (MEMBER, M3):
        assert tg._state(db_path, member) == "done"
        payload = tg._newest_payload(db_path, member, "task.completed")
        assert payload["answered_in"] == CALLER and payload["turn_group"] == TURN_ID
        row = tws.fetch_one(db_path, "SELECT result_summary, result_short FROM tasks"
                                     " WHERE task_id = ?", (member,))
        assert row["result_summary"] == tg.ANSWER and row["result_short"] == tg.SHORT
        # the declaration is a worker-authored progress marker on the member
        steps = [json.loads(r["payload_json"]) for r in tg._events(db_path, member, "task.progress")]
        declared = [p for p in steps if p.get("coverage_declared_by") == CALLER]
        assert len(declared) == 1 and declared[0]["step"].strip()
        assert "turn_group" not in declared[0]
    caller_payload = tg._newest_payload(db_path, CALLER, "task.completed")
    assert caller_payload["turn_tasks"] == [MEMBER, M3]
    assert caller_payload.get("turn_uncovered", []) == []


def test_b2_covers_all_declares_every_live_member(tmp_path, monkeypatch):
    db_path = _seed_three(tmp_path, monkeypatch)
    proc = _complete_with(tmp_path, "--covers-all")
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert tg._state(db_path, MEMBER) == "done" and tg._state(db_path, M3) == "done"
    assert tg._newest_payload(db_path, CALLER, "task.completed")["turn_tasks"] == [MEMBER, M3]


def test_b3_natural_telemetry_coverage_still_counts(tmp_path, monkeypatch):
    db_path = _seed_three(tmp_path, monkeypatch)
    tg._coverage_note(tmp_path, MEMBER, "Answered the Q2 comparison")
    tg._coverage_note(tmp_path, M3, "Answered the Q1 check")
    proc = _complete_with(tmp_path)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert tg._state(db_path, MEMBER) == "done" and tg._state(db_path, M3) == "done"


# --- (c) declared-uncovered member stays live, never failed --------------------

def test_c_uncovered_declaration_leaves_member_live(tmp_path, monkeypatch):
    db_path = _seed_three(tmp_path, monkeypatch)
    before_member = tws.fetch_all(db_path, "SELECT event_id FROM events WHERE task_id = ?", (M3,))
    proc = _complete_with(tmp_path, "--covers", MEMBER, "--uncovered", M3)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert tg._state(db_path, CALLER) == "done"
    assert tg._state(db_path, MEMBER) == "done"
    assert tg._state(db_path, M3) == "running"          # live, never failed
    assert tg._events(db_path, M3, "task.failed") == []
    assert tg._events(db_path, M3, "task.completed") == []
    assert tws.fetch_all(db_path, "SELECT event_id FROM events WHERE task_id = ?", (M3,)) == before_member
    row = tws.fetch_one(db_path, "SELECT result_summary FROM tasks WHERE task_id = ?", (M3,))
    assert row["result_summary"] is None
    caller_payload = tg._newest_payload(db_path, CALLER, "task.completed")
    assert caller_payload["turn_tasks"] == [MEMBER]
    assert caller_payload["turn_uncovered"] == [M3]


def test_c2_covers_all_with_uncovered_exception(tmp_path, monkeypatch):
    db_path = _seed_three(tmp_path, monkeypatch)
    proc = _complete_with(tmp_path, "--covers-all", "--uncovered", M3)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert tg._state(db_path, MEMBER) == "done" and tg._state(db_path, M3) == "running"


def test_c3_uncovered_member_a_later_own_close_still_works(tmp_path, monkeypatch):
    """The live member keeps its own turn: its own task_complete closes it normally."""
    db_path = _seed_three(tmp_path, monkeypatch)
    assert _complete_with(tmp_path, "--covers", MEMBER, "--uncovered", M3).returncode == 0
    proc = tws.run_script("task_complete.py", "--task", M3, "--summary", tg.ANSWER + " Q1 too.",
                          "--short", tg.SHORT, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert tg._state(db_path, M3) == "done"


def test_c4_covers_all_never_closes_a_member_with_a_live_question(tmp_path, monkeypatch):
    """A member sitting at awaiting_input owns an open ask: --covers-all (and an
    explicit --covers on it) must neither close it nor refuse the close."""
    db_path = _seed_three(tmp_path, monkeypatch)
    # the member asked its question AFTER the batch was marked
    conn = sqlite3.connect(db_path)
    conn.execute("UPDATE tasks SET state = 'awaiting_input' WHERE task_id = ?", (M3,))
    conn.commit()
    conn.close()
    before = tws.fetch_all(db_path, "SELECT event_id FROM events WHERE task_id = ?", (M3,))
    for flags in (("--covers-all",), ("--covers", MEMBER, "--covers", M3)):
        proc = _complete_with(tmp_path, *flags)
        assert proc.returncode == 0, proc.stdout + proc.stderr
        assert tg._state(db_path, CALLER) == "done" and tg._state(db_path, MEMBER) == "done"
        assert tg._state(db_path, M3) == "awaiting_input"
        assert tws.fetch_all(db_path, "SELECT event_id FROM events WHERE task_id = ?", (M3,)) == before
        assert M3 not in tg._newest_payload(db_path, CALLER, "task.completed")["turn_tasks"]
        # reset for the second flag shape
        conn = sqlite3.connect(db_path)
        conn.execute("UPDATE tasks SET state = 'running' WHERE task_id IN (?, ?)", (CALLER, MEMBER))
        conn.execute("DELETE FROM events WHERE task_id IN (?, ?) AND kind IN ('task.completed')", (CALLER, MEMBER))
        conn.commit()
        conn.close()


def test_c5_uncovered_all_leaves_every_other_live_member_open(tmp_path, monkeypatch):
    """The worker-less runtime closer (a dead run's turn) cannot judge coverage:
    --uncovered-all closes only the caller; every other live member stays open
    (never failed, never refused) for its own turn."""
    db_path = _seed_three(tmp_path, monkeypatch)
    proc = _complete_with(tmp_path, "--uncovered-all")
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert tg._state(db_path, CALLER) == "done"
    assert tg._state(db_path, MEMBER) == "running" and tg._state(db_path, M3) == "running"
    assert tg._events(db_path, MEMBER, "task.failed") == [] and tg._events(db_path, M3, "task.failed") == []
    payload = tg._newest_payload(db_path, CALLER, "task.completed")
    assert payload["turn_tasks"] == [] and sorted(payload["turn_uncovered"]) == sorted([MEMBER, M3])


def test_c6_uncovered_all_is_exclusive_with_the_covers_flags(tmp_path, monkeypatch):
    db_path = _seed_three(tmp_path, monkeypatch)
    for extra in (("--covers-all",), ("--covers", MEMBER), ("--uncovered", MEMBER)):
        proc = _complete_with(tmp_path, "--uncovered-all", *extra)
        assert proc.returncode == 2 and "exclusive" in proc.stderr, proc.stdout + proc.stderr
    assert tg._state(db_path, CALLER) == "running"


# --- (d) real dispatch-failed member behaviour unchanged ----------------------

def test_d_dispatch_failed_member_without_coverage_stays_failed_close_succeeds(tmp_path, monkeypatch):
    db_path = tg._seed_turn_case(tmp_path, monkeypatch)
    assert tg._mark_turn(tmp_path, CALLER, MEMBER).returncode == 0
    tg._fail_member(db_path)
    proc = _complete_with(tmp_path)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert tg._state(db_path, CALLER) == "done"
    assert tg._state(db_path, MEMBER) == "failed"
    assert tg._events(db_path, MEMBER, "task.completed") == []
    assert tg._newest_payload(db_path, CALLER, "task.completed")["turn_uncovered"] == [MEMBER]


def test_d2_dispatch_failed_member_declared_covered_closes_through_the_edge(tmp_path, monkeypatch):
    db_path = tg._seed_turn_case(tmp_path, monkeypatch)
    assert tg._mark_turn(tmp_path, CALLER, MEMBER).returncode == 0
    tg._fail_member(db_path)
    proc = _complete_with(tmp_path, "--covers", MEMBER)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert tg._state(db_path, MEMBER) == "done"
    assert tg._newest_payload(db_path, MEMBER, "task.completed")["answered_in"] == CALLER


# --- flag legality ----------------------------------------------------------

def test_e0_flag_legality(tmp_path, monkeypatch):
    db_path = _seed_three(tmp_path, monkeypatch)
    both = _complete_with(tmp_path, "--covers", MEMBER, "--uncovered", MEMBER)
    assert both.returncode == 2 and "both" in both.stderr
    outsider = _complete_with(tmp_path, "--covers", "vi-" + "99" * 6)
    tws.expect_fail(outsider, "not a member")
    caller_self = _complete_with(tmp_path, "--covers", CALLER)
    tws.expect_fail(caller_self, "not a member")
    create = tws.run_script("task_complete.py", "--create", "--skill", "x", "--title", "t",
                            "--long", "body", "--short", "s", "--covers", MEMBER, pa_home=tmp_path)
    assert create.returncode == 2
    dup = _complete_with(tmp_path, "--covered-by", M3, "--covers", MEMBER)
    assert dup.returncode == 2
    assert tg._state(db_path, CALLER) == "running"


def test_e1_covers_outside_a_batched_turn_is_ignored_with_a_note(tmp_path, monkeypatch):
    """A lone task (no turn marker) given --covers still completes."""
    db_path = tg._seed_turn_case(tmp_path, monkeypatch)
    proc = _complete_with(tmp_path, "--covers", MEMBER)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert tg._state(db_path, CALLER) == "done"
    assert tg._state(db_path, MEMBER) == "running"


# --- (e) repair path ---------------------------------------------------------

LEGACY_REASON = ("not covered by the batched turn's single reply - the reply never "
                 "addressed this message; it needs its own answer")


def _legacy_falsely_failed(db_path, member, group=TURN_ID):
    """Reproduce the row shape the OLD close wrote: failed + task.failed
    {uncovered: true}. The old writer no longer exists, so the row is seeded."""
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute("UPDATE tasks SET state = 'failed' WHERE task_id = ?", (member,))
        conn.execute(
            "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)"
            " VALUES (?, ?, ?, 'task.failed', NULL, ?, ?)",
            (tws.TENANT_ID, member, "ref-" + member[-6:], json.dumps(
                {"reason": LEGACY_REASON, "turn_group": group, "uncovered": True}),
             "2026-10-21T10:00:00.000Z"))
    conn.close()


def _repair(tmp_path, anchor, *members, reason="the reply answered it"):
    argv = ["--task", anchor]
    for m in members:
        argv += ["--repair-covers", m]
    if reason is not None:
        argv += ["--reason", reason]
    return tws.run_script("task_complete.py", *argv, pa_home=tmp_path)


def _closed_anchor_with_legacy_failed(tmp_path, monkeypatch):
    db_path = tg._seed_turn_case(tmp_path, monkeypatch)
    assert tg._mark_turn(tmp_path, CALLER, MEMBER).returncode == 0
    _legacy_falsely_failed(db_path, MEMBER)
    proc = _complete_with(tmp_path)  # failed same-group no coverage: stays failed
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert tg._state(db_path, MEMBER) == "failed"
    return db_path


def test_e_repair_closes_a_falsely_failed_member_with_the_anchors_answer(tmp_path, monkeypatch):
    db_path = _closed_anchor_with_legacy_failed(tmp_path, monkeypatch)
    proc = _repair(tmp_path, CALLER, MEMBER)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert tg._state(db_path, MEMBER) == "done"
    payload = tg._newest_payload(db_path, MEMBER, "task.completed")
    assert payload["answered_in"] == CALLER and payload["turn_group"] == TURN_ID
    row = tws.fetch_one(db_path, "SELECT result_summary, result_short FROM tasks WHERE task_id = ?",
                        (MEMBER,))
    assert row["result_summary"] == tg.ANSWER and row["result_short"] == tg.SHORT
    steps = [json.loads(r["payload_json"]) for r in tg._events(db_path, MEMBER, "task.progress")]
    assert any(p.get("coverage_declared_by") == CALLER and "the reply answered it" in p["step"]
               for p in steps)
    # the anchor's own payload bookkeeping follows the repair
    caller_payload = tg._newest_payload(db_path, CALLER, "task.completed")
    assert MEMBER in caller_payload["turn_tasks"] and MEMBER not in caller_payload.get("turn_uncovered", [])
    # idempotent: a second run is refused (the row is no longer failed)
    tws.expect_fail(_repair(tmp_path, CALLER, MEMBER), "failed")


def test_e1_repair_refuses_without_a_declaration_reason(tmp_path, monkeypatch):
    db_path = _closed_anchor_with_legacy_failed(tmp_path, monkeypatch)
    proc = _repair(tmp_path, CALLER, MEMBER, reason=None)
    assert proc.returncode == 2
    assert tg._state(db_path, MEMBER) == "failed"


def test_e2_repair_refuses_a_member_outside_the_turn_group(tmp_path, monkeypatch):
    db_path = _closed_anchor_with_legacy_failed(tmp_path, monkeypatch)
    outsider = "vi-" + "77" * 6
    tws.seed_task(db_path, task_id=outsider, state="running", request_text="unrelated",
                  conversation_id=CALLER, created_at="2026-10-21T09:00:05.000Z")
    _legacy_falsely_failed(db_path, outsider)
    tws.expect_fail(_repair(tmp_path, CALLER, outsider), "turn group")
    assert tg._state(db_path, outsider) == "failed"


def test_e3_repair_refuses_a_member_marked_under_another_group(tmp_path, monkeypatch):
    db_path = tg._seed_turn_case(tmp_path, monkeypatch)
    tws.seed_task(db_path, task_id=M3, state="running", request_text="other batch",
                  conversation_id=CALLER, created_at="2026-10-21T09:00:02.000Z")
    assert tg._mark_turn(tmp_path, CALLER, MEMBER).returncode == 0
    # the member's NEWEST marker then names a different group
    assert tg._mark_turn(tmp_path, MEMBER, M3, turn_id="tg-other").returncode == 0
    _legacy_falsely_failed(db_path, MEMBER, group="tg-other")
    assert tg._complete(tmp_path, CALLER).returncode == 0
    tws.expect_fail(_repair(tmp_path, CALLER, MEMBER), "turn group")
    assert tg._state(db_path, MEMBER) == "failed"


def test_e4_repair_refuses_a_genuine_dispatch_failure(tmp_path, monkeypatch):
    """failed WITHOUT the uncovered:true event is a real dispatch failure."""
    db_path = tg._seed_turn_case(tmp_path, monkeypatch)
    assert tg._mark_turn(tmp_path, CALLER, MEMBER).returncode == 0
    tg._fail_member(db_path)
    assert tg._complete(tmp_path, CALLER).returncode == 0
    tws.expect_fail(_repair(tmp_path, CALLER, MEMBER), "uncovered")
    assert tg._state(db_path, MEMBER) == "failed"


def test_e5_repair_refuses_when_the_anchor_is_not_done(tmp_path, monkeypatch):
    db_path = tg._seed_turn_case(tmp_path, monkeypatch)
    assert tg._mark_turn(tmp_path, CALLER, MEMBER).returncode == 0
    _legacy_falsely_failed(db_path, MEMBER)
    tws.expect_fail(_repair(tmp_path, CALLER, MEMBER), "done")
    assert tg._state(db_path, MEMBER) == "failed"
