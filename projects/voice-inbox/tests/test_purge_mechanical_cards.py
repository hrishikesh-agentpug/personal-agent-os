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

import importlib.util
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
                      events: int = 2, with_meta: bool = True,
                      stored_title: str | None = None) -> None:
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
                (conv, tenant_id, stored_title or title, ts))
    conn.close()


def insert_turn(db_path: Path, task_id: str, *, conversation_id: str, source: str,
                text: str, minutes_ago: int, state: str = "done", skill: str | None = None,
                system_origin: bool = False, events: int = 1, with_meta: bool = False,
                title: str | None = None, pinned: bool = False) -> None:
    """Seed ONE conversation turn the way the writer records it: the task row
    (any source), its task.received event (with the machine origin stamp when
    system_origin) plus task.completed events for any further rows, and
    optionally the conversation_meta title row (pinned_at only when pinned)."""
    ts = iso_at(minutes_ago)
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text,"
            " state, routed_to, result_summary, created_at, updated_at,"
            " worker_cli, worker_model, worker_effort, skill, conversation_id)"
            " VALUES (?, ?, ?, NULL, ?, ?, NULL, '<answer>', ?, ?,"
            " 'zclaude', 'glm-4.7', 'medium', ?, ?)",
            (task_id, TENANT_ID, source, text, state, ts, ts, skill, conversation_id))
        for i in range(events):
            payload = '{"origin": "system"}' if (i == 0 and system_origin) else '{}'
            conn.execute(
                "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary,"
                " payload_json, ts) VALUES (?, ?, ?, ?, NULL, ?, ?)",
                (TENANT_ID, task_id, f"t-{i:012d}",
                 "task.received" if i == 0 else "task.completed", payload, ts))
        if with_meta:
            conn.execute(
                "INSERT OR IGNORE INTO conversation_meta"
                " (conversation_id, tenant_id, title, pinned_at, updated_at)"
                " VALUES (?, ?, ?, ?, ?)",
                (conversation_id, TENANT_ID, title or text,
                 ts if pinned else None, ts))
    conn.close()


def insert_dep_rows(db_path: Path, conversation_id: str, task_ids: list[str]) -> None:
    """The hanging rows of one conversation, exactly as the app writes them:
    an answered input request on the SECOND turn, a client request on the
    THIRD, a picked-up follow-up on the SECOND, plus the conversation's
    notes, notes-state, and a live share."""
    ts = iso_at(30)
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt,"
            " status, created_at) VALUES ('ir-a2', ?, ?, 'text', 'q', 'answered', ?)",
            (task_ids[1], TENANT_ID, ts))
        conn.execute(
            "INSERT INTO task_client_requests (tenant_id, client_request_id, task_id,"
            " created_at) VALUES (?, 'cr-a3', ?, ?)",
            (TENANT_ID, task_ids[2], ts))
        conn.execute(
            "INSERT INTO followups (task_id, tenant_id, conversation_id, seq,"
            " requested, state, version, created_at, updated_at)"
            " VALUES (?, ?, ?, 1, 'auto', 'picked_up', 1, ?, ?)",
            (task_ids[1], TENANT_ID, conversation_id, ts, ts))
        conn.execute(
            "INSERT INTO conversation_notes (note_id, tenant_id, conversation_id,"
            " text, source, created_at, updated_at)"
            " VALUES ('cn-a1', ?, ?, '**Decision:** soak passed', 'auto', ?, ?)",
            (TENANT_ID, conversation_id, ts, ts))
        conn.execute(
            "INSERT INTO conversation_notes_state (tenant_id, conversation_id,"
            " refresh_state) VALUES (?, ?, 'idle')",
            (TENANT_ID, conversation_id))
        conn.execute(
            "INSERT INTO conversation_shares (token, tenant_id, conversation_id,"
            " created_at) VALUES ('tok-a1', ?, ?, ?)",
            (TENANT_ID, conversation_id, ts))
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
    "vi-1000000000ka", "vi-1000000000kb", "vi-1000000000kd",
}
# Since 2026-12-06 the same rule table that blocks new cards decides the
# cleanup, so "Scheduled check-in stopped" (lane-progress-watch) and every
# done, ask-less pa-delivery card are junk too. What stays: the origin
# conversation of an attached card, real operator cards (a mail brief, a
# needs-attention page), a card that is not done, and another tenant's row.
KEEP_IDS = {
    "vi-2000000000o0", "vi-1000000000kc", "vi-1000000000ke", "vi-3000000000n1",
    "vi-3000000000f1", "vi-3000000000t1",
}


