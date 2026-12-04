#!/usr/bin/env python3
"""Routed-ask loopback ENFORCEMENT (2026-09-27) — the deterministic follow-up
to ``test_route_loopback.py``.

Incident this pins: voice-inbox task vi-df5b56f7470a was routed by a triage
worker via ``route_task.py`` (state -> ``routed``), then 22s later THE SAME
routing worker's own dispatch ran ``task_complete.py --task vi-... --summary
"...routed to the Money topic..."`` and closed it ``done`` with its own
routing note as the answer — a prompt-only rule violation
(``projects/voice-inbox/CLAUDE.md`` "Routed-ask loopback"). The destination
worker's real completion then hit the pre-existing ``done -> done`` refusal
and the operator's card was stuck with the receipt, never the answer.

This suite adds a DETERMINISTIC (no text heuristics) enforcement in
``task_complete.py``:

  A. A ``--task`` completion is refused when the task is ``routed`` AND the
     caller is the SAME dispatch that routed it (identity: the ``task.routed``
     event's ``routed_by_dispatch`` payload field, now written by
     ``route_task.py`` from ``PA_WORKER_DISPATCH_ID``, compared against the
     caller's own ``PA_WORKER_DISPATCH_ID``). Absent identity on either side
     fails OPEN (no refusal) — the mechanism cannot fabricate an identity it
     was never given.
  B. ``--replace-routing-receipt`` is a safety net for a card ALREADY stuck
     with a routing-receipt closure (the legacy shape, reproduced here by
     seeding the ledger directly the way the incident actually looked,
     since the fixed code in (A) can no longer produce that state from the
     real scripts) — a DIFFERENT dispatch than the one that closed it may
     replace the receipt with the real answer.

Fixtures are reused from ``test_worker_scripts`` (same suite convention as
``test_route_loopback.py``): isolated per-test ``PA_HOME``, real producer
output, real subprocesses.
"""

from __future__ import annotations

import json
import sqlite3

import pytest

import test_worker_scripts as tws

ANSWER = "The Q3 report shows revenue up 12% over Q2, led by the services line."
SHORT = "Revenue grew 12% from last quarter, mostly from services."

ROUTER_DISPATCH = "d-router-000000000001"
OTHER_ROUTER_DISPATCH = "d-router-000000000002"
DEST_DISPATCH = "d-dest-000000000001"

LEGACY_RECEIPT = ("Routed and verified. The operator should watch the other "
                   "topic for the answer.")
LEGACY_SHORT = "Routed to the Money topic; the bill will be pulled from there."


def _seed_event(db_path, task_id: str, kind: str, payload: dict, ref_id: str) -> None:
    """Direct events-table insert — mirrors the INSERT the scripts themselves
    run, used ONLY to seed a ledger state the FIXED scripts can no longer
    produce (the legacy same-dispatch routing-receipt closure)."""
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)"
            " VALUES (?, ?, ?, ?, ?, ?, ?)",
            (tws.TENANT_ID, task_id, ref_id, kind, None,
             json.dumps(payload, ensure_ascii=False), tws.iso_now()),
        )
    conn.close()


def _seed_legacy_routing_receipt_incident(tmp_path, monkeypatch) -> object:
    """A task already ``done``, closed by its OWN routing dispatch with the
    routing note as the (wrong) answer — the exact vi-df5b56f7470a shape.
    Built by direct ledger seeding (state=done + the two events), not by
    running the real scripts in sequence, because the fix in (A) refuses
    that sequence outright now."""
    db_path = tws.make_case(tmp_path, monkeypatch, task_state="done")
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "UPDATE tasks SET routed_to = ?, result_summary = ?, result_short = ?"
            " WHERE task_id = ?",
            (tws.TOPIC_KEY, LEGACY_RECEIPT, LEGACY_SHORT, tws.TASK_ID),
        )
    conn.close()
    _seed_event(db_path, tws.TASK_ID, "task.routed",
                {"routed_to": tws.TOPIC_KEY, "reason": "reports fit here",
                 "routed_by_dispatch": ROUTER_DISPATCH}, "s-" + "11" * 6)
    _seed_event(db_path, tws.TASK_ID, "task.completed",
                {"result_chars": len(LEGACY_RECEIPT), "closed_by_dispatch": ROUTER_DISPATCH},
                "s-" + "22" * 6)
    return db_path


