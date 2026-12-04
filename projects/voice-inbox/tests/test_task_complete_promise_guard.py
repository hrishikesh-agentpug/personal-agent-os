#!/usr/bin/env python3
"""Deferral-promise close guard (2026-11-02) — a done answer that IS a promise
cannot sail through the close seam unowned.

Incident this pins (plans/2026-11-02-background-handoff-audit.md, incident 1):
conversation vi-2dea22e57a95's final turn vi-95c8b693b4b5 completed ``done``
with the result "Spec-writing is in progress. I'll resume automatically when
the deep-planner finishes (or at the fallback wakeup), then launch the build
lane." No condition-resume was ever armed, no fallback covers done turns —
the conversation went silent forever. The promise lived in worker prose only.

The guard in ``task_complete.py`` (turn-completion rule 4 made deterministic):
a ``--task`` completion whose ``--summary`` or ``--short`` carries a
promise-shaped future commitment (the PROMISE_PHRASES vocabulary — the python
twin of pa/src/lib/promise-critic.ts, the ONE promise phrase list) is REFUSED
unless an owned follow-up exists for the conversation:

  A. refused with the arm recipe named — the worker arms
     ``condition_resume.py arm --conversation-id <task>`` first, then
     completes again (rule 4's own instruction), or answers with what IS done;
  B. the same close passes once an owned follow-up exists: an ACTIVE
     condition-resume arm for the task/conversation (chat/thread arms match
     ``routed_to``), or an ACTIVE watch-job row whose ``source.originTaskId``
     names the task (the ``watch_job`` PA_META arming);
  C. a resolved/exhausted arm owns nothing; a plain honest answer with no
     promise-shaped text is never touched (no false positives).

Fixtures are reused from ``test_worker_scripts`` (same suite convention as
``test_task_complete_close_seam.py``): isolated per-test ``PA_HOME``, real
producer output, real subprocesses.
"""

from __future__ import annotations

import json
import re
import sqlite3
from pathlib import Path

import test_worker_scripts as tws
import task_complete as tc

# The incident's own answer shape — the exact phrasing class that died
# silently on 2026-10-30.
PROMISE_SUMMARY = ("Spec-writing is in progress. I'll resume automatically "
                   "when the deep-planner finishes (or at the fallback "
                   "wakeup), then launch the build lane.")
PROMISE_SHORT = "Still working; I'll get back to you shortly."
PLAIN_ANSWER = "The renewal is filed; the acknowledgement number is on the card."
PLAIN_SHORT = "Filed and confirmed."


def _run(task_state: str = "running", *, tmp_path, monkeypatch):
    return tws.make_case(tmp_path, monkeypatch, task_state=task_state)


def _state(db_path, task_id: str = tws.TASK_ID) -> dict:
    return tws.fetch_one(
        db_path, "SELECT state, result_summary FROM tasks WHERE task_id = ?", (task_id,))


def _close(db_path, *, summary: str, short: str | None = None):
    argv = ["--task", tws.TASK_ID, "--summary", summary]
    if short is not None:
        argv += ["--short", short]
    return tws.run_script("task_complete.py", *argv, pa_home=db_path.parent.parent)


def _arm_cr(pa_home: Path, *, status: str = "active", conversation_id: str | None = None,
            chat_id=None, thread_id=None):
    cr_dir = Path(pa_home) / "condition-resume"
    cr_dir.mkdir(parents=True, exist_ok=True)
    state = {"id": "cr-test1234", "label": "spec build", "status": status,
             "condition": "deep-planner finishes", "action": "launch the build lane",
             "check_in_minutes": 5, "max_attempts": 4, "attempt": 1}
    if conversation_id is not None:
        state["conversation_id"] = conversation_id
    if chat_id is not None and thread_id is not None:
        state["chat_id"] = chat_id
        state["thread_id"] = thread_id
    (cr_dir / "cr-test1234.json").write_text(json.dumps(state), encoding="utf-8")


def _arm_watch(pa_home: Path, *, origin_task_id: str | None = None, status: str = "active"):
    watch = {"id": "w-abcd1234", "createdAt": tws.iso_now(), "description": "spec file",
             "status": status, "source": {"kind": "pa_meta", "chatId": "123", "threadId": 5,
                                          "refId": None}}
    if origin_task_id is not None:
        watch["source"]["originTaskId"] = origin_task_id
    (Path(pa_home) / "watch-jobs.json").write_text(
        json.dumps({"watches": [watch]}), encoding="utf-8")


# ---------------------------------------------------------------------------
# A. A promise-riding close with nothing behind it is refused; the task stays
#    open for the worker to arm the return or answer with what IS done.
# ---------------------------------------------------------------------------


def test_promise_summary_is_refused_without_an_owned_followup(tmp_path, monkeypatch):
    db_path = _run("running", tmp_path=tmp_path, monkeypatch=monkeypatch)

    blocked = _close(db_path, summary=PROMISE_SUMMARY, short=PLAIN_SHORT)

    tws.expect_fail(blocked, "deferral-promise guard")
    tws.expect_fail(blocked, "i'll resume")
    tws.expect_fail(blocked, "condition_resume.py")
    tws.expect_fail(blocked, "--conversation-id")
    task = _state(db_path)
    assert task["state"] == "running", "the refusal must leave the turn open"
    assert task["result_summary"] is None


