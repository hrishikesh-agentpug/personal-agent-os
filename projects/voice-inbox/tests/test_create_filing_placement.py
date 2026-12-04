#!/usr/bin/env python3
"""`task_complete.py --create` filing-placement suite (WP-C11, unified-routing-brain
phase C, K-C5). A HOMELESS skill deliverable (no `--origin-task`, no
title-embedded `vi-` id, no `--home-topic`) asks the routing brain where it belongs
through `pa route-filing`: 'shadow' asks and records only (always with `--dry-run`),
'live' realizes `place` and records `bucket`; a `join` answer is refused (operator
ruling 2026-10-21). Off, homed and origin-attached deliverables never spawn
anything at all — the whole existing `--create` suite relies on that (F5/F6/F7/F11).

Harness copied from `test_create_origin_attach.py` (self-contained per the wave
spec's "copied, NOT imported across files" convention). The routing brain is
STUBBED by a fake script (`PA_ROUTE_FILING_CMD`), so no test ever spawns `pa`.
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
ROOT_CONV = "vi-00000000000a"
ROOT_TITLE = "Weekly brief · 2026-W39"
PLACE_KEY = "-1001234567890_5001"
HOME_KEY = "-1001234567890_5002"

LIVE_CONFIG = "voice_inbox:\n  filing_placement: live\n"
SHADOW_CONFIG = "voice_inbox:\n  filing_placement: shadow\n"
BOGUS_CONFIG = "voice_inbox:\n  filing_placement: bogus\n"
OFF_CONFIG = "voice_inbox:\n  filing_placement: off\n"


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


def make_create_case(tmp_path: Path, monkeypatch) -> Path:
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_tenant(db_path, TENANT_ID)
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


def seed_root_conversation(db_path: Path, task_id: str = ROOT_CONV,
                           title: str | None = ROOT_TITLE,
                           routed_to: str | None = None) -> None:
    """A root conversation row `done`, its own conversation, `routed_to` NULL — the
    join target a born-done filing may attach to (C-D12: a filing join target may
    carry routed_to NULL, which B4's resolver refuses)."""
    ts = iso_now()
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text,"
            " state, routed_to, result_summary, skill, created_at, updated_at, conversation_id)"
            " VALUES (?, ?, 'skill', NULL, 'weekly request', 'done', ?, 'weekly answer',"
            " 'weekly-ops-digest', ?, ?, ?)",
            (task_id, TENANT_ID, routed_to, ts, ts, task_id))
        if title is not None:
            conn.execute(
                "INSERT INTO conversation_meta (conversation_id, tenant_id, title, updated_at)"
                " VALUES (?, ?, ?, ?)",
                (task_id, TENANT_ID, title, ts))
    conn.close()


def seed_routed_task(db_path: Path, task_id: str = "vi-0000000000bb") -> None:
    """A `routed` task for F11 (the completion path never routes)."""
    ts = iso_now()
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text,"
            " state, routed_to, skill, created_at, updated_at, conversation_id)"
            " VALUES (?, ?, 'text', NULL, 'please route me', 'routed', ?,"
            " NULL, ?, ?, ?)",
            (task_id, TENANT_ID, PLACE_KEY, ts, ts, task_id))
    conn.close()


@pytest.fixture()
def fake_brain(tmp_path: Path) -> Path:
    path = tmp_path / "fake_brain.py"
    path.write_text(FAKE_BRAIN, encoding="utf-8")
    return path


# ---------------------------------------------------------------------------
# F1 — live + a join answer: REFUSED, the card keeps its own conversation
# ---------------------------------------------------------------------------


def test_live_join_answer_is_refused_and_the_card_stays_its_own_conversation(
        tmp_path, monkeypatch, fake_brain):
    db_path = make_create_case(tmp_path, monkeypatch)
    write_config(tmp_path, LIVE_CONFIG)
    seed_root_conversation(db_path)
    reply = json.dumps({"ok": True, "rung": 1,
                        "placement": {"kind": "join", "conversationId": ROOT_CONV}})

    payload, proc = create_ok(
        tmp_path, "--skill", "weekly-ops-digest", "--title", "Weekly brief · 2026-W40",
        "--short", "s", "--long", "l",
        extra_env=brain_env(tmp_path, fake_brain, reply))

    task = fetch_one(db_path, "SELECT conversation_id, routed_to FROM tasks WHERE task_id = ?",
                     (payload["task_id"],))
    assert task["conversation_id"] == payload["task_id"]  # self-rooted
    assert task["routed_to"] is None
    assert payload["placement"] == {"kind": "none", "rung": 1}
    assert "conversation_id" not in payload
    assert "[INFO] --create: filing join refused" in proc.stderr

    # The brain's conversation was NOT touched: still exactly its own row, title intact.
    count = fetch_one(db_path, "SELECT COUNT(*) AS n FROM tasks WHERE conversation_id = ?",
                      (ROOT_CONV,))
    assert count["n"] == 1
    meta = fetch_one(db_path, "SELECT title FROM conversation_meta WHERE conversation_id = ?",
                     (ROOT_CONV,))
    assert meta["title"] == ROOT_TITLE

    calls = marker_calls(tmp_path)
    assert len(calls) == 1, calls
    # account-isolation re-anchor (WP-9, 2026-11-26): the payload carries the
    # tenant the pre-ask resolve produced (`tenantId`, WP-18/C21b) — route-filing
    # scopes its candidates to that tenant.
    assert calls[0]["payload"] == {"title": "Weekly brief · 2026-W40",
                                   "short": "s", "skill": "weekly-ops-digest",
                                   "tenantId": TENANT_ID}
    # live mode asks for real: EXACTLY --payload-file <path>, never --dry-run
    argv = calls[0]["argv"]
    assert len(argv) == 2 and argv[0] == "--payload-file", argv
    assert argv[1].endswith(".json"), argv