# ---------------------------------------------------------------------------
# A. Routed-ask loopback refusal (real route_task.py -> real task_complete.py)
# ---------------------------------------------------------------------------


def test_1_route_then_close_by_the_same_dispatch_is_refused(tmp_path, monkeypatch):
    db_path = tws.make_case(tmp_path, monkeypatch)
    routed = tws.run_script(
        "route_task.py", "--task", tws.TASK_ID, "--topic", tws.TOPIC_KEY,
        "--reason", "reports fit here", pa_home=tmp_path,
        extra_env={"PA_WORKER_DISPATCH_ID": ROUTER_DISPATCH},
    )
    assert routed.returncode == 0, routed.stderr

    # Identity was recorded on the task.routed event.
    ev = tws.fetch_one(
        db_path, "SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.routed'",
        (tws.TASK_ID,))
    assert json.loads(ev["payload_json"])["routed_by_dispatch"] == ROUTER_DISPATCH

    blocked = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", ANSWER, "--short", SHORT,
        pa_home=tmp_path, extra_env={"PA_WORKER_DISPATCH_ID": ROUTER_DISPATCH},
    )
    tws.expect_fail(blocked, "route stage")

    task = tws.fetch_one(db_path, "SELECT state, result_summary FROM tasks WHERE task_id = ?",
                          (tws.TASK_ID,))
    assert task["state"] == "routed", "the refusal must leave the task open for the destination"
    assert task["result_summary"] is None


def test_2_route_then_close_by_a_different_dispatch_succeeds(tmp_path, monkeypatch):
    db_path = tws.make_case(tmp_path, monkeypatch)
    assert tws.run_script(
        "route_task.py", "--task", tws.TASK_ID, "--topic", tws.TOPIC_KEY,
        "--reason", "reports fit here", pa_home=tmp_path,
        extra_env={"PA_WORKER_DISPATCH_ID": ROUTER_DISPATCH},
    ).returncode == 0

    done = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", ANSWER, "--short", SHORT,
        pa_home=tmp_path, extra_env={"PA_WORKER_DISPATCH_ID": DEST_DISPATCH},
    )
    assert done.returncode == 0, done.stderr

    task = tws.fetch_one(db_path, "SELECT state, result_summary, result_short FROM tasks"
                                    " WHERE task_id = ?", (tws.TASK_ID,))
    assert task["state"] == "done"
    assert task["result_summary"] == ANSWER
    assert task["result_short"] == SHORT


def test_3_route_then_close_with_no_dispatch_env_succeeds(tmp_path, monkeypatch):
    """The bot's late closure sweep runs task_complete.py without worker env
    (runVoiceLedgerScript spawns with no PA_WORKER_DISPATCH_ID) — identity
    absent on the CALLER side must fail OPEN, never block a legitimate close."""
    db_path = tws.make_case(tmp_path, monkeypatch)
    assert tws.run_script(
        "route_task.py", "--task", tws.TASK_ID, "--topic", tws.TOPIC_KEY,
        "--reason", "reports fit here", pa_home=tmp_path,
        extra_env={"PA_WORKER_DISPATCH_ID": ROUTER_DISPATCH},
    ).returncode == 0

    done = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", ANSWER, "--short", SHORT,
        pa_home=tmp_path, extra_env={"PA_WORKER_DISPATCH_ID": None},
    )
    assert done.returncode == 0, done.stderr
    task = tws.fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?", (tws.TASK_ID,))
    assert task["state"] == "done"


# ---------------------------------------------------------------------------
# B. --replace-routing-receipt override safety net
# ---------------------------------------------------------------------------


