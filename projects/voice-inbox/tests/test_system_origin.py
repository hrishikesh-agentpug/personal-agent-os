"""Tests for the system-turn origin flag (2026-09-28 hide-handoff-turns spec,
plans/2026-09-28-hide-handoff-turns-SPEC.md WP-H1).

Two surfaces under test:

1. The writer — `create_conversation_task.py` (the reminder-resume writer, the
   only machine producer of `source='text'` turns) must stamp
   `origin: "system"` into the new task's `task.received` payload, so the app
   can hide the machine-authored request bubble while keeping the answer.
2. The backfill — `backfill_system_origin.py` marks the SAME flag on
   historical rows, selecting by the routed-reason signature UNION an
   explicit `--also` task-id allowlist (signature-missed turns harvested from
   bot logs), deduped per event row, idempotent, dry-run by default.

Functional tests run the REAL scripts as subprocesses against a ledger built
from the extracted `LEDGER_SCHEMA_SQL` (imported from test_worker_scripts via
the `sync` alias, same convention as test_migrate_answer_format.py). Every
test isolates under a per-test `PA_HOME`; nothing touches the live `~/.pa`.

Red-first proofs use scratch COPIES of the scripts, never a mutated tracked
file: point `VI_SCRIPTS_DIR` at a directory holding doctored copies and the
same subprocess harness exercises those instead.
"""

from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parent
SCRIPTS = PROJECT / "scripts"

sys.path.insert(0, str(HERE))
sys.path.insert(0, str(SCRIPTS))
import test_worker_scripts as sync  # noqa: E402 — schema extraction + seed_task, never re-copied

TENANT_ID = sync.TENANT_ID
CHAT_ID = sync.CHAT_ID

SIGNATURE_REASON = "Resumed by a reminder into the conversation it was created from"
FALLBACK_REASON = ("Placed by the deterministic fallback after 10 minutes "
                   "without a worker routing it")

# Set this env var to a directory of doctored script copies for red-first
# proofs; unset, every run uses the real tracked scripts under scripts/.
SCRIPTS_DIR_ENV = "VI_SCRIPTS_DIR"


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


def seed_task(db_path: Path, task_id: str, request_text: str = "the original request",
              state: str = "routed", routed_to: str | None = None,
              conversation_id: str | None = None) -> None:
    sync.seed_task(db_path, task_id=task_id, state=state, request_text=request_text,
                   conversation_id=conversation_id, routed_to=routed_to)


def seed_event(db_path: Path, task_id: str, kind: str, payload,
               summary: str | None = None) -> None:
    """Insert one event row; `payload` may be a dict (json.dumps'd) or a raw
    string stored verbatim."""
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)"
            " VALUES (?, ?, ?, ?, ?, ?, ?)",
            (TENANT_ID, task_id, "s-" + "00" * 6, kind, summary,
             payload if isinstance(payload, str) else json.dumps(payload), iso_now()),
        )
    conn.close()


def fetch_events(db_path: Path, task_id: str, kind: str) -> list[dict]:
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        return [dict(row) for row in conn.execute(
            "SELECT * FROM events WHERE task_id = ? AND kind = ? ORDER BY event_id",
            (task_id, kind)).fetchall()]
    finally:
        conn.close()


def script_path(name: str) -> Path:
    override = os.environ.get(SCRIPTS_DIR_ENV)
    return (Path(override) if override else SCRIPTS) / name


def run_script(name: str, *argv: str, pa_home: Path) -> subprocess.CompletedProcess:
    env = {**os.environ, "PA_HOME": str(pa_home), "PA_NOTIFY_DISABLED": "1"}
    return subprocess.run(
        [sys.executable, str(script_path(name)), *argv],
        capture_output=True, encoding="utf-8", errors="replace", env=env, timeout=60,
    )


def out_json(proc: subprocess.CompletedProcess) -> dict:
    lines = [line for line in proc.stdout.strip().splitlines() if line.strip()]
    assert lines, f"no stdout: rc={proc.returncode} stderr={proc.stderr}"
    return json.loads(lines[-1])


def vi_id(pair: str) -> str:
    """'ab' -> 'vi-abababababab' (12 hex chars, always well-formed)."""
    return "vi-" + pair * 6


# ---------------------------------------------------------------------------
# S1 — the writer stamps origin:"system" on the turn it creates
# ---------------------------------------------------------------------------