def test_t1_dry_run_deletes_nothing_and_prints_families(tmp_path):
    db_path = make_ledger(tmp_path)
    seed_world(db_path)
    before = snapshot(db_path)
    proc = run_purge(db_path)
    assert proc.returncode == 0, proc.stderr
    assert snapshot(db_path) == before, "dry-run must write nothing"
    assert "DRY-RUN" in proc.stdout
    assert "family mechanical-receipt (5):" in proc.stdout
    assert "family machine-alert (6):" in proc.stdout
    assert "family run-receipt (2):" in proc.stdout
    assert "family machine-skill (2):" in proc.stdout
    assert "family housekeeping (3):" in proc.stdout
    assert "totals: tasks=18 events=36 conversation_meta=17 skipped-nonterminal=2" \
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
    assert payload["counts"]["tasks"] == 18
    assert payload["counts"]["events"] == 36
    assert payload["counts"]["conversation_meta"] == 17
    assert payload["counts"]["skipped_nonterminal"] == 2

    # backup: written BEFORE the delete, one complete line per deleted task
    backups = list(manifest_dir.glob("purge-backup-*.jsonl"))
    assert len(backups) == 1, backups
    backed = [json.loads(line) for line in
              backups[0].read_text(encoding="utf-8").splitlines() if line.strip()]
    assert {b["task"]["task_id"] for b in backed} == DELETE_IDS
    by_id = {b["task"]["task_id"]: b for b in backed}
    assert by_id["vi-2000000000a1"]["task"]["skill"] == "commit"
    assert by_id["vi-2000000000a1"]["task"]["request_text"] == "pa run: commit -- landed fix"
    assert len(by_id["vi-2000000000a1"]["events"]) == 2
    assert by_id["vi-2000000000a1"]["meta"]["title"] == "pa run: commit -- landed fix"
    # an attached card never had its own meta row
    assert by_id["vi-2000000000b7"]["meta"] is None
    assert len(by_id["vi-2000000000b7"]["events"]) == 2
    assert {t["task_id"] for t in payload["tasks"]} == DELETE_IDS
    b7 = next(t for t in payload["tasks"] if t["task_id"] == "vi-2000000000b7")
    assert b7["self_rooted"] is False

    assert "APPLIED" in proc.stdout
    assert "verified: tasks=18/18 events=36/36 meta=17/17 OK" in proc.stdout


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


