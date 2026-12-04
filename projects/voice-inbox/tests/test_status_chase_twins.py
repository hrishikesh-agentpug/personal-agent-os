#!/usr/bin/env python3
"""WP-G8 Part B — the python chase twin agrees with the shared fixture, and a
filler-dropped chase ("Where are we on this now?") never supersedes the
conversation's parked question in serial mode.

The module under test is loaded from `GLANCE_G8_ROUTE_TASK` (default: the LIVE
scripts/route_task.py) so the scratch-copy → prove → install discipline can run
the SAME tests against the working copy before anything touches the live file.
The E2E tests (PT3–PT5) drive the REAL task_steer.py from
`GLANCE_G8_SCRIPTS_DIR` (default: the live scripts dir) the way
test_task_steer.py does — isolated PA_HOME, real subprocess, ledger built from
the committed TS schema. No cross-file imports: helpers are self-contained
copies.
"""

from __future__ import annotations

import importlib.util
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
SCRIPTS = PROJECT / "scripts"
LEDGER_TS = PROJECT / "src" / "ledger.ts"
FIXTURE = HERE / "fixtures" / "status-chase-cases.json"

LIVE_ROUTE_TASK = SCRIPTS / "route_task.py"

TENANT_ID = "t-42"
CHAT_ID = -1001234567890

# Synthetic ids only (conversations are roots, follow-ups carry the root's id).
ROOT = "vi-" + "11" * 6
ASKING = "vi-" + "12" * 6
FOLLOW_UP = "vi-" + "13" * 6

CHASE_FILLER_SOURCE = (
    r"\b(?:by the way|right now|now|btw|then|again|currently|please|so|ok|okay|hey|just)\b"
)
CHASE_EXACT_ONLY = ("update", "updates")

SUMMARY_SUPERSEDED = "Superseded by a newer request in this conversation."
SERIAL_CONFIG = "voice_inbox:\n  inbox_topic: 0_0\n"


# ---------------------------------------------------------------------------
# Environment helpers (self-contained copies of test_task_steer.py's)
# ---------------------------------------------------------------------------


def route_task_under_test() -> Path:
    return Path(os.environ.get("GLANCE_G8_ROUTE_TASK", str(LIVE_ROUTE_TASK)))


def load_route_module():
    path = route_task_under_test()
    spec = importlib.util.spec_from_file_location("g8_route_task_under_test", path)
    assert spec is not None and spec.loader is not None, f"cannot load {path}"
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def scripts_dir_under_test() -> Path:
    return Path(os.environ.get("GLANCE_G8_SCRIPTS_DIR", str(SCRIPTS)))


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
              conversation_id: str | None = None,
              request_text: str = "a request in this conversation") -> None:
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
            " state, created_at, updated_at, conversation_id)"
            " VALUES (?, ?, 'text', NULL, ?, ?, ?, ?, ?)",
            (task_id, TENANT_ID, request_text, state, iso_now(), iso_now(),
             conversation_id if conversation_id is not None else task_id),
        )
    conn.close()


def seed_pending_ask(db_path: Path, task_id: str) -> None:
    """A PENDING input_request on `task_id` — the parked question the serial
    supersede would cancel (same INSERT shape as test_task_steer.py)."""
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT INTO input_requests"
            " (request_id, task_id, tenant_id, kind, prompt, params_json, status, created_at)"
            " VALUES (?, ?, ?, 'text', 'Morning or evening flight?', '{}', 'pending', ?)",
            ("ir-" + "cc" * 6, task_id, TENANT_ID, iso_now()),
        )
    conn.close()


def write_config(pa_home: Path, body: str) -> None:
    (pa_home / "config.yaml").write_text(body, encoding="utf-8")


def run_steer(*argv: str, pa_home: Path) -> subprocess.CompletedProcess:
    env = {**os.environ, "PA_HOME": str(pa_home), "PA_NOTIFY_DISABLED": "1"}
    return subprocess.run(
        [sys.executable, str(scripts_dir_under_test() / "task_steer.py"), *argv],
        capture_output=True, encoding="utf-8", errors="replace", env=env, timeout=60,
    )


def out_json(proc: subprocess.CompletedProcess) -> dict:
    lines = [line for line in proc.stdout.strip().splitlines() if line.strip()]
    assert lines, f"no stdout: rc={proc.returncode} stderr={proc.stderr}"
    return json.loads(lines[-1])


def fetch_all(db_path: Path, sql: str, params: tuple = ()) -> list[dict]:
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        return [dict(row) for row in conn.execute(sql, params).fetchall()]
    finally:
        conn.close()


def task_state(db_path: Path, task_id: str) -> str:
    rows = fetch_all(db_path, "SELECT state FROM tasks WHERE task_id = ?", (task_id,))
    assert rows, f"task {task_id} is missing"
    return rows[0]["state"]


