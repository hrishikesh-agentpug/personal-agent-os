#!/usr/bin/env python3
"""`task_complete.py --create` suite (skill deliverables, schema v17).

Every test isolates runtime state under a per-test ``PA_HOME`` (the repo
convention); ``PA_NOTIFY_DISABLED=1`` gates the attention-page spawn inside
``run_script``. Helpers are self-contained copies of the test_worker_scripts.py
harness (per the wave spec: copied, NOT imported across files).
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
LEDGER_TS = PROJECT / "src" / "ledger.ts"

TENANT_ID = "t-42"
TOPIC_KEY = "-1001234567890_1040"
TASK_ID = "vi-" + "ab" * 6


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
    """`extra_env` overlays on top of the real environment; a `None` value
    deletes the key (used to prove behavior when a var is truly absent,
    regardless of whatever the host environment happens to carry)."""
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


def expect_fail(proc: subprocess.CompletedProcess, fragment: str) -> dict:
    assert proc.returncode == 1, \
        f"expected exit 1, got {proc.returncode}: stdout={proc.stdout!r} stderr={proc.stderr!r}"
    payload = out_json(proc)
    assert payload.get("ok") is False
    assert fragment in str(payload.get("error")), payload
    return payload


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
# Create-mode fixtures
# ---------------------------------------------------------------------------

# The tenant chain under test is the single-tenant fallback: both env sources
# are deleted so a seeded lone tenants row resolves (deterministic regardless
# of what the host environment carries).
CLEAR_TENANT_ENV = {"PA_VOICE_INBOX_TENANT": None, "PA_OPERATOR_USER_ID": None}


def make_create_case(tmp_path: Path, monkeypatch, tenant: str | None = TENANT_ID) -> Path:
    """Fresh isolated PA_HOME with a real-schema ledger and one seeded tenant."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    if tenant is not None:
        seed_tenant(db_path, tenant)
    return db_path


def run_create(pa_home: Path, *argv: str,
               extra_env: dict[str, str | None] | None = None) -> subprocess.CompletedProcess:
    env = dict(CLEAR_TENANT_ENV)
    env.update(extra_env or {})
    return run_script("task_complete.py", "--create", *argv, pa_home=pa_home, extra_env=env)


def create_ok(pa_home: Path, *argv: str,
              extra_env: dict[str, str | None] | None = None) -> dict:
    proc = run_create(pa_home, *argv, "--quiet", extra_env=extra_env)
    assert proc.returncode == 0, f"rc={proc.returncode} stderr={proc.stderr} stdout={proc.stdout}"
    return out_json(proc)


def seed_task(db_path: Path, task_id: str = TASK_ID, state: str = "routed",
              request_text: str = "Summarize the Q3 report") -> None:
    """Seed a live (non-skill) task for the completion-mode tests — the create
    suite otherwise only ever writes born-terminal rows."""
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text,"
            " state, created_at, updated_at, conversation_id)"
            " VALUES (?, ?, 'text', NULL, ?, ?, ?, ?, ?)",
            (task_id, TENANT_ID, request_text, state, iso_now(), iso_now(), task_id),
        )
    conn.close()


def run_complete(pa_home: Path, *argv: str,
                 extra_env: dict[str, str | None] | None = None) -> subprocess.CompletedProcess:
    return run_script("task_complete.py", *argv, pa_home=pa_home, extra_env=extra_env)


# ---------------------------------------------------------------------------
# Tests
# ---------------------------------------------------------------------------


def test_create_done_writes_full_row(tmp_path, monkeypatch):
    db_path = make_create_case(tmp_path, monkeypatch)
    title = "Mail brief - morning 2026-09-21"
    long_text = "Full answer body.\n\nDetails here."
    short = "Two newsletters need attention."
    payload = create_ok(
        tmp_path, "--skill", "daily-mail-brief", "--title", title,
        "--short", short, "--long", long_text)

    assert re.fullmatch(r"vi-[0-9a-f]{12}", payload["task_id"])
    assert payload["state"] == "done"
    assert re.fullmatch(r"s-[0-9a-f]{12}", payload["ref_id"])

    task = fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (payload["task_id"],))
    assert task["tenant_id"] == TENANT_ID
    assert task["source"] == "skill"
    assert task["skill"] == "daily-mail-brief"
    assert task["state"] == "done"
    assert task["request_text"] == title
    assert task["result_summary"] == long_text
    assert task["result_short"] == short
    assert task["transcript"] is None
    assert task["conversation_id"] == payload["task_id"]
    assert task["routed_to"] is None

    events = fetch_all(db_path, "SELECT * FROM events WHERE task_id = ? ORDER BY event_id",
                       (payload["task_id"],))
    assert [e["kind"] for e in events] == ["task.received", "task.completed"]
    assert all(re.fullmatch(r"s-[0-9a-f]{12}", e["ref_id"]) for e in events)
    assert json.loads(events[0]["payload_json"]) == {
        "source": "skill", "chars": len(title), "skill": "daily-mail-brief"}
    assert json.loads(events[1]["payload_json"]) == {
        "result_chars": len(long_text), "skill": "daily-mail-brief"}
    assert events[1]["ref_id"] == payload["ref_id"]

    meta = fetch_one(db_path, "SELECT * FROM conversation_meta WHERE conversation_id = ?",
                     (payload["task_id"],))
    assert meta["title"] == title
    assert meta["next_action"] is None


