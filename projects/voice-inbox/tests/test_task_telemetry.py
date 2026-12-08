#!/usr/bin/env python3
"""`task_telemetry.py` suite — the worker-identity stamp (schema v15/v16).

Split out of test_worker_scripts.py for the 2026-09-22 provenance wave: the
`task.failed` kind gained the same env-stamp behavior `task.progress` already
had. Helpers are self-contained copies of the test_worker_scripts.py harness
(per the wave spec: copied, NOT imported across files). Every test isolates
runtime state under a per-test ``PA_HOME``; ``PA_NOTIFY_DISABLED=1`` is set by
``run_script`` for parity with the sibling suites.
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

sys.path.insert(0, str(SCRIPTS))
import task_telemetry  # noqa: E402  (T18: the hop-reason vocabulary twin pin)

TENANT_ID = "t-42"
CHAT_ID = -1001234567890
TASK_ID = "vi-" + "ab" * 6
REQUEST_TEXT = "Summarize the Q3 report"


# ---------------------------------------------------------------------------
# Harness (copied from tests/test_worker_scripts.py — self-contained per spec)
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
              request_text: str = REQUEST_TEXT) -> None:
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
            (task_id, TENANT_ID, request_text, state, iso_now(), iso_now(), task_id),
        )
    conn.close()


def make_case(tmp_path: Path, monkeypatch, task_state: str = "received") -> Path:
    """Fresh isolated PA_HOME with a seeded ledger + task."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_task(db_path, state=task_state)
    return db_path


def run_script(name: str, *argv: str, pa_home: Path,
                extra_env: dict[str, str | None] | None = None) -> subprocess.CompletedProcess:
    """`extra_env` overlays on top of the real environment; a `None` value
    deletes the key (used to prove behavior when a var is truly absent,
    regardless of whatever the host environment happens to carry). Inherited
    PA_WORKER_*/PA_ROUTING_* keys are dropped first (D13: attribution must
    come from the test's own extra_env, never the host shell)."""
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


def fetch_all(db_path: Path, sql: str, params: tuple = ()) -> list[dict]:
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        return [dict(row) for row in conn.execute(sql, params).fetchall()]
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# task.failed stamps the worker identity (2026-09-22: same rule task.progress
# already had — the env triple + resource land on the row when the worker's
# dispatch env carries PA_WORKER_RESOURCE).
# ---------------------------------------------------------------------------