# ---------------------------------------------------------------------------
# F2 — live + a place answer: the new row self-roots but is homed to the area
# ---------------------------------------------------------------------------


def test_live_place_homes_the_self_rooted_row(tmp_path, monkeypatch, fake_brain):
    db_path = make_create_case(tmp_path, monkeypatch)
    write_config(tmp_path, LIVE_CONFIG)
    reply = json.dumps({"ok": True, "rung": 1,
                        "placement": {"kind": "place", "areaKey": PLACE_KEY}})

    payload, _ = create_ok(
        tmp_path, "--skill", "weekly-ops-digest", "--title", "Weekly brief · 2026-W41",
        "--short", "s", "--long", "l",
        extra_env=brain_env(tmp_path, fake_brain, reply))

    task = fetch_one(db_path, "SELECT conversation_id, routed_to FROM tasks WHERE task_id = ?",
                     (payload["task_id"],))
    assert task["conversation_id"] == payload["task_id"]  # self-rooted
    assert task["routed_to"] == PLACE_KEY
    assert payload["placement"]["kind"] == "place"
    assert payload["placement"]["rung"] == 1


# ---------------------------------------------------------------------------
# F3 — live + a bucket answer: recorded, today's self-rooted values unchanged
# ---------------------------------------------------------------------------


def test_live_bucket_records_the_decision_without_moving_the_row(tmp_path, monkeypatch, fake_brain):
    db_path = make_create_case(tmp_path, monkeypatch)
    write_config(tmp_path, LIVE_CONFIG)
    reply = json.dumps({"ok": True, "rung": 2, "placement": {"kind": "bucket"}})

    payload, _ = create_ok(
        tmp_path, "--skill", "weekly-ops-digest", "--title", "Weekly brief · 2026-W42",
        "--short", "s", "--long", "l",
        extra_env=brain_env(tmp_path, fake_brain, reply))

    task = fetch_one(db_path, "SELECT conversation_id, routed_to FROM tasks WHERE task_id = ?",
                     (payload["task_id"],))
    assert task["conversation_id"] == payload["task_id"]
    assert task["routed_to"] is None
    assert payload["placement"] == {"kind": "bucket", "rung": 2}


# ---------------------------------------------------------------------------
# F4 — shadow asks with --dry-run and records only (no ack key)
# ---------------------------------------------------------------------------


def test_shadow_asks_with_dry_run_and_records_only(tmp_path, monkeypatch, fake_brain):
    db_path = make_create_case(tmp_path, monkeypatch)
    write_config(tmp_path, SHADOW_CONFIG)
    seed_root_conversation(db_path)
    reply = json.dumps({"ok": True, "rung": 1,
                        "placement": {"kind": "join", "conversationId": ROOT_CONV}})

    payload, proc = create_ok(
        tmp_path, "--skill", "weekly-ops-digest", "--title", "Weekly brief · 2026-W43",
        "--short", "s", "--long", "l",
        extra_env=brain_env(tmp_path, fake_brain, reply))

    task = fetch_one(db_path, "SELECT conversation_id, routed_to FROM tasks WHERE task_id = ?",
                     (payload["task_id"],))
    assert task["conversation_id"] == payload["task_id"]  # self-rooted
    assert "placement" not in payload
    assert "[INFO] --create: filing placement (shadow):" in proc.stderr
    assert "[INFO] --create: filing join refused" in proc.stderr

    calls = marker_calls(tmp_path)
    assert len(calls) == 1, calls
    # --dry-run is the ONLY thing that keeps a new_area answer from writing a real
    # area_proposed topic event in a mode that promises "record only".
    argv = calls[0]["argv"]
    assert len(argv) == 3 and argv[0] == "--payload-file" and argv[2] == "--dry-run", argv


