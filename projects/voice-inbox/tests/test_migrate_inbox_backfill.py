"""Tests for scripts/migrate_inbox_turns_to_archive.py (WP-09 — backfill
Inbox-lane conversations into ~/.pa/conversation-history.jsonl).

Two layers, same convention as test_migrate_answer_format.py:

1. Pure-function tests — `is_backfillable` (the selection predicate) and
   `task_to_turns` are imported and exercised against hand-built rows. The
   exclusions ARE the can-fail surface: a predicate that dropped the
   system/non-terminal guards is proven to misbehave on the same fixtures.
2. Functional tests — the script runs as a real subprocess against a ledger
   built from the same extracted LEDGER_SCHEMA_SQL the other suites use,
   under a temp PA_HOME. Proves dry-run writes nothing, --apply appends the
   bot-shaped lines, and a second --apply adds zero lines (idempotent).
"""

from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parent
SCRIPTS = PROJECT / "scripts"
SCRIPT_PATH = SCRIPTS / "migrate_inbox_turns_to_archive.py"

sys.path.insert(0, str(HERE))
sys.path.insert(0, str(SCRIPTS))
import test_worker_scripts as sync  # noqa: E402 — reuse its schema extraction, never re-copy it
import migrate_inbox_turns_to_archive as mig  # noqa: E402

TENANT_ID = "t-42"


# ---------------------------------------------------------------------------
# is_backfillable — the selection predicate (every guard is a can-fail target)
# ---------------------------------------------------------------------------

def _row(**over) -> dict:
    base = {
        "task_id": "vi-" + "aa" * 6,
        "state": "done",
        "source": "text",
        "request_text": "what is the plan for tomorrow",
        "result_summary": "the plan is set",
        "result_short": None,
        "created_at": "2026-10-26T10:00:00.000Z",
        "updated_at": "2026-10-26T10:05:00.000Z",
        "conversation_id": "vi-" + "aa" * 6,
        "routed_to": "0_0",
        "has_system_origin": 0,
    }
    base.update(over)
    return base


def test_selection_accepts_terminal_inbox_turns():
    for state in ("done", "failed", "cancelled"):
        assert mig.is_backfillable(_row(state=state)) is True


def test_selection_rejects_non_terminal_states():
    for state in ("received", "routed", "running", "awaiting_input", "transcribing", "transcribe_failed"):
        assert mig.is_backfillable(_row(state=state)) is False


def test_selection_rejects_other_lanes():
    assert mig.is_backfillable(_row(routed_to="-1000000000000_0")) is False
    assert mig.is_backfillable(_row(routed_to=None)) is False


def test_selection_rejects_system_origin():
    assert mig.is_backfillable(_row(has_system_origin=1)) is False


def test_selection_rejects_empty_request_text():
    assert mig.is_backfillable(_row(request_text="")) is False
    assert mig.is_backfillable(_row(request_text="   ")) is False


def test_selection_gate_is_shown_to_discriminate():
    """A gate never seen to fail is unverified. Show the same fixtures WOULD
    pass a predicate missing each guard, so the real exclusions are the thing
    being proven — not vacuous truth."""
    fixtures = [
        _row(state="running"),
        _row(has_system_origin=1),
        _row(request_text=""),
        _row(routed_to="-100_5"),
    ]
    naive = lambda t: True  # predicate with no guards at all
    assert all(naive(t) for t in fixtures)
    assert all(mig.is_backfillable(t) is False for t in fixtures)


# ---------------------------------------------------------------------------
# task_to_turns — the line shape (role/text/timestamp; no thread_id ever)
# ---------------------------------------------------------------------------

def test_turns_user_plus_assistant_with_iso_timestamps():
    turns = mig.task_to_turns(_row())
    assert len(turns) == 2
    assert turns[0] == {"role": "user", "text": "what is the plan for tomorrow",
                        "timestamp": "2026-10-26T10:00:00.000Z"}
    assert turns[1] == {"role": "assistant", "text": "the plan is set",
                        "timestamp": "2026-10-26T10:05:00.000Z"}


def test_turns_result_short_fills_in_for_missing_summary():
    turns = mig.task_to_turns(_row(result_summary=None, result_short="short answer"))
    assert turns[1]["text"] == "short answer"


