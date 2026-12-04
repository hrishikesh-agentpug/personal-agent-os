#!/usr/bin/env python3
"""Envelope-strip close contract (2026-11-12, incident vi-f0ed8aa4344c) — a
worker-invented ``@---`` / ``---@`` envelope must never reach the card.

Incident this pins (operator feedback 2026-11-12, conversation vi-f0ed8aa4344c,
the guide-draft one): exactly 4 rows (vi-4fb40ef3a60c, vi-a0437c099c25, vi-8b9676a2b16f,
vi-1559bf8abfb9) carry a literal ``@---`` line at the top of ``result_summary``
and ``---@`` at the bottom. The marker is defined nowhere in the repo, prompts
or docs — the answering session invented it at the first close and every later
close copied it from the conversation history. The structural close guards
(receipt / flat-prose / wall / promise) check shape but never reject junk
envelope lines, so the card rendered them verbatim.

The contract in ``task_complete.py``:

  A. ``strip_answer_envelope`` removes marker lines ONLY at the very top and
     very bottom of an answer text; a marker line matches ``ENVELOPE_LINE_RE``
     AND contains ``@`` — a bare ``---`` horizontal rule is legitimate
     markdown and must survive byte-for-byte; interior lines are never
     touched; a clean text is a no-op returning an empty removed list;
  B. a ``--task`` completion normalizes ``--summary``/``--short`` through it
     (after the argparse empty-checks, before the receipt guard), so the
     stored answer is the cleaned text, and an audit event records the
     removed lines and the caller dispatch;
  C. ``--strip-envelope-repair`` rewrites a DONE row that still carries the
     marker through the same strip + audit event — and REFUSES a row without
     the marker (the can-fail path: never touched).

Fixtures are reused from ``test_worker_scripts`` (same suite convention as
``test_task_complete_promise_guard.py``): isolated per-test ``PA_HOME``, real
producer output, real subprocesses.
"""

from __future__ import annotations

import json

import test_worker_scripts as tws
import task_complete as tc

# The incident's own marker lines.
MARKER_TOP = "@---"
MARKER_BOTTOM = "---@"

# A wrapped answer: marker, content (blank-line paragraphing + bullets — the
# shape the flat-prose guard requires, so the strip is what lets it through),
# marker. Cleaned, the trailing "\n" is the last content line's own terminator.
WRAPPED = (MARKER_TOP + "\n"
           + "The answer is ready.\n"
           + "\n"
           + "- point one\n"
           + "- point two\n"
           + MARKER_BOTTOM)
CLEANED = "The answer is ready.\n\n- point one\n- point two\n"

PLAIN_SHORT = "Ready; two points listed."


def _run(task_state: str = "running", *, tmp_path, monkeypatch):
    return tws.make_case(tmp_path, monkeypatch, task_state=task_state)


def _state(db_path, task_id: str = tws.TASK_ID) -> dict:
    return tws.fetch_one(
        db_path, "SELECT state, result_summary, result_short FROM tasks"
                 " WHERE task_id = ?", (task_id,))


def _envelope_events(db_path, task_id: str) -> list[dict]:
    rows = tws.fetch_all(
        db_path, "SELECT kind, payload_json FROM events WHERE task_id = ?"
                 " ORDER BY event_id", (task_id,))
    return [r for r in rows
            if r["kind"] == "task.completed"
            and json.loads(r["payload_json"]).get("envelope_stripped") is True]


# ---------------------------------------------------------------------------
# A. strip_answer_envelope — edge-only, @-required, interior-safe, no-op-safe.
# ---------------------------------------------------------------------------


def test_wrapped_summary_is_stripped_on_both_edges():
    cleaned, removed = tc.strip_answer_envelope(WRAPPED)

    assert removed == [MARKER_TOP, MARKER_BOTTOM]
    assert cleaned == CLEANED
    assert not cleaned.startswith("\n"), "no stray leading blank lines"
    assert not cleaned.endswith("\n\n"), "no stray trailing blank lines"
    assert MARKER_TOP not in cleaned and MARKER_BOTTOM not in cleaned