# ---------------------------------------------------------------------------
# F5 — no config.yaml at all: no spawn, byte-identical ack (guard)
# ---------------------------------------------------------------------------


def test_absent_config_never_spawns_the_brain_and_the_ack_is_unchanged(tmp_path, monkeypatch, fake_brain):
    db_path = make_create_case(tmp_path, monkeypatch)
    write_config(tmp_path, None)  # NO config.yaml
    assert not (tmp_path / "config.yaml").exists()

    payload, _ = create_ok(
        tmp_path, "--skill", "weekly-ops-digest", "--title", "Weekly brief · 2026-W44",
        "--short", "s", "--long", "l",
        extra_env=brain_env(tmp_path, fake_brain, "irrelevant"))

    assert not (tmp_path / "brain.jsonl").exists()
    assert "placement" not in payload
    assert sorted(payload) == ["ok", "ref_id", "state", "task_id"]

    # byte-identical to an explicit `filing_placement: off` run (the documented off
    # state) apart from the ids and stamps the run mints.
    other = tmp_path / "off-case"
    other.mkdir()
    db2 = make_create_case(other, monkeypatch)
    write_config(other, OFF_CONFIG)
    off_payload, _ = create_ok(
        other, "--skill", "weekly-ops-digest", "--title", "Weekly brief · 2026-W44",
        "--short", "s", "--long", "l",
        extra_env=brain_env(other, fake_brain, "irrelevant"))
    assert sorted(off_payload) == sorted(payload)
    assert not (other / "brain.jsonl").exists()
    assert db2.exists()


# ---------------------------------------------------------------------------
# F6 — a homed deliverable never asks (guard)
# ---------------------------------------------------------------------------


def test_homed_deliverable_never_asks_the_brain(tmp_path, monkeypatch, fake_brain):
    db_path = make_create_case(tmp_path, monkeypatch)
    write_config(tmp_path, LIVE_CONFIG)

    payload, _ = create_ok(
        tmp_path, "--skill", "weekly-ops-digest", "--title", "Weekly brief · 2026-W45",
        "--short", "s", "--long", "l", "--home-topic", HOME_KEY,
        extra_env=brain_env(tmp_path, fake_brain, "irrelevant"))

    assert not (tmp_path / "brain.jsonl").exists()
    task = fetch_one(db_path, "SELECT conversation_id, routed_to FROM tasks WHERE task_id = ?",
                     (payload["task_id"],))
    assert task["routed_to"] == HOME_KEY
    assert "placement" not in payload


# ---------------------------------------------------------------------------
# F7 — an origin-attached deliverable never asks (guard)
# ---------------------------------------------------------------------------


def test_origin_attached_deliverable_never_asks_the_brain(tmp_path, monkeypatch, fake_brain):
    db_path = make_create_case(tmp_path, monkeypatch)
    write_config(tmp_path, LIVE_CONFIG)
    seed_root_conversation(db_path)

    payload, _ = create_ok(
        tmp_path, "--skill", "weekly-ops-digest", "--title", "Weekly brief · 2026-W46",
        "--short", "s", "--long", "l", "--origin-task", ROOT_CONV,
        extra_env=brain_env(tmp_path, fake_brain, "irrelevant"))

    assert not (tmp_path / "brain.jsonl").exists()
    task = fetch_one(db_path, "SELECT conversation_id FROM tasks WHERE task_id = ?",
                     (payload["task_id"],))
    assert task["conversation_id"] == ROOT_CONV  # attached as 0A
    assert payload["origin"] == "attached"
    assert "placement" not in payload


# ---------------------------------------------------------------------------
# F8 — a judge that hangs is a timeout, never a failed deliverable
# ---------------------------------------------------------------------------


def test_a_hanging_brain_times_out_and_still_delivers(tmp_path, monkeypatch, fake_brain):
    db_path = make_create_case(tmp_path, monkeypatch)
    write_config(tmp_path, LIVE_CONFIG)
    reply = json.dumps({"ok": True, "rung": 1, "placement": {"kind": "bucket"}})

    payload, proc = create_ok(
        tmp_path, "--skill", "weekly-ops-digest", "--title", "Weekly brief · 2026-W47",
        "--short", "s", "--long", "l",
        extra_env=brain_env(tmp_path, fake_brain, reply,
                            {"PA_ROUTE_FILING_TIMEOUT_S": "1", "FAKE_BRAIN_SLEEP": "5"}))

    task = fetch_one(db_path, "SELECT conversation_id, routed_to FROM tasks WHERE task_id = ?",
                     (payload["task_id"],))
    assert task["conversation_id"] == payload["task_id"]
    assert "[WARN] --create: filing placement unavailable (timeout); keeping a new conversation" \
        in proc.stderr


