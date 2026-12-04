#!/usr/bin/env python3
"""Compact steer entries (unified routing brain phase B, WP-B6 — spec §0.2).

A `kind:"steer"` queue entry is prefixed by the bot / channel engine with a
steer prefix (the longest, `STEER_PREFIX_INTERRUPT`, is 177 characters) and
REFUSED above `STEER_MESSAGE_MAX`. Today route_task.py writes a steer entry
with the same full text a plain route gets — conversation briefing included —
so a long follow-up is over the limit WITH the prefix and the drain holds the
entry until its deadline, then injects it as an ordinary topic turn beside the
running one (the 2026-09-28 vi-110868de1187 run, spec §0.2).

S2 is the gate that can see it: the steer entry's LEAN payload (what every capped consumer admits), plus the LONGEST prefix, must stay within the bot's own limit; the cold text composes like a plain continuation (WP-S1, 2026-11-10).

Helpers are self-contained copies of test_route_home_lane.py's (same isolated
PA_HOME + real extracted TS schema + real subprocess pattern) — no cross-file
imports.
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
STEER_TASK_ID = "vi-eeeeeeeeeed1"
PLAIN_BRIEFED_TASK_ID = "vi-abaaabaaabab"
PLAIN_LONG_TASK_ID = "vi-abaaabaaabaf"
LONG_REQUEST = "y" * (route_task.ROUTE_TEXT_MAX + 100)  # over-floor arm: must exceed the plain clamp at any ceiling (2026-11-04 re-derivation)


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


# ---------------------------------------------------------------------------
# The bot's own constants, read out of its source (never hand-copied)
# ---------------------------------------------------------------------------


def _entries_source() -> str:
    assert ENTRIES_TS.exists(), f"{ENTRIES_TS} not found"
    return ENTRIES_TS.read_text(encoding="utf-8")


def extract_steer_prefix(name: str) -> str:
    match = re.search(rf"export const {name} =\s*'([^']*)';", _entries_source())
    assert match, f"{name} not found in pa/src/lib/voice-inbox-entries.ts"
    return match.group(1)


def extract_steer_message_max() -> int:
    match = re.search(r"export const STEER_MESSAGE_MAX = (\d+);", _entries_source())
    assert match, "STEER_MESSAGE_MAX not found in pa/src/lib/voice-inbox-entries.ts"
    return int(match.group(1))


# ---------------------------------------------------------------------------
# Fixture: a conversation with five long prior turns, plus the turn to route
# ---------------------------------------------------------------------------


def make_long_conversation(tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
                           task_id: str, request_text: str,
                           steer_mode: str | None) -> Path:
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    for i in range(5):
        seed_task(db_path, task_id=f"vi-e0000000000{i}",
                  conversation_id=CONVERSATION_ID, request_text=f"prior request {i}",
                  result_summary="x" * 2000, state="done",
                  created_at=f"2026-09-01T0{i}:00:00.000Z")
    seed_task(db_path, task_id=task_id, conversation_id=CONVERSATION_ID,
              request_text=request_text, steer_mode=steer_mode, state="received",
              created_at="2026-09-01T09:00:00.000Z")
    seed_topics(tmp_path)
    return db_path


def route(tmp_path: Path, task_id: str, reason: str) -> subprocess.CompletedProcess:
    return run_script("route_task.py", "--task", task_id, "--topic", TOPIC_KEY,
                      "--reason", reason, pa_home=tmp_path)


# ---------------------------------------------------------------------------
# S1 — a steer CONTINUATION entry carries the conversation briefing (F1,
# 2026-10-19 context-block wave: the old briefing="" steer contract was the
# verified vi-f297dc3cd5f6 skip — under the lane engine a steer lands in a
# FRESH headless worker whose only context is the entry text)
# ---------------------------------------------------------------------------


def test_s1_steer_continuation_entry_carries_the_briefing(tmp_path, monkeypatch):
    """S1, F1-amended: a steer entry for a conversation with prior turns rides
    the briefing block, and a short request still rides whole (the steer
    clamp only fires when the budget demands it).

    The fixture's five prior 2000-char turns are what make the briefing
    non-empty; the root-shape control (no prior turns) still renders
    briefing="" — see test_steer_continuation_briefing.py's byte-shape pin."""
    make_long_conversation(tmp_path, monkeypatch, STEER_TASK_ID, "a follow-up",
                           steer_mode="interrupt")
    proc = route(tmp_path, STEER_TASK_ID, "long content steer")
    assert proc.returncode == 0, proc.stderr
    assert out_json(proc)["steer_outcome"] == "queued"

    entries = read_queue(tmp_path)
    assert len(entries) == 1
    entry = entries[0]
    assert entry["kind"] == "steer"
    assert "Conversation so far (" in entry["text"], entry["text"][:400]
    assert "Full turn-by-turn record" in entry["text"], entry["text"][:400]
    assert "a follow-up" in entry["text"], "a fitting request is never clamped"


