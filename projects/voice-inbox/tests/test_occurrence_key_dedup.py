#!/usr/bin/env python3
"""`task_complete.py --create --occurrence-key` suite (WP-0G, unified-routing-brain
phase 0, G1/G2 orchestrator amendment 2026-09-28).

The amendment supersedes the original ledger-column design: `occurrence_key` is
NOT a ledger column (the live tree carries another wave's uncommitted schema v18
for `attachment_download_tokens`) — it lives in the `task.received` event's
`payload_json`, and the dedup query JOINs that event instead of reading a
column. No schema bump; `CREATE_SCHEMA_MIN` stays 17; test K5 (old-schema probe)
is VOID per the amendment.

Harness copied from `test_create_origin_attach.py`/`test_task_complete_create.py`
(self-contained per the wave spec's "copied, NOT imported across files"
convention).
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


# ---------------------------------------------------------------------------
# Harness (copied from tests/test_worker_scripts.py / test_create_origin_attach.py)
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


def make_ledger(tmp_path: Path, user_version: int | None = None) -> Path:
    vi_dir = tmp_path / "voice-inbox"
    vi_dir.mkdir(parents=True)
    db_path = vi_dir / "ledger.sqlite"
    conn = sqlite3.connect(db_path)
    conn.execute("PRAGMA journal_mode = WAL")
    conn.executescript(extract_schema_sql())
    version = user_version if user_version is not None else extract_ledger_schema_version()
    conn.execute(f"PRAGMA user_version = {version}")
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


def fetch_all(db_path: Path, sql: str, params: tuple = ()) -> list[dict]:
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        return [dict(row) for row in conn.execute(sql, params).fetchall()]
    finally:
        conn.close()


CLEAR_TENANT_ENV = {"PA_VOICE_INBOX_TENANT": None, "PA_OPERATOR_USER_ID": None}


def make_create_case(tmp_path: Path, monkeypatch, tenant: str | None = TENANT_ID,
                      user_version: int | None = None) -> Path:
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path, user_version=user_version)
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


def occurrence_key_of(db_path: Path, task_id: str) -> str | None:
    rows = fetch_all(
        db_path,
        "SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.received'",
        (task_id,))
    assert rows, f"no task.received event for {task_id}"
    payload = json.loads(rows[0]["payload_json"])
    return payload.get("occurrence_key")


# ---------------------------------------------------------------------------
# K1 — same occurrence-key, different title AND body -> refused
# ---------------------------------------------------------------------------


def test_same_occurrence_key_different_content_refused(tmp_path, monkeypatch):
    db_path = make_create_case(tmp_path, monkeypatch)

    first = create_ok(
        tmp_path, "--skill", "daily-digest", "--title", "Daily brief · 2026-09-28",
        "--short", "a", "--long", "a", "--occurrence-key", "daily-digest:2026-09-28")

    proc = run_create(
        tmp_path, "--skill", "daily-digest", "--title", "Something totally different",
        "--short", "b", "--long", "b", "--occurrence-key", "daily-digest:2026-09-28",
        "--quiet")
    expect_fail(proc, f"duplicate skill deliverable for occurrence "
                       f"daily-digest:2026-09-28: {first['task_id']}")

    rows = fetch_all(db_path, "SELECT task_id FROM tasks WHERE skill = 'daily-digest'")
    assert len(rows) == 1


# ---------------------------------------------------------------------------
# K2 — --force bypasses the occurrence-key guard
# ---------------------------------------------------------------------------


def test_force_bypasses_occurrence_key_guard(tmp_path, monkeypatch):
    db_path = make_create_case(tmp_path, monkeypatch)

    first = create_ok(
        tmp_path, "--skill", "daily-digest", "--title", "Daily brief · 2026-09-28",
        "--short", "a", "--long", "a", "--occurrence-key", "daily-digest:2026-09-28")
    second = create_ok(
        tmp_path, "--skill", "daily-digest", "--title", "Daily brief · 2026-09-28 (retry)",
        "--short", "a2", "--long", "a2", "--occurrence-key", "daily-digest:2026-09-28",
        "--force")

    assert first["task_id"] != second["task_id"]
    rows = fetch_all(db_path, "SELECT task_id FROM tasks WHERE skill = 'daily-digest'")
    assert len(rows) == 2
    assert occurrence_key_of(db_path, first["task_id"]) == "daily-digest:2026-09-28"
    assert occurrence_key_of(db_path, second["task_id"]) == "daily-digest:2026-09-28"


# ---------------------------------------------------------------------------
# K3 — different occurrence-key never dedups, even with identical content
# ---------------------------------------------------------------------------


def test_different_occurrence_key_never_dedups(tmp_path, monkeypatch):
    db_path = make_create_case(tmp_path, monkeypatch)

    create_ok(
        tmp_path, "--skill", "daily-digest", "--title", "Same title",
        "--short", "s", "--long", "l", "--occurrence-key", "daily-digest:2026-09-28")
    create_ok(
        tmp_path, "--skill", "daily-digest", "--title", "Same title",
        "--short", "s", "--long", "l", "--occurrence-key", "daily-digest:2026-09-29")

    rows = fetch_all(db_path, "SELECT task_id FROM tasks WHERE skill = 'daily-digest'")
    assert len(rows) == 2


# ---------------------------------------------------------------------------
# K4 — no --occurrence-key: the unchanged title/body 24h guard still fires
# ---------------------------------------------------------------------------


def test_no_occurrence_key_regression_guard_unchanged(tmp_path, monkeypatch):
    db_path = make_create_case(tmp_path, monkeypatch)

    first = create_ok(
        tmp_path, "--skill", "daily-digest", "--title", "Daily brief · 2026-09-28",
        "--short", "a", "--long", "same body")

    proc = run_create(
        tmp_path, "--skill", "daily-digest", "--title", "Daily brief · 2026-09-28",
        "--short", "a", "--long", "same body", "--quiet")
    expect_fail(proc, f"duplicate skill deliverable within 24h: {first['task_id']}")

    rows = fetch_all(db_path, "SELECT task_id FROM tasks WHERE skill = 'daily-digest'")
    assert len(rows) == 1


# ---------------------------------------------------------------------------
# K6 — a failed occurrence never blocks its own later success
# ---------------------------------------------------------------------------


def test_failed_occurrence_does_not_block_later_success(tmp_path, monkeypatch):
    db_path = make_create_case(tmp_path, monkeypatch)

    fail_proc = run_create(
        tmp_path, "--skill", "daily-digest", "--title", "Daily brief · 2026-09-28",
        "--failed", "--reason", "upstream timeout",
        "--occurrence-key", "daily-digest:2026-09-28")
    assert fail_proc.returncode == 0, \
        f"rc={fail_proc.returncode} stderr={fail_proc.stderr} stdout={fail_proc.stdout}"
    failed_payload = out_json(fail_proc)

    success_payload = create_ok(
        tmp_path, "--skill", "daily-digest", "--title", "Daily brief · 2026-09-28",
        "--short", "a", "--long", "a", "--occurrence-key", "daily-digest:2026-09-28")

    assert failed_payload["task_id"] != success_payload["task_id"]
    failed_row = fetch_all(
        db_path, "SELECT state FROM tasks WHERE task_id = ?", (failed_payload["task_id"],))
    done_row = fetch_all(
        db_path, "SELECT state FROM tasks WHERE task_id = ?", (success_payload["task_id"],))
    assert failed_row[0]["state"] == "failed"
    assert done_row[0]["state"] == "done"


# ---------------------------------------------------------------------------
# --occurrence-key parser legality (only valid with --create)
# ---------------------------------------------------------------------------


def test_occurrence_key_only_valid_with_create(tmp_path, monkeypatch):
    db_path = make_create_case(tmp_path, monkeypatch)
    task_id = "vi-" + "cd" * 6
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text,"
            " state, routed_to, created_at, updated_at, conversation_id)"
            " VALUES (?, ?, 'voice', 't', 'r', 'received', NULL, ?, ?, ?)",
            (task_id, TENANT_ID, iso_now(), iso_now(), task_id))
    conn.close()

    proc = run_script(
        "task_complete.py", "--task", task_id, "--summary", "done",
        "--occurrence-key", "x:1", pa_home=tmp_path, extra_env=CLEAR_TENANT_ENV)
    assert proc.returncode == 2, f"expected argparse exit 2, got {proc.returncode}: {proc.stderr}"
    assert "--occurrence-key is only valid with --create" in proc.stderr
