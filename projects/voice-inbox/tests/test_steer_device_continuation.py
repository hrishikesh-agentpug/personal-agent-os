#!/usr/bin/env python3
"""WP-S1r (2026-11-10, spec Q9 = option B): a steer continuation composes its
cold `text` EXACTLY like a plain continuation, and its `lean_text` (what every
capped steer consumer admits) always fits the bot's prefixed limit.

The incident: since 2026-11-08 every app follow-up sent while a helper runs
was refused AFTER being marked routed ("continues a conversation with prior
turns but carries no briefing block") because the steer composition fitted the
cold text under STEER_ROUTE_TEXT_MAX and no rung that carries a head fits once
the task has device metadata. The older fixtures never seeded device columns,
the real 69+-char routing note or conversation_meta, so they stayed green.
These cases seed what production has.

Helpers are self-contained copies of test_steer_continuation_briefing.py's (no
cross-file imports). WP_S1R_SCRIPTS points the suite at a scratch copy of
route_task.py for the pre-install proof.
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
SCRIPTS = Path(os.environ.get("WP_S1R_SCRIPTS", str(PROJECT / "scripts")))
LEDGER_TS = PROJECT / "src" / "ledger.ts"
ENTRIES_TS = REPO / "pa" / "src" / "lib" / "voice-inbox-entries.ts"

sys.path.insert(0, str(SCRIPTS))
import route_task  # noqa: E402

TENANT_ID = "t-42"
CHAT_ID = -1001234567890
THREAD_ID = 1040
TOPIC_KEY = f"{CHAT_ID}_{THREAD_ID}"

ROOT = "vi-" + "dd" * 6
TASK = "vi-dddddddddd01"
DEVICE = ("Android", "app", "Asia/Calcutta", "en-IN")
REASON = "Sent to Work & Business automatically — it continues the conversation it came from."
HEAD = "Conversation so far (" + ROOT + "): "
LOOKUP_MARK = "Full turn-by-turn record"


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


def seed_topics(pa_home: Path) -> None:
    (pa_home / "telegram-topic-names.json").write_text(json.dumps({
        str(CHAT_ID): {str(THREAD_ID): {"name": "Reports", "description": "report tasks"}},
    }), encoding="utf-8")


def out_json(proc: subprocess.CompletedProcess) -> dict:
    lines = [line for line in proc.stdout.strip().splitlines() if line.strip()]
    assert lines, f"no stdout: rc={proc.returncode} stderr={proc.stderr}"
    return json.loads(lines[-1])


def read_queue(pa_home: Path) -> list[dict]:
    queue = pa_home / "voice-inbox" / "route-queue.jsonl"
    assert queue.exists(), "route-queue.jsonl was not written"
    return [json.loads(line) for line in
            queue.read_text(encoding="utf-8").splitlines() if line.strip()]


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


def seed_task(db_path: Path, task_id: str, state: str = "received",
              request_text: str = "a request", source: str = "text",
              conversation_id: str | None = None,
              steer_mode: str | None = None,
              result_summary: str | None = None,
              created_at: str | None = None,
              device: tuple | None = None) -> None:
    dev = device if device is not None else (None, None, None, None)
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
            " worker_dispatch_id, feedback_about, routed_to, skill,"
            " device_os, device_install, device_timezone, device_locale)"
            " VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?, ?)",
            (task_id, TENANT_ID, source, request_text, state, result_summary,
             created_at if created_at is not None else iso_now(), iso_now(),
             conversation_id if conversation_id is not None else task_id, steer_mode,
             *dev),
        )
    conn.close()


def seed_meta(db_path: Path, conversation_id: str) -> None:
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT INTO conversation_meta"
            " (conversation_id, tenant_id, title, recap, next_action, updated_at)"
            " VALUES (?, ?, ?, ?, ?, ?)",
            (conversation_id, TENANT_ID,
             "Quarterly vendor invoice reconciliation check",
             "The invoices for the quarter were matched against the bank export and "
             "three mismatches were flagged for the operator to review before the "
             "payment run goes out on Friday.",
             "Ask the vendor for the corrected credit note on invoice 4471",
             iso_now()),
        )
    conn.close()


def run_script(name: str, *argv: str, pa_home: Path) -> subprocess.CompletedProcess:
    env = {k: v for k, v in os.environ.items()
           if not k.startswith(("PA_WORKER_", "PA_ROUTING_"))}
    env.update({"PA_HOME": str(pa_home), "PA_NOTIFY_DISABLED": "1"})
    return subprocess.run(
        [sys.executable, str(SCRIPTS / name), *argv],
        capture_output=True, encoding="utf-8", errors="replace", env=env, timeout=60,
    )


def make_device_conversation(tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
                             task_id: str, request_text: str,
                             steer_mode: str | None, device: tuple = DEVICE) -> Path:
    """Production shape: 4 done turns with ~300-char summaries, conversation
    meta, a device-carrying voice follow-up."""
    assert len(REASON) == 83  # brief said 85; the literal it gives measures 83
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    stamps = ["06:48", "07:01", "07:13", "07:20"]
    for i, hhmm in enumerate(stamps):
        tid = ROOT if i == 0 else f"vi-dd000000000{i}"
        seed_task(db_path, task_id=tid, conversation_id=ROOT,
                  request_text=f"prior request number {i}", state="done",
                  result_summary=(f"summary {i} " + "y" * 300)[:300],
                  created_at=f"2026-11-10T{hhmm}:00.000Z", device=device)
    seed_meta(db_path, ROOT)
    seed_task(db_path, task_id=task_id, request_text=request_text,
              steer_mode=steer_mode, state="received", source="voice",
              created_at="2026-11-10T08:00:00.000Z", device=device)
    seed_topics(tmp_path)
    return db_path


def route(tmp_path: Path, task_id: str) -> subprocess.CompletedProcess:
    return run_script("route_task.py", "--task", task_id, "--topic", TOPIC_KEY,
                      "--reason", REASON, "--continues", ROOT, pa_home=tmp_path)


def _routed_entry(tmp_path, monkeypatch, request_text, steer_mode):
    make_device_conversation(tmp_path, monkeypatch, TASK, request_text, steer_mode)
    proc = route(tmp_path, TASK)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    return read_queue(tmp_path)[0]


def _assert_continuation(entry):
    assert HEAD in entry["text"], entry["text"][:500]
    assert LOOKUP_MARK in entry["text"], entry["text"][-500:]


def _assert_lean_fits(entry, prefix_name):
    prefix = extract_steer_prefix(prefix_name)
    assert len(prefix) + len(entry["lean_text"]) <= extract_steer_message_max(), (
        len(prefix), len(entry["lean_text"]), extract_steer_message_max())


def test_d1_interrupt_with_device(tmp_path, monkeypatch):
    request = "please check the invoice totals again"
    entry = _routed_entry(tmp_path, monkeypatch, request, "interrupt")
    assert entry["kind"] == "steer"
    assert entry["steer_mode"] == "interrupt"
    assert entry["steer_by"] == "operator"
    assert entry["steer_conversation"] == ROOT
    _assert_continuation(entry)
    assert request in entry["text"]
    assert request in entry["lean_text"]
    _assert_lean_fits(entry, "STEER_PREFIX_INTERRUPT")


def test_d2_auto_with_device(tmp_path, monkeypatch):
    request = "please check the invoice totals again"
    entry = _routed_entry(tmp_path, monkeypatch, request, "auto")
    assert entry["kind"] == "steer"
    assert entry["steer_mode"] == "auto"
    assert "steer_by" not in entry
    assert entry["steer_conversation"] == ROOT
    _assert_continuation(entry)
    assert request in entry["text"]
    assert request in entry["lean_text"]
    _assert_lean_fits(entry, "STEER_PREFIX_INTERRUPT")


def test_d3_queue_with_device(tmp_path, monkeypatch):
    request = "please check the invoice totals again"
    entry = _routed_entry(tmp_path, monkeypatch, request, "queue")
    assert entry["kind"] == "steer"
    assert entry["steer_mode"] == "queue"
    assert entry["steer_by"] == "operator"
    assert entry["steer_conversation"] == ROOT
    _assert_continuation(entry)
    assert request in entry["text"]
    assert request in entry["lean_text"]
    _assert_lean_fits(entry, "STEER_PREFIX_QUEUE")


def test_d4_feedback_shaped_follow_up_with_device(tmp_path, monkeypatch):
    request = "feedback: the worker ignored my last message in this thread again"
    assert route_task.is_feedback_shaped_text(request)
    entry = _routed_entry(tmp_path, monkeypatch, request, "interrupt")
    _assert_continuation(entry)
    _assert_lean_fits(entry, "STEER_PREFIX_INTERRUPT")


def test_d5_long_request_with_device(tmp_path, monkeypatch):
    request = " ".join("word%d" % i for i in range(900))
    entry = _routed_entry(tmp_path, monkeypatch, request, "interrupt")
    _assert_continuation(entry)
    lean = entry["lean_text"]
    assert len(lean) <= route_task.STEER_ROUTE_TEXT_MAX, len(lean)
    pointer = route_task.STEER_REQUEST_POINTER.format(
        repo=route_task.repo_root(), task_id=TASK)
    assert pointer in lean
    assert lean.startswith(f"[Voice task {TASK}] word0 word1"), lean[:120]


def test_d6_blank_request_never_yields_an_empty_lean():
    fn = getattr(route_task, "build_steer_lean_text", None)
    assert fn is not None, "build_steer_lean_text does not exist"
    lean = fn(TASK, "   ", route_task.repo_root())
    pointer = route_task.STEER_REQUEST_POINTER.format(
        repo=route_task.repo_root(), task_id=TASK)
    assert pointer in lean
    assert f"[Voice task {TASK}] ." not in lean


def test_d7_the_cold_text_is_the_plain_composition(tmp_path, monkeypatch):
    request = "please check the invoice totals again"
    steer_home, plain_home = tmp_path / "steer", tmp_path / "plain"
    steer_home.mkdir()
    plain_home.mkdir()
    entries = {}
    for home, mode in ((steer_home, "interrupt"), (plain_home, None)):
        make_device_conversation(home, monkeypatch, TASK, request, mode)
        proc = route(home, TASK)
        assert proc.returncode == 0, proc.stdout + proc.stderr
        entries[home] = read_queue(home)[0]

    def norm(text, home):
        return text.replace((home / "voice-inbox" / "ledger.sqlite").as_posix(), "<LEDGER>")

    steer_text = norm(entries[steer_home]["text"], steer_home)
    assert "<LEDGER>" in steer_text
    assert entries[steer_home]["kind"] == "steer"
    assert "kind" not in entries[plain_home]
    assert steer_text == norm(entries[plain_home]["text"], plain_home)