def test_s1_the_briefing_would_have_ridden_on_a_plain_route(tmp_path, monkeypatch):
    """The control that gives S1 its teeth: the SAME conversation routed
    plainly DOES carry a briefing, so S1 is not passing because the fixture
    produces no briefing at all."""
    plain_task = PLAIN_BRIEFED_TASK_ID
    make_long_conversation(tmp_path, monkeypatch, plain_task, "a follow-up",
                           steer_mode=None)
    proc = route(tmp_path, plain_task, "long content plain route")
    assert proc.returncode == 0, proc.stderr
    text = read_queue(tmp_path)[0]["text"]
    assert "Full turn-by-turn record" in text, text[:400]


# ---------------------------------------------------------------------------
# S2 — the 11.6 gate
# ---------------------------------------------------------------------------


def test_s2_steer_entry_fits_under_the_bots_prefixed_limit(tmp_path, monkeypatch):
    """S2: with the LONGEST prefix prepended, the rendered steer text must fit
    the bot's own STEER_MESSAGE_MAX. Today the full request rides, the prefix
    pushes it over, and the drain holds the entry until its deadline."""
    make_long_conversation(tmp_path, monkeypatch, STEER_TASK_ID, LONG_REQUEST,
                           steer_mode="interrupt")
    proc = route(tmp_path, STEER_TASK_ID, "long request steer")
    assert proc.returncode == 0, proc.stderr

    entry = read_queue(tmp_path)[0]
    text = entry["text"]
    lean = entry["lean_text"]
    prefix = extract_steer_prefix("STEER_PREFIX_INTERRUPT")
    steer_max = extract_steer_message_max()

    assert len(lean) <= route_task.STEER_ROUTE_TEXT_MAX, len(lean)
    assert len(prefix) + len(lean) <= steer_max, (len(prefix), len(lean), steer_max)
    pointer = route_task.STEER_REQUEST_POINTER.format(
        repo=route_task.repo_root(), task_id=STEER_TASK_ID)
    assert pointer in lean, lean[:400]
    assert LONG_REQUEST not in lean, "the full 3900-char request still rides the steer lean"
    assert len(text) <= route_task.ROUTE_TEXT_MAX, len(text)
    assert "Full turn-by-turn record" in text, text[:400]
    assert pointer in text, text[:400]


def test_s2_steer_text_keeps_attachments_like_a_plain_route(tmp_path, monkeypatch):
    """The over-limit steer branch keeps the attachments segment like a plain
    route (option-B composition): the composed entry text carries what the
    operator sent, and its lean fits STEER_ROUTE_TEXT_MAX.

    A real file is seeded so the attachments segment is non-empty on the
    plain path; without it the assertion would hold vacuously."""
    make_long_conversation(tmp_path, monkeypatch, STEER_TASK_ID, LONG_REQUEST,
                           steer_mode="interrupt")
    files_dir = tmp_path / "voice-inbox" / "files" / STEER_TASK_ID
    files_dir.mkdir(parents=True)
    (files_dir / "notes.txt").write_text("hello", encoding="utf-8")

    proc = route(tmp_path, STEER_TASK_ID, "long request steer")
    assert proc.returncode == 0, proc.stderr
    steer_entry = read_queue(tmp_path)[0]
    text = steer_entry["text"]
    assert route_task.ATTACHMENTS_SEGMENT_SUFFIX in text
    assert "notes.txt" in text
    assert len(steer_entry["lean_text"]) <= route_task.STEER_ROUTE_TEXT_MAX

    # The control: the same fixture WITHOUT the steer flag does carry them, so
    # the assertion above is about the over-limit steer branch only. A separate
    # PA_HOME — make_ledger creates voice-inbox/ itself (one per directory).
    control = tmp_path / "control"
    make_long_conversation(control, monkeypatch, PLAIN_LONG_TASK_ID, LONG_REQUEST,
                           steer_mode=None)
    plain_files = control / "voice-inbox" / "files" / PLAIN_LONG_TASK_ID
    plain_files.mkdir(parents=True)
    (plain_files / "notes.txt").write_text("hello", encoding="utf-8")
    proc2 = route(control, PLAIN_LONG_TASK_ID, "long request plain route")
    assert proc2.returncode == 0, proc2.stderr
    assert route_task.ATTACHMENTS_SEGMENT_SUFFIX in read_queue(control)[0]["text"]