def test_turns_no_answer_yields_user_turn_only():
    turns = mig.task_to_turns(_row(result_summary=None, result_short=None))
    assert [t["role"] for t in turns] == ["user"]


def test_turns_never_carry_thread_id_or_invented_keys():
    for task in (_row(), _row(result_summary=None)):
        for turn in mig.task_to_turns(task):
            assert set(turn.keys()) <= {"role", "text", "timestamp"}
            assert "thread_id" not in turn


def test_turns_timestamps_normalize_to_archive_shape():
    # '+00:00' ledger spelling → 'Z' archive spelling
    turns = mig.task_to_turns(_row(created_at="2026-10-26T10:00:00.000+00:00"))
    assert turns[0]["timestamp"] == "2026-10-26T10:00:00.000Z"


# ---------------------------------------------------------------------------
# Functional — real subprocess, seeded ledger, temp PA_HOME
# ---------------------------------------------------------------------------

def make_ledger(tmp_path: Path) -> Path:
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


def seed_task(db_path: Path, task_id: str, *, state: str = "done", routed_to: str | None = "0_0",
              request: str = "the question", result: str | None = "the answer",
              system: bool = False, created_at: str = "2026-10-26T10:00:00.000Z",
              updated_at: str = "2026-10-26T10:05:00.000Z") -> None:
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT OR IGNORE INTO tenants"
            " (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)"
            " VALUES (?, 42, -1001234567890, 'Operator', ?)",
            (TENANT_ID, created_at),
        )
        conn.execute(
            "INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text,"
            " state, routed_to, result_summary, created_at, updated_at, conversation_id)"
            " VALUES (?, ?, 'text', NULL, ?, ?, ?, ?, ?, ?, ?)",
            (task_id, TENANT_ID, request, state, routed_to, result, created_at,
             updated_at, task_id),
        )
        origin = '{"origin": "system"}' if system else "{}"
        conn.execute(
            "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)"
            " VALUES (?, ?, ?, 'task.received', 'request received', ?, ?)",
            (TENANT_ID, task_id, "s-" + "00" * 6, origin, created_at),
        )
    conn.close()


def run_migrate(*argv: str, pa_home: Path) -> subprocess.CompletedProcess:
    env = {**os.environ, "PA_HOME": str(pa_home)}
    return subprocess.run(
        [sys.executable, str(SCRIPT_PATH), *argv],
        capture_output=True, encoding="utf-8", errors="replace", env=env, timeout=60,
    )


def archive_lines(tmp_path: Path) -> list[dict]:
    path = tmp_path / "conversation-history.jsonl"
    if not path.exists():
        return []
    return [json.loads(l) for l in path.read_text(encoding="utf-8").splitlines() if l.strip()]


