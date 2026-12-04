#!/usr/bin/env python3
"""WP-FOLD — `scripts/task_steer.py fold-note` + the fold turn group close.

A pre-start fold is a batch in place: the drain folds a steer into a
not-yet-started sibling and the carrier's ONE worker run answers both. The
producer side is the drain's recordOps (`task_steer.py turn` for the group,
the new `fold-note` for the honest fold line); the consumer side is
UNCHANGED `task_complete.py` — completing the carrier must close the folded
member with the carrier's answer, exactly like a worker-created batch.

This suite drives the REAL scripts as subprocesses against an isolated
PA_HOME whose ledger is built from the committed TS schema (same pattern as
tests/test_task_steer.py — self-contained helpers, no cross-file imports).
"""

from __future__ import annotations

import json
import os
import re
import sqlite3
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parent
SCRIPTS = PROJECT / "scripts"
LEDGER_TS = PROJECT / "src" / "ledger.ts"

TENANT_ID = "t-42"
CHAT_ID = -1001234567890

# Synthetic ids only. The carrier is created BEFORE the folded steer, so the
# turn group's turn_tasks order (created_at, task_id) names the carrier first.
CONV = "vi-" + "c0" * 6
CARRIER = "vi-" + "aa" * 6
FOLDED = "vi-" + "bb" * 6

FOLD_LINE = ("Folded into the running work on this thread — "
             "its answer arrives with that turn.")
FOLD_OUTCOME_WORD = "folded-before-start"

FOLD_NOTE_MAX = 300


def iso_at(offset_seconds: float) -> str:
    dt = datetime.now(timezone.utc) + timedelta(seconds=offset_seconds)
    return dt.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def iso_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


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
            " VALUES (?, 42, ?, 'Operator', ?)",
            (TENANT_ID, CHAT_ID, iso_now()),
        )
        conn.execute(
            "INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text,"
            " state, result_summary, created_at, updated_at, conversation_id)"
            " VALUES (?, ?, 'text', NULL, ?, ?, NULL, ?, ?, ?)",
            (task_id, TENANT_ID, request_text, state, created_at, created_at,
             conversation_id),
        )
    conn.close()


def write_config(pa_home: Path, body: str) -> None:
    (pa_home / "config.yaml").write_text(body, encoding="utf-8")


SERIAL_CONFIG = "voice_inbox:\n  inbox_topic: 0_0\n"


def run_script(tmp_path: Path, script: str, *argv: str) -> subprocess.CompletedProcess:
    env = {k: v for k, v in os.environ.items()
           if not (k.startswith("PA_WORKER_") or k.startswith("PA_ROUTING_"))}
    env.update({"PA_HOME": str(tmp_path), "PA_NOTIFY_DISABLED": "1",
                "PYTHONIOENCODING": "utf-8"})
    return subprocess.run([sys.executable, str(SCRIPTS / script), *argv], env=env,
                          capture_output=True, text=True, timeout=60)


def run_steer(tmp_path: Path, *argv: str) -> subprocess.CompletedProcess:
    return run_script(tmp_path, "task_steer.py", *argv)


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


def events(db_path: Path, task_id: str) -> list[dict]:
    return fetch_all(db_path, "SELECT kind, summary, payload_json, ts FROM events"
                               " WHERE task_id = ? ORDER BY event_id ASC", (task_id,))


def task_row(db_path: Path, task_id: str) -> dict:
    rows = fetch_all(db_path, "SELECT state, result_summary FROM tasks WHERE task_id = ?",
                     (task_id,))
    assert rows, f"task {task_id} is missing"
    return rows[0]


def seed_fold(tmp_path: Path, db_path: Path) -> None:
    write_config(tmp_path, SERIAL_CONFIG)
    seed_task(db_path, CONV, "done", "the conversation root", iso_at(0), CONV)
    seed_task(db_path, CARRIER, "routed", "the follow-up that starts", iso_at(10), CONV)
    seed_task(db_path, FOLDED, "routed", "the re-sent steer", iso_at(20), CONV)


# ---------------------------------------------------------------------------
# FN1 — fold-note writes the honest fold line (red before the subcommand)
# ---------------------------------------------------------------------------