def test_create_refuses_long_flat_prose_answer_body(tmp_path, monkeypatch):
    """The --create answer body rides the same presentation guard as the
    completion mode: a LONG body with no blank line, heading, bullet, bold or
    table line lands as a prose wall on the card. Same length class with any
    one rich marker passes (incident vi-4399b3419c50, 2026-09-23)."""
    db_path = make_create_case(tmp_path, monkeypatch)
    flat = ("Found the real bug — the earlier check was wrong, it only looked for empty "
            "values, not for filler text. Your conversation had the literal word None "
            "saved as if it were an outstanding action, which is what kept lighting up "
            "the flag even though there was genuinely nothing to do. A second "
            "conversation had the exact same problem. I cleared both right now, and "
            "fixed the underlying code so this can never recur.")
    assert len(flat) > 300
    expect_fail(run_create(tmp_path, "--skill", "daily-mail-brief",
                           "--title", "Mail brief - morning 2026-09-23",
                           "--short", "Two newsletters need attention.",
                           "--long", flat), "unbroken")
    assert fetch_all(db_path, "SELECT * FROM tasks WHERE source = 'skill'") == []
    rich = ("### Found the real bug\n\nThe earlier check only looked for empty values, "
            "not filler text, so a stray filler value stuck as a real action.\n\n"
            "- **Cleared both conversations** right now\n"
            "- **Fixed the underlying code** so this can never recur")
    payload = create_ok(tmp_path, "--skill", "daily-mail-brief",
                        "--title", "Mail brief - morning 2026-09-23",
                        "--short", "Two newsletters need attention.",
                        "--long", rich)
    assert payload["state"] == "done"
    task = fetch_one(db_path, "SELECT result_summary FROM tasks WHERE task_id = ?",
                     (payload["task_id"],))
    assert task["result_summary"] == rich


def test_create_failed_writes_failed_row(tmp_path, monkeypatch):
    db_path = make_create_case(tmp_path, monkeypatch)
    reason = "the model quota was exhausted"
    proc = run_create(
        tmp_path, "--skill", "oracle", "--title", "Oracle briefing - 2026-09-21",
        "--failed", "--reason", reason)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["state"] == "failed"

    task = fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (payload["task_id"],))
    assert task["state"] == "failed"
    assert task["source"] == "skill"
    assert task["skill"] == "oracle"
    assert task["result_summary"] is None
    assert task["result_short"] is None
    assert task["suggested_items"] is None

    events = fetch_all(db_path, "SELECT * FROM events WHERE task_id = ? ORDER BY event_id",
                       (payload["task_id"],))
    assert [e["kind"] for e in events] == ["task.received", "task.failed"]
    assert json.loads(events[1]["payload_json"]) == {"reason": reason, "skill": "oracle"}
    assert events[1]["ref_id"] == payload["ref_id"]

    meta = fetch_one(db_path, "SELECT title FROM conversation_meta WHERE conversation_id = ?",
                     (payload["task_id"],))
    assert meta["title"] == "Oracle briefing - 2026-09-21"

    # A failed deliverable ALWAYS pages: combining --quiet with --failed is a
    # parser error (exit 2), which is what proves the page path cannot be
    # silenced — the spawn itself is env-gated in tests.
    proc2 = run_create(
        tmp_path, "--skill", "oracle", "--title", "Oracle briefing - 2026-09-21",
        "--failed", "--reason", reason, "--quiet")
    assert proc2.returncode == 2
    assert "failures always page" in proc2.stderr