def test_4_legacy_incident_replace_routing_receipt_by_a_different_dispatch_succeeds(
        tmp_path, monkeypatch):
    db_path = _seed_legacy_routing_receipt_incident(tmp_path, monkeypatch)

    replaced = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", ANSWER, "--short", SHORT,
        "--replace-routing-receipt", pa_home=tmp_path,
        extra_env={"PA_WORKER_DISPATCH_ID": DEST_DISPATCH},
    )
    assert replaced.returncode == 0, replaced.stdout + replaced.stderr

    task = tws.fetch_one(
        db_path, "SELECT state, result_summary, result_short FROM tasks WHERE task_id = ?",
        (tws.TASK_ID,))
    assert task["state"] == "done"
    assert task["result_summary"] == ANSWER, "the card must carry the real answer now"
    assert task["result_short"] == SHORT

    audit = tws.fetch_all(
        db_path, "SELECT kind, payload_json FROM events WHERE task_id = ? ORDER BY event_id",
        (tws.TASK_ID,))
    assert [e["kind"] for e in audit] == ["task.routed", "task.completed", "task.completed"]
    last_payload = json.loads(audit[-1]["payload_json"])
    assert last_payload.get("receipt_replaced") is True
    assert last_payload.get("old_result_short") == LEGACY_SHORT
    assert last_payload.get("replaced_by_dispatch") == DEST_DISPATCH
    assert last_payload.get("routed_by_dispatch") == ROUTER_DISPATCH


def test_4b_replace_is_one_shot_a_second_replace_by_a_third_dispatch_is_refused(
        tmp_path, monkeypatch):
    """Replay protection: after a successful replace, the LATEST task.completed
    event is the audit event itself, which carries no closed_by_dispatch (only
    receipt_replaced/old_result_short/replaced_by_dispatch/routed_by_dispatch)
    — so a second --replace-routing-receipt attempt (even by a genuinely
    different, third dispatch) finds no routing-receipt-closure shape on the
    now-current closing event and is refused. A wrong replacement is thus
    one-shot per incident: the correction itself cannot be replaced again by
    this same mechanism."""
    db_path = _seed_legacy_routing_receipt_incident(tmp_path, monkeypatch)
    assert tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", ANSWER, "--short", SHORT,
        "--replace-routing-receipt", pa_home=tmp_path,
        extra_env={"PA_WORKER_DISPATCH_ID": DEST_DISPATCH},
    ).returncode == 0

    second = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", "A third answer.",
        "--short", "Third short.", "--replace-routing-receipt", pa_home=tmp_path,
        extra_env={"PA_WORKER_DISPATCH_ID": "d-third-dispatch"},
    )
    tws.expect_fail(second, "closed by its own routing dispatch")

    task = tws.fetch_one(db_path, "SELECT result_summary FROM tasks WHERE task_id = ?",
                          (tws.TASK_ID,))
    assert task["result_summary"] == ANSWER, "the first replace's answer must survive untouched"


def test_4c_plain_close_after_a_successful_replace_does_not_name_the_flag(
        tmp_path, monkeypatch):
    """Negative twin of test 4b: after a successful replace, a later plain
    done -> done attempt (no --replace-routing-receipt) must not dangle the
    flag either — the same closed_by_dispatch absence that refuses a second
    replace also means replace_conditions_hold is False for the plain-refusal
    message."""
    db_path = _seed_legacy_routing_receipt_incident(tmp_path, monkeypatch)
    assert tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", ANSWER, "--short", SHORT,
        "--replace-routing-receipt", pa_home=tmp_path,
        extra_env={"PA_WORKER_DISPATCH_ID": DEST_DISPATCH},
    ).returncode == 0

    blocked = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", "Yet another answer.",
        "--short", "Another short.", pa_home=tmp_path,
        extra_env={"PA_WORKER_DISPATCH_ID": "d-third-dispatch"},
    )
    payload = tws.expect_fail(blocked, "illegal task state transition: done -> done")
    assert "--replace-routing-receipt" not in payload["error"], payload