def test_failed_event_stamps_worker_columns(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script(
        "task_telemetry.py", "--event", "task.failed", "--task", TASK_ID,
        "--reason", "the source site is unreachable", pa_home=tmp_path,
        extra_env={"PA_WORKER_RESOURCE": "topic--100_29",
                   "PA_WORKER_DISPATCH_ID": "a1b2c3d4e5f6",
                   "PA_WORKER_CLI": "agy",
                   "PA_WORKER_MODEL": "gemini-x",
                   "PA_WORKER_EFFORT": "high"})
    assert proc.returncode == 0, proc.stderr
    assert out_json(proc)["task_state"] == "failed"
    task = fetch_one(
        db_path,
        "SELECT worker_resource, worker_dispatch_id, worker_cli, worker_model,"
        " worker_effort FROM tasks WHERE task_id = ?",
        (TASK_ID,))
    assert task == {"worker_resource": "topic--100_29",
                    "worker_dispatch_id": "a1b2c3d4e5f6",
                    "worker_cli": "agy",
                    "worker_model": "gemini-x",
                    "worker_effort": "high"}


# ---------------------------------------------------------------------------
# `start` idempotency (2026-09-22): the dead-dispatch resurrection job
# (pa/src/lib/maintenance/jobs/voice-inbox-fallback.ts) re-dispatches a
# `running` task to a fresh worker whose route injection unconditionally
# opens with the bare `start` call — the prior (now-dead) worker already
# wrote its own "started" checkpoint, so a second bare `start` while running
# must not write a duplicate task.progress event (the PWA's work-log rendered
# two "Started" lines for the one checkpoint — vi-2bc2753aeef8).
# ---------------------------------------------------------------------------


def test_start_twice_while_running_does_not_duplicate_started_event(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    first = run_script("task_telemetry.py", "start", "--task", TASK_ID, pa_home=tmp_path)
    assert first.returncode == 0, first.stderr
    second = run_script("task_telemetry.py", "start", "--task", TASK_ID, pa_home=tmp_path)
    assert second.returncode == 0, second.stderr
    progress_events = fetch_all(
        db_path, "SELECT ref_id, payload_json FROM events WHERE task_id = ? AND kind = 'task.progress'",
        (TASK_ID,))
    assert len(progress_events) == 1
    assert json.loads(progress_events[0]["payload_json"]) == {"step": "started"}
    assert out_json(first)["ref_id"] == out_json(second)["ref_id"] == progress_events[0]["ref_id"]
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?", (TASK_ID,))["state"] == "running"


def test_identical_step_from_a_new_worker_posts_switch_and_own_line_and_stamps(tmp_path, monkeypatch):
    """Q3 (2026-10-30, D4/D9): the 526b042 contract (an identical step from a
    new worker writes NO event) is superseded — the switch line plus the new
    hop's own line now post, and the row still stamps hop 2. The dedup skips
    only a repeat from the SAME attributed worker (T9); the dedup-skips-only-
    the-insert invariant from regression 9b10745 (vi-449892c2c7b0) is kept."""
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    step = "Building the comparison table now"
    first = run_script(
        "task_telemetry.py", "start", "--task", TASK_ID, "--step", step, pa_home=tmp_path,
        extra_env={"PA_WORKER_RESOURCE": "topic--100_29", "PA_WORKER_CLI": "agy",
                   "PA_WORKER_DISPATCH_ID": "dispatch-hop1"})
    assert first.returncode == 0, first.stderr
    second = run_script(
        "task_telemetry.py", "start", "--task", TASK_ID, "--step", step, pa_home=tmp_path,
        extra_env={"PA_WORKER_RESOURCE": "topic--100_29", "PA_WORKER_CLI": "zclaude",
                   "PA_WORKER_DISPATCH_ID": "dispatch-hop2"})
    assert second.returncode == 0, second.stderr
    payloads = progress_payloads(db_path)
    assert payloads == [
        {"step": step, "worker": {"cli": "agy"}},
        {"step": "Another helper took over the work",
         "worker_switch": {"from": "agy", "to": "zclaude"},
         "worker": {"cli": "zclaude"}},
        {"step": step, "worker": {"cli": "zclaude"}},
    ]
    row = fetch_one(db_path, "SELECT worker_cli, worker_dispatch_id FROM tasks WHERE task_id = ?",
                    (TASK_ID,))
    assert row == {"worker_cli": "zclaude", "worker_dispatch_id": "dispatch-hop2"}


def test_start_then_real_progress_step_still_records_both(tmp_path, monkeypatch):
    """The idempotency guard only catches the bare `start` shorthand — an
    explicit progress step (real work, not a resurrection re-entry) always
    records its own line, even immediately after `start`."""
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    started = run_script("task_telemetry.py", "start", "--task", TASK_ID, pa_home=tmp_path)
    assert started.returncode == 0, started.stderr
    stepped = run_script(
        "task_telemetry.py", "progress", "--task", TASK_ID, "--step", "Reading the report",
        pa_home=tmp_path)
    assert stepped.returncode == 0, stepped.stderr
    progress_events = fetch_all(
        db_path, "SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.progress'"
        " ORDER BY event_id ASC", (TASK_ID,))
    assert [json.loads(row["payload_json"]) for row in progress_events] == [
        {"step": "started"}, {"step": "Reading the report"}]


def test_failed_event_without_resource_no_stamp(tmp_path, monkeypatch):
    """The stamp stays gated on PA_WORKER_RESOURCE — a task.failed without it
    leaves every worker column NULL (fail-open, never guessed)."""
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script(
        "task_telemetry.py", "--event", "task.failed", "--task", TASK_ID,
        "--reason", "the source site is unreachable", pa_home=tmp_path,
        extra_env={"PA_WORKER_RESOURCE": None,
                   "PA_WORKER_CLI": "agy",
                   "PA_WORKER_MODEL": "gemini-x",
                   "PA_WORKER_EFFORT": "high"})
    assert proc.returncode == 0, proc.stderr
    task = fetch_one(
        db_path,
        "SELECT worker_resource, worker_dispatch_id, worker_cli, worker_model,"
        " worker_effort FROM tasks WHERE task_id = ?",
        (TASK_ID,))
    assert task == {"worker_resource": None,
                    "worker_dispatch_id": None,
                    "worker_cli": None,
                    "worker_model": None,
                    "worker_effort": None}


# ---------------------------------------------------------------------------
# router_resume (schema v22, routing-brain-owns-dispatch 2026-10-19) — the
# serving turn's resume/fresh provenance word, stamped from PA_ROUTING_RESUME
# in the SAME single UPDATE as the rest of the provenance set.
# ---------------------------------------------------------------------------


def test_progress_stamps_router_resume_vocabulary(tmp_path, monkeypatch):
    """A word inside the closed five-word vocabulary records as-is; anything
    else (or absent env) is NOT the vocabulary, so it stores NULL (the
    router_confidence high/low pattern — fail-open, never invented)."""
    cases = [
        ("router-resume", "router-resume"),
        ("router-fresh", "router-fresh"),
        ("floor-resume", "floor-resume"),
        ("floor-fresh", "floor-fresh"),
        ("premise-failed", "premise-failed"),
        ("fresh", None),          # the raw answer word is NOT the provenance word
        ("router-fresh x", None)  # unambiguous invalid
    ]
    for i, (env_value, expected) in enumerate(cases):
        home = tmp_path / f"resume-{i}"
        db_path = make_case(home, monkeypatch, task_state="routed")
        proc = run_script(
            "task_telemetry.py", "start", "--task", TASK_ID, pa_home=home,
            extra_env={"PA_WORKER_RESOURCE": "topic--100_29",
                       "PA_ROUTING_RESUME": env_value})
        assert proc.returncode == 0, proc.stderr
        task = fetch_one(db_path, "SELECT router_resume FROM tasks WHERE task_id = ?", (TASK_ID,))
        assert task["router_resume"] == expected, f"env={env_value!r}"

    home_absent = tmp_path / "resume-absent"
    db_absent = make_case(home_absent, monkeypatch, task_state="routed")
    proc_absent = run_script(
        "task_telemetry.py", "start", "--task", TASK_ID, pa_home=home_absent,
        extra_env={"PA_WORKER_RESOURCE": "topic--100_29", "PA_ROUTING_RESUME": None})
    assert proc_absent.returncode == 0, proc_absent.stderr
    assert fetch_one(db_absent, "SELECT router_resume FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["router_resume"] is None


def test_progress_stamps_router_operator_select_vocabulary(tmp_path, monkeypatch):
    """PA_ROUTING_OPERATOR_SELECT (schema v24, operator model select
    2026-11-13) — whether the serving turn HONORED the operator's pick.
    Closed two-word vocabulary: 'operator' (it answered as asked) and
    'overridden' (something else answered). Anything else — or absent env —
    stores NULL (the router_resume pattern; fail-open, never invented)."""
    cases = [
        ("operator", "operator"),
        ("overridden", "overridden"),
        ("Operator", None),     # case-sensitive closed set
        ("served", None),       # a plausible-but-wrong word is NOT the vocabulary
        ("operator x", None),   # unambiguous invalid
    ]
    for i, (env_value, expected) in enumerate(cases):
        home = tmp_path / f"opselect-{i}"
        db_path = make_case(home, monkeypatch, task_state="routed")
        proc = run_script(
            "task_telemetry.py", "start", "--task", TASK_ID, pa_home=home,
            extra_env={"PA_WORKER_RESOURCE": "topic--100_29",
                       "PA_ROUTING_OPERATOR_SELECT": env_value})
        assert proc.returncode == 0, proc.stderr
        task = fetch_one(db_path, "SELECT router_operator_select FROM tasks WHERE task_id = ?", (TASK_ID,))
        assert task["router_operator_select"] == expected, f"env={env_value!r}"

    home_absent = tmp_path / "opselect-absent"
    db_absent = make_case(home_absent, monkeypatch, task_state="routed")
    proc_absent = run_script(
        "task_telemetry.py", "start", "--task", TASK_ID, pa_home=home_absent,
        extra_env={"PA_WORKER_RESOURCE": "topic--100_29", "PA_ROUTING_OPERATOR_SELECT": None})
    assert proc_absent.returncode == 0, proc_absent.stderr
    assert fetch_one(db_absent, "SELECT router_operator_select FROM tasks WHERE task_id = ?",
                     (TASK_ID,))["router_operator_select"] is None


def test_router_resume_rides_the_same_update_as_the_provenance_set(tmp_path, monkeypatch):
    """One progress event stamps worker_* + the router_* set + router_resume
    TOGETHER — the last-writer-wins rule reads them as one set."""
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    proc = run_script(
        "task_telemetry.py", "start", "--task", TASK_ID, pa_home=tmp_path,
        extra_env={"PA_WORKER_RESOURCE": "topic--100_29",
                   "PA_WORKER_DISPATCH_ID": "a1b2c3d4e5f6",
                   "PA_WORKER_CLI": "claude",
                   "PA_ROUTING_DECISION": "router",
                   "PA_ROUTING_RESUME": "floor-fresh"})
    assert proc.returncode == 0, proc.stderr
    task = fetch_one(
        db_path,
        "SELECT worker_resource, worker_dispatch_id, worker_cli, router_decision,"
        " router_resume FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task == {"worker_resource": "topic--100_29",
                    "worker_dispatch_id": "a1b2c3d4e5f6",
                    "worker_cli": "claude",
                    "router_decision": "router",
                    "router_resume": "floor-fresh"}


def test_router_resume_tolerates_a_ledger_without_the_column(tmp_path, monkeypatch):
    """The v22 column only exists once the SERVER has migrated the ledger.
    The stamp path must degrade to the pre-v22 UPDATE rather than crash the
    progress event on a missing column."""
    pre_v22_sql = re.sub(r"^.*\brouter_resume\s+TEXT.*\n", "", extract_schema_sql(), flags=re.M)
    pre_v22_sql = re.sub(r"^(  router_decline\s+TEXT),(\s*--[^\n]*)?$", r"\1\2",
                         pre_v22_sql, flags=re.M)
    assert "router_resume" not in pre_v22_sql
    assert "router_decline  TEXT" in pre_v22_sql  # the last column, no trailing comma

    monkeypatch.setenv("PA_HOME", str(tmp_path))
    vi_dir = tmp_path / "voice-inbox"
    vi_dir.mkdir(parents=True)
    db_path = vi_dir / "ledger.sqlite"
    conn = sqlite3.connect(db_path)
    conn.execute("PRAGMA journal_mode = WAL")
    conn.executescript(pre_v22_sql)
    conn.execute(f"PRAGMA user_version = {extract_ledger_schema_version()}")
    conn.commit()
    conn.close()
    seed_task(db_path, state="routed")

    proc = run_script(
        "task_telemetry.py", "start", "--task", TASK_ID, pa_home=tmp_path,
        extra_env={"PA_WORKER_RESOURCE": "topic--100_29",
                   "PA_ROUTING_RESUME": "router-resume"})
    assert proc.returncode == 0, proc.stderr
    task = fetch_one(db_path, "SELECT worker_resource, state FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["worker_resource"] == "topic--100_29"
    assert task["state"] == "running"


def test_router_resume_update_is_atomic_all_or_nothing(tmp_path, monkeypatch):
    """The provenance set lands in ONE UPDATE: the statement that writes
    worker_resource ALWAYS carries the resume word in the same SET list —
    never a follow-up UPDATE (a crash between two UPDATEs would half-record
    the set wherever the enclosing transaction commits the first half).

    Mechanism: a trigger aborts any UPDATE whose SET list names
    worker_resource while NEW.router_resume is NULL. Under the single-UPDATE
    code the one statement sets both (the env word is non-NULL), the trigger
    stays quiet, and the stamp lands. Under a split-UPDATE mutation the FIRST
    UPDATE names worker_resource with resume still NULL (it is only in the
    SECOND statement's SET list) — the trigger aborts the run and the
    assertions below fail. That asymmetry is the discrimination proof
    (2026-09-09: a check must be able to fail)."""
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    conn = sqlite3.connect(db_path)
    conn.execute(
        "CREATE TRIGGER fail_resume_split BEFORE UPDATE OF worker_resource ON tasks"
        " WHEN NEW.router_resume IS NULL"
        " BEGIN SELECT RAISE(ABORT, 'injected: worker_resource written without router_resume in the same UPDATE'); END")
    conn.commit()
    conn.close()

    proc = run_script(
        "task_telemetry.py", "start", "--task", TASK_ID, pa_home=tmp_path,
        extra_env={"PA_WORKER_RESOURCE": "topic--100_29",
                   "PA_WORKER_CLI": "claude",
                   "PA_ROUTING_DECISION": "router",
                   "PA_ROUTING_RESUME": "router-fresh"})
    # The single UPDATE carries both words, so the trigger never fires and
    # the whole provenance set lands together.
    assert proc.returncode == 0, (
        f"expected the resume word to ride the SAME UPDATE as worker_resource: "
        f"rc={proc.returncode} stderr={proc.stderr}")
    task = fetch_one(
        db_path,
        "SELECT worker_resource, worker_cli, router_decision, router_resume"
        " FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task == {"worker_resource": "topic--100_29", "worker_cli": "claude",
                    "router_decision": "router", "router_resume": "router-fresh"}

    # Sanity: with the trigger dropped the code is unchanged for resume-less
    # turns (the env-absent case stamps NULL, last-writer-wins as before).
    conn = sqlite3.connect(db_path)
    conn.execute("DROP TRIGGER fail_resume_split")
    conn.commit()
    conn.close()
    proc2 = run_script(
        "task_telemetry.py", "start", "--task", TASK_ID, pa_home=tmp_path,
        extra_env={"PA_WORKER_RESOURCE": "topic--100_29", "PA_ROUTING_RESUME": None})
    assert proc2.returncode == 0, proc2.stderr
    task2 = fetch_one(
        db_path,
        "SELECT worker_resource, router_resume FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task2 == {"worker_resource": "topic--100_29", "router_resume": None}


# ---------------------------------------------------------------------------
# Failover worker attribution + served-model provenance (2026-10-30, D3-D13).
# ENV fixtures: run_script strips inherited PA_WORKER_*/PA_ROUTING_*, so every
# attribution below arrives through extra_env explicitly. LANE is the free
# stack lane's own call form (WP-8 producer, D13).
# ---------------------------------------------------------------------------

ENV_A = {"PA_WORKER_RESOURCE": "topic--100_29-th8",
         "PA_WORKER_DISPATCH_ID": "aaaaaaaaaaa1",
         "PA_WORKER_CLI": "agy",
         "PA_WORKER_MODEL": "gemini-x",
         "PA_WORKER_EFFORT": "high"}
ENV_Z = {"PA_WORKER_RESOURCE": "topic--100_29-th8",
         "PA_WORKER_DISPATCH_ID": "bbbbbbbbbbb2",
         "PA_WORKER_CLI": "zclaude",
         "PA_WORKER_EFFORT": "medium",
         "PA_ROUTING_FAILOVERS": "1",
         "PA_ROUTING_HOP_FROM": "agy"}
LANE = ["--event", "task.progress", "--task", TASK_ID]


def progress_payloads(db_path: Path, task_id: str = TASK_ID) -> list[dict]:
    rows = fetch_all(
        db_path,
        "SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.progress'"
        " ORDER BY event_id ASC", (task_id,))
    return [json.loads(row["payload_json"]) for row in rows]


def switch_events(db_path: Path, task_id: str = TASK_ID) -> list[dict]:
    return [p for p in progress_payloads(db_path, task_id) if "worker_switch" in p]


def set_row(db_path: Path, **values) -> None:
    assigns = ", ".join(f"{k} = ?" for k in values)
    conn = sqlite3.connect(db_path)
    try:
        with conn:
            conn.execute(f"UPDATE tasks SET {assigns} WHERE task_id = ?",
                         (*values.values(), TASK_ID))
    finally:
        conn.close()


ROW_COLUMNS = ("worker_resource, worker_dispatch_id, worker_cli, worker_model,"
               " worker_effort, router_failovers")


def test_failover_start_posts_switch_own_started_line_and_stamps(tmp_path, monkeypatch):
    """T1: hop 2's start on a running task posts the switch line (failover
    copy, snapshotting hop 1's model/effort) then its own started line, and
    re-stamps the row (D4/D9)."""
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    first = run_script("task_telemetry.py", "start", "--task", TASK_ID,
                       pa_home=tmp_path, extra_env=ENV_A)
    assert first.returncode == 0, first.stderr
    second = run_script("task_telemetry.py", "start", "--task", TASK_ID,
                        pa_home=tmp_path, extra_env=ENV_Z)
    assert second.returncode == 0, second.stderr
    assert progress_payloads(db_path) == [
        {"step": "started", "worker": {"cli": "agy", "model": "gemini-x", "effort": "high"}},
        {"step": "The first helper stopped before finishing — another one picked the work up",
         "worker_switch": {"from": "agy", "to": "zclaude", "failover": True,
                           "from_model": "gemini-x", "from_effort": "high"},
         "worker": {"cli": "zclaude", "effort": "medium"}},
        {"step": "started", "worker": {"cli": "zclaude", "effort": "medium"}},
    ]
    row = fetch_one(db_path, f"SELECT {ROW_COLUMNS} FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert row == {"worker_resource": "topic--100_29-th8",
                   "worker_dispatch_id": "bbbbbbbbbbb2",
                   "worker_cli": "zclaude",
                   "worker_model": None,
                   "worker_effort": "medium",
                   "router_failovers": 1}


@pytest.mark.parametrize("reason,copy", [
    ("limit", "The first helper reached its usage limit, so another one is continuing"),
    ("signin", "The first helper needs signing in again, so another one is continuing"),
    ("credit", "The first helper ran out of credit, so another one is continuing"),
    ("busy", "The first helper was overloaded, so another one is continuing"),
])
def test_failover_reason_vocabulary(tmp_path, monkeypatch, reason, copy):
    """T2: PA_ROUTING_HOP_REASON inside the closed vocabulary picks the copy
    and stamps the switch's reason word."""
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    assert run_script("task_telemetry.py", "start", "--task", TASK_ID,
                      pa_home=tmp_path, extra_env=ENV_A).returncode == 0
    proc = run_script("task_telemetry.py", "start", "--task", TASK_ID, pa_home=tmp_path,
                      extra_env={**ENV_Z, "PA_ROUTING_HOP_REASON": reason})
    assert proc.returncode == 0, proc.stderr
    switches = switch_events(db_path)
    assert len(switches) == 1
    assert switches[0]["step"] == copy
    assert switches[0]["worker_switch"]["reason"] == reason


def test_failover_reason_outside_vocabulary_is_dropped(tmp_path, monkeypatch):
    """T3: anything outside the closed vocabulary (D6) yields the no-reason
    copy with no reason key — never guessed."""
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    assert run_script("task_telemetry.py", "start", "--task", TASK_ID,
                      pa_home=tmp_path, extra_env=ENV_A).returncode == 0
    proc = run_script("task_telemetry.py", "start", "--task", TASK_ID, pa_home=tmp_path,
                      extra_env={**ENV_Z, "PA_ROUTING_HOP_REASON": "exit:1"})
    assert proc.returncode == 0, proc.stderr
    switches = switch_events(db_path)
    assert len(switches) == 1
    assert switches[0]["step"] == "The first helper stopped before finishing — another one picked the work up"
    assert "reason" not in switches[0]["worker_switch"]


def test_worker_change_without_hop_from_is_neutral(tmp_path, monkeypatch):
    """T4: no PA_ROUTING_HOP_FROM -> the neutral copy, no failover key; the
    new hop still gets its own started line after a bare start."""
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    env_z_neutral = {k: v for k, v in ENV_Z.items() if not k.startswith("PA_ROUTING_")}
    assert run_script("task_telemetry.py", "start", "--task", TASK_ID,
                      pa_home=tmp_path, extra_env=ENV_A).returncode == 0
    proc = run_script("task_telemetry.py", "start", "--task", TASK_ID,
                      pa_home=tmp_path, extra_env=env_z_neutral)
    assert proc.returncode == 0, proc.stderr
    payloads = progress_payloads(db_path)
    assert payloads == [
        {"step": "started", "worker": {"cli": "agy", "model": "gemini-x", "effort": "high"}},
        {"step": "Another helper took over the work",
         "worker_switch": {"from": "agy", "to": "zclaude",
                           "from_model": "gemini-x", "from_effort": "high"},
         "worker": {"cli": "zclaude", "effort": "medium"}},
        {"step": "started", "worker": {"cli": "zclaude", "effort": "medium"}},
    ]


def test_switch_written_once_per_pair(tmp_path, monkeypatch):
    """T5: after the failover, a same-worker bare start and a further progress
    add no second switch and no second started line for hop 2."""
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    assert run_script("task_telemetry.py", "start", "--task", TASK_ID,
                      pa_home=tmp_path, extra_env=ENV_A).returncode == 0
    assert run_script("task_telemetry.py", "start", "--task", TASK_ID,
                      pa_home=tmp_path, extra_env=ENV_Z).returncode == 0
    assert run_script("task_telemetry.py", "start", "--task", TASK_ID,
                      pa_home=tmp_path, extra_env=ENV_Z).returncode == 0
    assert run_script("task_telemetry.py", "progress", "--task", TASK_ID,
                      "--step", "Reading", pa_home=tmp_path,
                      extra_env=ENV_Z).returncode == 0
    assert len(switch_events(db_path)) == 1
    started_z = [p for p in progress_payloads(db_path)
                 if p["step"] == "started" and p.get("worker", {}).get("cli") == "zclaude"]
    assert len(started_z) == 1


def test_no_switch_on_the_routed_entry(tmp_path, monkeypatch):
    """T6: the routed->running entry never writes a switch, even when the
    fixture row already names a worker cli (D4)."""
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    set_row(db_path, worker_cli="agy")
    proc = run_script("task_telemetry.py", "start", "--task", TASK_ID,
                      pa_home=tmp_path, extra_env=ENV_Z)
    assert proc.returncode == 0, proc.stderr
    payloads = progress_payloads(db_path)
    assert len(payloads) == 1 and payloads[0]["step"] == "started"


def test_no_switch_when_stored_cli_null(tmp_path, monkeypatch):
    """T7: a running row with no stored cli is not a worker change."""
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_telemetry.py", "start", "--task", TASK_ID,
                      pa_home=tmp_path, extra_env=ENV_A)
    assert proc.returncode == 0, proc.stderr
    payloads = progress_payloads(db_path)
    assert len(payloads) == 1 and "worker_switch" not in payloads[0]


def test_odd_stored_cli_shape_writes_no_switch_but_stamps(tmp_path, monkeypatch):
    """T8: a stored cli outside WORKER_NAME_RE is never rendered into a
    switch line; the row still re-stamps."""
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    set_row(db_path, worker_cli="x y;z")
    proc = run_script("task_telemetry.py", "start", "--task", TASK_ID,
                      pa_home=tmp_path, extra_env=ENV_A)
    assert proc.returncode == 0, proc.stderr
    assert switch_events(db_path) == []
    row = fetch_one(db_path, "SELECT worker_cli FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert row == {"worker_cli": "agy"}


def test_duplicate_step_same_worker_one_event_second_ref_reused(tmp_path, monkeypatch):
    """T9 (D7): the identical step from the SAME attributed worker writes no
    second event — the second call reuses the first's ref — while the
    identity UPDATE still stamps the latest dispatch."""
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    assert run_script("task_telemetry.py", "start", "--task", TASK_ID,
                      pa_home=tmp_path, extra_env=ENV_A).returncode == 0
    first = run_script("task_telemetry.py", "progress", "--task", TASK_ID,
                       "--step", "Reading", pa_home=tmp_path, extra_env=ENV_A)
    assert first.returncode == 0, first.stderr
    second = run_script("task_telemetry.py", "progress", "--task", TASK_ID,
                        "--step", "Reading", pa_home=tmp_path,
                        extra_env={**ENV_A, "PA_WORKER_DISPATCH_ID": "aaaaaaaaaaa2"})
    assert second.returncode == 0, second.stderr
    assert out_json(second)["ref_id"] == out_json(first)["ref_id"]
    readings = [p for p in progress_payloads(db_path) if p["step"] == "Reading"]
    assert len(readings) == 1
    row = fetch_one(db_path, "SELECT worker_dispatch_id FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert row == {"worker_dispatch_id": "aaaaaaaaaaa2"}


def test_same_text_from_a_new_worker_posts_with_switch(tmp_path, monkeypatch):
    """T10: the same step text from ANOTHER hop is not a duplicate (D7) — it
    posts the switch line plus the new hop's own line."""
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    step = "Building the delivery shortlist"
    assert run_script("task_telemetry.py", "start", "--task", TASK_ID, "--step", step,
                      pa_home=tmp_path, extra_env=ENV_A).returncode == 0
    proc = run_script("task_telemetry.py", "progress", "--task", TASK_ID, "--step", step,
                      pa_home=tmp_path, extra_env=ENV_Z)
    assert proc.returncode == 0, proc.stderr
    payloads = progress_payloads(db_path)
    assert [p["step"] for p in payloads] == [step,
                                             "The first helper stopped before finishing — another one picked the work up",
                                             step]
    assert "worker_switch" in payloads[1]


def test_unattributed_identical_step_dedups(tmp_path, monkeypatch):
    """T11 (B8 lane case kept): an unattributed caller's identical step twice
    still dedups to one event."""
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    assert run_script("task_telemetry.py", "start", "--task", TASK_ID,
                      pa_home=tmp_path).returncode == 0
    assert run_script("task_telemetry.py", "progress", "--task", TASK_ID,
                      "--step", "Reading", pa_home=tmp_path).returncode == 0
    assert run_script("task_telemetry.py", "progress", "--task", TASK_ID,
                      "--step", "Reading", pa_home=tmp_path).returncode == 0
    readings = [p for p in progress_payloads(db_path) if p["step"] == "Reading"]
    assert len(readings) == 1


def test_attribution_needs_both_resource_and_cli(tmp_path, monkeypatch):
    """T12 (D3): the payload.worker gate is resource AND cli; the row stamp
    keeps its own resource-only gate."""
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    proc = run_script("task_telemetry.py", "start", "--task", TASK_ID, pa_home=tmp_path,
                      extra_env={"PA_WORKER_RESOURCE": "topic--100_29-th8",
                                 "PA_WORKER_CLI": None})
    assert proc.returncode == 0, proc.stderr
    assert "worker" not in progress_payloads(db_path)[0]
    row = fetch_one(db_path, "SELECT worker_resource, worker_cli FROM tasks WHERE task_id = ?",
                    (TASK_ID,))
    assert row == {"worker_resource": "topic--100_29-th8", "worker_cli": None}

    home2 = tmp_path / "cli-only"
    db_path2 = make_case(home2, monkeypatch, task_state="routed")
    proc2 = run_script("task_telemetry.py", "start", "--task", TASK_ID, pa_home=home2,
                       extra_env={"PA_WORKER_RESOURCE": None,
                                  "PA_WORKER_CLI": "agy"})
    assert proc2.returncode == 0, proc2.stderr
    assert "worker" not in progress_payloads(db_path2)[0]
    row2 = fetch_one(db_path2, "SELECT worker_resource, worker_cli FROM tasks WHERE task_id = ?",
                     (TASK_ID,))
    assert row2 == {"worker_resource": None, "worker_cli": None}


def test_failed_event_carries_worker(tmp_path, monkeypatch):
    """T13 (D3): task.failed attribution, model/effort as declared in env."""
    db_path = make_case(tmp_path, monkeypatch, task_state="running")
    proc = run_script("task_telemetry.py", "--event", "task.failed", "--task", TASK_ID,
                      "--reason", "the source site is unreachable", pa_home=tmp_path,
                      extra_env=ENV_A)
    assert proc.returncode == 0, proc.stderr
    failed = fetch_one(db_path, "SELECT payload_json FROM events WHERE task_id = ?"
                                " AND kind = 'task.failed'", (TASK_ID,))
    assert json.loads(failed["payload_json"]) == {
        "reason": "the source site is unreachable",
        "worker": {"cli": "agy", "model": "gemini-x", "effort": "high"}}


def test_neutral_ping_pong_switches_bounded(tmp_path, monkeypatch):
    """T14 (D4): neutral changes are bounded once per (from, to) pair — an
    agy<->zclaude alternation yields exactly two switch events."""
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    env_z_neutral = {k: v for k, v in ENV_Z.items() if not k.startswith("PA_ROUTING_")}
    assert run_script("task_telemetry.py", "start", "--task", TASK_ID,
                      pa_home=tmp_path, extra_env=ENV_A).returncode == 0
    for i, env in enumerate((ENV_A, env_z_neutral, ENV_A, env_z_neutral)):
        proc = run_script("task_telemetry.py", "progress", "--task", TASK_ID,
                          "--step", f"step {i}", pa_home=tmp_path, extra_env=env)
        assert proc.returncode == 0, proc.stderr
    switches = switch_events(db_path)
    assert [(s["worker_switch"]["from"], s["worker_switch"]["to"]) for s in switches] == [
        ("agy", "zclaude"), ("zclaude", "agy")]


def test_served_model_same_hop_keep_and_switch_snapshot(tmp_path, monkeypatch):
    """T15 (D9/D12): served-model records the run's model raw, row-only; a
    same-hop progress keeps it; a new hop's start snapshots it as from_model
    and overwrites the row."""
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    assert run_script("task_telemetry.py", "start", "--task", TASK_ID,
                      pa_home=tmp_path, extra_env=ENV_Z).returncode == 0
    events_before = len(progress_payloads(db_path))
    served = run_script("task_telemetry.py", "served-model", "--task", TASK_ID,
                        "--model", "glm-5.3-flash[1m]", pa_home=tmp_path, extra_env=ENV_Z)
    assert served.returncode == 0, served.stderr
    assert out_json(served) == {"ok": True, "task_id": TASK_ID,
                                "kind": "served-model", "updated": True}
    row = fetch_one(db_path, "SELECT worker_model FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert row == {"worker_model": "glm-5.3-flash[1m]"}
    assert len(progress_payloads(db_path)) == events_before  # row-only, no event

    # Same-hop progress (no model env) must NOT overwrite the served model.
    assert run_script("task_telemetry.py", "progress", "--task", TASK_ID,
                      "--step", "Reading", pa_home=tmp_path,
                      extra_env={**ENV_Z, "PA_WORKER_MODEL": None}).returncode == 0
    row = fetch_one(db_path, "SELECT worker_model FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert row == {"worker_model": "glm-5.3-flash[1m]"}

    # Hop 3: the switch snapshots the served model; the row takes hop 3's pin.
    env_h3 = {"PA_WORKER_RESOURCE": "topic--100_29-th8",
              "PA_WORKER_DISPATCH_ID": "cccccccccc3",
              "PA_WORKER_CLI": "claude",
              "PA_WORKER_MODEL": "opus-x",
              "PA_WORKER_EFFORT": "high",
              "PA_ROUTING_FAILOVERS": "2",
              "PA_ROUTING_HOP_FROM": "zclaude"}
    proc = run_script("task_telemetry.py", "start", "--task", TASK_ID,
                      pa_home=tmp_path, extra_env=env_h3)
    assert proc.returncode == 0, proc.stderr
    switches = switch_events(db_path)
    assert switches[-1]["worker_switch"]["from_model"] == "glm-5.3-flash[1m]"
    row = fetch_one(db_path, "SELECT worker_model FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert row == {"worker_model": "opus-x"}


def test_served_model_mismatched_dispatch_is_advisory_noop(tmp_path, monkeypatch):
    """T16: the gate is resource + dispatch + cli matching the row's current
    hop; a mismatch exits 0 with updated false and the row unchanged."""
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    assert run_script("task_telemetry.py", "start", "--task", TASK_ID,
                      pa_home=tmp_path, extra_env=ENV_Z).returncode == 0
    served = run_script("task_telemetry.py", "served-model", "--task", TASK_ID,
                        "--model", "glm-5.3-flash[1m]", pa_home=tmp_path,
                        extra_env={**ENV_A, "PA_WORKER_MODEL": None})
    assert served.returncode == 0, served.stderr
    assert out_json(served)["updated"] is False
    row = fetch_one(db_path, "SELECT worker_model FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert row == {"worker_model": None}


@pytest.mark.parametrize("bad_model", ["bad\nmodel", "x" * 121])
def test_served_model_rejects_an_invalid_model(tmp_path, monkeypatch, bad_model):
    """T17: a control character or an over-cap model is refused (exit 1),
    row unchanged."""
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    assert run_script("task_telemetry.py", "start", "--task", TASK_ID,
                      pa_home=tmp_path, extra_env=ENV_Z).returncode == 0
    served = run_script("task_telemetry.py", "served-model", "--task", TASK_ID,
                        "--model", bad_model, pa_home=tmp_path, extra_env=ENV_Z)
    assert served.returncode == 1, served.stdout
    row = fetch_one(db_path, "SELECT worker_model FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert row == {"worker_model": None}


def test_hop_reason_vocabulary_matches_pa_twin():
    """T18 (FT12 twin): python's closed reason vocabulary is exactly pa's
    HOP_REASON_WORDS (pa/src/lib/routing-provenance.ts)."""
    assert sorted(task_telemetry.HOP_REASON_STEPS) == sorted(
        ["limit", "signin", "credit", "busy"])


def test_sub_worker_call_ignores_leaked_launcher_env(tmp_path, monkeypatch):
    """T19/T19b (D13, R16 witness): a lane call re-injecting its launcher's
    env must not take the hop's identity nor re-stamp the row. The contrast
    call WITHOUT the flags proves the assertions can fail: an env-attributed
    call IS a hop call (D4)."""
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    assert run_script("task_telemetry.py", "start", "--task", TASK_ID,
                      pa_home=tmp_path, extra_env=ENV_A).returncode == 0
    assert run_script("task_telemetry.py", "start", "--task", TASK_ID,
                      pa_home=tmp_path, extra_env=ENV_Z).returncode == 0
    row_before = fetch_one(db_path, f"SELECT {ROW_COLUMNS} FROM tasks WHERE task_id = ?",
                           (TASK_ID,))
    assert row_before["worker_dispatch_id"] == "bbbbbbbbbbb2"

    step = "Building: x is underway on the background build lane."
    proc = run_script("task_telemetry.py", *LANE, "--step", step,
                      "--sub-worker-run=run-1", "--sub-worker-cli=kilo",
                      "--sub-worker-model=kilo/m1:free",
                      pa_home=tmp_path, extra_env=ENV_A)
    assert proc.returncode == 0, proc.stderr
    payloads = progress_payloads(db_path)
    assert payloads[-1] == {"step": step,
                            "sub_worker": {"run": "run-1", "cli": "kilo",
                                           "model": "kilo/m1:free"}}
    row_after = fetch_one(db_path, f"SELECT {ROW_COLUMNS} FROM tasks WHERE task_id = ?",
                          (TASK_ID,))
    assert row_after == row_before
    switches = switch_events(db_path)
    assert len(switches) == 1
    assert switches[0]["worker_switch"]["from"] == "agy"
    assert switches[0]["worker_switch"]["to"] == "zclaude"

    # T19b — the known-bad contrast: the same call without the flags.
    proc2 = run_script("task_telemetry.py", *LANE, "--step", step,
                       pa_home=tmp_path, extra_env=ENV_A)
    assert proc2.returncode == 0, proc2.stderr
    row_after2 = fetch_one(db_path, f"SELECT {ROW_COLUMNS} FROM tasks WHERE task_id = ?",
                           (TASK_ID,))
    assert row_after2["worker_dispatch_id"] == "aaaaaaaaaaa1"
    switches2 = switch_events(db_path)
    assert len(switches2) == 2
    # The row (still hop 2, effort medium, no model) snapshots into the
    # neutral switch per D4.
    assert switches2[1]["worker_switch"] == {"from": "zclaude", "to": "agy",
                                             "from_effort": "medium"}


@pytest.mark.parametrize("flags,expected", [
    (["--sub-worker-run=run-1"], {"run": "run-1"}),
    (["--sub-worker-run=run-1", "--sub-worker-cli=kgzclaude"],
     {"run": "run-1", "cli": "kgzclaude"}),
    (["--sub-worker-run=run-1", "--sub-worker-cli=x y"], {"run": "run-1"}),
    (["--sub-worker-run=run-1", "--sub-worker-cli=kilo",
      "--sub-worker-model=bad\x01model"], {"run": "run-1", "cli": "kilo"}),
    (["--sub-worker-run="], None),
    (["--sub-worker-run=" + "r" * 121], None),
    # WP-H (uniform lane lines, 2026-11-05): the run-level skipped summary —
    # valid entries ride, junk entries drop, all-junk stays bare, the cap is
    # the LAST 3, duplicates collapse, and it never coexists with cli/model.
    (["--sub-worker-run=run-1",
      "--sub-worker-skipped=kilo/kilo/m1:free,opencode/opencode/space-bunny-free"],
     {"run": "run-1", "skipped": ["kilo/kilo/m1:free", "opencode/opencode/space-bunny-free"]}),
    (["--sub-worker-run=run-1", "--sub-worker-skipped= no-slash ,kilo/kilo/m1"],
     {"run": "run-1", "skipped": ["kilo/kilo/m1"]}),
    (["--sub-worker-run=run-1", "--sub-worker-skipped=junk,x"], {"run": "run-1"}),
    (["--sub-worker-run=run-1",
      "--sub-worker-skipped=kilo/a,kilo/b,kilo/c,kilo/d"],
     {"run": "run-1", "skipped": ["kilo/b", "kilo/c", "kilo/d"]}),
    (["--sub-worker-run=run-1", "--sub-worker-skipped=kilo/m,kilo/m,kilo/n"],
     {"run": "run-1", "skipped": ["kilo/m", "kilo/n"]}),
])
def test_sub_worker_attribution_shapes(tmp_path, monkeypatch, flags, expected):
    """T20 (D13): a wrong-shape value is dropped, never guessed — a bad cli
    drops the model too, a bad run drops the whole key (and presence alone
    switches the caller's env off, leaving the row untouched)."""
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    assert run_script("task_telemetry.py", "start", "--task", TASK_ID,
                      pa_home=tmp_path, extra_env=ENV_Z).returncode == 0
    row_before = fetch_one(db_path, f"SELECT {ROW_COLUMNS} FROM tasks WHERE task_id = ?",
                           (TASK_ID,))
    proc = run_script("task_telemetry.py", *LANE, "--step", "Lane step.", *flags,
                      pa_home=tmp_path, extra_env=ENV_A)
    assert proc.returncode == 0, proc.stderr
    payloads = progress_payloads(db_path)
    if expected is None:
        assert payloads[-1] == {"step": "Lane step."}
        assert fetch_one(db_path, f"SELECT {ROW_COLUMNS} FROM tasks WHERE task_id = ?",
                         (TASK_ID,)) == row_before
    else:
        assert payloads[-1] == {"step": "Lane step.", "sub_worker": expected}


def test_sub_worker_dedup_keys_on_run_cli_model(tmp_path, monkeypatch):
    """T21 (D7+D13): consecutive lane lines dedup only on (step, run, cli,
    model) — a different candidate posts, and a hop line between two lane
    lines never merges them."""
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    assert run_script("task_telemetry.py", "start", "--task", TASK_ID,
                      pa_home=tmp_path, extra_env=ENV_Z).returncode == 0
    base = ["--step", "Building.", "--sub-worker-run=run-1",
            "--sub-worker-cli=kilo", "--sub-worker-model=kilo/m1"]
    first = run_script("task_telemetry.py", *LANE, *base, pa_home=tmp_path, extra_env=ENV_A)
    assert first.returncode == 0, first.stderr
    second = run_script("task_telemetry.py", *LANE, *base, pa_home=tmp_path, extra_env=ENV_A)
    assert second.returncode == 0, second.stderr
    assert out_json(second)["ref_id"] == out_json(first)["ref_id"]

    third = run_script("task_telemetry.py", *LANE, "--step", "Building.",
                       "--sub-worker-run=run-1", "--sub-worker-cli=kilo",
                       "--sub-worker-model=kilo/m2", pa_home=tmp_path, extra_env=ENV_A)
    assert third.returncode == 0, third.stderr
    assert out_json(third)["ref_id"] != out_json(first)["ref_id"]

    hop = run_script("task_telemetry.py", "progress", "--task", TASK_ID,
                     "--step", "Building.", pa_home=tmp_path, extra_env=ENV_Z)
    assert hop.returncode == 0, hop.stderr
    sub_again = run_script("task_telemetry.py", *LANE, *base, pa_home=tmp_path, extra_env=ENV_A)
    assert sub_again.returncode == 0, sub_again.stderr
    assert out_json(sub_again)["ref_id"] not in (
        out_json(first)["ref_id"], out_json(hop)["ref_id"])

    payloads = progress_payloads(db_path)
    sub_lines = [p for p in payloads if "sub_worker" in p]
    assert [(p["sub_worker"]["model"],) for p in sub_lines] == [("kilo/m1",), ("kilo/m2",), ("kilo/m1",)]
    hops = [p for p in payloads if "sub_worker" not in p and p["step"] == "Building."]
    assert len(hops) == 1


@pytest.mark.parametrize("argv", [
    ["start", "--sub-worker-run=r"],
    ["--event", "task.failed", "--reason", "r", "--sub-worker-run=r"],
    ["served-model", "--model", "m", "--sub-worker-run=r"],
    ["progress", "--step", "s", "--sub-worker-cli=kilo"],
    # WP-H: the skipped summary is run-level only — refused without a run and
    # refused alongside a candidate identity.
    ["progress", "--step", "s", "--sub-worker-skipped=kilo/m"],
    ["progress", "--step", "s", "--sub-worker-run=r", "--sub-worker-cli=kilo",
     "--sub-worker-skipped=kilo/m"],
])
def test_sub_worker_misuse_refused_exit_2(tmp_path, monkeypatch, argv):
    """T22 (D13): a sub-worker call is a progress step only; misuse is an
    argparse error (exit 2) and writes nothing."""
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    proc = run_script("task_telemetry.py", *argv, "--task", TASK_ID, pa_home=tmp_path)
    assert proc.returncode == 2, f"rc={proc.returncode} stdout={proc.stdout!r}"
    assert fetch_all(db_path, "SELECT * FROM events WHERE task_id = ?", (TASK_ID,)) == []
    row = fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert row == {"state": "routed"}


@pytest.mark.parametrize("state", ["routed", "done"])
def test_sub_worker_accepted_only_on_a_running_task(tmp_path, monkeypatch, state):
    """T23 (D13): a background run never moves a task — non-running states
    refuse (exit 1) with nothing written."""
    db_path = make_case(tmp_path, monkeypatch, task_state=state)
    proc = run_script("task_telemetry.py", *LANE, "--step", "Lane step.",
                      "--sub-worker-run=run-1", pa_home=tmp_path, extra_env=ENV_A)
    assert proc.returncode == 1, f"rc={proc.returncode} stdout={proc.stdout!r}"
    row = fetch_one(db_path, "SELECT state, worker_resource FROM tasks WHERE task_id = ?",
                    (TASK_ID,))
    assert row == {"state": state, "worker_resource": None}
    assert fetch_all(db_path, "SELECT * FROM events WHERE task_id = ?", (TASK_ID,)) == []


def test_sub_worker_source_pins():
    """T24: the D13 flags and payload key exist in the writer's source — the
    text WP-5 (renderer) and WP-8 (lane producer) consume."""
    source = (SCRIPTS / "task_telemetry.py").read_text(encoding="utf-8")
    for token in ['"--sub-worker-run"', '"--sub-worker-cli"', '"--sub-worker-model"',
                  '"--sub-worker-skipped"', 'payload["sub_worker"]']:
        assert token in source, token


# ---------------------------------------------------------------------------
# Lane heartbeat (2026-11-26, B1): under a pa lane worker the dispatch env
# carries PA_LANE_HEARTBEAT_FILE (the run's worker tee file); the lane's idle
# ceiling reads its mtime as the run's liveness. devin/ACP workers never
# stream to the tee, so EVERY invocation must touch it — even one that fails
# before any ledger work — and a broken touch must never break the script.
# ---------------------------------------------------------------------------


def test_lane_heartbeat_env_touches_stale_file(tmp_path, monkeypatch):
    """HB1: an invocation that FAILS before any ledger work still refreshes
    the heartbeat file's mtime (a failed emission counts as liveness)."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    hb = tmp_path / "hb.out"
    hb.write_text("", encoding="utf-8")
    stale = datetime.now(timezone.utc).timestamp() - 2 * 3600
    os.utime(hb, (stale, stale))
    before = hb.stat().st_mtime
    # No ledger seeded: the guard/ledger open fails AFTER the touch.
    proc = run_script("task_telemetry.py", "progress", "--step", "s", "--task", TASK_ID,
                      pa_home=tmp_path,
                      extra_env={"PA_LANE_HEARTBEAT_FILE": str(hb)})
    assert proc.returncode != 0, "the invocation fails for the missing ledger (touch must not rescue it)"
    now = datetime.now(timezone.utc).timestamp()
    age = now - hb.stat().st_mtime
    assert age <= 60, f"mtime not refreshed: age {age:.0f}s (before {before:.0f})"


def test_lane_heartbeat_env_bad_path_does_not_crash(tmp_path, monkeypatch):
    """HB2: a heartbeat path that cannot be touched (nonexistent directory)
    is silently ignored — the script's own behavior (rc + stderr) is
    byte-identical with and without the env."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    bad = tmp_path / "no-such-dir" / "hb.out"
    argv = ("progress", "--step", "s", "--task", TASK_ID)
    baseline = run_script("task_telemetry.py", *argv, pa_home=tmp_path,
                          extra_env={"PA_LANE_HEARTBEAT_FILE": None})
    touched = run_script("task_telemetry.py", *argv, pa_home=tmp_path,
                         extra_env={"PA_LANE_HEARTBEAT_FILE": str(bad)})
    assert baseline.returncode != 0 and touched.returncode != 0
    assert touched.returncode == baseline.returncode, \
        f"rc differs: {touched.returncode} vs {baseline.returncode}"
    assert touched.stderr == baseline.stderr, \
        f"stderr differs (the touch must be silent):\n{touched.stderr!r}\nvs\n{baseline.stderr!r}"
    assert not bad.exists(), "the touch must not create the bad path's directory"


# ---------------------------------------------------------------------------
# Prompt-model-steering (schema v31, 2026-12-06): the operator-select word
# gains 'unavailable' (a parseable pick that did not resolve — the honest
# why-not), and the bare-pick model-source word (PA_ROUTING_MODEL_SOURCE)
# stamps tasks.router_model_source on the SAME UPDATE, tolerantly.
# ---------------------------------------------------------------------------


def test_operator_select_unavailable_stamps(tmp_path, monkeypatch):
    """PS1: PA_ROUTING_OPERATOR_SELECT='unavailable' is inside the extended
    closed vocabulary and stamps the row (the WP1 seam stamps it when a
    parseable pick existed but did not resolve)."""
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    proc = run_script("task_telemetry.py", "start", "--task", TASK_ID, pa_home=tmp_path,
                      extra_env={**ENV_A, "PA_ROUTING_OPERATOR_SELECT": "unavailable"})
    assert proc.returncode == 0, proc.stderr
    row = fetch_one(db_path, "SELECT router_operator_select FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert row == {"router_operator_select": "unavailable"}


def test_operator_select_outside_vocabulary_stamps_null(tmp_path, monkeypatch):
    """PS2: anything outside the closed three-word vocabulary stamps NULL —
    fail-open, never guessed (the router_resume pattern)."""
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    proc = run_script("task_telemetry.py", "start", "--task", TASK_ID, pa_home=tmp_path,
                      extra_env={**ENV_A, "PA_ROUTING_OPERATOR_SELECT": "honored"})
    assert proc.returncode == 0, proc.stderr
    row = fetch_one(db_path, "SELECT router_operator_select FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert row == {"router_operator_select": None}


@pytest.mark.parametrize("word", ["prefs-row", "worker-default"])
def test_model_source_vocabulary_stamps(tmp_path, monkeypatch, word):
    """PS3: PA_ROUTING_MODEL_SOURCE inside the closed two-word vocabulary
    stamps tasks.router_model_source on the SAME UPDATE as the identity set."""
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    proc = run_script("task_telemetry.py", "start", "--task", TASK_ID, pa_home=tmp_path,
                      extra_env={**ENV_A, "PA_ROUTING_DECISION": "router",
                                 "PA_ROUTING_MODEL_SOURCE": word})
    assert proc.returncode == 0, proc.stderr
    row = fetch_one(db_path, "SELECT router_model_source, worker_cli, router_decision"
                             " FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert row == {"router_model_source": word, "worker_cli": "agy", "router_decision": "router"}


@pytest.mark.parametrize("junk", ["", "catalog", "both", "PREFS-ROW"])
def test_model_source_outside_vocabulary_stamps_null(tmp_path, monkeypatch, junk):
    """PS4: junk (and case drift — the vocabulary is closed and lowercase)
    stamps NULL; the column exists but carries no guessed word."""
    db_path = make_case(tmp_path, monkeypatch, task_state="routed")
    extra = {**ENV_A, "PA_ROUTING_MODEL_SOURCE": junk}
    if junk == "":
        extra["PA_ROUTING_MODEL_SOURCE"] = None  # truly absent env
    proc = run_script("task_telemetry.py", "start", "--task", TASK_ID, pa_home=tmp_path,
                      extra_env=extra)
    assert proc.returncode == 0, proc.stderr
    row = fetch_one(db_path, "SELECT router_model_source FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert row == {"router_model_source": None}


def test_model_source_absent_column_is_tolerated(tmp_path, monkeypatch):
    """PS5: on a pre-v31 file (the column not yet migrated) the stamp still
    lands — the tolerant column probe keeps progress events working, and the
    operator-select word rides unchanged beside it."""
    pre_v31_sql = re.sub(r"^.*\brouter_model_source\s+TEXT.*\n", "", extract_schema_sql(), flags=re.M)
    # The v31 column is declared LAST, so its removal leaves a trailing comma
    # on the (now) final column line — strip it, the pre-v22 test's pattern.
    pre_v31_sql = re.sub(r"(last_heartbeat_at TEXT),", r"\1", pre_v31_sql)
    assert "router_model_source" not in pre_v31_sql
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    vi_dir = tmp_path / "voice-inbox"
    vi_dir.mkdir(parents=True)
    db_path = vi_dir / "ledger.sqlite"
    conn = sqlite3.connect(db_path)
    conn.execute("PRAGMA journal_mode = WAL")
    conn.executescript(pre_v31_sql)
    conn.execute(f"PRAGMA user_version = {extract_ledger_schema_version()}")
    conn.commit()
    conn.close()
    seed_task(db_path, state="routed")

    proc = run_script(
        "task_telemetry.py", "start", "--task", TASK_ID, pa_home=tmp_path,
        extra_env={**ENV_A, "PA_ROUTING_OPERATOR_SELECT": "unavailable",
                   "PA_ROUTING_MODEL_SOURCE": "worker-default"})
    assert proc.returncode == 0, proc.stderr
    row = fetch_one(db_path, "SELECT worker_cli, router_operator_select FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert row == {"worker_cli": "agy", "router_operator_select": "unavailable"}
