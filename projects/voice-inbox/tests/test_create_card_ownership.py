#!/usr/bin/env python3
"""WP-9 (account-isolation §3.9.6, C21a): topic ownership at task_complete.py
`--create`.

The card's `routed_to` never names another account's row: a `--home-topic`,
an origin's key or a brain `place` that the card's account does not own is
replaced by the inbox key (never an error), and the filing ask only ever
spawns for an OPERATOR-role tenant — a member's homeless card keeps a new
conversation with nothing spawned (E6).

Harness copied from tests/test_create_filing_placement.py (self-contained
per the wave spec's "copied, NOT imported across files" convention), with
the seeding extended for role rows (the member tenant). The routing brain is
STUBBED by a fake script (`PA_ROUTE_FILING_CMD`), so no test ever spawns
`pa`. All tenant ids are fictional (public-tracked fixture shapes).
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

OPERATOR_TENANT = "t-42"
MEMBER_TENANT = "t-1700000000001"
INBOX_KEY = "0_0"
OP_AREA = "0_61"

LIVE_CONFIG = "voice_inbox:\n  filing_placement: live\n"

CLEAR_TENANT_ENV = {"PA_VOICE_INBOX_TENANT": None, "PA_OPERATOR_USER_ID": None}


# ---------------------------------------------------------------------------
# Harness (copied from tests/test_create_filing_placement.py)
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


def seed_tenant(db_path: Path, tenant_id: str, role: str) -> None:
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT OR IGNORE INTO tenants"
            " (tenant_id, telegram_user_id, telegram_chat_id, display_name,"
            "  created_at, role)"
            " VALUES (?, ?, ?, ?, ?, ?)",
            (tenant_id,
             42 if tenant_id == OPERATOR_TENANT else 1700000000001,
             -1001234567890 if tenant_id == OPERATOR_TENANT else 999001,
             "Tenant", iso_now(), role),
        )
    conn.close()


def seed_ownership_registry(pa_home: Path) -> None:
    """The E5/E6 registry: the operator area the tests aim at, the inbox lane."""
    (pa_home / "telegram-topic-names.json").write_text(json.dumps({
        "0": {
            "0": {"name": "Inbox", "description": "the inbox lane"},
            "61": {"name": "Investments", "description": "operator investments area"},
        },
    }), encoding="utf-8")


def run_script(name: str, *argv: str, pa_home: Path,
               extra_env: dict[str, str | None] | None = None) -> subprocess.CompletedProcess:
    env = {**os.environ, "PA_HOME": str(pa_home), "PA_NOTIFY_DISABLED": "1"}
    for key in [k for k in env if k.startswith(("PA_WORKER_", "PA_ROUTING_"))]:
        del env[key]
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


def fetch_one(db_path: Path, sql: str, params: tuple = ()) -> dict:
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        row = conn.execute(sql, params).fetchone()
        return dict(row) if row is not None else {}
    finally:
        conn.close()


def make_create_case(tmp_path: Path, monkeypatch) -> Path:
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_tenant(db_path, OPERATOR_TENANT, "operator")
    seed_tenant(db_path, MEMBER_TENANT, "member")
    seed_ownership_registry(tmp_path)
    return db_path


def write_config(pa_home: Path, text: str | None) -> None:
    """Every test writes <pa_home>/config.yaml explicitly — `None` means NO file."""
    if text is None:
        return
    (pa_home / "config.yaml").write_text(text, encoding="utf-8")


FAKE_BRAIN = '''import json, os, sys, time
path = sys.argv[sys.argv.index("--payload-file") + 1]
with open(path, encoding="utf-8") as fh:
    payload = json.load(fh)
with open(os.environ["FAKE_BRAIN_MARKER"], "a", encoding="utf-8") as fh:
    fh.write(json.dumps({"argv": sys.argv[1:], "payload": payload}) + "\\n")
time.sleep(float(os.environ.get("FAKE_BRAIN_SLEEP", "0")))
print("[INFO] noise line before the answer")
print(os.environ.get("FAKE_BRAIN_REPLY", ""))
'''


def brain_env(tmp_path: Path, fake: Path, reply: str,
              extra: dict[str, str | None] | None = None) -> dict:
    env = {
        "PA_ROUTE_FILING_CMD": json.dumps([sys.executable, str(fake)]),
        "FAKE_BRAIN_MARKER": str(tmp_path / "brain.jsonl"),
        "FAKE_BRAIN_REPLY": reply,
        "PA_ROUTE_FILING_TIMEOUT_S": None,
        "FAKE_BRAIN_SLEEP": None,
    }
    env.update(extra or {})
    return env


def run_create(pa_home: Path, *argv: str,
               extra_env: dict[str, str | None] | None = None) -> subprocess.CompletedProcess:
    env = dict(CLEAR_TENANT_ENV)
    env.update(extra_env or {})
    return run_script("task_complete.py", "--create", *argv, pa_home=pa_home, extra_env=env)


def create_ok(pa_home: Path, *argv: str,
              extra_env: dict[str, str | None] | None = None) -> tuple[dict, subprocess.CompletedProcess]:
    proc = run_create(pa_home, *argv, "--quiet", extra_env=extra_env)
    assert proc.returncode == 0, f"rc={proc.returncode} stderr={proc.stderr} stdout={proc.stdout}"
    return out_json(proc), proc


def marker_calls(tmp_path: Path) -> list[dict]:
    marker = tmp_path / "brain.jsonl"
    if not marker.exists():
        return []
    return [json.loads(line) for line in marker.read_text(encoding="utf-8").splitlines() if line.strip()]


MEMBER_ENV = {"PA_WORKER_TENANT_ROLE": "member", "PA_VOICE_INBOX_TENANT": MEMBER_TENANT}
OPERATOR_ENV = {"PA_WORKER_TENANT_ROLE": None, "PA_VOICE_INBOX_TENANT": OPERATOR_TENANT}


@pytest.fixture()
def fake_brain(tmp_path: Path) -> Path:
    path = tmp_path / "fake_brain.py"
    path.write_text(FAKE_BRAIN, encoding="utf-8")
    return path


# ---------------------------------------------------------------------------
# E6 — a member card aimed at an operator area is re-placed onto the inbox
# ---------------------------------------------------------------------------


def test_member_card_into_an_operator_area_lands_in_the_inbox(tmp_path, monkeypatch, fake_brain):
    db_path = make_create_case(tmp_path, monkeypatch)

    payload, proc = create_ok(
        tmp_path, "--skill", "weekly-ops-digest", "--title", "Member brief · 2026-W40",
        "--short", "s", "--long", "A plain sentence for the card body.",
        "--home-topic", OP_AREA,
        extra_env=brain_env(tmp_path, fake_brain, "irrelevant", MEMBER_ENV))

    task = fetch_one(db_path, "SELECT conversation_id, routed_to FROM tasks WHERE task_id = ?",
                     (payload["task_id"],))
    assert task["conversation_id"] == payload["task_id"]  # self-rooted
    assert task["routed_to"] == INBOX_KEY
    assert "[INFO] topic ownership: 0_61 -> 0_0" in proc.stderr
    # E6: no filing-ask spawn recorded.
    assert marker_calls(tmp_path) == []
    assert "placement" not in payload


# ---------------------------------------------------------------------------
# A member's HOMELESS card never spawns the filing ask (C21a)
# ---------------------------------------------------------------------------


def test_member_homeless_create_never_spawns_the_filing_ask(tmp_path, monkeypatch, fake_brain):
    db_path = make_create_case(tmp_path, monkeypatch)
    write_config(tmp_path, LIVE_CONFIG)

    payload, proc = create_ok(
        tmp_path, "--skill", "weekly-ops-digest", "--title", "Member brief · 2026-W41",
        "--short", "s", "--long", "A plain sentence for the card body.",
        extra_env=brain_env(tmp_path, fake_brain, "irrelevant", MEMBER_ENV))

    # The recorder file stays absent: no spawn happened — and with it, no
    # shadow record line either (nothing was asked).
    assert not (tmp_path / "brain.jsonl").exists()
    assert "[INFO] --create: filing placement (shadow):" not in proc.stderr
    task = fetch_one(db_path, "SELECT conversation_id, routed_to FROM tasks WHERE task_id = ?",
                     (payload["task_id"],))
    assert task["conversation_id"] == payload["task_id"]  # self-rooted
    assert task["routed_to"] is None                      # no place realized
    assert "placement" not in payload


# ---------------------------------------------------------------------------
# Operator byte pin (captured red-first, 2026-11-26): an operator card into
# an operator area is untouched by the guard
# ---------------------------------------------------------------------------


def test_operator_card_into_an_operator_area_is_unchanged(tmp_path, monkeypatch, fake_brain):
    db_path = make_create_case(tmp_path, monkeypatch)

    payload, proc = create_ok(
        tmp_path, "--skill", "weekly-ops-digest", "--title", "Operator brief · 2026-W42",
        "--short", "s", "--long", "A plain sentence for the card body.",
        "--home-topic", OP_AREA,
        extra_env=brain_env(tmp_path, fake_brain, "irrelevant", OPERATOR_ENV))

    assert marker_calls(tmp_path) == []          # homed ⇒ never asks
    assert "topic ownership" not in proc.stderr
    assert sorted(payload) == ["ok", "ref_id", "state", "task_id"]
    task = fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?",
                     (payload["task_id"],))
    # Every stable column of the pre-guard run, byte-equal (created_at and
    # updated_at are the run's own stamps — pinned by shape below).
    golden = {
        "tenant_id": OPERATOR_TENANT,
        "source": "skill",
        "transcript": None,
        "request_text": "Operator brief · 2026-W42",
        "state": "done",
        "routed_to": OP_AREA,
        "routing_reason": None,
        "result_summary": "A plain sentence for the card body.",
        "conversation_id": payload["task_id"],
        "worker_resource": None,
        "worker_dispatch_id": None,
        "steer_mode": None,
        "feedback_about": None,
        "result_short": "s",
        "suggested_items": None,
        "tg_message_id": None,
        "result_structured": None,
        "surface": None,
        "retried_by": None,
        "worker_cli": None,
        "worker_model": None,
        "worker_effort": None,
        "router_decision": None,
        "router_placement": None,
        "router_target": None,
        "router_steer": None,
        "router_steer_by": None,
        "router_effort_proj": None,
        "router_failovers": None,
        "skill": "weekly-ops-digest",
        "device_os": None,
        "device_install": None,
        "device_timezone": None,
        "device_locale": None,
        "router_confidence": None,
        "router_decline": None,
        "router_resume": None,
        "router_operator_select": None,
        "manual_select": None,
    }
    assert {k: task[k] for k in golden} == golden
    for col in ("created_at", "updated_at"):
        datetime.fromisoformat(task[col].replace("Z", "+00:00")).astimezone(timezone.utc)
    assert task["created_at"] == task["updated_at"]
    events = fetch_one(db_path, "SELECT payload_json FROM events WHERE task_id = ?"
                                " AND kind = 'task.received'", (payload["task_id"],))
    assert json.loads(events["payload_json"]) == {"source": "skill",
                                                  "chars": len("Operator brief · 2026-W42"),
                                                  "skill": "weekly-ops-digest"}