def test_5_legacy_incident_replace_by_the_same_routing_dispatch_is_refused(
        tmp_path, monkeypatch):
    db_path = _seed_legacy_routing_receipt_incident(tmp_path, monkeypatch)

    blocked = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", ANSWER, "--short", SHORT,
        "--replace-routing-receipt", pa_home=tmp_path,
        extra_env={"PA_WORKER_DISPATCH_ID": ROUTER_DISPATCH},
    )
    tws.expect_fail(blocked, "--replace-routing-receipt")

    task = tws.fetch_one(db_path, "SELECT result_summary FROM tasks WHERE task_id = ?",
                          (tws.TASK_ID,))
    assert task["result_summary"] == LEGACY_RECEIPT, "the receipt must stay untouched"


def test_6_replace_routing_receipt_refused_without_a_routing_receipt(tmp_path, monkeypatch):
    """A normal done task (never routed, or closed by its destination) has no
    routing-receipt shape to replace — --replace-routing-receipt refuses."""
    db_path = tws.make_case(tmp_path, monkeypatch, task_state="running")
    assert tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", ANSWER, "--short", SHORT,
        pa_home=tmp_path, extra_env={"PA_WORKER_DISPATCH_ID": DEST_DISPATCH},
    ).returncode == 0
    task = tws.fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?", (tws.TASK_ID,))
    assert task["state"] == "done"

    refused = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", "A second, different answer.",
        "--short", "Another short.", "--replace-routing-receipt", pa_home=tmp_path,
        extra_env={"PA_WORKER_DISPATCH_ID": "d-someone-else"},
    )
    tws.expect_fail(refused, "routing dispatch")
    task = tws.fetch_one(db_path, "SELECT result_summary FROM tasks WHERE task_id = ?",
                          (tws.TASK_ID,))
    assert task["result_summary"] == ANSWER, "the untouched normal completion must survive"


def test_7_done_done_refusal_names_the_override_flag_when_replace_conditions_hold(
        tmp_path, monkeypatch):
    _seed_legacy_routing_receipt_incident(tmp_path, monkeypatch)

    blocked = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", ANSWER, "--short", SHORT,
        pa_home=tmp_path, extra_env={"PA_WORKER_DISPATCH_ID": DEST_DISPATCH},
    )
    tws.expect_fail(blocked, "--replace-routing-receipt")


def test_7b_done_done_refusal_does_not_name_the_flag_when_conditions_do_not_hold(
        tmp_path, monkeypatch):
    """Negative twin of test 7 (a check must be able to FAIL): a task routed
    by R and properly closed by its destination D has no routing-receipt
    shape — a later plain done->done attempt by a third dispatch E must NOT
    dangle --replace-routing-receipt in its refusal."""
    db_path = tws.make_case(tmp_path, monkeypatch)
    assert tws.run_script(
        "route_task.py", "--task", tws.TASK_ID, "--topic", tws.TOPIC_KEY,
        "--reason", "reports fit here", pa_home=tmp_path,
        extra_env={"PA_WORKER_DISPATCH_ID": ROUTER_DISPATCH},
    ).returncode == 0
    assert tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", ANSWER, "--short", SHORT,
        pa_home=tmp_path, extra_env={"PA_WORKER_DISPATCH_ID": DEST_DISPATCH},
    ).returncode == 0

    blocked = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", "Yet another answer.",
        "--short", "Another short.", pa_home=tmp_path,
        extra_env={"PA_WORKER_DISPATCH_ID": "d-third-dispatch"},
    )
    payload = tws.expect_fail(blocked, "illegal task state transition: done -> done")
    assert "--replace-routing-receipt" not in payload["error"], payload


def test_replace_routing_receipt_is_task_mode_only(tmp_path, monkeypatch):
    """Parser legality: the flag has no meaning with --create (mirrors --force's
    --create-only gating)."""
    tmp_home = tmp_path
    monkeypatch.setenv("PA_HOME", str(tmp_home))
    db_path = tws.make_ledger(tmp_home)
    result = tws.run_script(
        "task_complete.py", "--create", "--skill", "daily-mail-brief",
        "--title", "t", "--short", "s", "--long", "l",
        "--replace-routing-receipt", pa_home=tmp_home,
    )
    assert result.returncode == 2, result.stdout + result.stderr
    assert "only valid with --task" in (result.stdout or "") + (result.stderr or "")