def seed_world_2026(db_path: Path) -> None:
    """The 2026-12-06 world. ids: d6-* must go, k6-* must stay."""
    seed_tenant(db_path, TENANT_ID)
    # junk — the machine-noise table
    insert_skill_task(db_path, "vi-d60000000001", skill="pa-notify", state="done",
                      title="Daily push failed 14 nights in a row", minutes_ago=300)
    insert_skill_task(db_path, "vi-d60000000002", skill="pa-follow-up", state="done",
                      title="Land or discard: 51 file(s)", minutes_ago=290)
    insert_skill_task(db_path, "vi-d60000000003", skill="pa-lane-adoption", state="done",
                      title="A background job has no conversation to report into", minutes_ago=280)
    # the fallback copy of a skill that delivers its real card under its own title
    insert_skill_task(db_path, "vi-d60000000004", skill="ekadashi-guide", state="done",
                      title="pa run: ekadashi-guide", minutes_ago=270)
    # a receipt the app re-titled afterwards: classified on the title it was minted with
    insert_skill_task(db_path, "vi-d60000000005", skill="fitness-form-check", state="done",
                      title="pa run: fitness-form-check", stored_title="Form check · 2026-11-29",
                      minutes_ago=260)
    insert_skill_task(db_path, "vi-d60000000006", skill="lane-progress-watch", state="done",
                      title="Scheduled check-in stopped: launch TOTP UI when app.js frees",
                      minutes_ago=250)
    # a retired internal skill
    insert_skill_task(db_path, "vi-d60000000007", skill="infra", state="done",
                      title="Fix verdict_prune ordering in lane.sh", minutes_ago=240)
    # system housekeeping the app already hides on read
    insert_skill_task(db_path, "vi-d60000000008", skill="pa-delivery", state="done",
                      title="A message from the other computer was refused", minutes_ago=230)
    # operator cards riding a machine channel — KEEP
    insert_skill_task(db_path, "vi-k60000000001", skill="pa-notify", state="done",
                      title="Reminder", minutes_ago=220)
    insert_skill_task(db_path, "vi-k60000000002", skill="pa-notify", state="done",
                      title="Human-gated blocker alerts", minutes_ago=210)
    insert_skill_task(db_path, "vi-k60000000003", skill="pa-notify", state="done",
                      title="The family assistant is down", minutes_ago=200)
    insert_skill_task(db_path, "vi-k60000000004", skill="pa-notify", state="done",
                      title="daily-mail-brief: auth failure", minutes_ago=190)
    insert_skill_task(db_path, "vi-k60000000005", skill="pa-notify", state="done",
                      title="BeepKart Follow-up: invoice pending", minutes_ago=180)
    # run receipts whose run IS the operator's deliverable — KEEP
    insert_skill_task(db_path, "vi-k60000000006", skill="credit-card-autopay-watchdog",
                      state="done", title="pa run: credit-card-autopay-watchdog", minutes_ago=170)
    # the daily fitness sync receipt — noise since 2026-12-06 (operator ruling) — DELETE
    insert_skill_task(db_path, "vi-k6000000000c", skill="fitness-sync", state="done",
                      title="pa run: fitness-sync", minutes_ago=165)
    # ordinary operator cards — KEEP
    insert_skill_task(db_path, "vi-k60000000007", skill="daily-mail-brief", state="done",
                      title="Mail brief · morning 2026-12-06", minutes_ago=160)
    insert_skill_task(db_path, "vi-k60000000008", skill="attention-card", state="done",
                      title="One tap needed on the computer", minutes_ago=150)
    insert_skill_task(db_path, "vi-k60000000009", skill="ekadashi-guide", state="done",
                      title="☀️ Utpanna Ekadashi Guide (Sri Vaishnava)", minutes_ago=140)
    # a watch result the operator armed — the app's own keep text — KEEP
    insert_skill_task(db_path, "vi-k6000000000a", skill="pa-delivery", state="done",
                      title="✅ Your background check finished", minutes_ago=130)
    # an actionable pa-delivery card (it carries an input request) — KEEP
    insert_skill_task(db_path, "vi-k6000000000b", skill="pa-delivery", state="done",
                      title="Memory conflict needs a decision: fitness/plan", minutes_ago=120)
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt,"
            " status, created_at) VALUES ('ir-1', 'vi-k6000000000b', ?, 'confirm',"
            " 'Keep which version?', 'answered', ?)", (TENANT_ID, iso_at(120)))
    conn.close()


D6_DELETE = {"vi-d6000000000%d" % i for i in range(1, 9)} | {"vi-k6000000000c"}
K6_KEEP = {"vi-k6000000000%s" % c for c in "123456789ab"}


def test_t6_2026_rules_delete_junk_and_keep_operator_cards(tmp_path):
    db_path = make_ledger(tmp_path)
    seed_world_2026(db_path)
    before = snapshot(db_path)
    proc = run_purge(db_path)
    assert proc.returncode == 0, proc.stderr
    assert snapshot(db_path) == before, "dry-run must write nothing"
    assert "totals: tasks=9 events=18 conversation_meta=9 skipped-nonterminal=0" in proc.stdout
    proc = run_purge(db_path, "--apply", "--manifest-dir", str(tmp_path / "m"))
    assert proc.returncode == 0, proc.stderr
    assert "verified: tasks=9/9 events=18/18 meta=9/9 OK" in proc.stdout
    conn = sqlite3.connect(db_path)
    after_ids = {r[0] for r in conn.execute("SELECT task_id FROM tasks").fetchall()}
    conn.close()
    assert after_ids == K6_KEEP, \
        f"extra={after_ids - K6_KEEP} missing={K6_KEEP - after_ids}"
    assert not (after_ids & D6_DELETE)


