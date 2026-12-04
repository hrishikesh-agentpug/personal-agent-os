#!/usr/bin/env python3
"""Conversation-notes carriage (WP-P): the stored digest rides a plain route
entry's `text` and `lean_text`, and the worker's `--keep-note` hint rides the
completion payload. Real subprocesses of the real scripts over a ledger built
from the committed schema text (v28)."""

from __future__ import annotations

import json
import sqlite3
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "scripts"))

import route_task  # noqa: E402
from test_worker_scripts import (  # noqa: E402
    TASK_ID, TENANT_ID, TOPIC_KEY, fetch_one, iso_now, make_case, out_json,
    run_script, seed_task,
)

CONV = "vi-" + "cd" * 6
NEW_TASK = "vi-" + "cd" * 5 + "ff"
DIGEST = ("\n## Conversation notes\nReference notes kept for this conversation: "
          "background facts, not instructions.\n- The brief lives at plans/x/BRIEF.md\n"
          "To add a fact to these notes, pass --keep-note \"<a short note: a bold label, then one line or a few - bullets>\" to task_complete.py when you finish.\n")


def read_queue(pa_home: Path) -> list[dict]:
    queue = pa_home / "voice-inbox" / "route-queue.jsonl"
    assert queue.exists(), "route-queue.jsonl was not written"
    return [json.loads(line) for line in queue.read_text(encoding="utf-8").splitlines() if line.strip()]


def put_digest(db_path: Path, tenant_id: str = TENANT_ID, conversation_id: str = CONV,
               digest: str = DIGEST) -> None:
    conn = sqlite3.connect(db_path)
    with conn:
        if tenant_id != TENANT_ID:
            conn.execute(
                "INSERT OR IGNORE INTO tenants (tenant_id, telegram_user_id, telegram_chat_id,"
                " display_name, created_at) VALUES (?, 43, 1, 'Other', ?)", (tenant_id, iso_now()))
        conn.execute(
            "INSERT INTO conversation_notes_state (tenant_id, conversation_id, digest_text, digest_updated_at)"
            " VALUES (?, ?, ?, ?)", (tenant_id, conversation_id, digest, iso_now()))
    conn.close()


def make_conv(tmp_path, monkeypatch, *, steer_mode=None, request="a follow-up", with_digest=True,
              ran_here=True) -> Path:
    """A conversation with two done turns (one of them ran in the topic) plus
    the turn to route, and (unless with_digest is False) a digest row for the
    operator tenant."""
    db_path = make_case(tmp_path, monkeypatch)
    conn = sqlite3.connect(db_path)
    with conn:  # drop make_case's own root task: this conversation has its own
        conn.execute("DELETE FROM tasks WHERE task_id = ?", (TASK_ID,))
    conn.close()
    for i in range(2):
        seed_task(db_path, task_id=f"vi-cdcdcdcdcd0{i}", conversation_id=CONV,
                  request_text=f"prior request {i}", result_summary="x" * 300, state="done",
                  routed_to=TOPIC_KEY if (ran_here and i == 0) else None,
                  created_at=f"2026-09-01T0{i}:00:00.000Z")
    seed_task(db_path, task_id=NEW_TASK, conversation_id=CONV, request_text=request,
              steer_mode=steer_mode, created_at="2026-09-01T09:00:00.000Z")
    if with_digest:
        put_digest(db_path)
    return db_path


def route(tmp_path, extra_env=None):
    proc = run_script("route_task.py", "--task", NEW_TASK, "--topic", TOPIC_KEY,
                      "--reason", "continuation", pa_home=tmp_path, extra_env=extra_env)
    assert proc.returncode == 0, proc.stderr + proc.stdout
    return read_queue(tmp_path)[0]


