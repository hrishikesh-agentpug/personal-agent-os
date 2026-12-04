#!/usr/bin/env python3
"""`task_complete.py --repair-title --conversation-id` suite (WP-D, D3
2026-11-16, incident vi-51d188bc3d73). The sanctioned repair writer for a
conversation title: routes through `set_conversation_meta` with `force=True`
(bypassing BOTH sticky gates and the flip guard — required because the
watchdog title being repaired is <6 h old), stamps `title_updated_at` as the
audit, writes no event row, fires no attention page — never raw SQL.

The repair exists because the D3 fix (a guest card never names the house)
left the incident conversation seeded with machine alert text, and the work
side's own title write is churn-gate suppressed within 6 h of that write.

Harness copied from `tests/test_create_origin_attach.py` (self-contained per
the wave spec's "copied, NOT imported across files" convention).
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
CONVERSATION_ID = "vi-51d188bc3d73"  # the incident conversation's id shape


# ---------------------------------------------------------------------------
# Harness (copied from tests/test_create_origin_attach.py)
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


def script_title_max() -> int:
    """Read TITLE_MAX off task_complete.py — never restate the literal here."""
    match = re.search(r"^TITLE_MAX = (\d+)$",
                      (SCRIPTS / "task_complete.py").read_text(encoding="utf-8"),
                      re.M)
    assert match, "TITLE_MAX not found in task_complete.py"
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


def seed_tenant(db_path: Path, tenant_id: str = TENANT_ID) -> None:
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT OR IGNORE INTO tenants"
            " (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)"
            " VALUES (?, 42, -1001234567890, 'Operator', ?)",
            (tenant_id, iso_now()),
        )
    conn.close()


def run_script(name: str, *argv: str, pa_home: Path,
                extra_env: dict[str, str | None] | None = None) -> subprocess.CompletedProcess:
    env = {**os.environ, "PA_HOME": str(pa_home), "PA_NOTIFY_DISABLED": "1"}
    for key, value in (extra_env or {}).items():
        if value is None:
            env.pop(key, None)
        else:
            env[key] = value
    return subprocess.run(
        [sys.executable, str(SCRIPTS / name), *argv],
        capture_output=True, encoding="utf-8", errors="replace", env=env, timeout=60,
    )


CLEAR_TENANT_ENV = {"PA_VOICE_INBOX_TENANT": None, "PA_OPERATOR_USER_ID": None}


def run_repair(pa_home: Path, *argv: str) -> subprocess.CompletedProcess:
    return run_script("task_complete.py", "--repair-title", *argv,
                      pa_home=pa_home, extra_env=dict(CLEAR_TENANT_ENV))


def out_json(proc: subprocess.CompletedProcess) -> dict:
    lines = [line for line in proc.stdout.strip().splitlines() if line.strip()]
    assert lines, f"no stdout: rc={proc.returncode} stderr={proc.stderr}"
    return json.loads(lines[-1])


def make_case(tmp_path: Path, monkeypatch) -> Path:
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_tenant(db_path)
    return db_path


def seed_conversation_task(db_path: Path, conversation_id: str = CONVERSATION_ID,
                           title: str | None = None) -> None:
    """Seed one done task whose conversation root is `conversation_id`, plus an
    optional stored conversation_meta title (with title_updated_at = now — the
    watchdog write shape the repair must be able to replace)."""
    ts = iso_now()
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text,"
            " state, routed_to, result_summary, skill, created_at, updated_at, conversation_id)"
            " VALUES (?, ?, 'skill', NULL, 'watchdog request', 'done', NULL,"
            " 'awaiting the answer', 'watchdog-skill', ?, ?, ?)",
            (conversation_id, TENANT_ID, ts, ts, conversation_id))
        if title is not None:
            conn.execute(
                "INSERT INTO conversation_meta (conversation_id, tenant_id, title,"
                " title_updated_at, updated_at) VALUES (?, ?, ?, ?, ?)",
                (conversation_id, TENANT_ID, title, ts, ts))
    conn.close()


def fetch_one(db_path: Path, sql: str, params: tuple = ()) -> dict:
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        row = conn.execute(sql, params).fetchone()
        return dict(row) if row is not None else {}
    finally:
        conn.close()


WATCHDOG_TITLE = f"Voice-inbox request waiting: {CONVERSATION_ID}"
REPAIR_TITLE = "Architect question about the corridor plan"


# ---------------------------------------------------------------------------
# R1 — the repair replaces a title written SECONDS ago: proof the force=True
# path bypasses the 6 h churn gate (the work side cannot do this itself).
# ---------------------------------------------------------------------------


def test_repair_replaces_fresh_watchdog_title(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch)
    seed_conversation_task(db_path, title=WATCHDOG_TITLE)

    proc = run_repair(tmp_path, "--conversation-id", CONVERSATION_ID,
                      "--title", REPAIR_TITLE)
    assert proc.returncode == 0, f"rc={proc.returncode} stderr={proc.stderr} stdout={proc.stdout}"
    payload = out_json(proc)
    assert payload["ok"] is True
    assert payload["conversation_id"] == CONVERSATION_ID
    assert payload["ref_id"].startswith("s-")
    assert len(payload["ref_id"]) == 14  # s-<12 hex>

    meta = fetch_one(db_path, "SELECT title, title_updated_at FROM conversation_meta"
                     " WHERE conversation_id = ?", (CONVERSATION_ID,))
    assert meta["title"] == REPAIR_TITLE  # replaced, not churn-gate suppressed
    # one stderr line carrying the ref id
    assert payload["ref_id"] in proc.stderr


# ---------------------------------------------------------------------------
# R2 — repair on an UNTITLED conversation writes the title.
# ---------------------------------------------------------------------------


def test_repair_writes_on_untitled_conversation(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch)
    seed_conversation_task(db_path, title=None)

    proc = run_repair(tmp_path, "--conversation-id", CONVERSATION_ID,
                      "--title", REPAIR_TITLE)
    assert proc.returncode == 0, proc.stderr
    meta = fetch_one(db_path, "SELECT title FROM conversation_meta"
                     " WHERE conversation_id = ?", (CONVERSATION_ID,))
    assert meta["title"] == REPAIR_TITLE


# ---------------------------------------------------------------------------
# R3 — unknown conversation refused nonzero, nothing written.
# ---------------------------------------------------------------------------


def test_repair_unknown_conversation_refused(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch)
    proc = run_repair(tmp_path, "--conversation-id", "vi-0000000000ff",
                      "--title", REPAIR_TITLE)
    assert proc.returncode != 0, proc.stdout
    payload = out_json(proc)
    assert payload.get("ok") is False
    assert "unknown conversation" in str(payload.get("error"))
    assert fetch_one(db_path, "SELECT title FROM conversation_meta"
                     " WHERE conversation_id = ?", ("vi-0000000000ff",)).get("title") is None


# ---------------------------------------------------------------------------
# R4/R5 — combo refusals (parser errors, exit 2).
# ---------------------------------------------------------------------------


def test_repair_with_task_is_a_parser_error(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch)
    proc = run_repair(tmp_path, "--conversation-id", CONVERSATION_ID,
                      "--title", REPAIR_TITLE, "--task", CONVERSATION_ID)
    assert proc.returncode == 2, proc.stderr
    assert "--task" in proc.stderr


def test_repair_with_create_is_a_parser_error(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch)
    proc = run_repair(tmp_path, "--conversation-id", CONVERSATION_ID,
                      "--title", REPAIR_TITLE, "--create")
    assert proc.returncode == 2, proc.stderr
    assert "--create" in proc.stderr


def test_repair_without_title_is_a_parser_error(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch)
    proc = run_repair(tmp_path, "--conversation-id", CONVERSATION_ID)
    assert proc.returncode == 2, proc.stderr
    assert "--title" in proc.stderr


def test_repair_without_conversation_id_is_a_parser_error(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch)
    proc = run_repair(tmp_path, "--title", REPAIR_TITLE)
    assert proc.returncode == 2, proc.stderr
    assert "--conversation-id" in proc.stderr


def test_repair_malformed_conversation_id_is_a_parser_error(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch)
    proc = run_repair(tmp_path, "--conversation-id", "not-a-conversation",
                      "--title", REPAIR_TITLE)
    assert proc.returncode == 2, proc.stderr
    assert "vi-<12 hex>" in proc.stderr


def test_repair_with_create_only_flag_is_a_parser_error(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch)
    proc = run_repair(tmp_path, "--conversation-id", CONVERSATION_ID,
                      "--title", REPAIR_TITLE, "--failed")
    assert proc.returncode == 2, proc.stderr
    assert "--failed" in proc.stderr


# ---------------------------------------------------------------------------
# R6 — a >TITLE_MAX title clamps to the script's own TITLE_MAX.
# ---------------------------------------------------------------------------


def test_repair_clamps_overlong_title(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch)
    seed_conversation_task(db_path, title=None)
    title_max = script_title_max()

    long_title = REPAIR_TITLE + " " + "x" * (title_max + 40)
    proc = run_repair(tmp_path, "--conversation-id", CONVERSATION_ID,
                      "--title", long_title)
    assert proc.returncode == 0, proc.stderr
    meta = fetch_one(db_path, "SELECT title FROM conversation_meta"
                     " WHERE conversation_id = ?", (CONVERSATION_ID,))
    assert len(meta["title"]) == title_max


# ---------------------------------------------------------------------------
# R7 — the repair stamps title_updated_at (the audit).
# ---------------------------------------------------------------------------


def test_repair_stamps_title_updated_at(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch)
    seed_conversation_task(db_path, title=None)

    proc = run_repair(tmp_path, "--conversation-id", CONVERSATION_ID,
                      "--title", REPAIR_TITLE)
    assert proc.returncode == 0, proc.stderr
    meta = fetch_one(db_path, "SELECT title_updated_at FROM conversation_meta"
                     " WHERE conversation_id = ?", (CONVERSATION_ID,))
    assert meta["title_updated_at"], "repair did not stamp title_updated_at"