def test_t7_no_backup_no_delete(tmp_path):
    """If the backup cannot be written, the purge refuses (exit 2) and leaves
    every row in place. Proven by pointing --backup at a path INSIDE a regular
    file: the manifest writes fine, the backup's open() fails."""
    db_path = make_ledger(tmp_path)
    seed_world_2026(db_path)
    before = snapshot(db_path)
    not_a_dir = tmp_path / "i-am-a-file"
    not_a_dir.write_text("i am a file", encoding="utf-8")
    proc = run_purge(db_path, "--apply", "--manifest-dir", str(tmp_path / "m"),
                     "--backup", str(not_a_dir / "backup.jsonl"))
    assert proc.returncode == 2, (proc.returncode, proc.stdout, proc.stderr)
    assert "refusing: backup could not be written" in proc.stderr
    assert snapshot(db_path) == before, "a refused purge must delete nothing"


def test_t8_actionable_or_armed_watch_card_is_never_junk(tmp_path):
    """The guard for actionable cards (an input request) and armed-watch
    results (the app's keep text) runs BEFORE every family: whatever the skill
    or title says — even `pa run: ` — such a card is never selected."""
    db_path = make_ledger(tmp_path)
    seed_world_2026(db_path)
    insert_skill_task(db_path, "vi-e80000000001", skill="pa-delivery", state="done",
                      title="pa run: something the operator must answer", minutes_ago=110)
    insert_skill_task(db_path, "vi-e80000000002", skill="pa-delivery", state="done",
                      title="Lane silent: but Your background check finished", minutes_ago=100)
    insert_skill_task(db_path, "vi-e80000000003", skill="pa-notify", state="done",
                      title="Daily push failed", minutes_ago=90)
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt,"
            " status, created_at) VALUES ('ir-e1', 'vi-e80000000001', ?, 'confirm',"
            " 'Keep which one?', 'answered', ?)", (TENANT_ID, iso_at(110)))
        conn.execute(
            "INSERT INTO input_requests (request_id, task_id, tenant_id, kind, prompt,"
            " status, created_at) VALUES ('ir-e2', 'vi-e80000000003', ?, 'text',"
            " 'Type the answer', 'pending', ?)", (TENANT_ID, iso_at(90)))
    conn.close()
    proc = run_purge(db_path, "--apply", "--manifest-dir", str(tmp_path / "m"))
    assert proc.returncode == 0, proc.stderr
    # the three counterexample rows survive; the nine junk rows of the base world go
    assert "verified: tasks=9/9 events=18/18 meta=9/9 OK" in proc.stdout
    conn = sqlite3.connect(db_path)
    after_ids = {r[0] for r in conn.execute("SELECT task_id FROM tasks").fetchall()}
    conn.close()
    assert {"vi-e80000000001", "vi-e80000000002", "vi-e80000000003"} <= after_ids, \
        after_ids - K6_KEEP
    assert after_ids == K6_KEEP | {"vi-e80000000001", "vi-e80000000002", "vi-e80000000003"}


# ---------------------------------------------------------------------------
# Conversation mode (whole threads) — brief 01, 2026-12-06
# ---------------------------------------------------------------------------

# The 12 tables a conversation touches, in the script's ONE order (named
# literally here on purpose — a reordered THREAD_TABLES in the script must
# fail these tests).
THREAD_TABLES = ("tasks", "events", "input_requests", "attachment_download_tokens",
                 "followup_actions", "task_client_requests", "followups",
                 "conversation_meta", "conversation_notes", "conversation_notes_state",
                 "conversation_shares", "conversation_asks")


def snapshot_all(db_path: Path) -> dict:
    conn = sqlite3.connect(db_path)
    state = {}
    for table in THREAD_TABLES:
        state[table] = conn.execute(f"SELECT * FROM {table}").fetchall()
    conn.close()
    return state


def write_list(tmp_path: Path, *ids: str) -> Path:
    path = tmp_path / "list.txt"
    path.write_text("\n".join(ids) + "\n", encoding="utf-8")
    return path