# ---------------------------------------------------------------------------
# F9 — an unparseable answer is refused, never guessed
# ---------------------------------------------------------------------------


def test_an_unparseable_answer_keeps_a_new_conversation(tmp_path, monkeypatch, fake_brain):
    db_path = make_create_case(tmp_path, monkeypatch)
    write_config(tmp_path, LIVE_CONFIG)

    payload, proc = create_ok(
        tmp_path, "--skill", "weekly-ops-digest", "--title", "Weekly brief · 2026-W48",
        "--short", "s", "--long", "l",
        extra_env=brain_env(tmp_path, fake_brain, "not json"))

    task = fetch_one(db_path, "SELECT conversation_id FROM tasks WHERE task_id = ?",
                     (payload["task_id"],))
    assert task["conversation_id"] == payload["task_id"]
    assert "[WARN] --create: filing placement unavailable (invalid-reply); keeping a new conversation" \
        in proc.stderr


# ---------------------------------------------------------------------------
# F10 — a join answer naming a conversation that does not exist realizes 'none'
# ---------------------------------------------------------------------------


def test_a_join_answer_for_a_missing_conversation_realizes_none(tmp_path, monkeypatch, fake_brain):
    db_path = make_create_case(tmp_path, monkeypatch)
    write_config(tmp_path, LIVE_CONFIG)
    # A DECOY conversation the brain did not name: the refusal must come from the
    # target lookup, not from the ledger happening to be empty. Without this row an
    # inert `conversation_id = ?` filter in Edit 4b's SELECT is invisible (a
    # mutation proof survived this exact shape on 2026-10-02).
    seed_root_conversation(db_path, "vi-00000000000c", "Decoy · 2026-W39", PLACE_KEY)
    reply = json.dumps({"ok": True, "rung": 1,
                        "placement": {"kind": "join", "conversationId": "vi-0000000000ff"}})

    payload, _ = create_ok(
        tmp_path, "--skill", "weekly-ops-digest", "--title", "Weekly brief · 2026-W49",
        "--short", "s", "--long", "l",
        extra_env=brain_env(tmp_path, fake_brain, reply))

    task = fetch_one(db_path, "SELECT conversation_id, routed_to FROM tasks WHERE task_id = ?",
                     (payload["task_id"],))
    assert task["conversation_id"] == payload["task_id"]  # self-rooted
    assert task["routed_to"] is None  # a refused join homes the row nowhere
    assert payload["placement"] == {"kind": "none", "rung": 1}
    decoy = fetch_one(db_path, "SELECT routed_to FROM tasks WHERE task_id = 'vi-00000000000c'")
    assert decoy["routed_to"] == PLACE_KEY  # the decoy conversation was never attached to


# ---------------------------------------------------------------------------
# F11 — the completion path (--task) never routes (guard)
# ---------------------------------------------------------------------------


def test_the_completion_path_never_routes(tmp_path, monkeypatch, fake_brain):
    db_path = make_create_case(tmp_path, monkeypatch)
    write_config(tmp_path, LIVE_CONFIG)
    seed_routed_task(db_path)

    proc = run_script("task_complete.py", "--task", "vi-0000000000bb",
                      "--summary", "Done.", pa_home=tmp_path,
                      extra_env=brain_env(tmp_path, fake_brain, "irrelevant"))
    assert proc.returncode == 0, proc.stderr
    assert not (tmp_path / "brain.jsonl").exists()

    rows = fetch_all(db_path, "SELECT state FROM tasks WHERE task_id = 'vi-0000000000bb'")
    assert rows[0]["state"] == "done"


# ---------------------------------------------------------------------------
# F12 — an invalid filing_placement value warns once and reads off (guard)
# ---------------------------------------------------------------------------


def test_an_invalid_filing_placement_value_warns_and_reads_off(tmp_path, monkeypatch, fake_brain):
    db_path = make_create_case(tmp_path, monkeypatch)
    write_config(tmp_path, BOGUS_CONFIG)

    payload, proc = create_ok(
        tmp_path, "--skill", "weekly-ops-digest", "--title", "Weekly brief · 2026-W50",
        "--short", "s", "--long", "l",
        extra_env=brain_env(tmp_path, fake_brain, "irrelevant"))

    assert not (tmp_path / "brain.jsonl").exists()
    assert "[WARN] voice_inbox.filing_placement: invalid value 'bogus'; defaulting to off" \
        in proc.stderr
    assert "placement" not in payload
    task = fetch_one(db_path, "SELECT conversation_id FROM tasks WHERE task_id = ?",
                     (payload["task_id"],))
    assert task["conversation_id"] == payload["task_id"]