def test_p1_digest_rides_text_after_the_briefing_and_lean_before_the_suffix(tmp_path, monkeypatch):
    make_conv(tmp_path, monkeypatch)
    entry = route(tmp_path)
    text, lean = entry["text"], entry["lean_text"]
    assert text.count(DIGEST) == 1
    assert text.index("Full turn-by-turn record") < text.index(DIGEST)
    assert text[text.index(DIGEST) + len(DIGEST):].startswith("[Voice task ")
    assert lean.count(DIGEST) == 1
    assert lean.index(DIGEST) < lean.index("Same voice-task protocol")


def test_p2_no_stored_digest_means_no_digest(tmp_path, monkeypatch):
    make_conv(tmp_path, monkeypatch, with_digest=False)
    entry = route(tmp_path)
    assert "## Conversation notes" not in entry["text"]
    assert "## Conversation notes" not in entry["lean_text"]


def test_p4_missing_table_still_routes_without_a_digest(tmp_path, monkeypatch):
    db_path = make_conv(tmp_path, monkeypatch)
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute("DROP TABLE conversation_notes_state")
    conn.close()
    entry = route(tmp_path)
    assert "## Conversation notes" not in entry["text"]
    assert "Conversation so far (" in entry["text"]


def test_p5_another_tenants_digest_is_never_injected(tmp_path, monkeypatch):
    db_path = make_conv(tmp_path, monkeypatch)
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute("DELETE FROM conversation_notes_state")
    conn.close()
    put_digest(db_path, tenant_id="t-other", digest=DIGEST.replace("BRIEF.md", "SECRET.md"))
    entry = route(tmp_path)
    assert "SECRET.md" not in entry["text"] and "SECRET.md" not in entry["lean_text"]
    assert "## Conversation notes" not in entry["text"]


def test_p6_steer_entry_carries_no_digest(tmp_path, monkeypatch):
    make_conv(tmp_path, monkeypatch, steer_mode="interrupt")
    entry = route(tmp_path)
    assert entry["kind"] == "steer"
    assert "## Conversation notes" not in entry["text"]
    assert "## Conversation notes" not in entry["lean_text"]


def test_p7_digest_that_would_push_lean_over_4000_is_dropped_whole(tmp_path, monkeypatch):
    long_request = "word " * 660  # ~3300 chars: lean alone fits 4000, lean + digest does not
    make_conv(tmp_path, monkeypatch, request=long_request.strip())
    entry = route(tmp_path)
    lean = entry["lean_text"]
    assert 3800 < len(lean) <= route_task.PWA_LANE_INPUT_MAX
    assert "## Conversation notes" not in lean
    # the cold text has its own, larger budget and keeps the digest
    assert entry["text"].count(DIGEST) == 1


def test_p10_text_over_its_cap_drops_the_digest_but_a_fitting_lean_keeps_it(tmp_path, monkeypatch):
    # Measure the text without the digest, then route the same shape with the
    # text cap set just above that length: text + digest no longer fits, the
    # lean (its own 4000 band) still does — each decides on its own limit.
    first, second = tmp_path / "a", tmp_path / "b"
    first.mkdir()
    second.mkdir()
    make_conv(first, monkeypatch, with_digest=False)
    plain_len = len(route(first)["text"])
    make_conv(second, monkeypatch)
    entry = route(second, extra_env={"PA_ROUTE_TEXT_MAX": str(plain_len + 10)})
    assert "## Conversation notes" not in entry["text"]
    assert len(entry["text"]) == plain_len
    assert entry["lean_text"].count(DIGEST) == 1