def seed_thread_world(db_path: Path) -> None:
    """The thread world: A is a machine-rooted technical thread (machine card
    root + machine follow-up + the operator's reply); B is headless (no root
    task, no meta row); C is the operator's own conversation and D an
    unlisted technical thread — both must survive every test."""
    seed_tenant(db_path, TENANT_ID)
    insert_turn(db_path, "vi-a00000000001", conversation_id="vi-a00000000001",
                source="skill", skill="voice-inbox",
                text="24h soak check: dispatch durability", minutes_ago=600,
                events=2, with_meta=True, title="Soak check")
    insert_turn(db_path, "vi-a00000000002", conversation_id="vi-a00000000001",
                source="text", text="Automatic follow-up [cr-1]: soak",
                minutes_ago=590, system_origin=True)
    insert_turn(db_path, "vi-a00000000003", conversation_id="vi-a00000000001",
                source="voice", text="So is this check required?", minutes_ago=580)
    insert_turn(db_path, "vi-b0000000000b1", conversation_id="vi-b00000000002",
                source="text", text="Condition-gated resume [cr-2]",
                minutes_ago=570, system_origin=True)
    insert_turn(db_path, "vi-b0000000000b2", conversation_id="vi-b00000000002",
                source="text", text="Decisions on the nightly suggestions",
                minutes_ago=560, state="cancelled")
    insert_turn(db_path, "vi-c00000000001", conversation_id="vi-c00000000001",
                source="voice", text="Please debug this issue.", minutes_ago=550,
                with_meta=True, title="Debug")
    insert_turn(db_path, "vi-c00000000002", conversation_id="vi-c00000000001",
                source="text", text="and fix it then", minutes_ago=540)
    insert_turn(db_path, "vi-d00000000001", conversation_id="vi-d00000000001",
                source="skill", skill="pa-follow-up",
                text="Push-flow CI step inspects the wrong run", minutes_ago=530,
                with_meta=True, title="CI step")
    insert_dep_rows(db_path, "vi-a00000000001",
                    ["vi-a00000000001", "vi-a00000000002", "vi-a00000000003"])


def seed_refusal_world(db_path: Path) -> None:
    """One conversation per guard: a live turn, a pending input, a pin, an
    operator-rooted thread, and an unknown id with no rows at all."""
    seed_tenant(db_path, TENANT_ID)
    insert_turn(db_path, "vi-e10000000001", conversation_id="vi-e10000000001",
                source="skill", skill="voice-inbox", text="wave in flight",
                minutes_ago=500, with_meta=True, title="Live")
    insert_turn(db_path, "vi-e10000000002", conversation_id="vi-e10000000001",
                source="text", text="Resume the wave", minutes_ago=490,
                state="running")
    insert_turn(db_path, "vi-e20000000001", conversation_id="vi-e20000000001",
                source="skill", skill="voice-inbox", text="needs an answer",
                minutes_ago=480, with_meta=True, title="Ask")
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT INTO input_requests (request_id, task_id, tenant_id, kind,"
            " prompt, status, created_at) VALUES ('ir-e2', 'vi-e20000000001', ?,"
            " 'text', 'q', 'pending', ?)", (TENANT_ID, iso_at(480)))
    conn.close()
    insert_turn(db_path, "vi-e30000000001", conversation_id="vi-e30000000001",
                source="skill", skill="pa-follow-up", text="keep this",
                minutes_ago=470, with_meta=True, title="Pinned", pinned=True)
    insert_turn(db_path, "vi-e40000000001", conversation_id="vi-e40000000001",
                source="voice", text="Please debug this issue.", minutes_ago=460,
                with_meta=True, title="Debug")
    # vi-e50000000001 has no rows at all (unknown id).


T10_TOTALS = ("totals: conversations=2 tasks=5 events=6 input_requests=1 "
              "attachment_download_tokens=0 followup_actions=0 "
              "task_client_requests=1 followups=1 conversation_meta=1 "
              "conversation_notes=1 conversation_notes_state=1 "
              "conversation_shares=1 conversation_asks=0 refused=0")


def test_t10_thread_dry_run_deletes_nothing_and_prints_report(tmp_path):
    db_path = make_ledger(tmp_path)
    seed_thread_world(db_path)
    before = snapshot_all(db_path)
    proc = run_purge(db_path, "--conversations",
                     str(write_list(tmp_path, "vi-a00000000001", "vi-b00000000002")))
    assert proc.returncode == 0, proc.stderr
    assert snapshot_all(db_path) == before, "dry-run must write nothing"
    assert "DRY-RUN" in proc.stdout
    assert "conversations mode" in proc.stdout
    assert "APPLIED" not in proc.stdout
    assert proc.stdout.count(
        "vi-a00000000001  tasks=3  operator_turns=1  machine_turns=2") == 1
    assert proc.stdout.count(
        "title=Soak check  events=4 input_requests=1 followups=1 notes=1") == 1
    assert proc.stdout.count(
        "vi-b00000000002  tasks=2  operator_turns=1  machine_turns=1") == 1
    assert proc.stdout.count(
        "title=Condition-gated resume [cr-2]  events=2 input_requests=0 "
        "followups=0 notes=0") == 1
    assert proc.stdout.count(T10_TOTALS) == 1
    last = json.loads(proc.stdout.strip().splitlines()[-1])
    assert last == {
        "dry_run": True, "mode": "conversations", "conversations": 2,
        "refused": 0,
        "counts": {"tasks": 5, "events": 6, "input_requests": 1,
                   "attachment_download_tokens": 0, "followup_actions": 0,
                   "task_client_requests": 1, "followups": 1,
                   "conversation_meta": 1, "conversation_notes": 1,
                   "conversation_notes_state": 1, "conversation_shares": 1,
                   "conversation_asks": 0},
    }
    assert "manifest:" not in proc.stdout
    assert "vi-c00000000001" not in proc.stdout
    assert "vi-d00000000001" not in proc.stdout


