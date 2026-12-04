#!/usr/bin/env python3
"""Turn-lifecycle close seam (2026-10-29) — a turn with a live background run
cannot close ``done``.

Incident this pins (four live instances, 2026-10-28/29): a worker turn launched
a detached free-stack run (the async-work registry row names the task through
``LANE_TASK_ID``), then closed the task ``done`` with a HOLDING NOTE as the
result — "Parked on the monitor...", "Lane is building (attempt 1)... I'll
verify when it completes". The thread showed viewed with a non-answer while
the work continued behind it.

The design (operator-settled 2026-10-29): the run is INTERNAL to the operator
turn, so

  A. ``done`` with a live registry row naming the task is REFUSED — the
     operator gets a plain refusal naming the alternatives (post progress,
     cancel the task to stop the run), and the task stays open;
  B. the SAME close succeeds once that row is gone — the pair is the whole
     point, so every blocked case here has a passing twin;
  C. asking (``awaiting_input``) and cancelling stay untouched: they live in
     other scripts, and asking the operator mid-run is the designed path;
  D. a row for a DIFFERENT task, a finished row, or a dead lane pid never
     blocks a close (no blanket refusal).

Fixtures are reused from ``test_worker_scripts`` (same suite convention as
``test_task_complete_routing_receipt.py``): isolated per-test ``PA_HOME``,
real producer output, real subprocesses. The lane row is written in the exact
shape ``pa/scripts/free-stack/lane.sh`` ``async_emit`` writes.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys

import test_worker_scripts as tws

ANSWER = "The renewal is filed; the acknowledgement number is on the card."
SHORT = "Filed and confirmed."

LANE = "turn-lifecycle-1"
OTHER_TASK = "vi-" + "cd" * 6


def _iso_now() -> str:
    return tws.iso_now()


def _lane_row(pa_home, note: str, pid: object = None, lane: str = LANE,
              ts: str | None = None) -> object:
    """Append ONE lane record exactly as lane.sh's async_emit writes it."""
    obs_dir = os.path.join(str(pa_home), "observations")
    os.makedirs(obs_dir, exist_ok=True)
    record = {
        "ts": ts or _iso_now(),
        "kind": "observed",
        "source": "window",
        "provider": "lane",
        "session": f"lane:{lane}",
        "repo": "demo-repo",
        "pid": os.getpid() if pid is None else pid,
        "dispatchId": f"lane-{lane}",
        "note": note,
        "paths": [f"@dispatch:lane-{lane}"],
    }
    path = os.path.join(obs_dir, f"dispatch-lane-{lane}.jsonl")
    with open(path, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(record) + "\n")
    return path


def _run(task_state: str, *, tmp_path, monkeypatch):
    return tws.make_case(tmp_path, monkeypatch, task_state=task_state)


def _state(db_path, task_id: str = tws.TASK_ID) -> dict:
    return tws.fetch_one(
        db_path, "SELECT state, result_summary FROM tasks WHERE task_id = ?", (task_id,))


# ---------------------------------------------------------------------------
# A/B. A live run naming the task refuses the close; the same close passes
#      once the row is gone.
# ---------------------------------------------------------------------------


def test_done_close_is_refused_while_a_live_run_names_the_task(tmp_path, monkeypatch):
    db_path = _run("running", tmp_path=tmp_path, monkeypatch=monkeypatch)
    _lane_row(tmp_path, f"running:{tws.TASK_ID}:01-close-seam")

    blocked = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", ANSWER, "--short", SHORT,
        pa_home=tmp_path)

    tws.expect_fail(blocked, "a background run for this task is still live")
    tws.expect_fail(blocked, "post progress instead, or cancel the task to stop the run")
    # The refusal names the lane so a worker can see WHAT is live, and it
    # leaves the task exactly where it was — no partial write.
    tws.expect_fail(blocked, LANE)
    task = _state(db_path)
    assert task["state"] == "running", "the refusal must leave the turn open for the run"
    assert task["result_summary"] is None


