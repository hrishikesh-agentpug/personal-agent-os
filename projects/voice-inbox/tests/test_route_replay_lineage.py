#!/usr/bin/env python3
"""Stale-replay placement lineage (WP-5, 2026-11-14 incident vi-b54bcd61ec42).

Ground truth (ledger rows, 2026-11-14 00:14-00:39): a conversation's root
was routed to a real topic (Technology & Accounts, ..._20675); a sibling
stranded by the live-CLI outage was stale-replayed onto the GLOBAL default
(..._0), poisoning the conversation's lineage; a later join then took the
poisoned default instead of the root's real topic. The routing brain's own
decisions were correct all day — only this lineage resolution was wrong.

The invariant under test (coordinator amendment, 2026-11-14): a join's
placement follows exactly three levels — (1) the joining task's OWN prior
routed_to, (2) the conversation ROOT task's routed_to (task_id ==
conversation_id), (3) the caller's --topic when it is the configured
global default (the pin-less default stands unchanged; a deliberately
picked --topic is never overridden).

Red-first: cases 1 and 3 reproduce the incident shape on the pre-fix join
(a plain join took the caller's default unconditionally).

Helpers are self-contained copies of test_route_supersede_unify.py's
(same isolated PA_HOME + real extracted TS schema + real subprocess pattern)
— no cross-file imports.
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
# The incident's shapes: a real routed topic, the global default the stale
# replay poisoned the lineage with, and a deliberate third topic.
TOPIC_ROOT = f"{CHAT_ID}_20675"
TOPIC_DEFAULT = f"{CHAT_ID}_0"
TOPIC_OWN = f"{CHAT_ID}_3003"
TOPIC_DELIBERATE = f"{CHAT_ID}_1002"
REASON = "Sent to Technology & Accounts automatically - it continues the conversation it came from."
ROOT_TEXT = "example-work-platform regular login is asking for TOTP, can you set that up"
POISON_TEXT = "stale replay filler turn that belongs to nobody else at all"
ARRIVAL_TEXT = "I meant login through my main gmail email"
OWN_TEXT = "follow-up that already carries its own placement with it"
DELIBERATE_TEXT = "a deliberately steered follow-up for another thread entirely"

ROOT = "vi-" + "5a" * 6
POISON = "vi-" + "5b" * 6
ARRIVAL = "vi-" + "5c" * 6
OWN = "vi-" + "5d" * 6
DELIBERATE = "vi-" + "5e" * 6
BARE_ROOT = "vi-" + "5f" * 6
BARE_ARRIVAL = "vi-" + "60" * 6


# ---------------------------------------------------------------------------
# Extraction + environment helpers (from test_route_supersede_unify.py)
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


def iso_stamp(offset_s: float = 0.0) -> str:
    return (datetime.now(timezone.utc) + timedelta(seconds=offset_s)).isoformat(
        timespec="milliseconds").replace("+00:00", "Z")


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


def seed_task(db_path: Path, task_id: str, request_text: str, state: str = "received",
              conversation_id: str | None = None, created_at: str | None = None,
              routed_to: str | None = None, routing_reason: str | None = None,
              source: str = "text") -> None:
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT OR IGNORE INTO tenants"
            " (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)"
            " VALUES (?, 42, ?, 'Operator', ?)",
            (TENANT_ID, CHAT_ID, iso_stamp(-3600)),
        )
        conn.execute(
            "INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text,"
            " state, created_at, updated_at, conversation_id, routed_to, routing_reason)"
            " VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)",
            (task_id, TENANT_ID, source, request_text, state,
             created_at if created_at is not None else iso_stamp(),
             created_at if created_at is not None else iso_stamp(),
             conversation_id if conversation_id is not None else task_id,
             routed_to, routing_reason),
        )
    conn.close()


def seed_topics(pa_home: Path) -> None:
    (pa_home / "telegram-topic-names.json").write_text(json.dumps({
        str(CHAT_ID): {
            "0": {"name": "Inbox", "description": "the global default lane"},
            "20675": {"name": "Technology & Accounts", "description": "tech thread"},
            "1002": {"name": "Shopping", "description": "shopping thread"},
            "3003": {"name": "Errands", "description": "errands thread"},
        },
    }), encoding="utf-8")


def seed_config(pa_home: Path) -> None:
    """voice_inbox.inbox_topic = the global default the equality gate reads."""
    (pa_home / "config.yaml").write_text(
        "voice_inbox:\n"
        f"  inbox_topic: \"{TOPIC_DEFAULT}\"\n",
        encoding="utf-8")


def run_script(name: str, *argv: str, pa_home: Path,
               extra_env: dict[str, str] | None = None) -> subprocess.CompletedProcess:
    env = {k: v for k, v in os.environ.items()
           if k != "PA_WORKER_DISPATCH_ID" and not k.startswith(("PA_ROUTE_SUPERSEDE", "PA_WORKER_", "PA_ROUTING_"))}
    env["PA_HOME"] = str(pa_home)
    env["PA_NOTIFY_DISABLED"] = "1"
    if extra_env:
        env.update(extra_env)
    return subprocess.run(
        [sys.executable, str(SCRIPTS / name), *argv],
        capture_output=True, encoding="utf-8", errors="replace", env=env, timeout=60,
    )


def route(task_id: str, anchor: str, topic: str, pa_home: Path,
          extra_env: dict[str, str] | None = None) -> subprocess.CompletedProcess:
    return run_script("route_task.py", "--task", task_id, "--topic", topic,
                      "--continues", anchor, "--reason", REASON,
                      pa_home=pa_home, extra_env=extra_env)


def rows(db_path: Path, sql: str, params: tuple = ()) -> list[sqlite3.Row]:
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    out = conn.execute(sql, params).fetchall()
    conn.close()
    return out


@pytest.fixture()
def env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    db_path = make_ledger(tmp_path)
    seed_topics(tmp_path)
    seed_config(tmp_path)
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    return {"pa_home": tmp_path, "db": db_path}


def seed_incident_lineage(db_path: Path, root_routed_to: str | None) -> None:
    """The incident conversation: a root routed to a real topic 30 minutes
    ago and a NEWER stale-replay sibling parked on the global default — the
    poisoned lineage the pre-fix newest-member scan ranked first."""
    base = datetime.now(timezone.utc) - timedelta(minutes=30)
    seed_task(db_path, ROOT, ROOT_TEXT, state="routed", conversation_id=ROOT,
              created_at=base.isoformat().replace("+00:00", "Z"),
              routed_to=root_routed_to, routing_reason=REASON)
    seed_task(db_path, POISON, POISON_TEXT, state="routed", conversation_id=ROOT,
              created_at=(base + timedelta(minutes=25)).isoformat().replace("+00:00", "Z"),
              routed_to=TOPIC_DEFAULT,
              routing_reason="stale replay: re-routing to its own topic")


# ---------------------------------------------------------------------------
# The amended lineage order
# ---------------------------------------------------------------------------


def test_replayed_routed_null_task_joins_on_the_root_topic(env):
    """The incident shape: a `routed` task whose routed_to is NULL (its first
    dispatch died before any route) joins a conversation whose ROOT carries
    the real topic, while a NEWER stale-replay sibling sits on the global
    default. The join must resolve the ROOT's topic — the poisoned sibling
    must not outrank it, and the caller's default must not win."""
    db = env["db"]
    seed_incident_lineage(db, root_routed_to=TOPIC_ROOT)
    seed_task(db, ARRIVAL, ARRIVAL_TEXT, state="routed", conversation_id=ROOT,
              created_at=iso_stamp())
    r = route(ARRIVAL, ROOT, TOPIC_DEFAULT, env["pa_home"])
    assert r.returncode == 0, r.stderr
    got = rows(db, "SELECT state, conversation_id, routed_to FROM tasks"
                   " WHERE task_id = ?", (ARRIVAL,))
    assert (got[0]["state"], got[0]["conversation_id"], got[0]["routed_to"]) == \
        ("routed", ROOT, TOPIC_ROOT), got