def ask_status(db_path: Path, task_id: str) -> str:
    rows = fetch_all(db_path, "SELECT status FROM input_requests WHERE task_id = ?"
                              " ORDER BY created_at DESC", (task_id,))
    assert rows, f"no input_request on {task_id}"
    return rows[0]["status"]


def events_on(db_path: Path, task_id: str) -> list[dict]:
    return fetch_all(db_path, "SELECT kind, summary, payload_json FROM events"
                              " WHERE task_id = ? ORDER BY event_id ASC", (task_id,))


def load_fixture() -> list[dict]:
    rows = json.loads(FIXTURE.read_text(encoding="utf-8"))
    assert isinstance(rows, list) and len(rows) > 0, "fixture must be a non-empty array"
    return rows


def _seed_serial_chase_conversation(db_path: Path, followup_text: str) -> None:
    """Serial-mode conversation: root done, sibling A parked at awaiting_input
    with a PENDING ask, follow-up P routed carrying `followup_text`."""
    seed_task(db_path, ROOT, state="done", request_text="root request")
    seed_task(db_path, ASKING, state="awaiting_input", conversation_id=ROOT,
              request_text="Morning or evening flight?")
    seed_pending_ask(db_path, ASKING)
    seed_task(db_path, FOLLOW_UP, state="routed", conversation_id=ROOT,
              request_text=followup_text)


# ---------------------------------------------------------------------------
# PT1 — the python twin agrees with the shared fixture (every row, no
# hardcoded count)
# ---------------------------------------------------------------------------


def test_PT1_python_twin_matches_every_fixture_row():
    module = load_route_module()
    rows = load_fixture()
    for row in rows:
        got = module.is_status_chase_text(row["text"])
        assert got is row["chase"], (
            f"text={row['text']!r} expected chase={row['chase']} got={got}")


# ---------------------------------------------------------------------------
# PT2 — the filler recogniser constants are pinned
# ---------------------------------------------------------------------------


def test_PT2_filler_constants_are_pinned():
    module = load_route_module()
    assert module.CHASE_FILLER_RE.pattern == CHASE_FILLER_SOURCE, (
        module.CHASE_FILLER_RE.pattern)
    assert tuple(module.CHASE_EXACT_ONLY) == CHASE_EXACT_ONLY, (
        module.CHASE_EXACT_ONLY)


# ---------------------------------------------------------------------------
# PT3 — SERIAL-mode end-to-end, landing: a filler-chase follow-up ("Where are
# we on this now?") that lands must NOT supersede the parked asking sibling.
# Red on the live file: python reads the filler chase as real work and kills A.
# ---------------------------------------------------------------------------


def test_PT3_filler_chase_landing_never_supersedes_the_parked_question(tmp_path):
    db_path = make_ledger(tmp_path)
    _seed_serial_chase_conversation(db_path, "Where are we on this now?")
    write_config(tmp_path, SERIAL_CONFIG)

    proc = run_steer("land", "--task", FOLLOW_UP, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["superseded"] == [], payload

    assert task_state(db_path, ASKING) == "awaiting_input"
    assert ask_status(db_path, ASKING) == "pending"
    cancelled = [e for e in events_on(db_path, ASKING)
                 if e["kind"] == "task.cancelled"]
    assert cancelled == [], cancelled


# ---------------------------------------------------------------------------
# PT4 — SERIAL-mode, started outcome: the same chase skip through cmd_outcome.
# ---------------------------------------------------------------------------


def test_PT4_filler_chase_started_outcome_never_supersedes(tmp_path):
    db_path = make_ledger(tmp_path)
    _seed_serial_chase_conversation(db_path, "Where are we on this now?")
    write_config(tmp_path, SERIAL_CONFIG)

    proc = run_steer("outcome", "--task", FOLLOW_UP, "--outcome", "started",
                     pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["superseded"] == [], payload

    assert task_state(db_path, ASKING) == "awaiting_input"
    assert ask_status(db_path, ASKING) == "pending"


# ---------------------------------------------------------------------------
# PT5 — guard (green before and after): a REAL work follow-up still supersedes
# — the chase skip narrows the supersede, never removes it.
# ---------------------------------------------------------------------------


def test_PT5_real_work_followup_still_supersedes_the_parked_question(tmp_path):
    db_path = make_ledger(tmp_path)
    _seed_serial_chase_conversation(db_path, "now also file the expense report")
    write_config(tmp_path, SERIAL_CONFIG)

    proc = run_steer("land", "--task", FOLLOW_UP, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["superseded"] == [ASKING], payload
    assert task_state(db_path, ASKING) == "cancelled"
    cancel = [e for e in events_on(db_path, ASKING)
              if e["kind"] == "task.cancelled"]
    assert len(cancel) == 1, cancel
    assert json.loads(cancel[0]["payload_json"]) == {"superseded_by": FOLLOW_UP}, cancel
    assert cancel[0]["summary"] == SUMMARY_SUPERSEDED
