#!/usr/bin/env python3
"""purge_mechanical_cards.py suite (card-noise wave Fix D, 2026-11-17).

Drives the REAL scripts/purge_mechanical_cards.py by subprocess against a
temp-PA_HOME ledger seeded with the REAL schema (harness pattern of
tests/test_create_origin_attach.py — real producer, real schema, no
hand-built stand-ins).

Spec tests:
  T1  dry-run deletes nothing, prints the grouped listing + counts
  T2  --apply deletes exactly the allowlisted terminal done rows (task +
      events + self-rooted meta); attached-card origin meta survives;
      keep-list cards survive; manifest written and verified
  T3  >5000-task guard refuses in both modes
  T4  --before cap bounds the selection
  T5  --before must parse (argparse error, exit 2)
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

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parent
SCRIPTS = PROJECT / "scripts"
SCRIPT = SCRIPTS / "purge_mechanical_cards.py"
LEDGER_TS = PROJECT / "src" / "ledger.ts"

TENANT_ID = "t-42"
OTHER_TENANT_ID = "t-99"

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


def iso_at(minutes_ago: int) -> str:
    return (datetime.now(timezone.utc) - timedelta(minutes=minutes_ago)) \
        .isoformat(timespec="milliseconds").replace("+00:00", "Z")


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


def seed_tenant(db_path: Path, tenant_id: str) -> None:
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT OR IGNORE INTO tenants"
            " (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)"
            " VALUES (?, 42, -1001234567890, 'Operator', ?)",
            (tenant_id, iso_at(0)),
        )
    conn.close()


def insert_skill_task(db_path: Path, task_id: str, *, skill: str, state: str,
                      title: str, conversation_id: str | None = None,
                      tenant_id: str = TENANT_ID, minutes_ago: int = 60,
                      events: int = 2, with_meta: bool = True) -> None:
    """Seed one source='skill' card the way task_complete.py --create writes
    it: the task row, its task.received/task.completed events, and the
    conversation_meta title row (self-rooted by default; an attached card
    names a DIFFERENT conversation whose meta holds the title)."""
    conv = conversation_id or task_id
    ts = iso_at(minutes_ago)
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text,"
            " state, routed_to, result_summary, created_at, updated_at,"
            " worker_cli, worker_model, worker_effort, skill, conversation_id)"
            " VALUES (?, ?, 'skill', NULL, ?, ?, NULL, 'done card body', ?, ?,"
            " 'zclaude', 'glm-4.7', 'medium', ?, ?)",
            (task_id, tenant_id, title, state, ts, ts, skill, conv))
        for i in range(events):
            conn.execute(
                "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary,"
                " payload_json, ts) VALUES (?, ?, ?, ?, NULL, '{}', ?)",
                (tenant_id, task_id, f"s-{i:012d}",
                 "task.received" if i == 0 else "task.completed", ts))
        if with_meta:
            conn.execute(
                "INSERT OR IGNORE INTO conversation_meta"
                " (conversation_id, tenant_id, title, updated_at)"
                " VALUES (?, ?, ?, ?)",
                (conv, tenant_id, title, ts))
    conn.close()


def run_purge(db_path: Path, *argv: str) -> subprocess.CompletedProcess:
    env = dict(os.environ)
    env["PA_HOME"] = str(db_path.parents[1])
    env["PA_VOICE_INBOX_TENANT"] = TENANT_ID
    return subprocess.run([sys.executable, str(SCRIPT), *argv], env=env,
                          capture_output=True, text=True, encoding="utf-8",
                          errors="replace", timeout=120)


def snapshot(db_path: Path) -> dict:
    conn = sqlite3.connect(db_path)
    state = {}
    for table in ("tasks", "events", "conversation_meta"):
        state[table] = conn.execute(f"SELECT * FROM {table}").fetchall()
    conn.close()
    return state


def seed_world(db_path: Path) -> None:
    """The incident world: junk receipts + machine alerts to purge, and every
    KEEP class the brief names. Task ids encode their expectation:
    del-* must go, keep-* must stay."""
    seed_tenant(db_path, TENANT_ID)
    seed_tenant(db_path, OTHER_TENANT_ID)  # tenant scoping: other-tenant row kept

    # --- allowlist (a): mechanical receipts (DELETE) -------------------------
    insert_skill_task(db_path, "vi-2000000000a1", skill="commit", state="done",
                      title="pa run: commit -- landed fix", minutes_ago=300)
    insert_skill_task(db_path, "vi-2000000000a2", skill="pa-notify", state="done",
                      title="Catchup loop restarted", minutes_ago=290)
    insert_skill_task(db_path, "vi-2000000000a3", skill="lane-progress-watch",
                      state="done", title="pa run: push-public lane receipt",
                      minutes_ago=280)
    insert_skill_task(db_path, "vi-2000000000a4", skill="update-brain",
                      state="done", title="Brain sweep landed", minutes_ago=270)
    insert_skill_task(db_path, "vi-2000000000a5", skill="worker-capability-watch",
                      state="done", title="Capability check ok", minutes_ago=260)
    insert_skill_task(db_path, "vi-2000000000a6", skill="push", state="done",
                      title="push ok", minutes_ago=250)
    insert_skill_task(db_path, "vi-2000000000a7", skill="push-public", state="done",
                      title="mirror synced", minutes_ago=240)
    insert_skill_task(db_path, "vi-2000000000a8", skill="investigate-flagged",
                      state="done", title="flags investigated", minutes_ago=230)

    # --- allowlist (b): machine-internal pa-delivery alerts (DELETE) ---------
    insert_skill_task(db_path, "vi-2000000000b1", skill="pa-delivery", state="done",
                      title="Lane silent: worker quiet 90 min", minutes_ago=220)
    insert_skill_task(db_path, "vi-2000000000b2", skill="pa-delivery", state="done",
                      title="bg-orphan: detached run left no row", minutes_ago=210)
    insert_skill_task(db_path, "vi-2000000000b3", skill="pa-delivery", state="done",
                      title="Skill still running past its catchup budget: x",
                      minutes_ago=200)
    insert_skill_task(db_path, "vi-2000000000b4", skill="pa-delivery", state="done",
                      title="Worker exited with code 1: hop failed", minutes_ago=190)
    insert_skill_task(db_path, "vi-2000000000b5", skill="pa-delivery", state="done",
                      title="Quota source drift: bench mismatch", minutes_ago=180)
    insert_skill_task(db_path, "vi-2000000000b6", skill="pa-delivery", state="done",
                      title="Skill failed: nightly sweep", minutes_ago=170)

    # --- attached machine-alert card: task+events go, ORIGIN meta STAYS ------
    insert_skill_task(db_path, "vi-2000000000o0", skill="text-root", state="done",
                      title="Worker exited with code 1: origin convo",
                      minutes_ago=400, with_meta=True, events=1)
    # ^ origin conversation root (source text-root so the purge never selects
    #   it as a card itself; its meta row names the conversation).
    insert_skill_task(db_path, "vi-2000000000b7", skill="pa-delivery", state="done",
                      title="(attached card rides the origin's stored title)",
                      conversation_id="vi-2000000000o0", minutes_ago=160)

    # --- KEEP: operator-facing cards ----------------------------------------
    insert_skill_task(db_path, "vi-1000000000ka", skill="lane-progress-watch",
                      state="done",
                      title="Scheduled check-in stopped: quota watch",
                      minutes_ago=150)
    insert_skill_task(db_path, "vi-1000000000kb", skill="pa-delivery", state="done",
                      title="Daily mail brief · morning", minutes_ago=140)
    insert_skill_task(db_path, "vi-1000000000kc", skill="daily-mail-brief",
                      state="done", title="Daily mail brief", minutes_ago=130)
    insert_skill_task(db_path, "vi-1000000000kd", skill="pa-delivery", state="done",
                      title="Paired device signed in", minutes_ago=120)
    insert_skill_task(db_path, "vi-1000000000ke", skill="pa-async-escalation",
                      state="done", title="needs attention: lane failed",
                      minutes_ago=110)

    # --- KEEP: nonterminal + failed + other-tenant --------------------------
    insert_skill_task(db_path, "vi-3000000000n1", skill="commit", state="running",
                      title="pa run: commit in flight", minutes_ago=100)
    insert_skill_task(db_path, "vi-3000000000f1", skill="pa-delivery", state="failed",
                      title="Lane silent: failure still pages", minutes_ago=90)
    insert_skill_task(db_path, "vi-3000000000t1", skill="commit", state="done",
                      title="pa run: other tenant", tenant_id=OTHER_TENANT_ID,
                      minutes_ago=80)


DELETE_IDS = {
    "vi-2000000000a1", "vi-2000000000a2", "vi-2000000000a3", "vi-2000000000a4",
    "vi-2000000000a5", "vi-2000000000a6", "vi-2000000000a7", "vi-2000000000a8",
    "vi-2000000000b1", "vi-2000000000b2", "vi-2000000000b3", "vi-2000000000b4",
    "vi-2000000000b5", "vi-2000000000b6", "vi-2000000000b7",
}
KEEP_IDS = {
    "vi-2000000000o0", "vi-1000000000ka", "vi-1000000000kb", "vi-1000000000kc",
    "vi-1000000000kd", "vi-1000000000ke", "vi-3000000000n1", "vi-3000000000f1",
    "vi-3000000000t1",
}


def test_t1_dry_run_deletes_nothing_and_prints_families(tmp_path):
    db_path = make_ledger(tmp_path)
    seed_world(db_path)
    before = snapshot(db_path)
    proc = run_purge(db_path)
    assert proc.returncode == 0, proc.stderr
    assert snapshot(db_path) == before, "dry-run must write nothing"
    assert "DRY-RUN" in proc.stdout
    assert "family mechanical-receipt (8):" in proc.stdout
    assert "family machine-alert (7):" in proc.stdout
    assert "totals: tasks=15 events=30 conversation_meta=14 skipped-nonterminal=2" \
        in proc.stdout
    # nonterminal (running) + not-done (failed) matches are REPORTED, never
    # silently dropped and never deleted
    assert "skipped-nonterminal=2" in proc.stdout
    # no manifest on dry-run
    assert "manifest:" not in proc.stdout


def test_t2_apply_deletes_exactly_the_allowlist(tmp_path):
    db_path = make_ledger(tmp_path)
    seed_world(db_path)
    manifest_dir = tmp_path / "manifests"
    proc = run_purge(db_path, "--apply", "--manifest-dir", str(manifest_dir))
    assert proc.returncode == 0, proc.stderr

    after = snapshot(db_path)
    after_ids = {row[0] for row in after["tasks"]}
    assert after_ids == KEEP_IDS, \
        f"survivors mismatch: extra={after_ids - KEEP_IDS} missing={KEEP_IDS - after_ids}"

    # events gone for every deleted task; origin task's own event kept
    remaining_events = {row[1] for row in after["events"]}
    assert not (remaining_events & DELETE_IDS), "deleted tasks left events behind"

    conn = sqlite3.connect(db_path)
    # attached card: origin conversation's meta row SURVIVES
    origin_meta = conn.execute(
        "SELECT title FROM conversation_meta WHERE conversation_id = ?",
        ("vi-2000000000o0",)).fetchone()
    assert origin_meta is not None and origin_meta[0] == \
        "Worker exited with code 1: origin convo"
    # no self-rooted meta row of any deleted task survives
    dead_meta = conn.execute(
        "SELECT conversation_id FROM conversation_meta").fetchall()
    assert not ({r[0] for r in dead_meta} & DELETE_IDS)
    conn.close()

    # manifest: written to the override dir, carries every entry
    manifests = list(manifest_dir.glob("purge-manifest-*.json"))
    assert len(manifests) == 1, manifests
    payload = json.loads(manifests[0].read_text(encoding="utf-8"))
    assert payload["counts"]["tasks"] == 15
    assert payload["counts"]["events"] == 30
    assert payload["counts"]["conversation_meta"] == 14
    assert payload["counts"]["skipped_nonterminal"] == 2
    assert {t["task_id"] for t in payload["tasks"]} == DELETE_IDS
    b7 = next(t for t in payload["tasks"] if t["task_id"] == "vi-2000000000b7")
    assert b7["self_rooted"] is False

    assert "APPLIED" in proc.stdout
    assert "verified: tasks=15/15 events=30/30 meta=14/14 OK" in proc.stdout


def test_t3_over_5000_guard_refuses(tmp_path):
    db_path = make_ledger(tmp_path)
    seed_tenant(db_path, TENANT_ID)
    conn = sqlite3.connect(db_path)
    rows = [(f"vi-50000000{i:04d}", TENANT_ID, "bulk receipt", "done",
             iso_at(60), iso_at(60), "commit", f"vi-50000000{i:04d}")
            for i in range(5001)]
    with conn:
        conn.executemany(
            "INSERT INTO tasks (task_id, tenant_id, source, request_text, state,"
            " created_at, updated_at, skill, conversation_id)"
            " VALUES (?, ?, 'skill', ?, ?, ?, ?, ?, ?)", rows)
    conn.close()
    for argv in ((), ("--apply",)):
        proc = run_purge(db_path, *argv, "--manifest-dir", str(tmp_path / "m"))
        assert proc.returncode == 2, (argv, proc.stdout, proc.stderr)
        assert "refusing: pending selection is 5001 tasks" in proc.stderr
    conn = sqlite3.connect(db_path)
    assert conn.execute("SELECT COUNT(*) FROM tasks").fetchone()[0] == 5001
    conn.close()


def test_t4_before_cap_bounds_selection(tmp_path):
    db_path = make_ledger(tmp_path)
    seed_tenant(db_path, TENANT_ID)
    insert_skill_task(db_path, "vi-6000000000o1", skill="commit", state="done",
                      title="pa run: old receipt", minutes_ago=600)
    insert_skill_task(db_path, "vi-6000000000n1", skill="commit", state="done",
                      title="pa run: new receipt", minutes_ago=10)
    cutoff = (datetime.now(timezone.utc) - timedelta(minutes=300)) \
        .isoformat(timespec="milliseconds").replace("+00:00", "Z")
    proc = run_purge(db_path, "--before", cutoff)
    assert proc.returncode == 0, proc.stderr
    assert "totals: tasks=1 events=2 conversation_meta=1 skipped-nonterminal=0" \
        in proc.stdout
    assert "vi-6000000000o1" in proc.stdout
    assert "vi-6000000000n1" not in proc.stdout


def test_t5_invalid_before_refused(tmp_path):
    db_path = make_ledger(tmp_path)
    seed_tenant(db_path, TENANT_ID)
    proc = run_purge(db_path, "--before", "not-a-date")
    assert proc.returncode == 2, proc.stdout
    assert "--before must be a parseable ISO-8601 timestamp" in proc.stderr