def test_dup_guard_refuses_identical(tmp_path, monkeypatch):
    db_path = make_create_case(tmp_path, monkeypatch)
    argv = ("--skill", "daily-digest", "--title", "Daily digest - 2026-09-21",
            "--short", "All green.", "--long", "Everything ran clean.")
    create_ok(tmp_path, *argv)
    proc = run_create(tmp_path, *argv, "--quiet")
    payload = expect_fail(proc, "duplicate skill deliverable")
    assert re.search(r"vi-[0-9a-f]{12}", payload["error"])
    assert "pass --force" in payload["error"]
    rows = fetch_all(db_path, "SELECT task_id FROM tasks")
    assert len(rows) == 1


def test_dup_guard_allows_different_content(tmp_path, monkeypatch):
    db_path = make_create_case(tmp_path, monkeypatch)
    create_ok(tmp_path, "--skill", "daily-digest", "--title", "Daily digest - 2026-09-21",
              "--short", "All green.", "--long", "Everything ran clean.")
    proc = run_create(tmp_path, "--skill", "daily-digest", "--title", "Daily digest - 2026-09-21",
                      "--short", "All green.", "--long", "A different body this time.",
                      "--quiet")
    assert proc.returncode == 0, proc.stderr
    assert len(fetch_all(db_path, "SELECT task_id FROM tasks")) == 2


def test_dup_guard_force_overrides(tmp_path, monkeypatch):
    db_path = make_create_case(tmp_path, monkeypatch)
    argv = ("--skill", "daily-digest", "--title", "Daily digest - 2026-09-21",
            "--short", "All green.", "--long", "Everything ran clean.")
    create_ok(tmp_path, *argv)
    proc = run_create(tmp_path, *argv, "--force", "--quiet")
    assert proc.returncode == 0, proc.stderr
    assert len(fetch_all(db_path, "SELECT task_id FROM tasks")) == 2


def test_dup_guard_window_is_24h_not_stretched(tmp_path, monkeypatch):
    """Window-edge regression: tasks.created_at stores ISO 'T...Z' stamps while
    datetime('now','-24 hours') produces a space-separated UTC string — a raw
    `created_at >` comparison makes 'T' beat ' ', so any row stamped on the
    cutoff DATE would count as inside the window (the guard silently stretched
    to ~48h). An identical deliverable stamped 25h ago must NOT refuse."""
    db_path = make_create_case(tmp_path, monkeypatch)
    old_ts = (datetime.now(timezone.utc) - timedelta(hours=25)
              ).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT INTO tasks (task_id, tenant_id, source, request_text, state,"
            " result_summary, skill, created_at, updated_at, conversation_id)"
            " VALUES ('vi-0000000000aa', ?, 'skill', 'Daily digest - 2026-09-21',"
            " 'done', 'Everything ran clean.', 'daily-digest', ?, ?, 'vi-0000000000aa')",
            (TENANT_ID, old_ts, old_ts))
    conn.close()
    proc = run_create(tmp_path, "--skill", "daily-digest", "--title", "Daily digest - 2026-09-21",
                      "--short", "All green.", "--long", "Everything ran clean.", "--quiet")
    assert proc.returncode == 0, \
        f"a 25h-old identical row must not trip the 24h guard: {proc.stderr} {proc.stdout}"
    assert len(fetch_all(db_path, "SELECT task_id FROM tasks")) == 2


def test_long_file_reads_and_strips(tmp_path, monkeypatch):
    db_path = make_create_case(tmp_path, monkeypatch)
    long_file = tmp_path / "brief.md"
    long_file.write_text("\n\n  Body from file.\n\nSecond paragraph.  \n", encoding="utf-8")
    payload = create_ok(
        tmp_path, "--skill", "oracle", "--title", "Oracle briefing",
        "--short", "The verdict.", "--long-file", str(long_file))
    task = fetch_one(db_path, "SELECT result_summary FROM tasks WHERE task_id = ?",
                     (payload["task_id"],))
    assert task["result_summary"] == "Body from file.\n\nSecond paragraph."


def test_home_topic_written_to_routed_to(tmp_path, monkeypatch):
    db_path = make_create_case(tmp_path, monkeypatch)
    payload = create_ok(
        tmp_path, "--skill", "reading-list-guide", "--title", "Reading list watch",
        "--short", "Starts tomorrow.", "--long", "Details.",
        f"--home-topic={TOPIC_KEY}")
    task = fetch_one(db_path, "SELECT routed_to FROM tasks WHERE task_id = ?",
                     (payload["task_id"],))
    assert task["routed_to"] == TOPIC_KEY