def test_s1_writer_stamps_system_origin(tmp_path, monkeypatch):
    """The real create_conversation_task.py subprocess joins an existing
    conversation; its new task's task.received payload must carry
    origin == "system" (plus the existing source/chars keys)."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    root_id = vi_id("aa")
    seed_task(db_path, root_id, request_text="operator root ask", routed_to=None)

    proc = run_script("create_conversation_task.py", "--conversation-id", root_id,
                      "--text", "Pay the PT fees", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    result = out_json(proc)
    assert result["ok"] is True, result
    task_id = result["task_id"]

    events = fetch_events(db_path, task_id, "task.received")
    assert len(events) == 1
    payload = json.loads(events[0]["payload_json"])
    assert payload.get("origin") == "system"
    assert payload["source"] == "text"
    assert payload["chars"] == len("Pay the PT fees")


# ---------------------------------------------------------------------------
# S2–S5 — the backfill script
# ---------------------------------------------------------------------------

BACKFILL = "backfill_system_origin.py"


def seed_handoff(db_path: Path, task_id: str, routed_reason: str) -> None:
    """One task with a task.received event and a task.routed event carrying
    `routed_reason` — the two-event shape the selector joins on."""
    seed_task(db_path, task_id, request_text="machine prompt")
    seed_event(db_path, task_id, "task.received",
               {"source": "text", "chars": 14})
    seed_event(db_path, task_id, "task.routed",
               {"routed_to": "-100_1", "reason": routed_reason})


def received_payload_text(db_path: Path, task_id: str) -> str:
    events = fetch_events(db_path, task_id, "task.received")
    assert len(events) == 1
    return events[0]["payload_json"]


def test_s2_apply_marks_only_signature_rows(tmp_path):
    db_path = make_ledger(tmp_path)
    match_id, other_id = vi_id("b1"), vi_id("b2")
    seed_handoff(db_path, match_id, SIGNATURE_REASON)
    seed_handoff(db_path, other_id, "Operator routed it manually")
    before_other = received_payload_text(db_path, other_id)

    proc = run_script(BACKFILL, "--apply", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr + proc.stdout
    out = out_json(proc)
    assert out["matched"] == 1, out
    assert out["updated"] == 1, out

    payload = json.loads(received_payload_text(db_path, match_id))
    assert payload["origin"] == "system"
    assert payload["source"] == "text"  # other keys preserved
    # The non-matching task's payload is byte-identical.
    assert received_payload_text(db_path, other_id) == before_other


def test_s3_second_apply_is_idempotent(tmp_path):
    db_path = make_ledger(tmp_path)
    match_id = vi_id("c1")
    seed_handoff(db_path, match_id, SIGNATURE_REASON)

    first = run_script(BACKFILL, "--apply", pa_home=tmp_path)
    assert first.returncode == 0, first.stderr
    stamped = received_payload_text(db_path, match_id)

    second = run_script(BACKFILL, "--apply", pa_home=tmp_path)
    assert second.returncode == 0, second.stderr
    out = out_json(second)
    assert out["updated"] == 0, out
    assert out["already"] == 1, out
    assert received_payload_text(db_path, match_id) == stamped


def test_s4_dry_run_writes_nothing(tmp_path):
    db_path = make_ledger(tmp_path)
    match_id = vi_id("d1")
    seed_handoff(db_path, match_id, SIGNATURE_REASON)
    before = received_payload_text(db_path, match_id)

    explicit = run_script(BACKFILL, "--dry-run", pa_home=tmp_path)
    assert explicit.returncode == 0, explicit.stderr
    out = out_json(explicit)
    assert out["matched"] == 1, out
    assert out["dry_run"] is True, out
    assert received_payload_text(db_path, match_id) == before

    # No flag at all defaults to dry-run (the migration convention).
    default = run_script(BACKFILL, pa_home=tmp_path)
    assert default.returncode == 0, default.stderr
    assert out_json(default)["dry_run"] is True
    assert received_payload_text(db_path, match_id) == before


def test_s5_also_union_dedup_and_validation(tmp_path):
    db_path = make_ledger(tmp_path)
    # (a) signature-MISS: routed by the deterministic fallback — only --also
    #     can reach it.
    miss_id = vi_id("e1")
    seed_handoff(db_path, miss_id, FALLBACK_REASON)
    # (b) signature hit — selected by BOTH the signature and --also below.
    hit_id = vi_id("e2")
    seed_handoff(db_path, hit_id, SIGNATURE_REASON)

    # A malformed --also id is an argparse error (exit 2), never a lookup.
    bad = run_script(BACKFILL, "--apply", "--also", "vi-NOTHEX", pa_home=tmp_path)
    assert bad.returncode == 2, bad.stdout + bad.stderr

    # A well-formed id with no task.received row counts as missing, not an error.
    missing_id = vi_id("ff")
    dry = run_script(BACKFILL, "--dry-run", "--also", missing_id, pa_home=tmp_path)
    assert dry.returncode == 0, dry.stdout + dry.stderr
    out = out_json(dry)
    assert out["missing"] == 1, out
    assert out["matched"] == 1, out  # only the signature row (hit_id)

    # Union + dedup: hit_id is matched by BOTH selectors yet counts once.
    proc = run_script(BACKFILL, "--apply", "--also", miss_id, "--also", hit_id,
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr + proc.stdout
    out = out_json(proc)
    assert out["matched"] == 2, out
    assert out["updated"] == 2, out
    for task_id in (miss_id, hit_id):
        assert json.loads(received_payload_text(db_path, task_id))["origin"] == "system"