@pytest.mark.parametrize("flag,value", [
    ("--title", "New title"),
    ("--recap", "Something is happening now."),
    ("--next", "Reply with a decision."),
    ("--suggest", "Try this instead"),
])
def test_replace_routing_receipt_refuses_flags_it_would_silently_ignore(
        tmp_path, monkeypatch, flag, value):
    """D2 (orchestrator decision): replace mode skips conversation_meta and the
    suggested_items UPDATE, so --title/--recap/--next/--suggest would be
    silently dropped rather than applied — refuse at parse time (exit 2, no
    ledger touch at all) instead of mis-recording a caller's request."""
    db_path = _seed_legacy_routing_receipt_incident(tmp_path, monkeypatch)

    refused = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", ANSWER, "--short", SHORT,
        "--replace-routing-receipt", flag, value, pa_home=tmp_path,
        extra_env={"PA_WORKER_DISPATCH_ID": DEST_DISPATCH},
    )
    assert refused.returncode == 2, refused.stdout + refused.stderr
    assert "silently ignored" in (refused.stdout or "") + (refused.stderr or "")

    task = tws.fetch_one(db_path, "SELECT result_summary FROM tasks WHERE task_id = ?",
                          (tws.TASK_ID,))
    assert task["result_summary"] == LEGACY_RECEIPT, "a refused parse must not touch the ledger"


def test_replace_routing_receipt_without_the_silently_ignored_flags_still_succeeds(
        tmp_path, monkeypatch):
    """Negative twin of the parametrized refusal above (a check must be able to
    FAIL both ways): the same legacy incident, same caller, with none of
    --title/--recap/--next/--suggest passed, must still succeed — proves the
    new parser.error is scoped to those four flags, not to
    --replace-routing-receipt itself."""
    db_path = _seed_legacy_routing_receipt_incident(tmp_path, monkeypatch)

    replaced = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", ANSWER, "--short", SHORT,
        "--replace-routing-receipt", pa_home=tmp_path,
        extra_env={"PA_WORKER_DISPATCH_ID": DEST_DISPATCH},
    )
    assert replaced.returncode == 0, replaced.stdout + replaced.stderr


def test_replace_flag_refused_when_task_not_done(tmp_path, monkeypatch):
    """The --replace-routing-receipt flag requires the task to be in state
    'done' — a routing-receipt closure to replace. Attempt with state 'routed'
    must refuse at parse time (exit non-zero) with a clear error message naming
    the required state."""
    db_path = tws.make_case(tmp_path, monkeypatch)

    # Route the task so it enters state 'routed'.
    routed = tws.run_script(
        "route_task.py", "--task", tws.TASK_ID, "--topic", tws.TOPIC_KEY,
        "--reason", "reports fit here", pa_home=tmp_path,
        extra_env={"PA_WORKER_DISPATCH_ID": ROUTER_DISPATCH},
    )
    assert routed.returncode == 0, routed.stderr

    # Verify task is in state 'routed'.
    task_check = tws.fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                               (tws.TASK_ID,))
    assert task_check["state"] == "routed"

    # Attempt to call task_complete.py with --replace-routing-receipt on a
    # task in state 'routed' (not 'done'). Use a DIFFERENT dispatch ID.
    refused = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", ANSWER,
        "--short", SHORT, "--replace-routing-receipt", pa_home=tmp_path,
        extra_env={"PA_WORKER_DISPATCH_ID": OTHER_ROUTER_DISPATCH},
    )

    # Must fail with non-zero exit.
    assert refused.returncode != 0, refused.stdout + refused.stderr

    # Error message must contain the key phrases.
    error_text = refused.stdout + refused.stderr
    assert "requires task" in error_text, error_text
    assert "to be done" in error_text, error_text

    # Task state must remain unchanged (still 'routed').
    task_final = tws.fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                               (tws.TASK_ID,))
    assert task_final["state"] == "routed", "task must remain routed after refused flag"