def test_promise_in_short_only_is_refused(tmp_path, monkeypatch):
    db_path = _run("running", tmp_path=tmp_path, monkeypatch=monkeypatch)

    blocked = _close(db_path, summary=PLAIN_ANSWER, short=PROMISE_SHORT)

    tws.expect_fail(blocked, "deferral-promise guard")
    tws.expect_fail(blocked, "get back to you")
    assert _state(db_path)["state"] == "running"


def test_resolved_arm_does_not_own_the_promise(tmp_path, monkeypatch):
    db_path = _run("running", tmp_path=tmp_path, monkeypatch=monkeypatch)
    _arm_cr(tmp_path, status="met", conversation_id=tws.TASK_ID)

    blocked = _close(db_path, summary=PROMISE_SUMMARY, short=PLAIN_SHORT)

    tws.expect_fail(blocked, "deferral-promise guard")
    assert _state(db_path)["state"] == "running"


# ---------------------------------------------------------------------------
# B. The same close passes once an owned follow-up exists.
# ---------------------------------------------------------------------------


def test_active_condition_resume_arm_owns_the_promise(tmp_path, monkeypatch):
    db_path = _run("running", tmp_path=tmp_path, monkeypatch=monkeypatch)
    _arm_cr(tmp_path, status="active", conversation_id=tws.TASK_ID)

    ok = _close(db_path, summary=PROMISE_SUMMARY, short=PLAIN_SHORT)

    assert ok.returncode == 0, ok.stdout + ok.stderr
    task = _state(db_path)
    assert task["state"] == "done"
    assert task["result_summary"] == PROMISE_SUMMARY


def test_arm_on_the_conversation_root_owns_a_member_promise(tmp_path, monkeypatch):
    db_path = _run("running", tmp_path=tmp_path, monkeypatch=monkeypatch)
    root = "vi-" + "cd" * 6
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute("UPDATE tasks SET conversation_id = ? WHERE task_id = ?",
                     (root, tws.TASK_ID))
    conn.close()
    _arm_cr(tmp_path, status="active", conversation_id=root)

    ok = _close(db_path, summary=PROMISE_SUMMARY, short=PLAIN_SHORT)

    assert ok.returncode == 0, ok.stdout + ok.stderr
    assert _state(db_path)["state"] == "done"


def test_active_watch_job_owns_the_promise(tmp_path, monkeypatch):
    db_path = _run("running", tmp_path=tmp_path, monkeypatch=monkeypatch)
    _arm_watch(tmp_path, origin_task_id=tws.TASK_ID)

    ok = _close(db_path, summary=PROMISE_SUMMARY, short=PLAIN_SHORT)

    assert ok.returncode == 0, ok.stdout + ok.stderr
    assert _state(db_path)["state"] == "done"


def test_chat_thread_arm_matching_routed_to_owns_the_promise(tmp_path, monkeypatch):
    # The chat/thread arm family: an arm with NO conversation_id, only a
    # chat_id + thread_id pair, owns the promise when the pair matches the
    # task's routed_to topic key. The arm deliberately carries no
    # conversation_id — if the routed_to branch is ever dropped, this close
    # refuses and the test fails.
    db_path = _run("running", tmp_path=tmp_path, monkeypatch=monkeypatch)
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute("UPDATE tasks SET routed_to = ? WHERE task_id = ?",
                     ("123_5", tws.TASK_ID))
    conn.close()
    _arm_cr(tmp_path, chat_id=123, thread_id=5)

    ok = _close(db_path, summary=PROMISE_SUMMARY, short=PLAIN_SHORT)

    assert ok.returncode == 0, ok.stdout + ok.stderr
    assert _state(db_path)["state"] == "done"


# ---------------------------------------------------------------------------
# C. No false positives: a plain honest answer never touches the guard, and
#    the phrase list stays the python twin of the ONE TS vocabulary.
# ---------------------------------------------------------------------------


def test_plain_answer_still_closes_without_any_arm(tmp_path, monkeypatch):
    db_path = _run("running", tmp_path=tmp_path, monkeypatch=monkeypatch)

    ok = _close(db_path, summary=PLAIN_ANSWER, short=PLAIN_SHORT)

    assert ok.returncode == 0, ok.stdout + ok.stderr
    assert _state(db_path)["state"] == "done"


def test_phrase_list_is_the_byte_twin_of_the_ts_promise_vocabulary():
    pa_src = (Path(__file__).resolve().parents[3] / "pa" / "src" / "lib"
              / "promise-critic.ts")
    block = pa_src.read_text(encoding="utf-8").split(
        "PROMISE_PHRASES: readonly string[] = [", 1)[1].split("];", 1)[0]
    block = re.sub(r"//[^\n]*", "", block)  # the array's own comments are not phrases
    ts_phrases = [a or b for a, b in re.findall(r"'([^']*)'|\"([^\"]*)\"", block)]
    assert ts_phrases, "the TS PROMISE_PHRASES array must be found and non-empty"
    assert list(tc.PROMISE_PHRASES) == ts_phrases, (
        "task_complete.py's PROMISE_PHRASES must stay byte-equal to "
        "pa/src/lib/promise-critic.ts — edit both together, never one")


def test_incident_phrase_is_in_the_vocabulary():
    # The 2026-10-30 incident phrasing the original PROMISE_PHRASES missed.
    assert "i'll resume" in tc.PROMISE_PHRASES
    lower = PROMISE_SUMMARY.lower()
    assert any(p in lower for p in tc.PROMISE_PHRASES)
