#!/usr/bin/env python3
"""Home-lane refusal (skill deliverables, 2026-09-21 — spec WP-A3).

A skill conversation is HOMED to one topic: the create-mode INSERT writes the
deliverable's `routed_to` (its home lane). A reply into that conversation takes
the normal `--continues` create path, and the routing worker supplies `--topic`
as always. The deterministic rule this file pins (amendment A-D5 — scoped to
skill-rooted conversations only):

  when `--continues` names a conversation whose ROOT task is `source='skill'`
  with a non-empty `routed_to`, and the supplied `--topic` differs, route_task.py
  REFUSES — unless the caller passed the explicit `--reroute` opt-out.

Ordinary (non-skill) conversations keep the old behaviour: a re-placement into
a routed conversation is the router's everyday re-topicing and must NOT be
refused by this rule. The check runs BEFORE any topic formation: a refusal can
never orphan a minted topic.

Helpers are self-contained copies of test_worker_scripts.py's (same isolated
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
SCRIPTS = PROJECT / "scripts"
LEDGER_TS = PROJECT / "src" / "ledger.ts"

TENANT_ID = "t-42"
CHAT_ID = -1001234567890
THREAD_ID = 1040
TOPIC_KEY = f"{CHAT_ID}_{THREAD_ID}"
HOME_THREAD_ID = 2077
HOME_TOPIC_KEY = f"{CHAT_ID}_{HOME_THREAD_ID}"
TASK_ID = "vi-" + "ab" * 6
HOME_ROOT_ID = "vi-" + "cd" * 6
SKILL_NAME = "daily-mail-brief"
REQUEST_TEXT = "A follow-up about the mail brief"


# ---------------------------------------------------------------------------
# Extraction + environment helpers (verbatim copies from test_worker_scripts.py)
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


def seed_task(db_path: Path, task_id: str = TASK_ID, state: str = "received",
              request_text: str = REQUEST_TEXT, source: str = "text",
              conversation_id: str | None = None,
              steer_mode: str | None = None,
              worker_dispatch_id: str | None = None,
              created_at: str | None = None,
              result_summary: str | None = None,
              feedback_about: str | None = None,
              routed_to: str | None = None,
              skill: str | None = None) -> None:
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
            " VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (task_id, TENANT_ID, source, request_text, state, result_summary,
             created_at if created_at is not None else iso_now(), iso_now(),
             conversation_id if conversation_id is not None else task_id,
             steer_mode, worker_dispatch_id, feedback_about, routed_to, skill),
        )
    conn.close()


def seed_topics(pa_home: Path) -> None:
    (pa_home / "telegram-topic-names.json").write_text(json.dumps({
        str(CHAT_ID): {str(THREAD_ID): {"name": "Reports", "description": "report tasks"}},
    }), encoding="utf-8")


def seed_home_topic(pa_home: Path) -> None:
    """Register the skill's home topic alongside the default bucket — the
    registry must name whatever `--topic` resolve_topic will be asked about."""
    path = pa_home / "telegram-topic-names.json"
    topics = json.loads(path.read_text(encoding="utf-8"))
    topics[str(CHAT_ID)][str(HOME_THREAD_ID)] = {
        "name": "Mail briefs", "description": "the daily mail brief home lane"}
    path.write_text(json.dumps(topics), encoding="utf-8")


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


def read_queue(pa_home: Path) -> list[dict]:
    queue = pa_home / "voice-inbox" / "route-queue.jsonl"
    assert queue.exists(), "route-queue.jsonl was not written"
    lines = [line for line in queue.read_text(encoding="utf-8").splitlines() if line.strip()]
    return [json.loads(line) for line in lines]


# ---------------------------------------------------------------------------
# Fixture builders
# ---------------------------------------------------------------------------


def make_skill_home_case(tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
                        root_source: str = "skill") -> Path:
    """A skill-homed conversation (HOME_ROOT_ID, self-rooted, routed_to the
    home lane) plus a fresh received reply task (TASK_ID) to route into it."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_task(db_path, task_id=HOME_ROOT_ID, state="done", source=root_source,
              request_text="Mail brief · morning 2026-09-22",
              routed_to=HOME_TOPIC_KEY, skill=SKILL_NAME if root_source == "skill" else None)
    seed_task(db_path)  # TASK_ID, received, self-rooted
    seed_topics(tmp_path)
    seed_home_topic(tmp_path)
    return db_path


# ---------------------------------------------------------------------------
# The home-lane rule
# ---------------------------------------------------------------------------


def test_same_topic_passes(tmp_path, monkeypatch):
    """A continuation routed to the conversation's own home lane is the
    no-op passthrough — routing proceeds exactly as for any merge."""
    db_path = make_skill_home_case(tmp_path, monkeypatch)
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", HOME_TOPIC_KEY,
                      "--reason", "reply belongs with the brief",
                      "--continues", HOME_ROOT_ID, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["state"] == "routed"
    assert payload["routed_to"] == HOME_TOPIC_KEY
    assert payload["conversation_id"] == HOME_ROOT_ID

    task = fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["state"] == "routed"
    assert task["routed_to"] == HOME_TOPIC_KEY
    assert task["conversation_id"] == HOME_ROOT_ID
    assert len(read_queue(tmp_path)) == 1