def test_t11_thread_apply_deletes_the_whole_thread_and_nothing_else(tmp_path):
    db_path = make_ledger(tmp_path)
    seed_thread_world(db_path)
    manifest_dir = tmp_path / "manifests"
    proc = run_purge(db_path, "--apply", "--manifest-dir", str(manifest_dir),
                     "--conversations",
                     str(write_list(tmp_path, "vi-a00000000001", "vi-b00000000002")))
    assert proc.returncode == 0, proc.stderr
    conn = sqlite3.connect(db_path)
    remaining_tasks = {r[0] for r in conn.execute("SELECT task_id FROM tasks")}
    remaining_events = [r[0] for r in conn.execute("SELECT task_id FROM events")]
    remaining_meta = {r[0] for r in
                      conn.execute("SELECT conversation_id FROM conversation_meta")}
    conn.close()
    assert remaining_tasks == {"vi-c00000000001", "vi-c00000000002",
                               "vi-d00000000001"}
    assert len(remaining_events) == 3 and set(remaining_events) == remaining_tasks
    assert remaining_meta == {"vi-c00000000001", "vi-d00000000001"}
    after = snapshot_all(db_path)
    for table in THREAD_TABLES:
        if table in ("tasks", "events", "conversation_meta"):
            continue
        assert after[table] == [], f"{table} must be empty, got {after[table]}"
    assert "APPLIED" in proc.stdout
    assert ("verified: conversations=2/2 tasks=5/5 events=6/6 input_requests=1/1 "
            "attachment_download_tokens=0/0 followup_actions=0/0 "
            "task_client_requests=1/1 followups=1/1 conversation_meta=1/1 "
            "conversation_notes=1/1 conversation_notes_state=1/1 "
            "conversation_shares=1/1 conversation_asks=0/0 leftover=0 OK") \
        in proc.stdout
    assert len(list(manifest_dir.glob("purge-threads-manifest-*.json"))) == 1
    assert len(list(manifest_dir.glob("purge-threads-backup-*.jsonl"))) == 1
    assert not list(manifest_dir.glob("purge-manifest-*"))
    assert not list(manifest_dir.glob("purge-backup-*"))


def test_t12_thread_guards_refuse_with_a_reason(tmp_path):
    db_path = make_ledger(tmp_path)
    seed_thread_world(db_path)
    seed_refusal_world(db_path)
    proc = run_purge(db_path, "--conversations", str(write_list(
        tmp_path, "vi-e10000000001", "vi-e20000000001", "vi-e30000000001",
        "vi-e40000000001", "vi-e50000000001")))
    assert proc.returncode == 0, proc.stderr
    assert "refused (5):" in proc.stdout
    assert "  vi-e10000000001  live-task:vi-e10000000002:running" in proc.stdout
    assert "  vi-e20000000001  pending-input:vi-e20000000001" in proc.stdout
    assert "  vi-e30000000001  pinned" in proc.stdout
    assert "  vi-e40000000001  operator-thread" in proc.stdout
    assert "  vi-e50000000001  no-tasks" in proc.stdout
    assert "refused=5" in proc.stdout


