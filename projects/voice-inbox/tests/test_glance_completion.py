#!/usr/bin/env python3
"""WP-G2 (2026-11-10): a Glance completion names its target (--glance-for)
and touches nothing conversation-level. Drives the REAL task_complete.py
subprocess over a ledger built from ledger.ts's LEDGER_SCHEMA_SQL. The script
path comes from env GLANCE_G2_SCRIPT (default: the live script) so a scratch
working copy can be proven before it is installed.
Schema/extraction helpers are verbatim copies of
test_glance_briefing_ephemerality.py's (no cross-file imports)."""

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
LEDGER_TS = PROJECT / "src" / "ledger.ts"
SCRIPT = Path(os.environ.get("GLANCE_G2_SCRIPT") or (PROJECT / "scripts" / "task_complete.py"))

TENANT_ID = "t-42"
ROOT = "vi-aaaaaaaaaaaa"
PING = "vi-bbbbbbbbbbbb"
OTHER_CONV = "vi-cccccccccccc"
SECOND = "vi-dddddddddddd"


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


def iso_at(minute: int) -> str:
    base = datetime(2026, 11, 10, 12, 0, 0, tzinfo=timezone.utc)
    return datetime.fromtimestamp(
        base.timestamp() + minute * 60, tz=timezone.utc
    ).isoformat(timespec="milliseconds").replace("+00:00", "Z")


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


def seed_task(db_path: Path, task_id: str, state: str, request_text: str,
              created_at: str, conversation_id: str) -> None:
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT OR IGNORE INTO tenants"
            " (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)"
            " VALUES (?, 42, -1001234567890, 'Operator', ?)",
            (TENANT_ID, iso_at(0)),
        )
        conn.execute(
            "INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text,"
            " state, result_summary, created_at, updated_at, conversation_id)"
            " VALUES (?, ?, 'text', NULL, ?, ?, NULL, ?, ?, ?)",
            (task_id, TENANT_ID, request_text, state, created_at, created_at,
             conversation_id),
        )
    conn.close()


def seed(tmp_path: Path) -> Path:
    db = make_ledger(tmp_path)
    seed_task(db, ROOT, "running", "deploy it", iso_at(0), ROOT)
    seed_task(db, PING, "received", "status", iso_at(5), ROOT)
    seed_task(db, OTHER_CONV, "running", "elsewhere", iso_at(1), OTHER_CONV)
    conn = sqlite3.connect(db)
    with conn:
        conn.execute(
            "INSERT INTO conversation_meta (conversation_id, tenant_id, next_action, updated_at)"
            " VALUES (?, ?, 'Approve the deploy', ?)", (ROOT, TENANT_ID, iso_at(0)))
    conn.close()
    return db


def run(tmp_path: Path, *args: str) -> subprocess.CompletedProcess:
    env = {k: v for k, v in os.environ.items()
           if not (k.startswith("PA_WORKER_") or k.startswith("PA_ROUTING_"))}
    env.pop("PA_WORKER_DISPATCH_ID", None)
    env.update({"PA_HOME": str(tmp_path), "PA_NOTIFY_DISABLED": "1",
                "PA_ATTENTION_LOG": str(tmp_path / "attention.jsonl")})
    return subprocess.run([sys.executable, str(SCRIPT), *args], env=env,
                          capture_output=True, text=True, timeout=60)


def glance(tmp_path: Path, *extra: str) -> subprocess.CompletedProcess:
    return run(tmp_path, "--task", PING, "--glance", *extra,
               "--summary", "The build is still running.", "--short", "Still running.")


def next_action(db: Path) -> str | None:
    conn = sqlite3.connect(db)
    try:
        return conn.execute("SELECT next_action FROM conversation_meta WHERE conversation_id = ?",
                            (ROOT,)).fetchone()[0]
    finally:
        conn.close()


def attention_lines(tmp_path: Path) -> list[str]:
    p = tmp_path / "attention.jsonl"
    return [ln for ln in p.read_text(encoding="utf-8").splitlines() if ln.strip()] if p.exists() else []


def test_gc1_glance_for_is_stamped(tmp_path: Path) -> None:
    db = seed(tmp_path)
    res = glance(tmp_path, "--glance-for", ROOT)
    assert res.returncode == 0, res.stderr + res.stdout
    conn = sqlite3.connect(db)
    payload = json.loads(conn.execute(
        "SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.completed'",
        (PING,)).fetchone()[0])
    conn.close()
    assert payload.get("glance") is True
    assert payload.get("glance_for") == ROOT


def test_gc2_next_action_kept(tmp_path: Path) -> None:
    db = seed(tmp_path)
    res = glance(tmp_path, "--glance-for", ROOT)
    assert res.returncode == 0, res.stderr + res.stdout
    assert next_action(db) == "Approve the deploy"


def test_gc3_no_attention_ping_for_glance(tmp_path: Path) -> None:
    seed(tmp_path)
    res = glance(tmp_path)
    assert res.returncode == 0, res.stderr + res.stdout
    assert attention_lines(tmp_path) == []
    # control: a normal completion of a running task still pings once
    conn = sqlite3.connect(tmp_path / "voice-inbox" / "ledger.sqlite")
    conn.close()
    res2 = run(tmp_path, "--task", OTHER_CONV, "--summary", "Done elsewhere.", "--short", "Done.")
    assert res2.returncode == 0, res2.stderr + res2.stdout
    assert len(attention_lines(tmp_path)) == 1


def test_gc4_newer_ping_does_not_demote_real_next_action(tmp_path: Path) -> None:
    db = seed(tmp_path)
    assert glance(tmp_path).returncode == 0
    res = run(tmp_path, "--task", ROOT, "--summary", "Deployed.\n\nAll checks passed.",
              "--short", "Deployed.", "--next", "Open the dashboard")
    assert res.returncode == 0, res.stderr + res.stdout
    assert next_action(db) == "Open the dashboard"


def test_gc5_refusals(tmp_path: Path) -> None:
    db = seed(tmp_path)
    res = run(tmp_path, "--task", PING, "--glance-for", ROOT,
              "--summary", "x.", "--short", "x.")
    assert res.returncode == 2
    assert "--glance-for requires --glance" in res.stderr
    res = glance(tmp_path, "--glance-for", OTHER_CONV)
    assert res.returncode == 1, res.stderr + res.stdout
    assert "must name another task in the same conversation" in json.loads(res.stdout)["error"]
    conn = sqlite3.connect(db)
    state = conn.execute("SELECT state FROM tasks WHERE task_id = ?", (PING,)).fetchone()[0]
    conn.close()
    assert state == "received"