def test_different_topic_refuses(tmp_path, monkeypatch):
    """The pinned refusal: --continues into a skill-homed conversation with a
    DIFFERENT --topic exits 1 naming the home lane and the --reroute opt-out —
    and writes nothing (task stays received, no event, no queue entry)."""
    db_path = make_skill_home_case(tmp_path, monkeypatch)
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "reports fit here",
                      "--continues", HOME_ROOT_ID, pa_home=tmp_path)
    payload = expect_fail(proc, "skill deliverable homed to")
    error = str(payload["error"])
    assert HOME_TOPIC_KEY in error, error
    assert "--reroute" in error, error
    assert HOME_ROOT_ID in error, error

    task = fetch_one(db_path, "SELECT state, routed_to, conversation_id FROM tasks"
                              " WHERE task_id = ?", (TASK_ID,))
    assert task == {"state": "received", "routed_to": None, "conversation_id": TASK_ID}
    assert fetch_all(db_path, "SELECT * FROM events") == []
    assert not (tmp_path / "voice-inbox" / "route-queue.jsonl").exists()


def test_reroute_overrides(tmp_path, monkeypatch):
    """The explicit opt-out: --reroute lets the same mismatched call route —
    the override is a visible act in the argv, never a silent re-homing."""
    db_path = make_skill_home_case(tmp_path, monkeypatch)
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "deliberately re-homing",
                      "--continues", HOME_ROOT_ID, "--reroute", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["routed_to"] == TOPIC_KEY
    assert payload["conversation_id"] == HOME_ROOT_ID

    task = fetch_one(db_path, "SELECT state, routed_to, conversation_id FROM tasks"
                              " WHERE task_id = ?", (TASK_ID,))
    assert task == {"state": "routed", "routed_to": TOPIC_KEY,
                    "conversation_id": HOME_ROOT_ID}
    assert len(read_queue(tmp_path)) == 1


def test_non_skill_root_unaffected(tmp_path, monkeypatch):
    """A-D5 scoping: a NON-skill conversation whose root carries routed_to keeps
    today's behaviour — re-placement to a different topic proceeds (the router
    legitimately re-topics continuations)."""
    db_path = make_skill_home_case(tmp_path, monkeypatch, root_source="text")
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "ordinary re-placement",
                      "--continues", HOME_ROOT_ID, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["routed_to"] == TOPIC_KEY
    assert payload["conversation_id"] == HOME_ROOT_ID
    task = fetch_one(db_path, "SELECT state, routed_to FROM tasks WHERE task_id = ?",
                     (TASK_ID,))
    assert task == {"state": "routed", "routed_to": TOPIC_KEY}
    assert len(read_queue(tmp_path)) == 1


def test_cross_tenant_anchor_gets_tenant_error_not_home_lane(tmp_path, monkeypatch):
    """Tenant boundary precedes the home lane: --continues naming ANOTHER
    tenant's skill-homed task must fail with the cross-tenant refusal — the
    home-lane check must not fire first (it would leak that tenant's
    routed_to in its message and mask the real error)."""
    db_path = make_skill_home_case(tmp_path, monkeypatch)
    # Re-home the anchor conversation to a SECOND tenant while the routing
    # task stays in TENANT_ID.
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute("INSERT INTO tenants"
                     " (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)"
                     " VALUES ('t-99', 99, ?, 'Other', ?)", (CHAT_ID, iso_now()))
        conn.execute("UPDATE tasks SET tenant_id = 't-99' WHERE task_id = ?",
                     (HOME_ROOT_ID,))
    conn.close()
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "cross-tenant reach",
                      "--continues", HOME_ROOT_ID, pa_home=tmp_path)
    payload = expect_fail(proc, "belongs to another tenant")
    assert "homed to" not in str(payload["error"]), payload
    task = fetch_one(db_path, "SELECT state, routed_to FROM tasks WHERE task_id = ?",
                     (TASK_ID,))
    assert task == {"state": "received", "routed_to": None}


def test_refusal_before_topic_formation(tmp_path, monkeypatch):
    """A refusal can never orphan a minted topic: --create-topic combined with
    --continues + a home-lane mismatch is refused before formation runs — the
    combo is already a parse-time refusal (exit 2, 'cannot be combined'), so
    no createForumTopic attempt, no ledger write and no registry side effect
    can be reached. (TELEGRAM_BOT_TOKEN is absent from this fixture: a slip
    into the formation path would fail differently — this pins the refusal.)"""
    db_path = make_skill_home_case(tmp_path, monkeypatch)
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "r", "--continues", HOME_ROOT_ID,
                      "--create-topic", pa_home=tmp_path,
                      extra_env={"TELEGRAM_BOT_TOKEN": None,
                                 "VOICE_INBOX_TELEGRAM_API_BASE": None})
    assert proc.returncode == 2, proc.stdout + proc.stderr
    assert "cannot be combined" in proc.stderr
    # No side effects of any kind: task untouched, no event, no queue entry,
    # no minted-topic record, registry still exactly the two seeded topics.
    task = fetch_one(db_path, "SELECT state, routed_to FROM tasks WHERE task_id = ?",
                     (TASK_ID,))
    assert task == {"state": "received", "routed_to": None}
    assert fetch_all(db_path, "SELECT * FROM events") == []
    assert not (tmp_path / "voice-inbox" / "route-queue.jsonl").exists()
    assert not (tmp_path / "voice-inbox" / "topics-created.json").exists()
    registry = json.loads((tmp_path / "telegram-topic-names.json").read_text(encoding="utf-8"))
    assert set(registry[str(CHAT_ID)]) == {str(THREAD_ID), str(HOME_THREAD_ID)}