# ---------------------------------------------------------------------------
# S3 — a plain route clamps only to reserve the briefing floor (WP-2 delta)
# ---------------------------------------------------------------------------


def test_s3_plain_route_clamps_only_to_reserve_the_briefing_floor(tmp_path, monkeypatch):
    """S3, WP-2 contract (2026-10-15): a plain route keeps the full request
    ONLY up to the briefing-floor clamp. When the unclamped render would eat
    the briefing builder's real minimum, build_route_base truncates the
    request at a word boundary and points at task_request.py show, so the
    briefing budget stays at or above the floor for ANY request length (the
    old "compaction is steer-only" premise died with WP-2's plain-path
    clamp — proven pre-existing at c79495e, WP2-REPORT delta section).

    This still fails if the clamp disappears: the over-floor arm asserts the
    long request does NOT ride whole, the pointer does, and the briefing
    survives; the control arm asserts a fitting request is never truncated
    (the arm that fails if the clamp over-triggers)."""
    plain_task = PLAIN_LONG_TASK_ID
    make_long_conversation(tmp_path, monkeypatch, plain_task, LONG_REQUEST,
                           steer_mode=None)
    proc = route(tmp_path, plain_task, "long request plain route")
    assert proc.returncode == 0, proc.stderr
    entry = read_queue(tmp_path)[0]
    assert "kind" not in entry
    pointer = route_task.STEER_REQUEST_POINTER.format(
        repo=route_task.repo_root(), task_id=plain_task)
    assert LONG_REQUEST not in entry["text"], \
        "the full 3900-char request still rides a plain route"
    assert pointer in entry["text"], entry["text"][:400]
    assert "Full turn-by-turn record" in entry["text"], entry["text"][:400]

    # Control: a fitting request rides verbatim, no pointer — the clamp fires
    # only when the budget would fall under the floor. A separate PA_HOME —
    # make_ledger creates voice-inbox/ itself (one per directory).
    control = tmp_path / "control"
    control_task = "vi-abaaabaaabac"
    make_long_conversation(control, monkeypatch, control_task, "a follow-up",
                           steer_mode=None)
    proc2 = route(control, control_task, "short request plain route")
    assert proc2.returncode == 0, proc2.stderr
    control_entry = read_queue(control)[0]
    assert "kind" not in control_entry
    assert "a follow-up" in control_entry["text"]
    control_pointer = route_task.STEER_REQUEST_POINTER.format(
        repo=route_task.repo_root(), task_id=control_task)
    assert control_pointer not in control_entry["text"], control_entry["text"][:400]


# ---------------------------------------------------------------------------
# S4 — the reserve covers every prefix
# ---------------------------------------------------------------------------


def test_s4_prefix_reserve_covers_every_steer_prefix():
    """S4: a future prefix longer than STEER_PREFIX_RESERVE must fail HERE,
    not at runtime in the drain."""
    prefixes = [extract_steer_prefix(name) for name in
                ("STEER_PREFIX_INTERRUPT", "STEER_PREFIX_QUEUE", "STEER_PREFIX_FOLD")]
    longest = max(len(p) for p in prefixes)
    assert route_task.STEER_PREFIX_RESERVE >= longest, (
        route_task.STEER_PREFIX_RESERVE, longest)
    assert route_task.STEER_ROUTE_TEXT_MAX == (
        route_task.STEER_MESSAGE_LIMIT - route_task.STEER_PREFIX_RESERVE)