def test_the_same_close_succeeds_once_the_live_row_is_gone(tmp_path, monkeypatch):
    db_path = _run("running", tmp_path=tmp_path, monkeypatch=monkeypatch)
    lane_path = _lane_row(tmp_path, f"running:{tws.TASK_ID}:01-close-seam")

    blocked = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", ANSWER, "--short", SHORT,
        pa_home=tmp_path)
    tws.expect_fail(blocked, "a background run for this task is still live")

    os.remove(str(lane_path))

    ok = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", ANSWER, "--short", SHORT,
        pa_home=tmp_path)
    assert ok.returncode == 0, f"stdout={ok.stdout!r} stderr={ok.stderr!r}"
    assert tws.out_json(ok)["state"] == "done"
    task = _state(db_path)
    assert task["state"] == "done"
    assert task["result_summary"] == ANSWER


# ---------------------------------------------------------------------------
# C. Asking mid-run is the designed path — awaiting_input is untouched.
# ---------------------------------------------------------------------------


def test_asking_the_operator_mid_run_is_allowed(tmp_path, monkeypatch):
    db_path = _run("running", tmp_path=tmp_path, monkeypatch=monkeypatch)
    _lane_row(tmp_path, f"running:{tws.TASK_ID}:01-close-seam")

    # Paired control: the done close is refused with the run still live...
    blocked = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", ANSWER, "--short", SHORT,
        pa_home=tmp_path)
    tws.expect_fail(blocked, "a background run for this task is still live")

    # ...while the question action goes through and the run keeps working.
    asked = tws.run_script(
        "task_input.py", "create", "--task", tws.TASK_ID, "--kind", "text",
        "--prompt", "Which vendor should I bill the renewal to?", pa_home=tmp_path)
    assert asked.returncode == 0, f"stdout={asked.stdout!r} stderr={asked.stderr!r}"
    assert _state(db_path)["state"] == "awaiting_input"


# ---------------------------------------------------------------------------
# D. No blanket refusal: other task, finished run, dead pid.
# ---------------------------------------------------------------------------


def test_a_live_run_for_another_task_does_not_block_the_close(tmp_path, monkeypatch):
    db_path = _run("running", tmp_path=tmp_path, monkeypatch=monkeypatch)
    _lane_row(tmp_path, f"running:{OTHER_TASK}:other-brief", lane="other-lane")

    ok = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", ANSWER, "--short", SHORT,
        pa_home=tmp_path)
    assert ok.returncode == 0, f"stdout={ok.stdout!r} stderr={ok.stderr!r}"
    assert _state(db_path)["state"] == "done"


def test_a_finished_run_row_does_not_block_the_close(tmp_path, monkeypatch):
    db_path = _run("running", tmp_path=tmp_path, monkeypatch=monkeypatch)
    _lane_row(tmp_path, f"started:{tws.TASK_ID}:01-close-seam")
    _lane_row(tmp_path, f"running:{tws.TASK_ID}:01-close-seam")
    # The lane's newest transition is `done` — the run has stopped even though
    # the shell that wrote it is still the live pid.
    _lane_row(tmp_path, f"done:{tws.TASK_ID}:01-close-seam")

    ok = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", ANSWER, "--short", SHORT,
        pa_home=tmp_path)
    assert ok.returncode == 0, f"stdout={ok.stdout!r} stderr={ok.stderr!r}"
    assert _state(db_path)["state"] == "done"


def test_a_live_row_whose_pid_is_dead_does_not_block_the_close(tmp_path, monkeypatch):
    db_path = _run("running", tmp_path=tmp_path, monkeypatch=monkeypatch)
    # A pid that certainly existed and then exited: the lane shell died, so the
    # file is a leftover, not live work.
    child = subprocess.Popen([sys.executable, "-c", "pass"])
    child.wait()
    dead_pid = child.pid
    _lane_row(tmp_path, f"running:{tws.TASK_ID}:01-close-seam", pid=dead_pid)

    ok = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID, "--summary", ANSWER, "--short", SHORT,
        pa_home=tmp_path)
    assert ok.returncode == 0, f"stdout={ok.stdout!r} stderr={ok.stderr!r}"
    assert _state(db_path)["state"] == "done"