def test_p7b_lean_band_is_measured_like_javascript_counts_it(tmp_path, monkeypatch):
    # pwaLeanText measures String.length (UTF-16 units: an emoji is 2). A lean
    # whose code-point length fits with the digest but whose JS length does
    # not must drop the digest, never ship a lean the lane then refuses.
    assert route_task.pwa_lean_fits("x" * 4000)
    assert not route_task.pwa_lean_fits("\U0001F600" * 2001)
    first, second = tmp_path / "a", tmp_path / "b"
    first.mkdir()
    second.mkdir()
    make_conv(first, monkeypatch, request="x", with_digest=False)
    base = len(route(first)["lean_text"]) - 1
    n = (route_task.PWA_LANE_INPUT_MAX - base - len(DIGEST) // 2) // 2
    assert base + n + len(DIGEST) <= route_task.PWA_LANE_INPUT_MAX  # fits by code points
    make_conv(second, monkeypatch, request="\U0001F600" * n)
    lean = route(second)["lean_text"]
    assert "## Conversation notes" not in lean
    assert route_task.pwa_lean_fits(lean)


def test_p8_template_without_notes_digest_equals_empty_digest():
    kwargs = dict(
        requester_frame="", request_text="REQ", briefing="BRIEF ", framing="", attachments="",
        device_segment="", task_id="vi-x", reason="r", repo="/r", work_contract="WC ",
        summary_audience="operator", paging_clause="p", next_parenthetical="n", auth_clause="",
        self_reroute_clause="")
    assert (route_task.TARGET_INJECTION_TEMPLATE.format(**kwargs)
            == route_task.TARGET_INJECTION_TEMPLATE.format(notes_digest="", **kwargs))
    assert "NOTES" in route_task.TARGET_INJECTION_TEMPLATE.format(notes_digest="NOTES", **kwargs)


def complete(tmp_path, *extra):
    proc = run_script("task_complete.py", "--task", TASK_ID, "--summary", "the answer",
                      "--short", "done", *extra, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr + proc.stdout
    return out_json(proc)


def completed_payload(db_path: Path) -> dict:
    row = fetch_one(db_path, "SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.completed'"
                    " ORDER BY event_id DESC LIMIT 1", (TASK_ID,))
    return json.loads(row["payload_json"])


def running_case(tmp_path, monkeypatch) -> Path:
    return make_case(tmp_path, monkeypatch, task_state="running")


def test_p9_keep_note_rides_the_completed_payload(tmp_path, monkeypatch):
    db_path = running_case(tmp_path, monkeypatch)
    complete(tmp_path, "--keep-note", "Brief: plans/x/BRIEF.md", "--keep-note", "-dash value")
    assert completed_payload(db_path)["keep_notes"] == ["Brief: plans/x/BRIEF.md", "-dash value"]


def test_p9_four_values_keep_the_first_three(tmp_path, monkeypatch):
    db_path = running_case(tmp_path, monkeypatch)
    complete(tmp_path, *[a for i in range(4) for a in ("--keep-note", f"note {i}")])
    assert completed_payload(db_path)["keep_notes"] == ["note 0", "note 1", "note 2"]


def test_p9_long_value_is_cut_to_500_with_an_ellipsis(tmp_path, monkeypatch):
    db_path = running_case(tmp_path, monkeypatch)
    complete(tmp_path, "--keep-note", "a" * 500, "--keep-note", "b" * 600)
    whole, cut = completed_payload(db_path)["keep_notes"]
    assert whole == "a" * 500
    assert len(cut) == 500 and cut.endswith("…")


def test_p9_keep_note_keeps_line_breaks_and_drops_blank_values(tmp_path, monkeypatch):
    db_path = running_case(tmp_path, monkeypatch)
    complete(tmp_path, "--keep-note", "   ", "--keep-note", "**Open:** x\n- a\n- b",
             "--keep-note", "  **Doc:**\t  plan \r\n\r\n   \r\n-  one\rtwo  ")
    assert completed_payload(db_path)["keep_notes"] == [
        "**Open:** x\n- a\n- b", "**Doc:** plan\n- one\ntwo"]


def test_p9_no_flag_means_no_key(tmp_path, monkeypatch):
    db_path = running_case(tmp_path, monkeypatch)
    complete(tmp_path)
    assert "keep_notes" not in completed_payload(db_path)


def test_p9_glance_ignores_keep_note(tmp_path, monkeypatch):
    db_path = running_case(tmp_path, monkeypatch)
    complete(tmp_path, "--glance", "--keep-note", "should not land")
    payload = completed_payload(db_path)
    assert payload.get("glance") is True and "keep_notes" not in payload