def test_root_without_a_topic_keeps_the_callers_default(env):
    """Control (level 3): a conversation whose root has NO routed_to carries
    no lineage — the caller's global default stands unchanged."""
    db = env["db"]
    base = datetime.now(timezone.utc) - timedelta(minutes=30)
    seed_task(db, BARE_ROOT, ROOT_TEXT, state="routed", conversation_id=BARE_ROOT,
              created_at=base.isoformat().replace("+00:00", "Z"),
              routed_to=None, routing_reason=None)
    seed_task(db, BARE_ARRIVAL, ARRIVAL_TEXT, state="routed", conversation_id=BARE_ROOT,
              created_at=iso_stamp())
    r = route(BARE_ARRIVAL, BARE_ROOT, TOPIC_DEFAULT, env["pa_home"])
    assert r.returncode == 0, r.stderr
    got = rows(db, "SELECT state, conversation_id, routed_to FROM tasks"
                   " WHERE task_id = ?", (BARE_ARRIVAL,))
    assert (got[0]["state"], got[0]["conversation_id"], got[0]["routed_to"]) == \
        ("routed", BARE_ROOT, TOPIC_DEFAULT), got


def test_own_prior_topic_survives_the_join(env):
    """Level 1: a joining task that already carries its own prior routed_to
    is not re-placed by the join — neither the root's lineage nor the
    caller's default overwrites a placement the task already has."""
    db = env["db"]
    seed_incident_lineage(db, root_routed_to=TOPIC_ROOT)
    seed_task(db, OWN, OWN_TEXT, state="routed", conversation_id=ROOT,
              created_at=iso_stamp(), routed_to=TOPIC_OWN, routing_reason=REASON)
    r = route(OWN, ROOT, TOPIC_DEFAULT, env["pa_home"])
    assert r.returncode == 0, r.stderr
    got = rows(db, "SELECT state, conversation_id, routed_to FROM tasks"
                   " WHERE task_id = ?", (OWN,))
    assert (got[0]["state"], got[0]["conversation_id"], got[0]["routed_to"]) == \
        ("routed", ROOT, TOPIC_OWN), got


def test_deliberate_topic_is_never_overridden(env):
    """Control (the equality gate): a deliberately picked --topic (not the
    configured global default) places the join exactly as before — the root
    lineage never overrides a real pin."""
    db = env["db"]
    seed_incident_lineage(db, root_routed_to=TOPIC_ROOT)
    seed_task(db, DELIBERATE, DELIBERATE_TEXT, state="routed", conversation_id=ROOT,
              created_at=iso_stamp())
    r = route(DELIBERATE, ROOT, TOPIC_DELIBERATE, env["pa_home"])
    assert r.returncode == 0, r.stderr
    got = rows(db, "SELECT state, conversation_id, routed_to FROM tasks"
                   " WHERE task_id = ?", (DELIBERATE,))
    assert (got[0]["state"], got[0]["conversation_id"], got[0]["routed_to"]) == \
        ("routed", ROOT, TOPIC_DELIBERATE), got
