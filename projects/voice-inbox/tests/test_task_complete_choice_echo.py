#!/usr/bin/env python3
"""Choice-echo close guard (Try-again wave, 2026-11-08, incident vi-22695fb1155f).

The operator answered the exhausted-ask ("Try again" / "Answer with what you
have"); the resumed worker closed the task with
"Task completed successfully with answer 'Try again'" — the choice label became
the task's answer. ``task_complete.py`` now REFUSES a done close whose --short or
--summary IS (or quotes) a choice option label of the task's own asks, and
leaves the task running. Real subprocesses over a real ledger; the ask is
created by the real ``task_input.py`` and answered at the row level (the
answer-and-resume path is covered by the TS answer-resume suite).
"""

from __future__ import annotations

import json
import sqlite3

import test_worker_scripts as tws

OPTIONS = ["Try again", "Answer with what you have"]
INCIDENT_SHORT = "Task completed successfully with answer 'Try again'"
REAL_ANSWER = "The renewal is filed; the acknowledgement number is on the card."


def _case_with_answered_ask(tmp_path, monkeypatch, *, answered: bool = True):
    db_path = tws.make_case(tmp_path, monkeypatch, task_state="running")
    pa_home = db_path.parent.parent
    created = tws.run_script(
        "task_input.py", "create", "--task", tws.TASK_ID, "--kind", "choice",
        "--prompt", "The assistant stopped again before it finished answering this.",
        "--param", "options=" + json.dumps(OPTIONS), pa_home=pa_home)
    assert created.returncode == 0, created.stderr + created.stdout
    if answered:
        with sqlite3.connect(db_path) as conn:
            conn.execute("UPDATE input_requests SET status = 'answered' WHERE task_id = ?", (tws.TASK_ID,))
            conn.execute("UPDATE tasks SET state = 'running' WHERE task_id = ?", (tws.TASK_ID,))
    return db_path, pa_home


def _close(pa_home, *, summary: str, short: str | None = None):
    argv = ["--task", tws.TASK_ID, "--summary", summary]
    if short is not None:
        argv += ["--short", short]
    return tws.run_script("task_complete.py", *argv, pa_home=pa_home)


def _state(db_path) -> str:
    return tws.fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?", (tws.TASK_ID,))["state"]


def test_incident_short_is_refused_and_the_task_stays_open(tmp_path, monkeypatch):
    db_path, pa_home = _case_with_answered_ask(tmp_path, monkeypatch)
    blocked = _close(pa_home, summary="Processed the continuation as requested.", short=INCIDENT_SHORT)
    tws.expect_fail(blocked, "choice-echo guard")
    tws.expect_fail(blocked, "Try again")
    assert _state(db_path) == "running"


def test_bare_label_as_summary_is_refused(tmp_path, monkeypatch):
    db_path, pa_home = _case_with_answered_ask(tmp_path, monkeypatch)
    blocked = _close(pa_home, summary="Answer with what you have.", short=REAL_ANSWER)
    tws.expect_fail(blocked, "choice-echo guard")
    assert _state(db_path) == "running"


def test_a_real_answer_still_closes(tmp_path, monkeypatch):
    db_path, pa_home = _case_with_answered_ask(tmp_path, monkeypatch)
    ok = _close(pa_home, summary=REAL_ANSWER, short="Filed and confirmed.")
    assert ok.returncode == 0, ok.stderr + ok.stdout
    assert _state(db_path) == "done"


def test_a_long_answer_that_mentions_the_label_unquoted_is_not_touched(tmp_path, monkeypatch):
    db_path, pa_home = _case_with_answered_ask(tmp_path, monkeypatch)
    ok = _close(pa_home, summary="I will try again later is not what this says; the filing went through today.",
                short="Filed today.")
    assert ok.returncode == 0, ok.stderr + ok.stdout
    assert _state(db_path) == "done"


def test_a_task_with_no_choice_ask_is_never_checked(tmp_path, monkeypatch):
    db_path = tws.make_case(tmp_path, monkeypatch, task_state="running")
    ok = _close(db_path.parent.parent, summary="Try again", short="Try again")
    assert ok.returncode == 0, ok.stderr + ok.stdout
    assert _state(db_path) == "done"