def test_dry_run_prints_plan_and_writes_nothing(tmp_path):
    db = make_ledger(tmp_path)
    seed_task(db, "vi-" + "a1" * 6)
    proc = run_migrate(pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert "tasks selected    : 1" in proc.stdout
    assert "lines to add      : 2" in proc.stdout
    assert "dry run" in proc.stdout
    assert not (tmp_path / "conversation-history.jsonl").exists()
    assert not (tmp_path / "inbox-archive-backfill.json").exists()


def test_apply_appends_bot_shaped_lines_and_is_idempotent(tmp_path):
    db = make_ledger(tmp_path)
    seed_task(db, "vi-" + "a1" * 6, request="first question", result="first answer")
    seed_task(db, "vi-" + "a2" * 6, state="cancelled", request="second question", result=None,
              created_at="2026-10-26T11:00:00.000Z", updated_at="2026-10-26T11:30:00.000Z")
    seed_task(db, "vi-" + "b1" * 6, request="machine prompt", result="machine answer", system=True)
    seed_task(db, "vi-" + "b2" * 6, state="running", request="still going")

    proc = run_migrate("--apply", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    lines = archive_lines(tmp_path)
    assert len(lines) == 3  # 2 turns for a1 (user+assistant), 1 for a2 (user only)
    assert lines[0]["role"] == "user" and lines[0]["text"] == "first question"
    assert lines[1]["role"] == "assistant" and lines[1]["text"] == "first answer"
    assert lines[2]["role"] == "user" and lines[2]["text"] == "second question"
    for line in lines:
        assert "thread_id" not in line
        assert set(line.keys()) <= {"role", "text", "timestamp"}
    # every line is valid JSON with the archive's required keys
    for line in lines:
        assert isinstance(line["role"], str) and isinstance(line["text"], str)
    # a backup was made
    backups = list((tmp_path / "archive").glob("conversation-history-pre-backfill-*.jsonl"))
    assert len(backups) == 1
    # the manifest marks both migrated tasks
    manifest = json.loads((tmp_path / "inbox-archive-backfill.json").read_text(encoding="utf-8"))
    assert set(manifest["tasks"].keys()) == {"vi-" + "a1" * 6, "vi-" + "a2" * 6}

    # second run: zero new lines, honest no-op report
    proc2 = run_migrate("--apply", pa_home=tmp_path)
    assert proc2.returncode == 0, proc2.stderr
    assert "0 lines added" in proc2.stdout or "nothing to write" in proc2.stdout
    assert len(archive_lines(tmp_path)) == 3


def test_apply_skips_empty_request_and_preserves_existing_archive(tmp_path):
    db = make_ledger(tmp_path)
    seed_task(db, "vi-" + "a1" * 6)
    seed_task(db, "vi-" + "c1" * 6, request="", result="orphan answer")
    prior = tmp_path / "conversation-history.jsonl"
    prior.write_text(json.dumps({"role": "user", "text": "existing", "timestamp": "2026-01-01T00:00:00.000Z"}) + "\n",
                     encoding="utf-8")
    proc = run_migrate("--apply", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    lines = archive_lines(tmp_path)
    assert len(lines) == 3  # the pre-existing line + 2 appended
    assert lines[0]["text"] == "existing"  # never reordered or rewritten


# ---------------------------------------------------------------------------
# archive_lock — a refused mkdir
# ---------------------------------------------------------------------------

def _patch_lock_os(monkeypatch, name, mkdir):
    """The script does the mkdir; the shared refusal helper reads
    dir_lock_refusal's `os.name`, so both modules see the same stand-in."""
    stand_in = sync._OsStandIn(name, mkdir)
    monkeypatch.setattr(mig, "os", stand_in)
    monkeypatch.setattr(sync.dir_lock_refusal, "os", stand_in)


def test_archive_lock_waits_out_windows_access_denied_on_mkdir(tmp_path, monkeypatch):
    """Windows answers mkdir with access-denied while the previous holder's
    rmdir is still pending: that is a lock being released, so wait and retry."""
    archive = str(tmp_path / "conversation-history.jsonl")
    lock = tmp_path / "conversation-history.jsonl.lock"
    calls, sleeps = [], []

    def denied_once(path, *args, **kwargs):
        calls.append(path)
        if len(calls) == 1:
            raise PermissionError(13, "Access is denied")
        return os.mkdir(path, *args, **kwargs)

    _patch_lock_os(monkeypatch, "nt", denied_once)
    monkeypatch.setattr(mig.time, "sleep", sleeps.append)

    with mig.archive_lock(archive):
        assert lock.is_dir(), "must hold the mkdir lock inside the context"
    assert not lock.exists(), "release must remove the lock directory"
    assert len(calls) == 2
    assert len(sleeps) == 1, "a denied mkdir must back off before retrying"


def test_archive_lock_fails_loudly_when_access_denied_persists(tmp_path, monkeypatch):
    calls = []

    def always_denied(path, *args, **kwargs):
        calls.append(path)
        raise PermissionError(13, "Access is denied")

    _patch_lock_os(monkeypatch, "nt", always_denied)
    monkeypatch.setattr(mig.time, "sleep", lambda s: None)

    with pytest.raises(SystemExit):
        with mig.archive_lock(str(tmp_path / "conversation-history.jsonl")):
            pytest.fail("must never run unlocked")
    assert len(calls) == mig.ARCHIVE_LOCK_RETRIES + 1


def test_archive_lock_permission_error_propagates_off_windows(tmp_path, monkeypatch):
    calls = []

    def always_denied(path, *args, **kwargs):
        calls.append(path)
        raise PermissionError(13, "Permission denied")

    _patch_lock_os(monkeypatch, "posix", always_denied)

    with pytest.raises(PermissionError):
        with mig.archive_lock(str(tmp_path / "conversation-history.jsonl")):
            pytest.fail("must never run unlocked")
    assert len(calls) == 1