def test_t12b_thread_apply_is_all_or_nothing(tmp_path):
    db_path = make_ledger(tmp_path)
    seed_thread_world(db_path)
    seed_refusal_world(db_path)
    before = snapshot_all(db_path)
    manifest_dir = tmp_path / "manifests"
    proc = run_purge(db_path, "--apply", "--manifest-dir", str(manifest_dir),
                     "--conversations",
                     str(write_list(tmp_path, "vi-a00000000001", "vi-e10000000001")))
    assert proc.returncode == 3, (proc.returncode, proc.stdout, proc.stderr)
    assert "nothing deleted" in proc.stderr
    assert snapshot_all(db_path) == before, "all-or-nothing: thread A must survive"
    assert not list(manifest_dir.glob("*")), "no file may be created on a refusal"


def test_t14_thread_backup_holds_every_row_and_refuses_without_one(tmp_path):
    db_path = make_ledger(tmp_path)
    seed_thread_world(db_path)
    manifest_dir = tmp_path / "manifests"
    proc = run_purge(db_path, "--apply", "--manifest-dir", str(manifest_dir),
                     "--conversations",
                     str(write_list(tmp_path, "vi-a00000000001", "vi-b00000000002")))
    assert proc.returncode == 0, proc.stderr
    backups = list(manifest_dir.glob("purge-threads-backup-*.jsonl"))
    assert len(backups) == 1, backups
    backed = [json.loads(line) for line in
              backups[0].read_text(encoding="utf-8").splitlines() if line.strip()]
    assert len(backed) == 2
    assert backed[0]["conversation_id"] == "vi-a00000000001"
    assert backed[1]["conversation_id"] == "vi-b00000000002"
    for line in backed:
        assert set(line["tables"]) == set(THREAD_TABLES)
    a = {t: len(rows) for t, rows in backed[0]["tables"].items()}
    assert a["tasks"] == 3 and a["events"] == 4 and a["input_requests"] == 1
    assert a["task_client_requests"] == 1 and a["followups"] == 1
    assert a["conversation_meta"] == 1 and a["conversation_notes"] == 1
    assert a["conversation_notes_state"] == 1 and a["conversation_shares"] == 1
    assert a["conversation_asks"] == 0 and a["attachment_download_tokens"] == 0
    assert a["followup_actions"] == 0
    b = {t: len(rows) for t, rows in backed[1]["tables"].items()}
    assert b["tasks"] == 2 and b["events"] == 2
    assert sum(v for t, v in b.items() if t not in ("tasks", "events")) == 0
    assert {r["task_id"] for r in backed[0]["tables"]["tasks"]} == {
        "vi-a00000000001", "vi-a00000000002", "vi-a00000000003"}
    manifests = list(manifest_dir.glob("purge-threads-manifest-*.json"))
    payload = json.loads(manifests[0].read_text(encoding="utf-8"))
    assert payload["counts"]["conversations"] == 2
    assert payload["counts"]["followups"] == 1

    # second part: an unwritable backup refuses the whole purge (exit 2)
    db_path2 = make_ledger(tmp_path / "world2")
    seed_thread_world(db_path2)
    proc = run_purge(db_path2, "--apply", "--manifest-dir", str(tmp_path / "m2"),
                     "--backup", str(tmp_path / "missing-dir" / "b.jsonl"),
                     "--conversations",
                     str(write_list(tmp_path / "world2", "vi-a00000000001")))
    assert proc.returncode == 2, (proc.returncode, proc.stdout, proc.stderr)
    assert "refusing: backup could not be written" in proc.stderr
    conn = sqlite3.connect(db_path2)
    a_tasks = {r[0] for r in conn.execute(
        "SELECT task_id FROM tasks WHERE conversation_id = 'vi-a00000000001'")}
    conn.close()
    assert a_tasks == {"vi-a00000000001", "vi-a00000000002", "vi-a00000000003"}


def test_t15_thread_list_file_rules(tmp_path):
    db_path = make_ledger(tmp_path)
    seed_thread_world(db_path)
    before = snapshot_all(db_path)
    # (a) a malformed id refuses before the ledger is even opened
    bad = tmp_path / "bad.txt"
    bad.write_text("vi-a00000000001\nvi-a0000000000x\n", encoding="utf-8")
    proc = run_purge(db_path, "--conversations", str(bad))
    assert proc.returncode == 2, (proc.returncode, proc.stdout, proc.stderr)
    assert "refusing:" in proc.stderr
    assert "not a conversation id" in proc.stderr
    assert snapshot_all(db_path) == before
    # (b) --conversations and --before are mutually exclusive (argparse exit 2)
    proc = run_purge(db_path, "--conversations",
                     str(write_list(tmp_path, "vi-a00000000001")),
                     "--before", "2026-11-17T00:00:00Z")
    assert proc.returncode == 2, (proc.returncode, proc.stdout)
    # (c) comments, blank lines and duplicates collapse to one conversation
    proc = run_purge(db_path, "--conversations",
                     str(write_list(tmp_path, "# comment", "",
                                    "vi-a00000000001", "vi-a00000000001")))
    assert proc.returncode == 0, proc.stderr
    last = json.loads(proc.stdout.strip().splitlines()[-1])
    assert last["conversations"] == 1


