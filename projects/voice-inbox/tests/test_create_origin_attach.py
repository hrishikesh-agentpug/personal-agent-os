#!/usr/bin/env python3
"""`task_complete.py --create --origin-task` suite (WP-0A, unified-routing-brain
phase 0). An origin-attached delivery joins its `--origin-task`'s conversation
instead of self-rooting: `conversation_id`/`routed_to` come from the origin
row, the origin's title is NEVER written by a guest delivery (D3
2026-11-16: a guest card does not name the house — no title write at all,
not even title_if_absent), and no fold ships
(operator decision 2026-09-28, D2) — a same-skill+title row with a DIFFERENT
body is always a second row, attached or not.

Harness copied from `test_task_complete_create.py` (self-contained per the
wave spec's "copied, NOT imported across files" convention).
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
ORIGIN_TASK_ID = "vi-0000000000aa"
ORIGIN_TOPIC_KEY = "-1001234567890_1040"


# ---------------------------------------------------------------------------
# Harness (copied from tests/test_worker_scripts.py / test_task_complete_create.py)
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


def out_json(proc: subprocess.CompletedProcess) -> dict:
    lines = [line for line in proc.stdout.strip().splitlines() if line.strip()]
    assert lines, f"no stdout: rc={proc.returncode} stderr={proc.stderr}"
    return json.loads(lines[-1])


def expect_fail(proc: subprocess.CompletedProcess, fragment: str) -> dict:
    assert proc.returncode == 1, \
        f"expected exit 1, got {proc.returncode}: stdout={proc.stdout!r} stderr={proc.stderr!r}"
    payload = out_json(proc)
    assert payload.get("ok") is False
    assert fragment in str(payload.get("error")), payload
    return payload


def fetch_one(db_path: Path, sql: str, params: tuple = ()) -> dict:
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        row = conn.execute(sql, params).fetchone()
        return dict(row) if row is not None else {}
    finally:
        conn.close()


def fetch_all(db_path: Path, sql: str, params: tuple = ()) -> list[dict]:
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        return [dict(row) for row in conn.execute(sql, params).fetchall()]
    finally:
        conn.close()


CLEAR_TENANT_ENV = {"PA_VOICE_INBOX_TENANT": None, "PA_OPERATOR_USER_ID": None}


def make_create_case(tmp_path: Path, monkeypatch, tenant: str | None = TENANT_ID) -> Path:
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    if tenant is not None:
        seed_tenant(db_path, tenant)
    return db_path


def run_create(pa_home: Path, *argv: str,
               extra_env: dict[str, str | None] | None = None) -> subprocess.CompletedProcess:
    env = dict(CLEAR_TENANT_ENV)
    env.update(extra_env or {})
    return run_script("task_complete.py", "--create", *argv, pa_home=pa_home, extra_env=env)


def create_ok(pa_home: Path, *argv: str,
              extra_env: dict[str, str | None] | None = None) -> dict:
    proc = run_create(pa_home, *argv, "--quiet", extra_env=extra_env)
    assert proc.returncode == 0, f"rc={proc.returncode} stderr={proc.stderr} stdout={proc.stdout}"
    return out_json(proc)


def seed_origin_task(db_path: Path, task_id: str = ORIGIN_TASK_ID,
                     routed_to: str | None = ORIGIN_TOPIC_KEY,
                     title: str | None = "Resume choice") -> None:
    """Seed a root task `done` in its own conversation, with a conversation_meta
    title — the vi-A fixture O1/O2/O4 attach onto."""
    ts = iso_now()
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text,"
            " state, routed_to, result_summary, skill, created_at, updated_at, conversation_id)"
            " VALUES (?, ?, 'skill', NULL, 'origin request', 'done', ?, 'origin answer',"
            " 'origin-skill', ?, ?, ?)",
            (task_id, TENANT_ID, routed_to, ts, ts, task_id))
        if title is not None:
            conn.execute(
                "INSERT INTO conversation_meta (conversation_id, tenant_id, title, updated_at)"
                " VALUES (?, ?, ?, ?)",
                (task_id, TENANT_ID, title, ts))
    conn.close()


# ---------------------------------------------------------------------------
# O1 — explicit --origin-task attaches to an existing conversation
# ---------------------------------------------------------------------------


def test_origin_task_flag_attaches_to_existing_conversation(tmp_path, monkeypatch):
    db_path = make_create_case(tmp_path, monkeypatch)
    seed_origin_task(db_path)

    payload = create_ok(
        tmp_path, "--skill", "digest", "--title", "Digest",
        "--short", "s", "--long", "l", "--origin-task", ORIGIN_TASK_ID)

    task = fetch_one(db_path, "SELECT conversation_id, routed_to FROM tasks WHERE task_id = ?",
                     (payload["task_id"],))
    assert task["conversation_id"] == ORIGIN_TASK_ID
    assert task["routed_to"] == ORIGIN_TOPIC_KEY

    meta = fetch_one(db_path, "SELECT title FROM conversation_meta WHERE conversation_id = ?",
                     (ORIGIN_TASK_ID,))
    assert meta["title"] == "Resume choice"  # a guest card never names the house (D3 2026-11-16)

    assert payload["origin"] == "attached"
    assert payload["conversation_id"] == ORIGIN_TASK_ID


# ---------------------------------------------------------------------------
# O2 — a title-embedded vi-id attaches without the explicit flag
# ---------------------------------------------------------------------------


def test_title_embedded_origin_attaches(tmp_path, monkeypatch):
    db_path = make_create_case(tmp_path, monkeypatch)
    seed_origin_task(db_path)

    payload = create_ok(
        tmp_path, "--skill", "digest",
        "--title", f"Report for {ORIGIN_TASK_ID}",
        "--short", "s", "--long", "l")

    task = fetch_one(db_path, "SELECT conversation_id FROM tasks WHERE task_id = ?",
                     (payload["task_id"],))
    assert task["conversation_id"] == ORIGIN_TASK_ID
    assert payload["origin"] == "attached"


# ---------------------------------------------------------------------------
# O3 — unknown origin task id self-roots with the S4 warning
# ---------------------------------------------------------------------------


def test_unknown_origin_task_self_roots_with_warning(tmp_path, monkeypatch):
    db_path = make_create_case(tmp_path, monkeypatch)
    unknown_id = "vi-0123456789ab"

    proc = run_create(
        tmp_path, "--skill", "digest", "--title", "Digest",
        "--short", "s", "--long", "l", "--origin-task", unknown_id, "--quiet")
    assert proc.returncode == 0, proc.stderr
    assert f"--create: origin task {unknown_id} not found; minting a new conversation" \
        in proc.stderr

    payload = out_json(proc)
    task = fetch_one(db_path, "SELECT conversation_id FROM tasks WHERE task_id = ?",
                     (payload["task_id"],))
    assert task["conversation_id"] == payload["task_id"]  # self-rooted
    assert payload["origin"] == "not-found"


# ---------------------------------------------------------------------------
# O4 — no fold: a different-body same-skill+title delivery is a SECOND row,
# attached to the origin conversation same as the first (operator decision
# 2026-09-28, D2 — the 24h dup guard is unaffected and unfolded).
# ---------------------------------------------------------------------------


def test_attached_different_body_is_a_second_row_no_fold(tmp_path, monkeypatch):
    db_path = make_create_case(tmp_path, monkeypatch)
    seed_origin_task(db_path)

    # A same-skill+title 'done' row already exists in a DIFFERENT conversation.
    create_ok(tmp_path, "--skill", "daily-digest", "--title", "Daily digest - 2026-09-21",
              "--short", "All green.", "--long", "Everything ran clean.")

    payload = create_ok(
        tmp_path, "--skill", "daily-digest", "--title", "Daily digest - 2026-09-21",
        "--short", "All green.", "--long", "A different body this time.",
        "--origin-task", ORIGIN_TASK_ID)

    rows = fetch_all(db_path, "SELECT task_id, conversation_id FROM tasks"
                     " WHERE skill = 'daily-digest'")
    assert len(rows) == 2  # no fold — two independent rows
    attached_row = next(r for r in rows if r["task_id"] == payload["task_id"])
    assert attached_row["conversation_id"] == ORIGIN_TASK_ID
    assert payload["origin"] == "attached"


# ---------------------------------------------------------------------------
# O5 — parser errors (S5)
# ---------------------------------------------------------------------------


def test_origin_task_flag_without_create_is_a_parser_error(tmp_path, monkeypatch):
    make_create_case(tmp_path, monkeypatch)
    proc = run_script("task_complete.py", "--task", "vi-abcdefabcdef",
                      "--summary", "done", "--origin-task", ORIGIN_TASK_ID,
                      pa_home=tmp_path)
    assert proc.returncode == 2, proc.stderr
    assert "--origin-task is only valid with --create" in proc.stderr


def test_origin_task_malformed_id_is_a_parser_error(tmp_path, monkeypatch):
    make_create_case(tmp_path, monkeypatch)
    proc = run_create(
        tmp_path, "--skill", "digest", "--title", "Digest",
        "--short", "s", "--long", "l", "--origin-task", "not-a-real-id")
    assert proc.returncode == 2, proc.stderr
    assert "--origin-task must be a vi-<12 hex> task id" in proc.stderr


# ---------------------------------------------------------------------------
# O6 — a guest card never names the house (D3, 2026-11-16, incident
# vi-51d188bc3d73): an ATTACHED delivery writes NOTHING to conversation_meta —
# not even a title_if_absent backfill. The incident's watchdog card
# ("Voice-inbox request waiting: vi-…") seeded the never-dispatched
# conversation's title with machine alert text exactly through that
# backfill; this case can-fails against it.
# ---------------------------------------------------------------------------


def test_attached_watchdog_card_leaves_conversation_title_null(tmp_path, monkeypatch):
    db_path = make_create_case(tmp_path, monkeypatch)
    seed_origin_task(db_path, title=None)

    watchdog_title = f"Voice-inbox request waiting: {ORIGIN_TASK_ID}"
    payload = create_ok(
        tmp_path, "--skill", "watchdog", "--title", watchdog_title,
        "--short", "s", "--long", "l", "--origin-task", ORIGIN_TASK_ID)

    task = fetch_one(db_path, "SELECT conversation_id FROM tasks WHERE task_id = ?",
                     (payload["task_id"],))
    assert task["conversation_id"] == ORIGIN_TASK_ID  # the delivery attached
    assert payload["origin"] == "attached"

    meta = fetch_one(
        db_path, "SELECT title FROM conversation_meta WHERE conversation_id = ?",
        (ORIGIN_TASK_ID,))
    assert not (meta.get("title") or "").strip(), \
        f"guest card wrote a conversation title: {meta.get('title')!r}"