def test_home_topic_dash_value_normalizes(tmp_path, monkeypatch):
    """A negative-chat-id --home-topic value is a bare `-100..._<n>` argv token;
    the shared VALUE_FLAGS join (normalize_argv) is the thing under test."""
    db_path = make_create_case(tmp_path, monkeypatch)
    payload = create_ok(
        tmp_path, "--skill", "reading-list-guide", "--title", "Reading list watch",
        "--short", "Starts tomorrow.", "--long", "Details.",
        "--home-topic", TOPIC_KEY)
    task = fetch_one(db_path, "SELECT routed_to FROM tasks WHERE task_id = ?",
                     (payload["task_id"],))
    assert task["routed_to"] == TOPIC_KEY


def test_quiet_success_skips_ping(tmp_path, monkeypatch):
    """--quiet exits 0 and the row lands; the ping spawn is env-gated
    (PA_NOTIFY_DISABLED=1) so there is no second assertion channel."""
    db_path = make_create_case(tmp_path, monkeypatch)
    payload = create_ok(
        tmp_path, "--skill", "weekly-ops-digest", "--title", "Weekly ops digest",
        "--short", "Quiet week.", "--long", "Nothing paged.")
    task = fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                     (payload["task_id"],))
    assert task["state"] == "done"


def test_tenant_missing_row_fails_loud(tmp_path, monkeypatch):
    """An explicitly-resolved tenant id that has no tenants row fails loudly,
    naming the id — never writing to the wrong tenant."""
    make_create_case(tmp_path, monkeypatch, tenant=None)  # tenants table empty
    proc = run_create(
        tmp_path, "--skill", "daily-digest", "--title", "Daily digest",
        "--short", "x", "--long", "y", "--quiet",
        extra_env={"PA_VOICE_INBOX_TENANT": "t-77"})
    expect_fail(proc, "t-77")
    assert fetch_all(tmp_path / "voice-inbox" / "ledger.sqlite",
                     "SELECT task_id FROM tasks") == []


def test_tenant_non_digit_principal_resolves(tmp_path, monkeypatch):
    """Fresh-install (PWA-primary) shape: the pairing layer mints
    `t-<telegram_user_id>` verbatim and `pa pair` stores non-digit principals
    like 'pa-e2e-w5' (identity.ts, W5). TENANT_ID_RE must accept that shape —
    `^t-\\d+$` used to REFUSE it, so a telegram-less install's deliverable
    transport failed tenant resolution on every --create."""
    db_path = make_create_case(tmp_path, monkeypatch, tenant="t-pa-e2e-w5")
    payload = create_ok(
        tmp_path, "--skill", "daily-digest", "--title", "Daily digest",
        "--short", "x", "--long", "y",
        extra_env={"PA_OPERATOR_USER_ID": "pa-e2e-w5"})
    task = fetch_one(db_path, "SELECT tenant_id FROM tasks WHERE task_id = ?",
                     (payload["task_id"],))
    assert task["tenant_id"] == "t-pa-e2e-w5"


def test_tenant_malformed_ids_still_rejected(tmp_path, monkeypatch):
    """The widened regex still refuses garbage — letter/digit start, interior
    dash/underscore only, principal bounded at 63 chars."""
    make_create_case(tmp_path, monkeypatch, tenant=None)
    for bad in ("t-", "t-$%^", "t-" + "a" * 64, "t-" + "-lead", "t-" + "_lead"):
        proc = run_create(
            tmp_path, "--skill", "daily-digest", "--title", "Daily digest",
            "--short", "x", "--long", "y", "--quiet",
            extra_env={"PA_VOICE_INBOX_TENANT": bad})
        expect_fail(proc, "malformed"), f"{bad!r} must be refused as malformed"
        assert "t-<principal id>" in out_json(proc)["error"]
    # Empty override is not 'malformed' — it reads as unset and falls through
    # the whole resolution chain to 'cannot resolve' on an empty tenants table.
    proc = run_create(
        tmp_path, "--skill", "daily-digest", "--title", "Daily digest",
        "--short", "x", "--long", "y", "--quiet",
        extra_env={"PA_VOICE_INBOX_TENANT": ""})
    expect_fail(proc, "cannot resolve")
    assert fetch_all(tmp_path / "voice-inbox" / "ledger.sqlite",
                     "SELECT task_id FROM tasks") == []


def test_tenant_digit_shape_still_passes(tmp_path, monkeypatch):
    """Regression: the original digit principal keeps resolving through the
    explicit PA_VOICE_INBOX_TENANT override."""
    db_path = make_create_case(tmp_path, monkeypatch, tenant="t-77")
    payload = create_ok(
        tmp_path, "--skill", "daily-digest", "--title", "Daily digest",
        "--short", "x", "--long", "y",
        extra_env={"PA_VOICE_INBOX_TENANT": "t-77"})
    task = fetch_one(db_path, "SELECT tenant_id FROM tasks WHERE task_id = ?",
                     (payload["task_id"],))
    assert task["tenant_id"] == "t-77"