def test_t16_card_mode_never_orphans_a_thread(tmp_path):
    """A self-rooted card whose conversation grew another turn is that
    thread's FIRST message: the card mode now skips it and names it, so the
    rest of the thread can never be left headless."""
    db_path = make_ledger(tmp_path)
    seed_tenant(db_path, TENANT_ID)
    insert_skill_task(db_path, "vi-9000000000r1", skill="commit", state="done",
                      title="nightly commit landed", minutes_ago=300)
    insert_turn(db_path, "vi-9000000000s1", conversation_id="vi-9000000000r1",
                source="text", text="Automatic follow-up [cr-9]",
                minutes_ago=290, system_origin=True)
    insert_skill_task(db_path, "vi-9000000000r2", skill="commit", state="done",
                      title="lone commit landed", minutes_ago=280)
    proc = run_purge(db_path)
    assert proc.returncode == 0, proc.stderr
    assert "skipped-has-attached-turns (1):" in proc.stdout
    assert "  vi-9000000000r1  [commit]  nightly commit landed" in proc.stdout
    assert "family mechanical-receipt (1):" in proc.stdout
    assert "  vi-9000000000r2  [commit]  lone commit landed" in proc.stdout
    assert "skipped-has-attached-turns=1" in proc.stdout
    manifest_dir = tmp_path / "manifests"
    proc = run_purge(db_path, "--apply", "--manifest-dir", str(manifest_dir))
    assert proc.returncode == 0, proc.stderr
    conn = sqlite3.connect(db_path)
    after_tasks = {r[0] for r in conn.execute("SELECT task_id FROM tasks")}
    after_meta = {r[0] for r in
                  conn.execute("SELECT conversation_id FROM conversation_meta")}
    conn.close()
    assert {"vi-9000000000r1", "vi-9000000000s1"} <= after_tasks
    assert "vi-9000000000r1" in after_meta
    assert "vi-9000000000r2" not in after_tasks
    assert "vi-9000000000r2" not in after_meta
    manifests = list(manifest_dir.glob("purge-manifest-*.json"))
    payload = json.loads(manifests[0].read_text(encoding="utf-8"))
    assert payload["counts"]["skipped_has_attached"] == 1


def test_t17_thread_apply_holds_the_write_lock_from_guards_to_delete(tmp_path, monkeypatch):
    """The guards, the backup and the deletes run under ONE write lock: a row
    that reaches a listed conversation after the guards were read would be
    deleted without a backup copy."""
    db_path = make_ledger(tmp_path)
    seed_thread_world(db_path)
    monkeypatch.setenv("PA_HOME", str(db_path.parents[1]))
    monkeypatch.setenv("PA_VOICE_INBOX_TENANT", TENANT_ID)
    spec = importlib.util.spec_from_file_location("purge_under_test", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    seen = {}
    real_backup = mod.write_thread_backup

    def spy(path, conn, *args, **kwargs):
        seen["in_transaction_at_backup"] = conn.in_transaction
        return real_backup(path, conn, *args, **kwargs)

    mod.write_thread_backup = spy
    conn = mod.open_ledger()
    try:
        args = mod.parse_args(["--conversations", "list.txt", "--apply",
                               "--manifest-dir", str(tmp_path / "m")])
        rc = mod.run_thread_purge(conn, TENANT_ID,
                                  ["vi-a00000000001", "vi-b00000000002"], args)
    finally:
        conn.close()
    assert rc == 0
    assert seen["in_transaction_at_backup"] is True, \
        "the backup must be read inside the write transaction"
    remaining = {r[0] for r in sqlite3.connect(db_path).execute(
        "SELECT task_id FROM tasks WHERE conversation_id = 'vi-a00000000001'")}
    assert remaining == set()