def test_s4_steer_budget_is_stricter_than_the_plain_budget():
    """The steer cap must be strictly below the plain cap — otherwise a
    'compact' steer entry could silently use the plain budget."""
    assert route_task.STEER_ROUTE_TEXT_MAX < route_task.ROUTE_TEXT_MAX
    assert route_task.ROUTE_TEXT_MAX == 8000  # 2026-11-04 incident: decoupled from STEER_MESSAGE_LIMIT


# ---------------------------------------------------------------------------
# S5 — the admission cap is the consumer's HARD limit (2026-11-08, incident
# vi-dc116f869137: both steered follow-ups of conversation vi-4c7f2744498c were
# rejected by the drain for "steer message exceeds 4000 characters" and only
# landed through the fold-before-start fallback).
#
# The invariant under test: the entry's lean_text always satisfies
# len(lean_text) <= STEER_ROUTE_TEXT_MAX, for every framing and every request
# length — the drain prepends the steer prefix (STEER_PREFIX_RESERVE covers
# it) and refuses prefix + text over STEER_MESSAGE_LIMIT. Today the first
# render is checked against route_text_max_for_framing() and the pointer
# fallback is returned UNCHECKED, so a continuation of this shape ships
# ~3845 chars (177 + 3845 = 4022 > 4000).
# ---------------------------------------------------------------------------

# The incident's shape: a short follow-up in a long conversation. 132 chars -
# short for a human, still long enough that the ~3545-char template overhead
# plus a non-empty briefing plus the request passes STEER_ROUTE_TEXT_MAX.
SHORT_INCIDENT_REQUEST = (
    "Also, what username and password should I give for the VNC session "
    "on the study box, and should I write that down in the notes file?")
# The same shape at ~200 chars.
MEDIUM_INCIDENT_REQUEST = (
    "Also, what username and password should I give the operator for the VNC "
    "session on the study box, and should I write that down in the notes file "
    "so the next person can find it without asking again?")


def test_s5_short_steer_follow_up_fits_the_admission_cap(tmp_path, monkeypatch):
    """The incident shape: a SHORT follow-up into a conversation with history.

    Can-fail: today the rendered entry is ~3845 chars, so the longest steer
    prefix pushes it past the bot's 4000-char admission limit and the drain
    rejects the steer (delivering it only through the fold fallback)."""
    assert 70 <= len(SHORT_INCIDENT_REQUEST) <= 140, len(SHORT_INCIDENT_REQUEST)
    make_long_conversation(tmp_path, monkeypatch, STEER_TASK_ID,
                           SHORT_INCIDENT_REQUEST, steer_mode="interrupt")
    proc = route(tmp_path, STEER_TASK_ID, "short follow-up steer")
    assert proc.returncode == 0, proc.stderr
    assert out_json(proc)["steer_outcome"] == "queued"

    entry = read_queue(tmp_path)[0]
    text = entry["text"]
    prefix = extract_steer_prefix("STEER_PREFIX_INTERRUPT")
    steer_max = extract_steer_message_max()

    assert len(entry["lean_text"]) <= route_task.STEER_ROUTE_TEXT_MAX, len(entry["lean_text"])
    assert len(prefix) + len(entry["lean_text"]) <= steer_max, (
        len(prefix), len(entry["lean_text"]), steer_max)
    assert SHORT_INCIDENT_REQUEST in entry["lean_text"]


def test_s5_medium_steer_follow_up_fits_and_stays_retrievable(tmp_path, monkeypatch):
    """The ~200-char shape: still under the admission cap, and the operator's
    ask is still reachable from the entry (either it rides whole or the pinned
    pointer tells the worker how to read it)."""
    assert 150 <= len(MEDIUM_INCIDENT_REQUEST) <= 240, len(MEDIUM_INCIDENT_REQUEST)
    make_long_conversation(tmp_path, monkeypatch, STEER_TASK_ID,
                           MEDIUM_INCIDENT_REQUEST, steer_mode="interrupt")
    proc = route(tmp_path, STEER_TASK_ID, "medium follow-up steer")
    assert proc.returncode == 0, proc.stderr
    assert out_json(proc)["steer_outcome"] == "queued"

    entry = read_queue(tmp_path)[0]
    text = entry["text"]
    prefix = extract_steer_prefix("STEER_PREFIX_INTERRUPT")
    steer_max = extract_steer_message_max()

    assert len(entry["lean_text"]) <= route_task.STEER_ROUTE_TEXT_MAX, len(entry["lean_text"])
    assert len(prefix) + len(entry["lean_text"]) <= steer_max, (
        len(prefix), len(entry["lean_text"]), steer_max)
    assert MEDIUM_INCIDENT_REQUEST in entry["lean_text"]
    pointer = route_task.STEER_REQUEST_POINTER.format(
        repo=route_task.repo_root(), task_id=STEER_TASK_ID)
    assert pointer in text or MEDIUM_INCIDENT_REQUEST in text, text[:400]