def test_stale_schema_refuses(tmp_path, monkeypatch):
    """A pre-v17 ledger refuses the create with the recovery named."""
    db_path = make_create_case(tmp_path, monkeypatch)
    conn = sqlite3.connect(db_path)
    conn.execute("PRAGMA user_version = 16")
    conn.close()
    proc = run_create(
        tmp_path, "--skill", "daily-digest", "--title", "Daily digest",
        "--short", "x", "--long", "y", "--quiet")
    expect_fail(proc, "restart")
    assert "schema v16" in out_json(proc)["error"]


def test_task_flag_with_create_refused(tmp_path, monkeypatch):
    make_create_case(tmp_path, monkeypatch)
    proc = run_create(
        tmp_path, "--task", "vi-" + "ab" * 6,
        "--skill", "daily-digest", "--title", "Daily digest",
        "--short", "x", "--long", "y")
    assert proc.returncode == 2
    assert "does not take --task" in proc.stderr


def test_summary_with_create_refused(tmp_path, monkeypatch):
    make_create_case(tmp_path, monkeypatch)
    proc = run_create(
        tmp_path, "--skill", "daily-digest", "--title", "Daily digest",
        "--short", "x", "--long", "y", "--summary", "wrong field")
    assert proc.returncode == 2
    assert "not --summary" in proc.stderr


def test_worker_env_stamps_provenance(tmp_path, monkeypatch):
    db_path = make_create_case(tmp_path, monkeypatch)
    payload = create_ok(
        tmp_path, "--skill", "daily-mail-brief", "--title", "Mail brief",
        "--short", "x", "--long", "y",
        extra_env={"PA_WORKER_CLI": "agy", "PA_WORKER_MODEL": "gemini-3-pro",
                   "PA_WORKER_EFFORT": "high"})
    task = fetch_one(
        db_path,
        "SELECT worker_cli, worker_model, worker_effort FROM tasks WHERE task_id = ?",
        (payload["task_id"],))
    assert task == {"worker_cli": "agy", "worker_model": "gemini-3-pro",
                    "worker_effort": "high"}


def test_attachments_copy_result_prefix(tmp_path, monkeypatch):
    db_path = make_create_case(tmp_path, monkeypatch)
    artifact = tmp_path / "report.pdf"
    artifact.write_bytes(b"%PDF-result-artifact")
    proc = run_create(
        tmp_path, "--skill", "portfolio-reports", "--title", "Portfolio report",
        "--short", "Up 2%.", "--long", "Full report attached.",
        "--attach", str(artifact), "--quiet")
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    task_dir = tmp_path / "voice-inbox" / "files" / payload["task_id"]
    assert payload["attachments"] == ["result-report.pdf"]
    stored = task_dir / "result-report.pdf"
    assert stored.read_bytes() == artifact.read_bytes()
    assert [e.name for e in task_dir.iterdir()] == ["result-report.pdf"]
    events = fetch_all(db_path, "SELECT payload_json FROM events WHERE kind = 'task.completed'")
    assert json.loads(events[0]["payload_json"])["attachments"] == ["result-report.pdf"]


# ---------------------------------------------------------------------------
# --worker-* provenance flags (2026-09-22 wave) + completion-mode env stamp
# ---------------------------------------------------------------------------


def test_create_worker_flags_stamp_columns(tmp_path, monkeypatch):
    """Flags beat env atomically: --worker-cli present means ALL THREE columns
    come from the flags, even when PA_WORKER_* carries different values."""
    db_path = make_create_case(tmp_path, monkeypatch)
    payload = create_ok(
        tmp_path, "--skill", "daily-mail-brief", "--title", "Mail brief",
        "--short", "x", "--long", "y",
        "--worker-cli", "agy", "--worker-model", "gemini-x", "--worker-effort", "high",
        extra_env={"PA_WORKER_CLI": "zclaude", "PA_WORKER_MODEL": "glm",
                   "PA_WORKER_EFFORT": "low"})
    task = fetch_one(
        db_path,
        "SELECT worker_cli, worker_model, worker_effort FROM tasks WHERE task_id = ?",
        (payload["task_id"],))
    assert task == {"worker_cli": "agy", "worker_model": "gemini-x",
                    "worker_effort": "high"}


