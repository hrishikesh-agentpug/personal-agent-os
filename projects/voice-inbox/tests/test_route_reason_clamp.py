#!/usr/bin/env python3
"""Routing-note budget: a long --reason must never block a continuation (WP-B).

The briefing budget is computed from the rendered base, whose {reason} slot
interpolates the --reason string VERBATIM. A long routing note inflates base,
the budget drops below the briefing floor, the briefing renders '' (F1 gate
refuses), and the continuation is blocked end-to-end.

Tests:
- B1: test_long_reason_continuation_still_carries_the_briefing
- B2: test_short_reason_render_is_byte_identical
- B3: test_steer_entry_long_reason_stays_under_budget
"""

from __future__ import annotations

import json
import os
import re
import sqlite3
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parent
REPO = PROJECT.parents[1]
SCRIPTS = PROJECT / "scripts"
LEDGER_TS = PROJECT / "src" / "ledger.ts"
ENTRIES_TS = REPO / "pa" / "src" / "lib" / "voice-inbox-entries.ts"

sys.path.insert(0, str(SCRIPTS))
import route_task  # noqa: E402

TENANT_ID = "t-42"
CHAT_ID = -1001234567890
THREAD_ID = 1040
TOPIC_KEY = f"{CHAT_ID}_{THREAD_ID}"

CONVERSATION_ID = "vi-" + "ee" * 6
TASK_ID = "vi-" + "ab" * 6
LONG_REASON = "x" * 4000  # Over REASON_RENDER_MAX (200)
SHORT_REASON = "a short plain reason"
LONG_REQUEST = "y" * 200

BRIEFING_HEAD = "Conversation so far ("
LOOKUP_MARK = "Full turn-by-turn record"
BRIEFING_TRIM_MARKER = " [trimmed]"
REASON_RENDER_MAX = 200


# ---------------------------------------------------------------------------
# Extraction + environment helpers (verbatim copies from test_route_home_lane.py)
# ---------------------------------------------------------------------------


def extract_schema_sql() -> str:
    text = LEDGER_TS.read_text(encoding="utf-8")
    match = re.search(r"LEDGER_SCHEMA_SQL = `(.*?)`;", text, re.S)
    assert match, "LEDGER_SCHEMA_SQL template literal not found in ledger.ts"
    return match.group(1)


def extract_ledger_schema_version() -> int:
    match = re.search(r"export const LEDGER_SCHEMA_VERSION = (\d+);",
                      LEDGER_TS.read_text(encoding="utf-8"))
    assert match, "LEDGER_SCHEMA_VERSION not found in ledger.ts"
    return int(match.group(1))


def iso_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def make_ledger(tmp_path: Path) -> Path:
    """Create the ledger by executing the SQL extracted from the committed TS."""
    vi_dir = tmp_path / "voice-inbox"
    vi_dir.mkdir(parents=True)
    db_path = vi_dir / "ledger.sqlite"
    conn = sqlite3.connect(db_path)
    conn.execute("PRAGMA journal_mode = WAL")
    conn.executescript(extract_schema_sql())
    conn.execute(f"PRAGMA user_version = {extract_ledger_schema_version()}")
    conn.commit()
    conn.close()
    return db_path


def seed_task(db_path: Path, task_id: str, state: str = "received",
              request_text: str = "a request", source: str = "text",
              conversation_id: str | None = None,
              steer_mode: str | None = None,
              result_summary: str | None = None,
              created_at: str | None = None) -> None:
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT OR IGNORE INTO tenants"
            " (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)"
            " VALUES (?, 42, ?, 'Operator', ?)",
            (TENANT_ID, CHAT_ID, iso_now()),
        )
        conn.execute(
            "INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text,"
            " state, result_summary, created_at, updated_at, conversation_id, steer_mode,"
            " worker_dispatch_id, feedback_about, routed_to, skill)"
            " VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)",
            (task_id, TENANT_ID, source, request_text, state, result_summary,
             created_at if created_at is not None else iso_now(), iso_now(),
             conversation_id if conversation_id is not None else task_id, steer_mode),
        )
    conn.close()


def seed_topics(pa_home: Path) -> None:
    (pa_home / "telegram-topic-names.json").write_text(json.dumps({
        str(CHAT_ID): {str(THREAD_ID): {"name": "Reports", "description": "report tasks"}},
    }), encoding="utf-8")


def run_script(name: str, *argv: str, pa_home: Path) -> subprocess.CompletedProcess:
    env = {**os.environ, "PA_HOME": str(pa_home), "PA_NOTIFY_DISABLED": "1"}
    return subprocess.run(
        [sys.executable, str(SCRIPTS / name), *argv],
        capture_output=True, encoding="utf-8", errors="replace", env=env, timeout=60,
    )


