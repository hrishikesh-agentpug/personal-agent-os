#!/usr/bin/env python3
"""Machine-noise card gate (operator directive 2026-12-06, vi-1e1c4f1dfce2).

The real `scripts/machine_noise.py` classifier and the REAL
`task_complete.py --create` against a temp-PA_HOME ledger seeded with the real
schema (harness copied from tests/test_task_complete_create.py — copied, NOT
imported across files).

  T1  classifier table: every noise family named, every operator card kept
  T2  a noise card is NOT minted; exit 0; the ack carries suppressed + rule
  T3  operator cards are still minted
  T4  a suppressed homeless card never asks the routing brain where to file
  T5  the completion path (--task) is untouched by the gate
  T6  can-fail: with the gate switched off the same noise card IS minted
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
BODY = "Card body line one.\n\nCard body line two."

sys.path.insert(0, str(SCRIPTS))
import machine_noise  # noqa: E402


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
    conn.execute(
        "INSERT INTO tenants"
        " (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)"
        " VALUES (?, 42, -1001234567890, 'Operator', ?)", (TENANT_ID, iso_now()))
    conn.commit()
    conn.close()
    return db_path


def run_create(pa_home: Path, *argv: str, gate: str | None = "1") -> subprocess.CompletedProcess:
    env = {**os.environ, "PA_HOME": str(pa_home), "PA_NOTIFY_DISABLED": "1"}
    for key in ("PA_VOICE_INBOX_TENANT", "PA_OPERATOR_USER_ID", "PA_ROUTE_FILING_CMD"):
        env.pop(key, None)
    if gate is None:
        env.pop("PA_MACHINE_NOISE_GATE", None)
    else:
        env["PA_MACHINE_NOISE_GATE"] = gate
    return subprocess.run(
        [sys.executable, str(SCRIPTS / "task_complete.py"), "--create", *argv],
        capture_output=True, encoding="utf-8", errors="replace", env=env, timeout=60)


def out_json(proc: subprocess.CompletedProcess) -> dict:
    lines = [line for line in proc.stdout.strip().splitlines() if line.strip()]
    assert lines, f"no stdout: rc={proc.returncode} stderr={proc.stderr}"
    return json.loads(lines[-1])


def task_count(db_path: Path) -> int:
    conn = sqlite3.connect(db_path)
    try:
        return conn.execute("SELECT COUNT(*) FROM tasks").fetchone()[0]
    finally:
        conn.close()


def fetch_task(db_path: Path, task_id: str) -> dict:
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        row = conn.execute("SELECT * FROM tasks WHERE task_id = ?", (task_id,)).fetchone()
        return dict(row) if row is not None else {}
    finally:
        conn.close()


def test_t1_classifier_table():
    noise = [
        ("pa-notify", "Daily push failed 14 nights in a row", "machine-skill"),
        ("pa-notify", "Worker capability alerts", "machine-skill"),
        ("pa-notify", "Secrets backup uploaded", "machine-skill"),
        ("pa-notify", "Fitness DB backup uploaded", "machine-skill"),
        ("pa-notify", "test", "machine-skill"),
        ("pa-follow-up", "Land or discard: 51 file(s)", "machine-skill"),
        ("pa-follow-up", "Land or discard: 51 file(s)", "machine-skill"),
        ("pa-follow-up", "Land or discard: 1 file(s)", "machine-skill"),
        ("lane-progress-watch", "Scheduled check-in stopped: launch TOTP UI when app.js frees", "machine-skill"),
        ("lane-progress-watch", "Some background tasks are stalled", "machine-skill"),
        ("pa-lane-adoption", "A background job has no conversation to report into", "machine-skill"),
        ("pa-delivery", "Skill failed: commit", "machine-skill"),
        ("pa-delivery", "Lane silent: worker quiet 90 min", "machine-skill"),
        ("pa-bus", "Message from mac-session on the Mac (work)", "machine-skill"),
        ("coordination", "Condition-gated resume: mac-restructure-handover-report", "machine-skill"),
        ("cloud-gateway", "Condition-gated resume: cgw-morning-summary", "machine-skill"),
        ("self-improver-digest", "Your assistant applied 0 self-fixes in November 2026", "machine-skill"),
        ("ekadashi-guide", "pa run: ekadashi-guide", "run-receipt"),
        ("fitness-form-check", "pa run: fitness-form-check", "run-receipt"),
        ("fitness-sync", "pa run: fitness-sync", "run-receipt"),
        ("fitness-sync", "  pa run: fitness-sync  ", "run-receipt"),
        ("rate-limit-retrospective", "pa run: rate-limit-retrospective", "run-receipt"),
        ("daily-mail-brief", "pa run: daily-mail-brief", "run-receipt"),
        ("ekadashi-guide", "  pa run: ekadashi-guide  ", "run-receipt"),
        (" pa-notify ", "Worker capability alerts", "machine-skill"),
    ]
    for skill, title, rule in noise:
        assert machine_noise.classify(skill, title) == rule, (skill, title)
    keep = [
        ("pa-notify", "Reminder"),
        ("pa-notify", "Reminder: EKADASHI TOMORROW"),
        ("pa-notify", "Human-gated blocker alerts"),
        ("pa-notify", "daily-mail-brief: auth failure"),
        ("pa-notify", "Answer from the app conversation"),
        ("pa-notify", "BeepKart Follow-up: invoice pending"),
        ("pa-notify", "The inbox app may lose answers until it is rebuilt"),
        ("pa-follow-up", "Finish the two hand-written model lists"),
        ("pa-follow-up", "Repo restructure: Windows first wave"),
        ("credit-card-autopay-watchdog", "pa run: credit-card-autopay-watchdog"),
        ("credit-card-bills", "pa run: credit-card-bills"),
        ("portfolio-reports", "pa run: portfolio-reports"),
        ("hemir-invoice", "pa run: hemir-invoice"),
        ("monthly-account-transfers", "pa run: monthly-account-transfers"),
        ("itr-foreign-assets-check", "pa run: itr-foreign-assets-check"),
        ("brain-recheck", "pa run: brain-recheck"),
        ("worker-dispatch-disk-cascade-diagnostic", "pa run: worker-dispatch-disk-cascade-diagnostic"),
        ("add-dir-worker-scope-migration", "pa run: add-dir-worker-scope-migration"),
        ("pii-audit", "pa run: pii-audit"),
        ("daily-digest", "pa run: daily-digest"),
        ("weekly-ops-digest", "pa run: weekly-ops-digest"),
        ("pa-notify", "The family assistant is down"),
        ("pa-notify", "Release flow alarm: off-host not-started"),
        ("pa-notify", "Release flow alarm: disk below 8 GiB on mac"),
        ("pa-notify", "Release flow morning note: 2 item(s)"),
        ("pa-notify", "Release flow test page"),
        ("pa-notify", "Nightly release stopped: gate red"),
        ("pa-notify", "Nightly release skipped two nights: caps"),
        ("pa-notify", "Publication waiting over 24 hours: approval/mac/x"),
        ("pa-notify", "Public branch moved outside the flow: refs/heads/merge"),
        ("pa-notify", "Public repo rules changed: differ:bypass"),
        ("pa-delivery", "✅ Your background check finished"),
        ("pa-delivery", "Paired device signed in"),
        ("pa-delivery", "Daily mail brief · morning"),
        ("lane-progress-watch", "Lane silent: worker quiet — Your background check finished"),
        ("attention-card", "One tap needed on the computer"),
        ("attention-card", "pa run: anything at all"),
        ("daily-mail-brief", "Mail brief · morning 2026-12-06"),
        ("ekadashi-guide", "☀️ Utpanna Ekadashi Guide (Sri Vaishnava)"),
        ("fitness-form-check", "Form check · 2026-11-29"),
        ("doctor", "Doctor finished — what it found"),
        ("hemir-invoice", "Hemir invoice November 2026 — approval needed"),
        ("travel-butler", "Travel deal — Bangkok Christmas — decision"),
        ("monthly-account-transfers", "Account transfers · November 2026"),
        ("", "pa run: x"),
        ("fitness-sync", ""),
        (None, None),
    ]
    for skill, title in keep:
        assert machine_noise.classify(skill, title) is None, (skill, title)
    # the purge's extra rule never leaks into the writer gate
    assert machine_noise.classify_purge("self-improver", "Nightly review suggestions") == "legacy-skill"
    assert machine_noise.classify("self-improver", "Nightly review suggestions") is None
    assert machine_noise.classify_purge("daily-mail-brief", "Mail brief · morning") is None


def test_t2_noise_card_is_not_minted(tmp_path):
    db_path = make_ledger(tmp_path)
    proc = run_create(tmp_path, "--skill", "pa-notify", "--title",
                      "Daily push failed 14 nights in a row", "--short",
                      "The nightly push failed.", "--long", BODY, "--quiet")
    assert proc.returncode == 0, (proc.stdout, proc.stderr)
    ack = out_json(proc)
    assert ack == {"ok": True, "suppressed": "machine-noise", "rule": "machine-skill"}, ack
    assert "[INFO] --create: card not created — machine noise (machine-skill)" in proc.stderr
    assert task_count(db_path) == 0, "a noise card must leave no row"


def test_t3_operator_cards_are_still_minted(tmp_path):
    db_path = make_ledger(tmp_path)
    cases = [
        ("attention-card", "One tap needed on the computer"),
        ("pa-notify", "Reminder"),
        ("pa-notify", "Human-gated blocker alerts"),
        ("pa-notify", "The family assistant is down"),
        ("pa-notify", "daily-mail-brief: auth failure"),
        ("pa-notify", "BeepKart Follow-up: invoice pending"),
        ("pa-notify", "Release flow alarm: on-host no-terminal"),
        ("pa-notify", "Nightly release stopped: gate red"),
        ("credit-card-autopay-watchdog", "pa run: credit-card-autopay-watchdog"),
        ("daily-mail-brief", "Mail brief · morning 2026-12-06"),
        ("ekadashi-guide", "☀️ Utpanna Ekadashi Guide (Sri Vaishnava)"),
    ]
    for skill, title in cases:
        proc = run_create(tmp_path, "--skill", skill, "--title", title,
                          "--short", "Short lead.", "--long", BODY, "--quiet")
        assert proc.returncode == 0, (skill, proc.stdout, proc.stderr)
        ack = out_json(proc)
        assert ack.get("ok") is True and "suppressed" not in ack, (skill, ack)
        assert re.fullmatch(r"vi-[0-9a-f]{12}", ack.get("task_id", "")), (skill, ack)
        row = fetch_task(db_path, ack["task_id"])
        assert row.get("skill") == skill and row.get("request_text") == title, (skill, row)
        assert row.get("source") == "skill" and row.get("state") == "done", row
    assert task_count(db_path) == len(cases)


FAKE_BRAIN = '''import json, os, sys
path = sys.argv[sys.argv.index("--payload-file") + 1]
with open(path, encoding="utf-8") as fh:
    payload = json.load(fh)
with open(os.environ["FAKE_BRAIN_MARKER"], "a", encoding="utf-8") as fh:
    fh.write(json.dumps({"argv": sys.argv[1:], "payload": payload}) + "\\n")
print(os.environ.get("FAKE_BRAIN_REPLY", ""))
'''


def test_t4_suppressed_card_never_asks_the_routing_brain(tmp_path):
    db_path = make_ledger(tmp_path)
    (tmp_path / "config.yaml").write_text(
        "voice_inbox:\n  filing_placement: live\n", encoding="utf-8")
    fake = tmp_path / "fake_brain.py"
    fake.write_text(FAKE_BRAIN, encoding="utf-8")
    env = {**os.environ, "PA_HOME": str(tmp_path), "PA_NOTIFY_DISABLED": "1",
           "PA_ROUTE_FILING_CMD": json.dumps([sys.executable, str(fake)]),
           "FAKE_BRAIN_MARKER": str(tmp_path / "brain.jsonl")}
    for key in ("PA_VOICE_INBOX_TENANT", "PA_OPERATOR_USER_ID"):
        env.pop(key, None)
    proc = subprocess.run(
        [sys.executable, str(SCRIPTS / "task_complete.py"), "--create", "--skill",
         "pa-follow-up", "--title", "Land or discard: 3 file(s)", "--short",
         "Decide.", "--long", BODY, "--quiet"],
        capture_output=True, encoding="utf-8", errors="replace", env=env, timeout=60)
    assert proc.returncode == 0, (proc.stdout, proc.stderr)
    assert out_json(proc).get("suppressed") == "machine-noise"
    assert not (tmp_path / "brain.jsonl").exists(), "the filing ask must not run for a noise card"
    assert task_count(db_path) == 0


def test_t5_completion_path_is_untouched(tmp_path):
    db_path = make_ledger(tmp_path)
    ts = iso_now()
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text,"
            " state, routed_to, created_at, updated_at, conversation_id)"
            " VALUES ('vi-abcdefabcdef', ?, 'text', NULL, 'what is the pa-notify skill?',"
            " 'running', '0_74', ?, ?, 'vi-abcdefabcdef')", (TENANT_ID, ts, ts))
    conn.close()
    env = {**os.environ, "PA_HOME": str(tmp_path), "PA_NOTIFY_DISABLED": "1"}
    for key in ("PA_VOICE_INBOX_TENANT", "PA_OPERATOR_USER_ID"):
        env.pop(key, None)
    proc = subprocess.run(
        [sys.executable, str(SCRIPTS / "task_complete.py"), "--task", "vi-abcdefabcdef",
         "--summary", "### Answer\n\n- pa-notify and pa-follow-up are internal labels.\n\n- pa run: is a receipt.",
         "--short", "They are internal card labels."],
        capture_output=True, encoding="utf-8", errors="replace", env=env, timeout=60)
    assert proc.returncode == 0, (proc.stdout, proc.stderr)
    assert "suppressed" not in out_json(proc)
    assert fetch_task(db_path, "vi-abcdefabcdef").get("state") == "done"


def test_t6_can_fail_gate_off_the_same_card_is_minted(tmp_path):
    db_path = make_ledger(tmp_path)
    proc = run_create(tmp_path, "--skill", "pa-notify", "--title",
                      "Daily push failed 14 nights in a row", "--short",
                      "The nightly push failed.", "--long", BODY, "--quiet", gate="0")
    assert proc.returncode == 0, (proc.stdout, proc.stderr)
    assert "suppressed" not in out_json(proc)
    assert task_count(db_path) == 1, "with the gate off the card is minted — so T2 really tests the gate"


def test_t9_fitness_sync_receipt_is_noise_and_not_minted(tmp_path):
    """2026-12-06 operator ruling: the daily fitness sync receipt is useless. The
    gate blocks it; the weekly Form check card is still minted."""
    db_path = make_ledger(tmp_path)
    proc = run_create(tmp_path, "--skill", "fitness-sync", "--title",
                      "pa run: fitness-sync", "--short", "Synced.", "--long", BODY, "--quiet")
    assert proc.returncode == 0, (proc.stdout, proc.stderr)
    ack = out_json(proc)
    assert ack == {"ok": True, "suppressed": "machine-noise", "rule": "run-receipt"}, ack
    assert task_count(db_path) == 0, "the daily sync receipt must leave no row"
    proc = run_create(tmp_path, "--skill", "fitness-form-check", "--title",
                      "Form check · 2026-12-06", "--short", "On track.", "--long", BODY, "--quiet")
    assert proc.returncode == 0, (proc.stdout, proc.stderr)
    ack = out_json(proc)
    assert ack.get("ok") is True and "suppressed" not in ack, ack
    assert task_count(db_path) == 1, "the weekly Form check card is still minted"