def test_create_worker_flags_ignore_env(tmp_path, monkeypatch):
    """--worker-cli alone records cli and NULLs model/effort — no flag-cli +
    env-model Franken-combo."""
    db_path = make_create_case(tmp_path, monkeypatch)
    payload = create_ok(
        tmp_path, "--skill", "daily-mail-brief", "--title", "Mail brief",
        "--short", "x", "--long", "y", "--worker-cli", "zclaude",
        extra_env={"PA_WORKER_CLI": "agy", "PA_WORKER_MODEL": "gemini",
                   "PA_WORKER_EFFORT": "high"})
    task = fetch_one(
        db_path,
        "SELECT worker_cli, worker_model, worker_effort FROM tasks WHERE task_id = ?",
        (payload["task_id"],))
    assert task == {"worker_cli": "zclaude", "worker_model": None,
                    "worker_effort": None}


def test_create_worker_model_without_cli_errors(tmp_path, monkeypatch):
    make_create_case(tmp_path, monkeypatch)
    for lone in ("--worker-model", "--worker-effort"):
        proc = run_create(
            tmp_path, "--skill", "daily-mail-brief", "--title", "Mail brief",
            "--short", "x", "--long", "y", lone, "somevalue")
        assert proc.returncode == 2, f"{lone} alone must be a parser error"
        assert "require --worker-cli" in proc.stderr
    assert fetch_all(tmp_path / "voice-inbox" / "ledger.sqlite",
                     "SELECT task_id FROM tasks") == []


def test_create_worker_flags_without_create_errors(tmp_path, monkeypatch):
    make_create_case(tmp_path, monkeypatch)
    proc = run_complete(
        tmp_path, "--task", TASK_ID, "--summary", "done",
        "--worker-cli", "agy")
    assert proc.returncode == 2
    assert "require --create" in proc.stderr
    proc2 = run_complete(
        tmp_path, "--task", TASK_ID, "--summary", "done",
        "--worker-model", "m")
    assert proc2.returncode == 2


def test_create_worker_flags_empty_and_long_error(tmp_path, monkeypatch):
    make_create_case(tmp_path, monkeypatch)
    for bad in ("", "x" * 129):
        proc = run_create(
            tmp_path, "--skill", "daily-mail-brief", "--title", "Mail brief",
            "--short", "x", "--long", "y", "--worker-cli", bad)
        assert proc.returncode == 2, f"--worker-cli {bad!r} must be a parser error"
        assert "--worker-cli" in proc.stderr
    proc = run_create(
        tmp_path, "--skill", "daily-mail-brief", "--title", "Mail brief",
        "--short", "x", "--long", "y", "--worker-cli", "agy",
        "--worker-model", "   ")
    assert proc.returncode == 2
    assert "--worker-model" in proc.stderr
    proc = run_create(
        tmp_path, "--skill", "daily-mail-brief", "--title", "Mail brief",
        "--short", "x", "--long", "y", "--worker-cli", "agy",
        "--worker-effort", "e" * 129)
    assert proc.returncode == 2
    assert "--worker-effort" in proc.stderr
    assert fetch_all(tmp_path / "voice-inbox" / "ledger.sqlite",
                     "SELECT task_id FROM tasks") == []


def test_create_worker_flags_allowed_with_failed(tmp_path, monkeypatch):
    """A failed deliverable still has provenance: --worker-* is legal with
    --failed and stamps the row."""
    db_path = make_create_case(tmp_path, monkeypatch)
    proc = run_create(
        tmp_path, "--skill", "daily-mail-brief", "--title", "Mail brief",
        "--failed", "--reason", "the model quota was exhausted",
        "--worker-cli", "agy", "--worker-model", "gemini-x")
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["state"] == "failed"
    task = fetch_one(
        db_path,
        "SELECT worker_cli, worker_model, worker_effort FROM tasks WHERE task_id = ?",
        (payload["task_id"],))
    assert task == {"worker_cli": "agy", "worker_model": "gemini-x",
                    "worker_effort": None}


def test_complete_env_stamps_provenance(tmp_path, monkeypatch):
    """D3: a task that completes without ever emitting task.progress still
    gets env provenance — the completing worker is the provenance of record."""
    db_path = make_create_case(tmp_path, monkeypatch)
    seed_task(db_path, state="routed")
    proc = run_complete(
        tmp_path, "--task", TASK_ID, "--summary", "The report is delivered.",
        extra_env={"PA_WORKER_CLI": "agy", "PA_WORKER_MODEL": "gemini-x",
                   "PA_WORKER_EFFORT": "high"})
    assert proc.returncode == 0, proc.stderr
    task = fetch_one(
        db_path,
        "SELECT state, worker_cli, worker_model, worker_effort FROM tasks WHERE task_id = ?",
        (TASK_ID,))
    assert task["state"] == "done"
    assert task["worker_cli"] == "agy"
    assert task["worker_model"] == "gemini-x"
    assert task["worker_effort"] == "high"


