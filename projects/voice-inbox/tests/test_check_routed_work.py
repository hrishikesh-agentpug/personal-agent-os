#!/usr/bin/env python3
"""check_routed_work.py (2026-09-27, incident vi-df5b56f7470a): a read-only
verdict on whether a ROUTED voice-inbox task's work actually happened,
checked against the destination topic's own thread/task files — not just the
ledger's own rows, which the incident showed can carry only a routing receipt
while the real answer lives entirely in the destination's thread record.

Fixtures reuse ``test_worker_scripts`` conventions (isolated PA_HOME, the real
route_task.py subprocess against the real extracted TS ledger schema) plus
hand-written topic-threads/topic-tasks JSON files modelled on the real
incident shapes recorded in ``projects/voice-inbox/CLAUDE.md`` and the live
``~/.pa/topic-threads/-1000000000000_20669.json`` record this script was
built to read.
"""

from __future__ import annotations

import json

import test_worker_scripts as tws

ROUTING_REASON = "money task — bill fetch and WhatsApp send"


def _route(tmp_path, monkeypatch, task_state="received"):
    db_path = tws.make_case(tmp_path, monkeypatch, task_state=task_state)
    routed = tws.run_script(
        "route_task.py", "--task", tws.TASK_ID, "--topic", tws.TOPIC_KEY,
        "--reason", ROUTING_REASON, pa_home=tmp_path,
    )
    assert routed.returncode == 0, routed.stderr
    return db_path


def _write_threads(tmp_path, record: dict | None, thread_id: str = "t-1") -> None:
    path = tmp_path / "topic-threads" / f"{tws.TOPIC_KEY}.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    registry = {thread_id: record} if record is not None else {}
    path.write_text(json.dumps(registry), encoding="utf-8")


def _write_topic_tasks(tmp_path, queue: list | None = None, running: list | None = None) -> None:
    tasks_dir = tmp_path / "topic-tasks"
    tasks_dir.mkdir(parents=True, exist_ok=True)
    (tasks_dir / f"{tws.TOPIC_KEY}.json").write_text(json.dumps(queue or []), encoding="utf-8")
    (tasks_dir / f"{tws.TOPIC_KEY}.running.json").write_text(json.dumps(running or []), encoding="utf-8")


def check(tmp_path):
    proc = tws.run_script("check_routed_work.py", "--task", tws.TASK_ID, pa_home=tmp_path)
    return proc, tws.out_json(proc)


# ---------------------------------------------------------------------------
# ran = "yes": the incident's own shape — a destination thread record links
# via voiceTaskIds and carries a non-empty lastResult; the ledger itself
# shows only the routing-stage receipt, never a real completion.
# ---------------------------------------------------------------------------