def test_bare_horizontal_rule_without_at_is_untouched():
    text = "---\nThe answer is ready.\n\n---\n"

    cleaned, removed = tc.strip_answer_envelope(text)

    assert removed == []
    assert cleaned == text, "a bare --- hr is legitimate markdown — byte-for-byte"


def test_interior_marker_line_is_untouched():
    text = (MARKER_TOP + "\n"
            + "Line A.\n"
            + "-- " + MARKER_TOP + " mid-sentence\n"
            + "Line B.\n"
            + MARKER_BOTTOM)

    cleaned, removed = tc.strip_answer_envelope(text)

    assert removed == [MARKER_TOP, MARKER_BOTTOM]
    assert "-- @--- mid-sentence" in cleaned
    assert cleaned == "Line A.\n-- @--- mid-sentence\nLine B.\n"


def test_clean_markdown_is_a_noop_with_empty_removed_list():
    text = "## Answer\n\nDone — details below.\n\n- a\n- b\n"

    cleaned, removed = tc.strip_answer_envelope(text)

    assert removed == []
    assert cleaned == text


# ---------------------------------------------------------------------------
# B. The close seam stores the stripped text and emits the audit event.
# ---------------------------------------------------------------------------


def test_close_with_wrapped_summary_stores_stripped_text_and_audits(tmp_path, monkeypatch):
    db_path = _run("running", tmp_path=tmp_path, monkeypatch=monkeypatch)

    ok = tws.run_script("task_complete.py", "--task", tws.TASK_ID,
                        "--summary", WRAPPED, "--short", PLAIN_SHORT,
                        pa_home=db_path.parent.parent)

    assert ok.returncode == 0, ok.stdout + ok.stderr
    task = _state(db_path)
    assert task["state"] == "done"
    assert task["result_summary"] == CLEANED
    events = _envelope_events(db_path, tws.TASK_ID)
    assert len(events) == 1, "exactly one envelope audit event per close"
    payload = json.loads(events[0]["payload_json"])
    assert payload["kind"] == "task.summary_envelope_stripped"
    assert payload["removed_lines"] == [MARKER_TOP, MARKER_BOTTOM]


# ---------------------------------------------------------------------------
# C. --strip-envelope-repair: rewrites a done row WITH the marker; refuses a
#    row WITHOUT it; never touches anything else.
# ---------------------------------------------------------------------------


def test_repair_flag_rewrites_marked_row_and_refuses_unmarked_row(tmp_path, monkeypatch):
    db_path = _run("done", tmp_path=tmp_path, monkeypatch=monkeypatch)
    marked = "vi-" + "cd" * 6
    tws.seed_task(db_path, task_id=marked, state="done", result_summary=WRAPPED)

    ok = tws.run_script("task_complete.py", "--task", marked,
                        "--strip-envelope-repair", pa_home=db_path.parent.parent)

    assert ok.returncode == 0, ok.stdout + ok.stderr
    assert tws.out_json(ok) == {"ok": True, "task": marked, "removed": 2}
    row = _state(db_path, marked)
    assert row["state"] == "done", "the repair is not a state transition"
    assert row["result_summary"] == CLEANED
    events = _envelope_events(db_path, marked)
    assert len(events) == 1
    payload = json.loads(events[0]["payload_json"])
    assert payload["kind"] == "task.summary_envelope_stripped"
    assert payload["removed_lines"] == [MARKER_TOP, MARKER_BOTTOM]

    # The can-fail path: the default task is done with NO marker — refused,
    # never touched.
    refused = tws.run_script("task_complete.py", "--task", tws.TASK_ID,
                             "--strip-envelope-repair", pa_home=db_path.parent.parent)

    tws.expect_fail(refused, "envelope marker")
    row = _state(db_path)
    assert row["state"] == "done"
    assert row["result_summary"] is None, "the refusal must not touch the row"


def test_repair_flag_refuses_a_row_that_is_not_done(tmp_path, monkeypatch):
    db_path = _run("running", tmp_path=tmp_path, monkeypatch=monkeypatch)

    refused = tws.run_script("task_complete.py", "--task", tws.TASK_ID,
                             "--strip-envelope-repair", pa_home=db_path.parent.parent)

    tws.expect_fail(refused, "done")
    assert _state(db_path)["state"] == "running"
