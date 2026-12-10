#!/usr/bin/env python3
"""Condition-resume follow-up close guard.

Incident pinned (2026-11-24, vi-fb9dbdf294cc folded into vi-e6a2b7283337 on
conversation vi-9ebf934336ed): a worker closed an ``Automatic follow-up
[cr-710a6d78]`` turn ``done`` WITHOUT calling ``condition_resume.py resolve``
or ``condition_resume.py rearm``. The reminder entry in reminders.json was
already consumed when the turn fired, so the condition-resume state was left
``status: "active"`` with no rearmed event, pinning the whole conversation at
the top of Recent as ``Delayed`` for 12 days.

The guard in ``task_complete.py``: a done close whose closing task(s)
(``args.task`` + ``--covers``/turn-member closes inside the same transaction)
include an ``Automatic follow-up [cr-<8hex>]:`` task whose
``<PA_HOME>/condition-resume/<cr_id>.json`` is ``status: "active"`` AND has no
``rearmed`` history event at/after the task's ``created_at`` is REFUSED inside
the transaction (everything rolls back). It names ``cr-<id>`` and BOTH exits:
``condition_resume.py resolve --id <cr-id> --outcome ...`` and
``condition_resume.py rearm --id <cr-id>``.

Fail-OPEN: non-CR tasks, missing/corrupt/non-dict state, non-active status,
unparseable ``created_at``, ``--glance``, ``--replace-routing-receipt``, and
``PA_VOICE_SALVAGE_CLOSE`` are never blocked.

Fixtures reuse ``test_worker_scripts`` (``make_case``/``run_script``/
``fetch_one``, isolated per-test ``PA_HOME``, real subprocesses), same
convention as ``test_task_complete_promise_guard.py``.
"""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path

import test_worker_scripts as tws

CR_TASK_ID = tws.TASK_ID
FOLLOW_TASK_ID = "vi-f0110f112233"

CR_REQUEST = "Automatic follow-up [cr-abcd1234]: check build. ..."
CR_REQUEST_OTHER = "Automatic follow-up [cr-deadbeef]: re-check the build. ..."
CR_CREATED_AT = "2026-12-01T10:00:00Z"


def _set_task(db_path, task_id, **cols):
    conn = sqlite3.connect(db_path)
    with conn:
        assignments = ", ".join(f"{k} = ?" for k in cols)
        conn.execute(f"UPDATE tasks SET {assignments} WHERE task_id = ?",
                     (*cols.values(), task_id))
    conn.close()


def _write_cr(pa_home: Path, cr_id: str, state) -> None:
    cr_dir = Path(pa_home) / "condition-resume"
    cr_dir.mkdir(parents=True, exist_ok=True)
    target = cr_dir / f"{cr_id}.json"
    if isinstance(state, str):
        target.write_text(state, encoding="utf-8")
    else:
        target.write_text(json.dumps(state), encoding="utf-8")


def _state(db_path, task_id=CR_TASK_ID) -> str:
    return tws.fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                         (task_id,))["state"]


def _close(db_path, *extra, task_id=CR_TASK_ID, summary="Done.",
           pa_home=None, extra_env=None):
    argv = ["--task", task_id, "--summary", summary, *extra]
    return tws.run_script("task_complete.py", *argv,
                          pa_home=pa_home if pa_home is not None else db_path.parent.parent,
                          extra_env=extra_env)


def _active_cr(cr_id="cr-abcd1234", history=None, **extra):
    state = {"id": cr_id, "label": "check build", "status": "active",
             "condition": "build is green", "action": "report back",
             "check_in_minutes": 5, "max_attempts": 4, "attempt": 1,
             "history": history if history is not None else [
                 {"event": "armed", "at": "2026-12-01T09:00:00+00:00", "attempt": 1},
                 {"event": "checked", "at": "2026-12-01T10:01:00+00:00"},
             ]}
    state.update(extra)
    return state


# ---------------------------------------------------------------------------
# 1. An unresolved active CR follow-up turn cannot close done.
# ---------------------------------------------------------------------------

def test_refuses_unresolved_active_cr_followup(tmp_path, monkeypatch):
    db = tws.make_case(tmp_path, monkeypatch, task_state="running")
    _set_task(db, CR_TASK_ID, request_text=CR_REQUEST, created_at=CR_CREATED_AT)
    _write_cr(tmp_path, "cr-abcd1234", _active_cr())

    blocked = _close(db, pa_home=tmp_path)

    assert blocked.returncode != 0, blocked.stdout + blocked.stderr
    err = blocked.stderr
    assert "cr-abcd1234" in err, err
    assert "condition_resume.py resolve" in err, err
    assert "condition_resume.py rearm" in err, err
    assert CR_TASK_ID in err, err
    assert _state(db, CR_TASK_ID) == "running"
    # nothing written on the refusal
    row = tws.fetch_one(db, "SELECT result_summary FROM tasks WHERE task_id = ?",
                        (CR_TASK_ID,))
    assert row["result_summary"] is None