def out_json(proc: subprocess.CompletedProcess) -> dict:
    lines = [line for line in proc.stdout.strip().splitlines() if line.strip()]
    assert lines, f"no stdout: rc={proc.returncode} stderr={proc.stderr}"
    return json.loads(lines[-1])


def read_queue(pa_home: Path) -> list[dict]:
    queue = pa_home / "voice-inbox" / "route-queue.jsonl"
    assert queue.exists(), "route-queue.jsonl was not written"
    return [json.loads(line) for line in
            queue.read_text(encoding="utf-8").splitlines() if line.strip()]


def fetch_one(db_path: Path, sql: str, params: tuple = ()) -> dict:
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        row = conn.execute(sql, params).fetchone()
        return dict(row) if row is not None else {}
    finally:
        conn.close()


def make_conversation(tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
                      task_id: str, request_text: str,
                      prior_turns: int = 5) -> Path:
    """A conversation with `prior_turns` done turns, plus the turn to route."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    for i in range(prior_turns):
        seed_task(db_path, task_id=f"vi-e0000000000{i}",
                  conversation_id=CONVERSATION_ID, request_text=f"prior request {i}",
                  result_summary="x" * 2000, state="done",
                  created_at=f"2026-09-01T0{i}:00:00.000Z")
    seed_task(db_path, task_id=task_id, conversation_id=CONVERSATION_ID,
              request_text=request_text, state="received",
              created_at="2026-09-01T09:00:00.000Z")
    seed_topics(tmp_path)
    return db_path


def route(tmp_path: Path, task_id: str, reason: str) -> subprocess.CompletedProcess:
    return run_script("route_task.py", "--task", task_id, "--topic", TOPIC_KEY,
                      "--reason", reason, pa_home=tmp_path)


# ---------------------------------------------------------------------------
# B1 — Long reason continuation still carries the briefing
# ---------------------------------------------------------------------------


def test_long_reason_continuation_still_carries_the_briefing(tmp_path, monkeypatch):
    """B1: a continuation with a 4000-char reason must render successfully,
    carry the full briefing head line, clamp the rendered reason to <=
    REASON_RENDER_MAX + len(BRIEFING_TRIM_MARKER), and store the full
    4000-char reason in the ledger's routing_reason column."""
    make_conversation(tmp_path, monkeypatch, TASK_ID, "a follow-up")
    proc = route(tmp_path, TASK_ID, LONG_REASON)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["state"] == "routed"

    entry = read_queue(tmp_path)[0]
    text = entry["text"]

    # The briefing block must be present (F1 gate passes)
    assert BRIEFING_HEAD in text, f"briefing head missing: {text[:400]}"
    assert CONVERSATION_ID in text, f"conversation id missing: {text[:400]}"
    assert LOOKUP_MARK in text, f"lookup mark missing: {text[:400]}"

    # The rendered reason must be clamped
    reason_match = re.search(r"reason: ([^\]]+)\]", text)
    assert reason_match, f"reason not found in rendered text: {text[:500]}"
    rendered_reason = reason_match.group(1)
    max_reason_len = REASON_RENDER_MAX + len(BRIEFING_TRIM_MARKER)
    assert len(rendered_reason) <= max_reason_len, \
        f"rendered reason {len(rendered_reason)} chars exceeds cap {max_reason_len}: {rendered_reason}"

    # The stored routing_reason must keep the FULL 4000-char reason
    task = fetch_one(tmp_path / "voice-inbox" / "ledger.sqlite",
                     "SELECT routing_reason FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["routing_reason"] == LONG_REASON, \
        f"stored routing_reason mismatch: got {len(task['routing_reason'])} chars, expected 4000"


# ---------------------------------------------------------------------------
# B2 — Short reason render is byte-identical to direct template format
# ---------------------------------------------------------------------------


def test_short_reason_render_is_byte_identical(tmp_path, monkeypatch):
    """B2: a route with a short reason renders an entry byte-identical to a
    direct TARGET_INJECTION_TEMPLATE.format(...) with the same inputs — the
    clamp no-ops and existing short-reason goldens never move."""
    make_conversation(tmp_path, monkeypatch, TASK_ID, "a follow-up")
    proc = route(tmp_path, TASK_ID, SHORT_REASON)
    assert proc.returncode == 0, proc.stderr

    entry = read_queue(tmp_path)[0]
    text = entry["text"]

    # Build expected text via direct template format (with briefing computed normally)
    repo = route_task.repo_root()
    attachments_segment = ""
    device_segment = ""
    framing = ""
    work_contract = route_task.work_contract_for_framing(framing)

    # Compute what the briefing would be
    conn = sqlite3.connect(tmp_path / "voice-inbox" / "ledger.sqlite")
    conn.row_factory = sqlite3.Row
    try:
        budget = min(route_task.CONVERSATION_BRIEFING_MAX,
                     route_task.route_text_max_for_framing(framing) - len(
                         route_task.TARGET_INJECTION_TEMPLATE.format(
                             task_id=TASK_ID, reason=SHORT_REASON, request_text="a follow-up",
                             repo=repo, briefing="", framing=framing,
                             attachments=attachments_segment, device_segment=device_segment,
                             work_contract=work_contract,
                             **route_task.injection_slots_for_role("operator", ""))))
        floor = route_task.conversation_briefing_floor(
            CONVERSATION_ID, route_task.ledger_path().replace("\\", "/"))
        briefing = route_task.build_conversation_briefing(
            conn, TENANT_ID, CONVERSATION_ID, TASK_ID,
            route_task.ledger_path().replace("\\", "/"), budget) if budget >= floor else ""
    finally:
        conn.close()

    expected = route_task.TARGET_INJECTION_TEMPLATE.format(
        task_id=TASK_ID, reason=SHORT_REASON, request_text="a follow-up",
        repo=repo, briefing=briefing, framing=framing,
        attachments=attachments_segment, device_segment=device_segment,
        work_contract=work_contract,
        **route_task.injection_slots_for_role("operator", ""))

    assert text == expected, \
        f"byte mismatch: got {len(text)} chars, expected {len(expected)} chars"


# ---------------------------------------------------------------------------
# B3 — Steer entry long reason stays under budget
# ---------------------------------------------------------------------------


def extract_steer_prefix(name: str) -> str:
    text = ENTRIES_TS.read_text(encoding="utf-8")
    match = re.search(rf"export const {name} =\s*'([^']*)';", text)
    assert match, f"{name} not found in pa/src/lib/voice-inbox-entries.ts"
    return match.group(1)


def extract_steer_message_max() -> int:
    text = ENTRIES_TS.read_text(encoding="utf-8")
    match = re.search(r"export const STEER_MESSAGE_MAX = (\d+);", text)
    assert match, "STEER_MESSAGE_MAX not found in pa/src/lib/voice-inbox-entries.ts"
    return int(match.group(1))


def test_steer_entry_long_reason_stays_under_budget(tmp_path, monkeypatch):
    """B3: a steer continuation with a 4000-char reason renders, and the
    rendered text plus the longest steer prefix stays within the bot's
    STEER_MESSAGE_MAX (S2 discipline)."""
    make_conversation(tmp_path, monkeypatch, TASK_ID, "a follow-up", prior_turns=5)
    # Add steer_mode to make it a steer continuation
    db_path = tmp_path / "voice-inbox" / "ledger.sqlite"
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute("UPDATE tasks SET steer_mode = 'interrupt' WHERE task_id = ?", (TASK_ID,))
    conn.close()

    proc = route(tmp_path, TASK_ID, LONG_REASON)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["steer_outcome"] == "queued"

    entry = read_queue(tmp_path)[0]
    text = entry["text"]

    # The briefing head must be present (the F1 presence key); since WP-S1 a steer composes like a plain continuation, so the lookup line rides too.
    assert BRIEFING_HEAD in text, f"briefing head missing: {text[:400]}"
    assert "Full turn-by-turn record" in text

    # The rendered reason must be clamped (the ladder may drop it entirely)
    reason_match = re.search(r"reason: ([^\]]*)\]", text)
    assert reason_match, f"reason not found in rendered text: {text[:500]}"
    rendered_reason = reason_match.group(1)
    max_reason_len = REASON_RENDER_MAX + len(BRIEFING_TRIM_MARKER)
    assert len(rendered_reason) <= max_reason_len, \
        f"rendered reason {len(rendered_reason)} chars exceeds cap {max_reason_len}"

    # S2 gate: steer text + longest prefix <= STEER_MESSAGE_MAX
    prefix = extract_steer_prefix("STEER_PREFIX_INTERRUPT")
    steer_max = extract_steer_message_max()
    assert len(prefix) + len(entry["lean_text"]) <= steer_max, (len(prefix), len(entry["lean_text"]), steer_max, "steer lean exceeds bot limit")

    # The stored routing_reason must keep the FULL 4000-char reason
    task = fetch_one(db_path, "SELECT routing_reason FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["routing_reason"] == LONG_REASON, \
        f"stored routing_reason mismatch: got {len(task['routing_reason'])} chars, expected 4000"