def test_complete_same_hop_keeps_served_model(tmp_path, monkeypatch):
    """TC1 (D9/D12): completing with the SAME dispatch id keeps the row's
    stored served model even when that hop's env carries no model — the
    completing hop never erases its own served model."""
    db_path = make_create_case(tmp_path, monkeypatch)
    seed_task(db_path, state="running")
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "UPDATE tasks SET worker_dispatch_id = ?, worker_cli = ?,"
            " worker_model = ?, worker_effort = ? WHERE task_id = ?",
            ("bbbbbbbbbbb2", "zclaude", "glm-5.3-flash[1m]", "high", TASK_ID))
    conn.close()
    proc = run_complete(
        tmp_path, "--task", TASK_ID, "--summary", "The report is delivered.",
        extra_env={"PA_WORKER_CLI": "zclaude", "PA_WORKER_MODEL": None,
                   "PA_WORKER_EFFORT": None,
                   "PA_WORKER_DISPATCH_ID": "bbbbbbbbbbb2"})
    assert proc.returncode == 0, proc.stderr
    task = fetch_one(
        db_path,
        "SELECT state, worker_cli, worker_dispatch_id, worker_model,"
        " worker_effort FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["state"] == "done"
    assert task["worker_cli"] == "zclaude"
    assert task["worker_dispatch_id"] == "bbbbbbbbbbb2"
    assert task["worker_model"] == "glm-5.3-flash[1m]"
    assert task["worker_effort"] is None


def test_complete_same_hop_keeps_served_over_real_pin(tmp_path, monkeypatch):
    """TC4 (D9/D12): the same-hop keep wins even over a REAL env pin — the
    served model that hop already reported is not overwritten by the hop's
    own later PA_WORKER_MODEL. (env-always fails this; keep-always fails TC2;
    together they pin the keep rule exactly.)"""
    db_path = make_create_case(tmp_path, monkeypatch)
    seed_task(db_path, state="running")
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "UPDATE tasks SET worker_dispatch_id = ?, worker_cli = ?,"
            " worker_model = ?, worker_effort = ? WHERE task_id = ?",
            ("bbbbbbbbbbb2", "zclaude", "glm-5.3-flash[1m]", "high", TASK_ID))
    conn.close()
    proc = run_complete(
        tmp_path, "--task", TASK_ID, "--summary", "The report is delivered.",
        extra_env={"PA_WORKER_CLI": "zclaude", "PA_WORKER_MODEL": "opus-x",
                   "PA_WORKER_EFFORT": "low",
                   "PA_WORKER_DISPATCH_ID": "bbbbbbbbbbb2"})
    assert proc.returncode == 0, proc.stderr
    task = fetch_one(
        db_path,
        "SELECT state, worker_cli, worker_model, worker_effort"
        " FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["state"] == "done"
    assert task["worker_cli"] == "zclaude"
    assert task["worker_model"] == "glm-5.3-flash[1m]"
    assert task["worker_effort"] == "low"


def test_complete_different_hop_takes_env_model(tmp_path, monkeypatch):
    """TC2 (D9/D12): a DIFFERENT dispatch's completion still wins — the env
    model overwrites the stored one."""
    db_path = make_create_case(tmp_path, monkeypatch)
    seed_task(db_path, state="running")
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "UPDATE tasks SET worker_dispatch_id = ?, worker_model = ?"
            " WHERE task_id = ?",
            ("aaaaaaaaaaa1", "glm-5.3-flash[1m]", TASK_ID))
    conn.close()
    proc = run_complete(
        tmp_path, "--task", TASK_ID, "--summary", "The report is delivered.",
        extra_env={"PA_WORKER_CLI": "claude", "PA_WORKER_MODEL": "opus-x",
                   "PA_WORKER_DISPATCH_ID": "bbbbbbbbbbb2"})
    assert proc.returncode == 0, proc.stderr
    task = fetch_one(
        db_path, "SELECT worker_model FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["worker_model"] == "opus-x"


def test_complete_no_cli_env_leaves_provenance_untouched(tmp_path, monkeypatch):
    """TC3: no PA_WORKER_CLI -> the completion writes no provenance and
    leaves the stored worker_* columns untouched (existing fail-open,
    unchanged)."""
    db_path = make_create_case(tmp_path, monkeypatch)
    seed_task(db_path, state="running")
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "UPDATE tasks SET worker_dispatch_id = ?, worker_cli = ?,"
            " worker_model = ?, worker_effort = ? WHERE task_id = ?",
            ("bbbbbbbbbbb2", "zclaude", "glm-5.3-flash[1m]", "high", TASK_ID))
    conn.close()
    proc = run_complete(
        tmp_path, "--task", TASK_ID, "--summary", "The report is delivered.",
        extra_env={"PA_WORKER_CLI": None, "PA_WORKER_MODEL": None,
                   "PA_WORKER_EFFORT": None,
                   "PA_WORKER_DISPATCH_ID": "bbbbbbbbbbb2"})
    assert proc.returncode == 0, proc.stderr
    task = fetch_one(
        db_path,
        "SELECT state, worker_cli, worker_dispatch_id, worker_model,"
        " worker_effort FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert task["state"] == "done"
    assert task["worker_cli"] == "zclaude"
    assert task["worker_dispatch_id"] == "bbbbbbbbbbb2"
    assert task["worker_model"] == "glm-5.3-flash[1m]"
    assert task["worker_effort"] == "high"


def test_create_machine_turn_origin_system(tmp_path, monkeypatch):
    """Gate 1: --create --machine-turn stamps origin: 'system' on the
    task.received payload; a plain --create does NOT."""
    db_path = make_create_case(tmp_path, monkeypatch)
    proc = run_create(tmp_path, "--skill", "test-skill",
                      "--title", "Test title", "--short", "test verdict",
                      "--long", "Test long answer body",
                      "--machine-turn")
    assert proc.returncode == 0, proc.stderr
    result = out_json(proc)
    task_id = result["task_id"]
    events = fetch_all(db_path,
        "SELECT payload_json FROM events WHERE kind = 'task.received' ORDER BY event_id DESC LIMIT 1")
    assert len(events) == 1
    payload = json.loads(events[0]["payload_json"])
    assert payload.get("origin") == "system", (
        "expected origin: system, got " + str(payload.get("origin")))

    # Also verify the task row was written correctly.
    task = fetch_one(db_path,
        "SELECT state, source FROM tasks WHERE task_id = ?",
        (task_id,))
    assert task is not None, f"task {task_id} not found in ledger"
    assert task["state"] == "done"
    assert task["source"] == "skill"


def test_create_without_machine_turn_no_origin(tmp_path, monkeypatch):
    """Gate 1 plain: --create without --machine-turn must NOT carry origin: system."""
    db_path = make_create_case(tmp_path, monkeypatch)
    proc = run_create(tmp_path, "--skill", "test-skill",
                      "--title", "Test title", "--short", "test verdict",
                      "--long", "Test long answer body")
    assert proc.returncode == 0, proc.stderr
    result = out_json(proc)
    task_id = result["task_id"]
    events = fetch_all(db_path,
        "SELECT payload_json FROM events WHERE kind = 'task.received' ORDER BY event_id DESC LIMIT 1")
    assert len(events) == 1
    payload = json.loads(events[0]["payload_json"])
    assert payload.get("origin") is None, (
        "expected no origin key, got " + str(payload.get("origin")))

    # Also verify the task row was written correctly.
    task = fetch_one(db_path,
        "SELECT state, source FROM tasks WHERE task_id = ?",
        (task_id,))
    assert task is not None, f"task {task_id} not found in ledger"
    assert task["state"] == "done"
    assert task["source"] == "skill"


def test_complete_env_absent_leaves_null(tmp_path, monkeypatch):
    """Fail-open: no PA_WORKER_CLI in env -> the completion writes no
    provenance (all three columns stay NULL)."""
    db_path = make_create_case(tmp_path, monkeypatch)
    seed_task(db_path, state="routed")
    proc = run_complete(
        tmp_path, "--task", TASK_ID, "--summary", "The report is delivered.",
        extra_env={"PA_WORKER_CLI": None, "PA_WORKER_MODEL": None,
                   "PA_WORKER_EFFORT": None})
    assert proc.returncode == 0, proc.stderr
    task = fetch_one(
        db_path,
        "SELECT state, worker_cli, worker_model, worker_effort FROM tasks WHERE task_id = ?",
        (TASK_ID,))
    assert task["state"] == "done"
    assert task["worker_cli"] is None
    assert task["worker_model"] is None
    assert task["worker_effort"] is None
