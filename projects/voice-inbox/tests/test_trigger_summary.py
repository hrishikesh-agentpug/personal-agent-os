#!/usr/bin/env python3
"""WP-L readable triggers (2026-11-06, plans/2026-11-06-readable-triggers-briefs).

The user-readable trigger summary on machine-originated turns: the WRITER half.
Every machine turn carries, next to the machine prompt it routes to a worker,
a plain human sentence saying WHAT IT IS and WHY — stored in the
`task.received` payload under `trigger`, never replacing `request_text`
(the worker-facing machine text stays untouched).

Two writers under test:

1. `create_conversation_task.py --trigger-summary` — the reminder-resume /
   watch-expiry / verification-turn writer. The trigger rides the
   `task.received` payload for `--origin system` only; an operator-origin call
   with a trigger is refused (operator turns show their own words).
2. `task_complete.py --create --machine-turn --trigger-summary` — the machine
   card writer (watch/lane-progress cards). Same payload key; the flag is
   refused without `--machine-turn`.

Both tests run the REAL scripts as subprocesses against a ledger built from
the extracted `LEDGER_SCHEMA_SQL`. Every test isolates under a per-test
`PA_HOME`; nothing touches the live `~/.pa`. The trigger sanitizer contract
(newlines collapsed, word-boundary truncate, never empty) is pinned here so
the renderer's "never ids or machine syntax" register holds.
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
TOPIC_KEY = "-1001234567890_1040"

sys.path.insert(0, str(HERE))
sys.path.insert(0, str(SCRIPTS))
import test_worker_scripts as sync  # noqa: E402 — schema extraction + seed_task, never re-copied


def iso_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def make_ledger(tmp_path: Path) -> Path:
    """Ledger from the SAME extracted schema SQL test_worker_scripts uses."""
    vi_dir = tmp_path / "voice-inbox"
    vi_dir.mkdir(parents=True)
    db_path = vi_dir / "ledger.sqlite"
    conn = sqlite3.connect(db_path)
    conn.execute("PRAGMA journal_mode = WAL")
    conn.executescript(sync.extract_schema_sql())
    conn.execute(f"PRAGMA user_version = {sync.extract_ledger_schema_version()}")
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


def seed_task(db_path: Path, task_id: str, request_text: str = "the original request",
              state: str = "routed", routed_to: str | None = None,
              conversation_id: str | None = None) -> None:
    sync.seed_task(db_path, task_id=task_id, state=state, request_text=request_text,
                   conversation_id=conversation_id, routed_to=routed_to)


def run_script(name: str, *argv: str, pa_home: Path) -> subprocess.CompletedProcess:
    env = {**os.environ, "PA_HOME": str(pa_home), "PA_NOTIFY_DISABLED": "1"}
    return subprocess.run(
        [sys.executable, str(SCRIPTS / name), *argv],
        capture_output=True, encoding="utf-8", errors="replace", env=env, timeout=90,
    )


def out_json(proc: subprocess.CompletedProcess) -> dict:
    lines = [line for line in proc.stdout.strip().splitlines() if line.strip()]
    assert lines, f"no stdout: rc={proc.returncode} stderr={proc.stderr}"
    return json.loads(lines[-1])


def fetch_events(db_path: Path, task_id: str, kind: str) -> list[dict]:
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        return [dict(row) for row in conn.execute(
            "SELECT * FROM events WHERE task_id = ? AND kind = ? ORDER BY event_id",
            (task_id, kind)).fetchall()]
    finally:
        conn.close()


def received_payload(db_path: Path, task_id: str) -> dict:
    events = fetch_events(db_path, task_id, "task.received")
    assert len(events) == 1
    return json.loads(events[0]["payload_json"])


def vi_id(pair: str) -> str:
    return "vi-" + pair * 6


TRIGGER = "Scheduled follow-up — the scroll fix is due its second check"


def test_twin_sanitizers_are_byte_equal():
    """The two writer twins share ONE sanitizer contract: the function text is
    byte-equal across create_conversation_task.py and task_complete.py (the
    repo's deliberate-copy doctrine — a drift here would make the two writers
    disagree about what a trigger line is)."""
    pattern = re.compile(r"def sanitize_trigger_summary\(.*?\n(?=\n\S)", re.S)
    texts = []
    for name in ("create_conversation_task.py", "task_complete.py"):
        text = (SCRIPTS / name).read_text(encoding="utf-8")
        match = pattern.search(text)
        assert match, f"sanitize_trigger_summary not found in {name}"
        texts.append(match.group(0).rstrip("\n"))
    assert texts[0] == texts[1], "the twin sanitizers drifted — edit BOTH together"


# ---------------------------------------------------------------------------
# create_conversation_task.py — the trigger rides the task.received payload
# ---------------------------------------------------------------------------


def test_ct1_trigger_rides_the_system_payload(tmp_path, monkeypatch):
    """--trigger-summary with the default --origin system: the payload carries
    `trigger` VERBATIM next to origin:"system"; request_text stays the machine
    prompt (both texts stored — contract 4)."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    root_id = vi_id("aa")
    seed_task(db_path, root_id, request_text="operator root ask", routed_to=None)

    prompt = "Condition-gated resume [cr-abc1234]: run python condition_resume.py check"
    proc = run_script("create_conversation_task.py", "--conversation-id", root_id,
                      "--text", prompt, "--trigger-summary", TRIGGER, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    result = out_json(proc)
    assert result["ok"] is True, result

    payload = received_payload(db_path, result["task_id"])
    assert payload.get("origin") == "system"
    assert payload.get("trigger") == TRIGGER

    row = sync.fetch_one(db_path, "SELECT request_text FROM tasks WHERE task_id = ?",
                         (result["task_id"],))
    assert row["request_text"] == prompt, "the machine prompt is unchanged in the row"


def test_ct2_no_trigger_no_key(tmp_path, monkeypatch):
    """Without --trigger-summary the payload gains NO trigger key — the
    renderer falls back to SYSTEM_TURN_LABEL (the pre-fix state)."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    root_id = vi_id("bb")
    seed_task(db_path, root_id, request_text="operator root ask", routed_to=None)

    proc = run_script("create_conversation_task.py", "--conversation-id", root_id,
                      "--text", "the machine prompt", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = received_payload(db_path, out_json(proc)["task_id"])
    assert payload.get("origin") == "system"
    assert "trigger" not in payload


def test_ct3_operator_origin_refuses_a_trigger(tmp_path, monkeypatch):
    """An operator-origin call with --trigger-summary is refused (exit 1):
    operator turns show their own words — a trigger there would be dead data
    pretending to be a label."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    root_id = vi_id("cc")
    seed_task(db_path, root_id, request_text="operator root ask", routed_to=None)

    proc = run_script("create_conversation_task.py", "--conversation-id", root_id,
                      "--text", "the operator's own message", "--origin", "operator",
                      "--trigger-summary", TRIGGER, pa_home=tmp_path)
    assert proc.returncode == 1, proc.stdout + proc.stderr
    result = out_json(proc)
    assert result["ok"] is False
    assert "trigger" in str(result.get("error", ""))


def test_ct4_trigger_is_sanitized(tmp_path, monkeypatch):
    """The sanitizer: newlines collapse to single spaces, edge whitespace
    strips, >300 chars truncates on a word boundary. The stored trigger is a
    single display-safe line."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    root_id = vi_id("dd")
    seed_task(db_path, root_id, request_text="operator root ask", routed_to=None)

    raw = "  line one\nline two\ttabbed  \n\n" + "word " * 120
    proc = run_script("create_conversation_task.py", "--conversation-id", root_id,
                      "--text", "the machine prompt", "--trigger-summary", raw,
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = received_payload(db_path, out_json(proc)["task_id"])
    trigger = payload.get("trigger")
    assert isinstance(trigger, str) and trigger
    assert "\n" not in trigger and "\t" not in trigger
    assert len(trigger) <= 300
    assert trigger.startswith("line one line two tabbed")


def test_ct5_trigger_cannot_be_blank(tmp_path, monkeypatch):
    """A whitespace-only --trigger-summary is stored as NOTHING (no key), the
    same as omitting it — never an empty string the renderer must guard."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    root_id = vi_id("ee")
    seed_task(db_path, root_id, request_text="operator root ask", routed_to=None)

    proc = run_script("create_conversation_task.py", "--conversation-id", root_id,
                      "--text", "the machine prompt", "--trigger-summary", "   \n  ",
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = received_payload(db_path, out_json(proc)["task_id"])
    assert "trigger" not in payload


# ---------------------------------------------------------------------------
# task_complete.py --create --machine-turn — the machine-card writer
# ---------------------------------------------------------------------------


CLEAR_TENANT_ENV = {"PA_VOICE_INBOX_TENANT": None, "PA_OPERATOR_USER_ID": None}


def seed_skill_card(db_path: Path) -> None:
    seed_tenant(db_path)


def test_tc1_machine_card_trigger_rides_the_payload(tmp_path, monkeypatch):
    """--create --machine-turn --trigger-summary: the card's task.received
    payload carries origin:"system" AND trigger; the title (request_text) is
    unchanged."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    for key, value in CLEAR_TENANT_ENV.items():
        monkeypatch.delenv(key, raising=False)
    db_path = make_ledger(tmp_path)
    seed_skill_card(db_path)

    proc = run_script("task_complete.py", "--create", "--skill", "wp-l-test",
                      "--title", "A background follow-up was closed without reporting",
                      "--short", "Short lead.",
                      "--long", "Body paragraph one.\n\nBody paragraph two.",
                      "--machine-turn", "--trigger-summary", TRIGGER,
                      "--home-topic", TOPIC_KEY,
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    result = out_json(proc)
    assert result.get("task_id", "").startswith("vi-")

    payload = received_payload(db_path, result["task_id"])
    assert payload.get("origin") == "system"
    assert payload.get("trigger") == TRIGGER


def test_tc2_machine_card_without_trigger_has_no_key(tmp_path, monkeypatch):
    """--create --machine-turn without --trigger-summary: origin:"system"
    still stamps, no trigger key lands (the renderer's SYSTEM_TURN_LABEL
    fallback shows)."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    for key, value in CLEAR_TENANT_ENV.items():
        monkeypatch.delenv(key, raising=False)
    db_path = make_ledger(tmp_path)
    seed_skill_card(db_path)

    proc = run_script("task_complete.py", "--create", "--skill", "wp-l-test",
                      "--title", "A background follow-up was closed without reporting",
                      "--short", "Short lead.",
                      "--long", "Body paragraph one.\n\nBody paragraph two.",
                      "--machine-turn", "--home-topic", TOPIC_KEY,
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = received_payload(db_path, out_json(proc)["task_id"])
    assert payload.get("origin") == "system"
    assert "trigger" not in payload


def test_tc3_trigger_summary_requires_machine_turn(tmp_path, monkeypatch):
    """--trigger-summary WITHOUT --machine-turn is an argparse error (exit 2):
    a visible card already shows its human title as the request text — a
    trigger there would be inert data lying about the turn's shape."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    for key, value in CLEAR_TENANT_ENV.items():
        monkeypatch.delenv(key, raising=False)
    db_path = make_ledger(tmp_path)
    seed_skill_card(db_path)

    proc = run_script("task_complete.py", "--create", "--skill", "wp-l-test",
                      "--title", "A visible delivery card",
                      "--short", "Short lead.",
                      "--long", "Body paragraph one.\n\nBody paragraph two.",
                      "--trigger-summary", TRIGGER, "--home-topic", TOPIC_KEY,
                      pa_home=tmp_path)
    assert proc.returncode == 2, proc.stdout + proc.stderr
    assert "--machine-turn" in (proc.stderr + proc.stdout)