# ---------------------------------------------------------------------------
# 2. Same guard when the CR follow-up member is closed together via --covers /
#    --covers-all; the whole transaction rolls back.
# ---------------------------------------------------------------------------

def _seed_turn_case(tmp_path, monkeypatch):
    db = tws.make_case(tmp_path, monkeypatch, task_state="running")
    _set_task(db, CR_TASK_ID, request_text="Do X", created_at="2026-12-01T09:00:00Z")
    tws.seed_task(db, task_id=FOLLOW_TASK_ID, state="routed",
                  request_text=CR_REQUEST_OTHER, conversation_id=CR_TASK_ID,
                  created_at=CR_CREATED_AT)
    _write_cr(tmp_path, "cr-deadbeef",
              {"id": "cr-deadbeef", "label": "re-check", "status": "active",
               "history": [{"event": "armed", "at": "2026-12-01T09:00:00+00:00",
                            "attempt": 1}]})
    # Seed the batched-turn marker (`task.progress` carrying turn_group +
    # turn_tasks) on the caller; vi-follow112233 is not a vi-<12hex> id so
    # `task_steer.py turn` would reject it, but close_turn_members reads the
    # marker straight from events.
    conn = sqlite3.connect(db)
    payload = json.dumps({"turn_group": "tg-cr-guard",
                          "turn_tasks": [CR_TASK_ID, FOLLOW_TASK_ID]})
    with conn:
        for tid, n in ((CR_TASK_ID, 1), (FOLLOW_TASK_ID, 2)):
            conn.execute(
                "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary,"
                " payload_json, ts) VALUES (?, ?, ?, 'task.progress', NULL, ?, ?)",
                (tws.TENANT_ID, tid, f"tg-cr-guard-{n}", payload,
                 "2026-12-01T09:00:03.000Z"))
    conn.close()
    return db


def test_refuses_when_cr_followup_is_closed_via_covers(tmp_path, monkeypatch):
    db = _seed_turn_case(tmp_path, monkeypatch)

    blocked = _close(db, "--covers", FOLLOW_TASK_ID, pa_home=tmp_path)

    assert blocked.returncode != 0, blocked.stdout + blocked.stderr
    err = blocked.stderr + blocked.stdout
    assert "cr-deadbeef" in err, err
    # rollback: BOTH stay non-done
    assert _state(db, CR_TASK_ID) != "done"
    assert _state(db, FOLLOW_TASK_ID) != "done"

    # --covers-all works the same when the CR follow-up is a turn member
    blocked_all = _close(db, "--covers-all", pa_home=tmp_path)
    assert blocked_all.returncode != 0, blocked_all.stdout + blocked_all.stderr
    assert "cr-deadbeef" in (blocked_all.stderr + blocked_all.stdout)
    assert _state(db, CR_TASK_ID) != "done"
    assert _state(db, FOLLOW_TASK_ID) != "done"


# ---------------------------------------------------------------------------
# 3. Once resolved (met/cancelled/exhausted) the close passes.
# ---------------------------------------------------------------------------

def test_allows_once_resolved(tmp_path, monkeypatch):
    for status in ("met", "cancelled", "exhausted"):
        db = tws.make_case(tmp_path / status, monkeypatch, task_state="running")
        _set_task(db, CR_TASK_ID, request_text=CR_REQUEST, created_at=CR_CREATED_AT)
        _write_cr(tmp_path / status, "cr-abcd1234", _active_cr(status=status))

        ok = _close(db, pa_home=tmp_path / status)

        assert ok.returncode == 0, ok.stdout + ok.stderr
        assert _state(db, CR_TASK_ID) == "done"


# ---------------------------------------------------------------------------
# 4. Once rearmed (history rearmed at/after task created_at) the close passes.
# ---------------------------------------------------------------------------

def test_allows_once_rearmed_after_task_created(tmp_path, monkeypatch):
    db = tws.make_case(tmp_path, monkeypatch, task_state="running")
    _set_task(db, CR_TASK_ID, request_text=CR_REQUEST, created_at=CR_CREATED_AT)
    history = [
        {"event": "armed", "at": "2026-12-01T09:00:00+00:00", "attempt": 1},
        {"event": "checked", "at": "2026-12-01T10:01:00+00:00"},
        {"event": "rearmed", "at": "2026-12-01T10:02:00+00:00", "attempt": 2},
    ]
    _write_cr(tmp_path, "cr-abcd1234", _active_cr(history=history))

    ok = _close(db, pa_home=tmp_path)

    assert ok.returncode == 0, ok.stdout + ok.stderr
    assert _state(db, CR_TASK_ID) == "done"