def test_ran_yes_via_thread_last_result_voice_task_ids_link(tmp_path, monkeypatch):
    _route(tmp_path, monkeypatch)
    _write_threads(tmp_path, {
        "id": "t-1",
        "title": "Send Credit Card Bill",
        "goal": "Send the credit card bill for this month to Dovena.",
        "status": "done",
        "voiceTaskIds": [tws.TASK_ID],
        "lastResult": "Done. The bill is ₹48,500 due 7 Oct; WhatsApp draft ready for Dovena.",
    })
    _write_topic_tasks(tmp_path)

    proc, payload = check(tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert payload["task_id"] == tws.TASK_ID
    assert payload["routed_to"] == tws.TOPIC_KEY
    assert payload["ran"] == "yes"
    sources = {e["source"] for e in payload["evidence"]}
    assert "topic-threads" in sources
    assert any("voiceTaskIds" in e["detail"] for e in payload["evidence"])


def test_ran_yes_via_thread_goal_text_fallback_link(tmp_path, monkeypatch):
    """A record with no voiceTaskIds field at all still links via the task id
    embedded in its goal text (the routing injection's own convention)."""
    _route(tmp_path, monkeypatch)
    _write_threads(tmp_path, {
        "id": "t-1",
        "title": "Old-style record",
        "goal": f"[Voice task {tws.TASK_ID} routed from inbox — reason: {ROUTING_REASON}] "
                "Summarize the Q3 report.",
        "status": "done",
        "lastResult": "The Q3 report shows revenue up 12% over Q2.",
    })
    _write_topic_tasks(tmp_path)

    proc, payload = check(tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert payload["ran"] == "yes"
    assert any("goal text" in e["detail"] for e in payload["evidence"] if e["source"] == "topic-threads")


# ---------------------------------------------------------------------------
# ran = "no": destination files exist, nothing in them references the task,
# and the ledger shows no destination completion either.
# ---------------------------------------------------------------------------

def test_ran_no_when_destination_files_exist_and_nothing_references_the_task(tmp_path, monkeypatch):
    _route(tmp_path, monkeypatch)
    _write_threads(tmp_path, {
        "id": "t-9",
        "title": "Unrelated thread",
        "goal": "Some other task entirely.",
        "status": "done",
        "voiceTaskIds": ["vi-" + "ff" * 6],
        "lastResult": "Unrelated result.",
    }, thread_id="t-9")
    _write_topic_tasks(tmp_path)

    proc, payload = check(tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert payload["ran"] == "no"
    assert any("no thread record references" in e["detail"] for e in payload["evidence"]
               if e["source"] == "topic-threads")


# ---------------------------------------------------------------------------
# Regression: a genuine destination completion whose summary happens to
# OPEN with the same verb the routing receipt uses ("Routed to billing; the
# refund is confirmed." is task_complete.py's own comment example of an
# honest outcome it must never refuse) must never be misread as a routing
# receipt just because it lacks a destination thread/task reference. An
# earlier version of looks_like_routing_receipt() matched on the verb prefix
# alone and produced "no" here — the exact dangerous false negative this
# script exists to prevent, since the ledger is a real completion in this
# case. task_complete.py is the only ledger writer, so once it accepts a
# --summary (it refuses actual receipts via its Command-output/exit-0/{"ok"
# marker gate), the text is a real answer regardless of its opening verb.
# ---------------------------------------------------------------------------

def test_ran_yes_when_ledger_completion_summary_opens_with_receipt_verb(tmp_path, monkeypatch):
    db_path = _route(tmp_path, monkeypatch)
    # Unrelated thread/task files exist (same shape as the "no" test above) —
    # proves the ledger-only "yes" path fires even when the file-based
    # evidence alone would say "no".
    _write_threads(tmp_path, {
        "id": "t-9",
        "title": "Unrelated thread",
        "goal": "Some other task entirely.",
        "status": "done",
        "voiceTaskIds": ["vi-" + "ff" * 6],
        "lastResult": "Unrelated result.",
    }, thread_id="t-9")
    _write_topic_tasks(tmp_path)

    completed = tws.run_script(
        "task_complete.py", "--task", tws.TASK_ID,
        "--summary", "Routed to billing; the refund is confirmed.",
        pa_home=tmp_path,
    )
    assert completed.returncode == 0, completed.stderr

    proc, payload = check(tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert payload["ran"] == "yes"
    assert any("does not read as a bare routing receipt" in e["detail"]
               for e in payload["evidence"] if e["source"] == "ledger")


# ---------------------------------------------------------------------------
# ran = "unknown": destination files simply do not exist yet (the routing
# hop landed the queue entry, but the destination worker has not picked up /
# written anything at all) — never a "no", since we cannot distinguish
# "nothing happened" from "not started yet".
# ---------------------------------------------------------------------------

def test_ran_unknown_when_destination_files_missing(tmp_path, monkeypatch):
    _route(tmp_path, monkeypatch)
    # No topic-threads file, no topic-tasks files written at all.

    proc, payload = check(tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert payload["ran"] == "unknown"
    assert any("does not exist" in e["detail"] for e in payload["evidence"] if e["source"] == "topic-threads")


# ---------------------------------------------------------------------------
# Still routed with a running destination thread: report the running
# evidence, verdict stays "unknown" (never "no" — a redo would race the
# worker that is already on it).
# ---------------------------------------------------------------------------

def test_still_running_reports_running_evidence_and_stays_unknown(tmp_path, monkeypatch):
    _route(tmp_path, monkeypatch)
    _write_threads(tmp_path, {
        "id": "t-1",
        "title": "In progress",
        "goal": "Working on it.",
        "status": "running",
        "voiceTaskIds": [tws.TASK_ID],
        "lastResult": None,
    })
    _write_topic_tasks(tmp_path, running=[
        {"id": "rt-1", "title": "Fetch the bill", "prompt": f"continues {tws.TASK_ID}", "status": "running"},
    ])

    proc, payload = check(tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert payload["ran"] == "unknown"
    assert any("still running/queued" in e["detail"] for e in payload["evidence"])


# ---------------------------------------------------------------------------
# Unknown task id: exit 2, still a valid JSON object on stdout.
# ---------------------------------------------------------------------------

def test_unknown_task_id_exits_2(tmp_path, monkeypatch):
    tws.make_case(tmp_path, monkeypatch)
    proc = tws.run_script("check_routed_work.py", "--task", "vi-" + "99" * 6, pa_home=tmp_path)
    assert proc.returncode == 2, proc.stderr
    payload = tws.out_json(proc)
    assert payload["ran"] == "unknown"
    assert payload["state"] == "unknown"


def test_missing_ledger_exits_2(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    proc = tws.run_script("check_routed_work.py", "--task", tws.TASK_ID, pa_home=tmp_path)
    assert proc.returncode == 2, proc.stderr
    payload = tws.out_json(proc)
    assert "ledger missing" in payload["evidence"][0]["detail"]


# ---------------------------------------------------------------------------
# Never-routed task: routed_to is empty, so no destination to check — the
# verdict is "unknown" (this script is not the never-routed watchdog, that's
# the pa fallback job's job) rather than a false "no".
# ---------------------------------------------------------------------------

def test_never_routed_task_is_unknown_not_no(tmp_path, monkeypatch):
    tws.make_case(tmp_path, monkeypatch, task_state="running")
    proc, payload = check(tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert payload["routed_to"] is None
    assert payload["ran"] == "unknown"


# ---------------------------------------------------------------------------
# Phase D (unified routing brain): a pwa lane key (`0_*`) reads its thread
# records from the voice-inbox engine's own root, not the Telegram topic root.
# ---------------------------------------------------------------------------

def test_phase_d_pwa_thread_store_path(tmp_path, monkeypatch):
    """Phase D: a pwa lane key reads the voice-inbox engine's thread root."""
    import os
    import sys
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "scripts"))
    import check_routed_work as crw
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    assert crw.topic_threads_path("0_5") == os.path.join(str(tmp_path), "voice-inbox", "lane-threads", "0_5.json")
    assert crw.topic_threads_path("-1001234567890_5001") == os.path.join(str(tmp_path), "topic-threads", "-1001234567890_5001.json")