def test_s5_feedback_framing_never_earns_an_inflated_cap():
    """A feedback turn's framing + work-contract bytes earn back briefing
    BUDGET (route_text_max_for_framing), never the consumer's hard limit:
    under option-B composition the steer lean build_steer_lean_text returns
    always fits STEER_ROUTE_TEXT_MAX, however heavy the framing."""
    request_text = "please tighten the voice-inbox routing notes here " * 6
    framing = ("Operator feedback about the system's own work. "
               + route_task.FEEDBACK_TURN_CONTRACT)
    attachments = route_task.build_attachments_segment(["C:/tmp/notes.txt"])

    text = route_task.build_steer_lean_text(
        STEER_TASK_ID, request_text * 40, route_task.repo_root(),
        attachments=attachments, device_segment="", framing=framing)

    assert len(text) <= route_task.STEER_ROUTE_TEXT_MAX, len(text)


# ---------------------------------------------------------------------------
# S6 — the steer entry's lean_text always carries the operator's words
# (2026-11-09, incident vi-2f3e4d5c6b7a: "Check the spare folder draft." woke a
# finished thread whose queued input held only the routing header + protocol
# suffix, because lean_text was built from the briefing-budget-CLAMPED request
# — empty in the degenerate zone. Lean never carries a briefing, so the clamp
# does not apply to it.)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("request_text,mode", [
    ("Check the spare folder draft.", "interrupt"),
    ("Check the spare folder draft.", "queue"),
    ("a follow-up with several more words in it, please answer it directly", "interrupt"),
])
def test_s6_steer_lean_text_carries_the_operators_exact_words(tmp_path, monkeypatch, request_text, mode):
    make_long_conversation(tmp_path, monkeypatch, STEER_TASK_ID, request_text, steer_mode=mode)
    proc = route(tmp_path, STEER_TASK_ID, "lean words steer")
    assert proc.returncode == 0, proc.stderr
    assert out_json(proc)["steer_outcome"] == "queued"
    entry = read_queue(tmp_path)[0]
    assert entry["kind"] == "steer"
    lean = entry["lean_text"]
    assert f"[Voice task {STEER_TASK_ID}] {request_text}." in lean, lean[:300]
    assert request_text in entry["text"]


def test_s6_real_consumer_message_carries_the_words(tmp_path, monkeypatch):
    """The seam: route_task.py's REAL steer entry run through the REAL bot/pwa
    consumer helper (pa dist `steerQueuedText` - the exact message the thread
    lane queues into a woken session) must contain the operator's words."""
    words = "Check the spare folder draft."
    make_long_conversation(tmp_path, monkeypatch, STEER_TASK_ID, words, steer_mode="interrupt")
    proc = route(tmp_path, STEER_TASK_ID, "lean words seam")
    assert proc.returncode == 0, proc.stderr
    entry = read_queue(tmp_path)[0]
    dist = REPO / "pa" / "dist" / "src" / "lib" / "voice-inbox-entries.js"
    if not dist.exists():
        pytest.skip("pa/dist not built")
    js = ("import(process.argv[1]).then(m => { const e = JSON.parse(process.argv[2]);"
          " process.stdout.write(m.steerQueuedText('interrupt', e)); });")
    out = subprocess.run(["node", "-e", js, dist.as_uri(), json.dumps(entry)],
                         capture_output=True, encoding="utf-8", timeout=30)
    assert out.returncode == 0, out.stderr
    assert words in out.stdout, out.stdout[:400]
