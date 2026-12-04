#!/usr/bin/env python3
"""Retired switches (retire-switches wave, 2026-12-01): serial conversations and
config-driven conversation notes are the only behaviour.

RP1/RP2: a join into a conversation holding an `awaiting_input` sibling leaves
the sibling parked whatever `voice_inbox.conversation_mode` says (absent or the
old `parallel` value): the serial landing, not the create, resolves it.
RP4/RP5: `route_task.py --continues` never supersedes either: a sibling parked at
`awaiting_input` stays parked, and the elder of a same-text unify chain stays
`routed` (the unify JOIN itself is kept).
RP3/RP6: conversation notes are always on: route_task.py carries no switch reader
and the stored digest rides the prompt whatever `voice_inbox.thread_notes` or the
old `PA_THREAD_NOTES` env value says.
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

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parent
SCRIPTS = PROJECT / "scripts"
LEDGER_TS = PROJECT / "src" / "ledger.ts"

TENANT_ID = "t-42"
CHAT_ID = -1001234567890
CONVERSATION_ID = "vi-00000000000b"
SIBLING_ID = "vi-00000000000c"
JOIN_TEXT = "and the roses?"


def iso_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def make_ledger(home: Path) -> Path:
    text = LEDGER_TS.read_text(encoding="utf-8")
    schema = re.search(r"LEDGER_SCHEMA_SQL = `(.*?)`;", text, re.S)
    version = re.search(r"export const LEDGER_SCHEMA_VERSION = (\d+);", text)
    assert schema and version, "ledger.ts schema constants not found"
    (home / "voice-inbox").mkdir(parents=True)
    db_path = home / "voice-inbox" / "ledger.sqlite"
    conn = sqlite3.connect(db_path)
    conn.execute("PRAGMA journal_mode = WAL")
    conn.executescript(schema.group(1))
    conn.execute(f"PRAGMA user_version = {int(version.group(1))}")
    conn.commit()
    conn.close()
    return db_path


def seed_task(db_path: Path, task_id: str, state: str, request_text: str) -> None:
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT OR IGNORE INTO tenants"
            " (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)"
            " VALUES (?, 42, ?, 'Operator', ?)", (TENANT_ID, CHAT_ID, iso_now()))
        conn.execute(
            "INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text,"
            " state, created_at, updated_at, conversation_id, steer_mode, routed_to)"
            " VALUES (?, ?, 'text', NULL, ?, ?, ?, ?, ?, NULL, NULL)",
            (task_id, TENANT_ID, request_text, state, iso_now(), iso_now(), CONVERSATION_ID))
    conn.close()


def join_with_awaiting_sibling(home: Path, config_text: str) -> tuple[str, str]:
    """Run the join; return (sibling state, stderr)."""
    db_path = make_ledger(home)
    seed_task(db_path, CONVERSATION_ID, "done", "How are the roses doing?")
    seed_task(db_path, SIBLING_ID, "awaiting_input", "Still waiting on your answer")
    (home / "config.yaml").write_text(config_text, encoding="utf-8")
    env = {**os.environ, "PA_HOME": str(home), "PA_NOTIFY_DISABLED": "1"}
    for key in ("PA_WORKER_DISPATCH_ID", "PA_WORKER_CLI", "PA_WORKER_MODEL", "PA_WORKER_EFFORT"):
        env.pop(key, None)
    proc = subprocess.run(
        [sys.executable, str(SCRIPTS / "create_conversation_task.py"),
         "--conversation-id", CONVERSATION_ID, "--text", JOIN_TEXT],
        capture_output=True, encoding="utf-8", errors="replace", env=env, timeout=60)
    assert proc.returncode == 0, proc.stderr + proc.stdout
    conn = sqlite3.connect(db_path)
    try:
        state = conn.execute("SELECT state FROM tasks WHERE task_id = ?",
                             (SIBLING_ID,)).fetchone()[0]
    finally:
        conn.close()
    return state, proc.stderr


def test_rp1_no_conversation_mode_key_never_supersedes_at_create(tmp_path):
    state, _ = join_with_awaiting_sibling(tmp_path, "voice_inbox:\n  inbox_topic: 0_0\n")
    assert state == "awaiting_input"


def test_rp2_old_parallel_value_is_ignored_silently(tmp_path):
    state, stderr = join_with_awaiting_sibling(
        tmp_path, "voice_inbox:\n  inbox_topic: 0_0\n  conversation_mode: parallel\n")
    assert state == "awaiting_input"
    assert "conversation_mode" not in stderr and "[WARN]" not in stderr, stderr


def test_rp3_route_task_has_no_thread_notes_switch_reader():
    sys.path.insert(0, str(SCRIPTS))
    try:
        import route_task
        assert not hasattr(route_task, "read_thread_notes_enabled")
    finally:
        sys.path.remove(str(SCRIPTS))


def test_rp6_notes_digest_rides_the_prompt_with_no_thread_notes_key(tmp_path, monkeypatch):
    # RED at the five-patch base (the digest needed `thread_notes: v1`); green now.
    from test_thread_notes_prompt import CONV, DIGEST, NEW_TASK, make_conv, read_queue, run_script, TOPIC_KEY
    for i, config in enumerate((None, "voice_inbox:\n  thread_notes: off\n",
                                "voice_inbox:\n  thread_notes: v1\n")):
        home = tmp_path / f"case{i}"
        home.mkdir()
        make_conv(home, monkeypatch)
        if config is not None:
            (home / "config.yaml").write_text(config, encoding="utf-8")
        proc = run_script("route_task.py", "--task", NEW_TASK, "--topic", TOPIC_KEY,
                          "--reason", "continuation", pa_home=home,
                          extra_env={"PA_THREAD_NOTES": "0"})
        assert proc.returncode == 0, proc.stderr + proc.stdout
        assert "thread_notes" not in proc.stderr and "[WARN]" not in proc.stderr, proc.stderr
        entry = read_queue(home)[0]
        assert entry["text"].count(DIGEST) == 1, f"config={config!r}: digest missing from text"
        assert entry["lean_text"].count(DIGEST) == 1, f"config={config!r}: digest missing from lean"


# --- RP4/RP5: route_task.py --continues never supersedes --------------------

ROUTE_TOPIC = f"{CHAT_ID}_1001"
ROUTE_REASON = "Sent to Technology & Accounts automatically - it continues the conversation it came from."
ROUTE_TEXT = "Brannik already has a login into this machine by the way."


def route_env(home: Path) -> dict:
    env = {k: v for k, v in os.environ.items()
           if k != "PA_WORKER_DISPATCH_ID" and not k.startswith("PA_ROUTE_SUPERSEDE")}
    env["PA_HOME"] = str(home)
    env["PA_NOTIFY_DISABLED"] = "1"
    return env


def seed_route_case(home: Path, rows_: list[tuple]) -> Path:
    """rows_: (task_id, state, request_text, conversation_id, routed_to, age_s)."""
    db_path = make_ledger(home)
    (home / "telegram-topic-names.json").write_text(json.dumps({
        str(CHAT_ID): {"1001": {"name": "Technology & Accounts", "description": "tech"}}}),
        encoding="utf-8")
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id,"
            " display_name, created_at) VALUES (?, 42, ?, 'Operator', ?)",
            (TENANT_ID, CHAT_ID, iso_now()))
        for task_id, state, text, conv, routed_to, age_s in rows_:
            stamp = datetime.fromtimestamp(
                datetime.now(timezone.utc).timestamp() - age_s, timezone.utc
            ).isoformat(timespec="milliseconds").replace("+00:00", "Z")
            conn.execute(
                "INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text,"
                " state, created_at, updated_at, conversation_id, routed_to, routing_reason)"
                " VALUES (?, ?, 'text', NULL, ?, ?, ?, ?, ?, ?, ?)",
                (task_id, TENANT_ID, text, state, stamp, stamp, conv, routed_to,
                 ROUTE_REASON if routed_to else None))
    conn.close()
    return db_path


def run_route(home: Path, task_id: str, anchor: str) -> subprocess.CompletedProcess:
    proc = subprocess.run(
        [sys.executable, str(SCRIPTS / "route_task.py"), "--task", task_id,
         "--topic", ROUTE_TOPIC, "--continues", anchor, "--reason", ROUTE_REASON],
        capture_output=True, encoding="utf-8", errors="replace", env=route_env(home),
        timeout=60)
    assert proc.returncode == 0, proc.stderr + proc.stdout
    return proc


def task_state(db_path: Path, task_id: str) -> tuple[str, str]:
    conn = sqlite3.connect(db_path)
    try:
        return conn.execute("SELECT state, conversation_id FROM tasks WHERE task_id = ?",
                            (task_id,)).fetchone()
    finally:
        conn.close()


def test_rp4_route_continues_leaves_an_awaiting_sibling_parked(tmp_path):
    parent, joiner = "vi-" + "55" * 6, "vi-" + "56" * 6
    db_path = seed_route_case(tmp_path, [
        (parent, "awaiting_input", "parent request", parent, None, 60),
        (joiner, "received", "a different follow up", joiner, None, 0)])
    run_route(tmp_path, joiner, parent)
    assert task_state(db_path, joiner) == ("routed", parent)
    assert task_state(db_path, parent)[0] == "awaiting_input"


def test_rp5_same_text_unify_chain_leaves_the_elder_routed(tmp_path):
    elder, resend = "vi-" + "c1" * 6, "vi-" + "c2" * 6
    db_path = seed_route_case(tmp_path, [
        (elder, "routed", ROUTE_TEXT, elder, ROUTE_TOPIC, 30),
        (resend, "received", ROUTE_TEXT, resend, None, 0)])
    run_route(tmp_path, resend, elder)
    assert task_state(db_path, resend) == ("routed", elder)
    assert task_state(db_path, elder) == ("routed", elder)