def test_FN1_fold_note_writes_the_honest_fold_line(tmp_path):
    db_path = make_ledger(tmp_path)
    seed_fold(tmp_path, db_path)

    proc = run_steer(tmp_path, "fold-note", "--task", FOLDED, "--summary", FOLD_LINE)
    assert proc.returncode == 0, proc.stderr + proc.stdout
    payload = out_json(proc)
    assert payload["ok"] is True
    assert payload["written"] is True

    rows = events(db_path, FOLDED)
    assert len(rows) == 1, rows
    assert rows[0]["kind"] == "task.progress"
    assert rows[0]["summary"] == FOLD_LINE
    body = json.loads(rows[0]["payload_json"])
    # `step` renders the line in the work log; the steer_outcome key keeps it
    # a system marker (never worker coverage) without joining the waiting set.
    assert body == {"step": FOLD_LINE, "steer_outcome": FOLD_OUTCOME_WORD}


def test_FN2_fold_note_is_idempotent(tmp_path):
    db_path = make_ledger(tmp_path)
    seed_fold(tmp_path, db_path)

    first = run_steer(tmp_path, "fold-note", "--task", FOLDED, "--summary", FOLD_LINE)
    assert first.returncode == 0, first.stderr
    second = run_steer(tmp_path, "fold-note", "--task", FOLDED, "--summary", FOLD_LINE)
    assert second.returncode == 0, second.stderr
    assert out_json(second)["reason"] == "duplicate"
    assert len(events(db_path, FOLDED)) == 1


def test_FN3_fold_note_validates_input(tmp_path):
    db_path = make_ledger(tmp_path)
    seed_fold(tmp_path, db_path)

    bad_id = run_steer(tmp_path, "fold-note", "--task", "bad", "--summary", FOLD_LINE)
    assert bad_id.returncode != 0, "a non vi- id must be refused"
    empty = run_steer(tmp_path, "fold-note", "--task", FOLDED, "--summary", "   ")
    assert empty.returncode != 0, "a blank summary must be refused"
    oversize = run_steer(tmp_path, "fold-note", "--task", FOLDED,
                         "--summary", "x" * (FOLD_NOTE_MAX + 1))
    assert oversize.returncode != 0, "an over-cap summary must be refused"
    assert len(events(db_path, FOLDED)) == 0


# ---------------------------------------------------------------------------
# FN4 — the REAL consumer closes the folded member (task_complete unchanged):
# fold turn group + worker step on the folded member, carrier completes, the
# folded member closes done with the carrier's answer.
# ---------------------------------------------------------------------------


def test_FN4_completing_the_carrier_closes_the_folded_member(tmp_path):
    db_path = make_ledger(tmp_path)
    seed_fold(tmp_path, db_path)

    turn = run_steer(tmp_path, "turn", "--task", CARRIER, "--task", FOLDED,
                     "--turn-id", "rq:q-sib")
    assert turn.returncode == 0, turn.stderr
    assert out_json(turn)["turn"] is True
    for tid in (CARRIER, FOLDED):
        payloads = [json.loads(r["payload_json"]) for r in events(db_path, tid)
                    if r["kind"] == "task.progress"]
        assert {"turn_group": "rq:q-sib", "turn_tasks": [CARRIER, FOLDED]} in payloads, \
            f"{tid} carries the fold turn group: {payloads}"

    note = run_steer(tmp_path, "fold-note", "--task", FOLDED, "--summary", FOLD_LINE)
    assert note.returncode == 0, note.stderr

    # The worker (serving the carrier) posts real progress on the folded
    # member AFTER the fold markers — the coverage proof.
    step = run_script(tmp_path, "task_telemetry.py", "progress", "--task", FOLDED,
                      "--step", "Working on this now.")
    assert step.returncode == 0, step.stderr + step.stdout

    done = run_script(tmp_path, "task_complete.py", "--task", CARRIER,
                      "--summary", "Here is the answer to both messages.",
                      "--short", "Answered.")
    assert done.returncode == 0, done.stderr + done.stdout

    carrier = task_row(db_path, CARRIER)
    assert carrier["state"] == "done"
    assert carrier["result_summary"] == "Here is the answer to both messages."
    folded = task_row(db_path, FOLDED)
    assert folded["state"] == "done", \
        "completing the carrier must close the folded turn member"
    assert folded["result_summary"] == "Here is the answer to both messages.", \
        "the folded member inherits the carrier's answer"