def test_rearmed_before_task_created_does_not_count(tmp_path, monkeypatch):
    db = tws.make_case(tmp_path, monkeypatch, task_state="running")
    _set_task(db, CR_TASK_ID, request_text=CR_REQUEST, created_at=CR_CREATED_AT)
    history = [
        {"event": "rearmed", "at": "2026-12-01T09:59:00+00:00", "attempt": 1},
    ]
    _write_cr(tmp_path, "cr-abcd1234", _active_cr(history=history))

    blocked = _close(db, pa_home=tmp_path)

    assert blocked.returncode != 0, blocked.stdout + blocked.stderr
    assert _state(db, CR_TASK_ID) == "running"


# ---------------------------------------------------------------------------
# 5. No false positives: non-CR tasks, missing/corrupt state, glance, salvage.
# ---------------------------------------------------------------------------

def test_ignores_non_cr_tasks_and_missing_or_corrupt_state(tmp_path, monkeypatch):
    # (a) normal task + an unrelated active cr-*.json in the same conversation
    db = tws.make_case(tmp_path, monkeypatch, task_state="running")
    _write_cr(tmp_path, "cr-abcd1234", _active_cr(conversation_id=CR_TASK_ID))
    ok = _close(db, pa_home=tmp_path)
    assert ok.returncode == 0, ok.stdout + ok.stderr
    assert _state(db, CR_TASK_ID) == "done"

    # (b) CR follow-up with MISSING condition-resume file -> fail open, done
    home = tmp_path / "missing"
    db2 = tws.make_case(home, monkeypatch, task_state="running")
    _set_task(db2, CR_TASK_ID,
              request_text="Automatic follow-up [cr-99999999]: check. ...",
              created_at=CR_CREATED_AT)
    ok2 = _close(db2, pa_home=home)
    assert ok2.returncode == 0, ok2.stdout + ok2.stderr
    assert _state(db2, CR_TASK_ID) == "done"

    # (c) CR follow-up with CORRUPT json -> fail open, done
    home3 = tmp_path / "corrupt"
    db3 = tws.make_case(home3, monkeypatch, task_state="running")
    _set_task(db3, CR_TASK_ID,
              request_text="Automatic follow-up [cr-99999999]: check. ...",
              created_at=CR_CREATED_AT)
    _write_cr(home3, "cr-99999999", "{ not json at all ")
    ok3 = _close(db3, pa_home=home3)
    assert ok3.returncode == 0, ok3.stdout + ok3.stderr
    assert _state(db3, CR_TASK_ID) == "done"

    # (d) CR follow-up with non-dict json -> fail open, done
    home4 = tmp_path / "nondict"
    db4 = tws.make_case(home4, monkeypatch, task_state="running")
    _set_task(db4, CR_TASK_ID,
              request_text="Automatic follow-up [cr-99999999]: check. ...",
              created_at=CR_CREATED_AT)
    _write_cr(home4, "cr-99999999", json.dumps(["not", "a", "dict"]))
    ok4 = _close(db4, pa_home=home4)
    assert ok4.returncode == 0, ok4.stdout + ok4.stderr
    assert _state(db4, CR_TASK_ID) == "done"


def test_glance_and_salvage_close_are_not_blocked(tmp_path, monkeypatch):
    # --glance on an unresolved active CR follow-up is not blocked by this guard
    home = tmp_path / "glance"
    db = tws.make_case(home, monkeypatch, task_state="running")
    _set_task(db, CR_TASK_ID, request_text=CR_REQUEST, created_at=CR_CREATED_AT)
    _write_cr(home, "cr-abcd1234", _active_cr())
    ok = _close(db, "--glance", pa_home=home)
    assert ok.returncode == 0, ok.stdout + ok.stderr

    # PA_VOICE_SALVAGE_CLOSE=test on an unresolved active CR follow-up is not blocked
    home2 = tmp_path / "salvage"
    db2 = tws.make_case(home2, monkeypatch, task_state="running")
    _set_task(db2, CR_TASK_ID, request_text=CR_REQUEST, created_at=CR_CREATED_AT)
    _write_cr(home2, "cr-abcd1234", _active_cr())
    ok2 = _close(db2, pa_home=home2, extra_env={"PA_VOICE_SALVAGE_CLOSE": "test"})
    assert ok2.returncode == 0, ok2.stdout + ok2.stderr
