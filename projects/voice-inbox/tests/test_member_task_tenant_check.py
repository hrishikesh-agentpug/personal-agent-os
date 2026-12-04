#!/usr/bin/env python3
"""Member-tenant fence for the worker task scripts (account isolation C32/H24).

Real scripts as real subprocesses over a ledger created from the committed TS
schema (the fixtures come from test_worker_scripts, the suite's own producer
of ledgers). Contract: when PA_WORKER_TENANT_ROLE == 'member', every script that
addresses a task by id refuses (stderr one line, exit 2, nothing read or
written) a task whose ledger tenant differs from PA_VOICE_INBOX_TENANT, and
refuses when that env is missing; `task_complete.py --create` files only into
the member's own tenant. Operator / unset role is unchanged.
"""

from __future__ import annotations

import os
import re
import sqlite3
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
from _member_tenant_guard import REFUSAL_TEXT  # noqa: E402

from test_worker_scripts import (  # noqa: F401  (fixtures + helpers of the sibling suite)
    TASK_ID, TENANT_ID, fetch_all, fetch_one, iso_now, make_case, out_json, run_script,
)

OTHER_TENANT = "t-77"
OTHER_TASK = "vi-" + "cd" * 6
MEMBER = {"PA_WORKER_TENANT_ROLE": "member", "PA_VOICE_INBOX_TENANT": OTHER_TENANT}


def seed_other_tenant(db_path: Path) -> None:
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name,"
            " created_at, role) VALUES (?, 77, 77, 'Asha', ?, 'member')",
            (OTHER_TENANT, iso_now()))
        conn.execute(
            "INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text, state,"
            " created_at, updated_at, conversation_id) VALUES (?, ?, 'text', NULL, 'member ask',"
            " 'received', ?, ?, ?)",
            (OTHER_TASK, OTHER_TENANT, iso_now(), iso_now(), OTHER_TASK))
    conn.close()


@pytest.fixture
def case(tmp_path, monkeypatch):
    db = make_case(tmp_path, monkeypatch)  # operator task TASK_ID under t-42
    seed_other_tenant(db)
    return tmp_path, db


def refused(proc) -> None:
    assert proc.returncode == 2, f"rc={proc.returncode} out={proc.stdout!r} err={proc.stderr!r}"
    assert proc.stdout.strip() == "", "a refusal must read/write nothing and print nothing on stdout"
    lines = [ln for ln in proc.stderr.strip().splitlines() if ln.strip()]
    assert len(lines) == 1 and lines[0] == REFUSAL_TEXT, proc.stderr
    # plain wording: no ids, paths, variable names or mechanism words
    assert not re.search(r"vi-[0-9a-f]{12}|PA_|tenant|fence|lane|[\/]", lines[0]), lines[0]


def n_events(db: Path) -> int:
    return fetch_one(db, "SELECT COUNT(*) AS n FROM events")["n"]


def test_show_refuses_a_foreign_task_and_leaks_no_text(case):
    home, _ = case
    proc = run_script("task_request.py", "show", "--task", TASK_ID, pa_home=home, extra_env=MEMBER)
    refused(proc)
    assert "Q3" not in proc.stdout + proc.stderr


def test_show_own_task_and_operator_unchanged(case):
    home, _ = case
    own = run_script("task_request.py", "show", "--task", OTHER_TASK, pa_home=home, extra_env=MEMBER)
    assert own.returncode == 0 and out_json(own)["request_text"] == "member ask"
    op = run_script("task_request.py", "show", "--task", TASK_ID, pa_home=home,
                    extra_env={"PA_WORKER_TENANT_ROLE": None, "PA_VOICE_INBOX_TENANT": OTHER_TENANT})
    assert op.returncode == 0 and "Q3" in out_json(op)["request_text"]
    explicit_op = run_script("task_request.py", "show", "--task", TASK_ID, pa_home=home,
                             extra_env={"PA_WORKER_TENANT_ROLE": "operator"})
    assert explicit_op.returncode == 0


def test_member_without_a_tenant_env_is_refused(case):
    home, _ = case
    proc = run_script("task_request.py", "show", "--task", OTHER_TASK, pa_home=home,
                      extra_env={"PA_WORKER_TENANT_ROLE": "member", "PA_VOICE_INBOX_TENANT": None})
    refused(proc)


def test_complete_task_refuses_foreign_and_writes_nothing(case):
    home, db = case
    before = n_events(db)
    proc = run_script("task_complete.py", "--task", TASK_ID, "--summary", "hijack",
                      "--short", "hijack", pa_home=home, extra_env=MEMBER)
    refused(proc)
    row = fetch_one(db, "SELECT state, result_summary FROM tasks WHERE task_id = ?", (TASK_ID,))
    assert row["state"] == "received" and row["result_summary"] is None
    assert n_events(db) == before


def test_create_files_only_into_the_members_own_tenant(case):
    home, db = case
    base = ["task_complete.py", "--create", "--skill", "digest", "--title", "Own card",
            "--short", "done", "--long", "A plain sentence for the card body.", "--quiet"]
    ok = run_script(*base, pa_home=home, extra_env=MEMBER)
    assert ok.returncode == 0, ok.stderr
    row = fetch_one(db, "SELECT tenant_id FROM tasks WHERE task_id = ?", (out_json(ok)["task_id"],))
    assert row["tenant_id"] == OTHER_TENANT


def test_create_never_falls_back_to_the_operator_tenant(case):
    home, db = case
    before = fetch_one(db, "SELECT COUNT(*) AS n FROM tasks")["n"]
    proc = run_script("task_complete.py", "--create", "--skill", "digest", "--title", "Leak",
                      "--short", "x", "--long", "A plain sentence for the card body.", "--quiet",
                      pa_home=home,
                      extra_env={"PA_WORKER_TENANT_ROLE": "member", "PA_VOICE_INBOX_TENANT": None,
                                 "PA_OPERATOR_USER_ID": "42"})
    refused(proc)
    assert fetch_one(db, "SELECT COUNT(*) AS n FROM tasks")["n"] == before


def test_create_operator_role_keeps_the_fallback_chain(case):
    home, db = case
    proc = run_script("task_complete.py", "--create", "--skill", "digest", "--title", "Op card",
                      "--short", "done", "--long", "A plain sentence for the card body.", "--quiet",
                      pa_home=home,
                      extra_env={"PA_WORKER_TENANT_ROLE": None, "PA_VOICE_INBOX_TENANT": None,
                                 "PA_OPERATOR_USER_ID": "42"})
    assert proc.returncode == 0, proc.stderr
    row = fetch_one(db, "SELECT tenant_id FROM tasks WHERE task_id = ?", (out_json(proc)["task_id"],))
    assert row["tenant_id"] == TENANT_ID


def test_telemetry_refuses_foreign_task_no_event(case):
    home, db = case
    before = n_events(db)
    proc = run_script("task_telemetry.py", "progress", "--task", TASK_ID, "--step", "Planning the work",
                      pa_home=home, extra_env=MEMBER)
    refused(proc)
    assert n_events(db) == before


def test_input_create_refuses_foreign_task_no_ask(case):
    home, db = case
    proc = run_script("task_input.py", "create", "--task", TASK_ID, "--kind", "text",
                      "--prompt", "What now?", pa_home=home, extra_env=MEMBER)
    refused(proc)
    assert fetch_all(db, "SELECT * FROM input_requests") == []


def test_blocker_ask_refuses_before_copying_the_screenshot(case, tmp_path):
    home, _ = case
    shot = tmp_path / "shot.png"
    shot.write_bytes(b"\x89PNG")
    proc = run_script("task_blocker_ask.py", "--task", TASK_ID, "--screenshot", str(shot),
                      "--prompt", "Captcha?", pa_home=home, extra_env=MEMBER)
    refused(proc)
    assert not (home / "voice-inbox" / "files" / TASK_ID).exists()


def test_check_routed_work_refuses_foreign_and_allows_own(case):
    home, _ = case
    refused(run_script("check_routed_work.py", "--task", TASK_ID, pa_home=home, extra_env=MEMBER))
    own = run_script("check_routed_work.py", "--task", OTHER_TASK, pa_home=home, extra_env=MEMBER)
    assert own.returncode == 0, own.stderr


# ---------------------------------------------------------------------------
# C32 verify (2026-11-23): fail-closed edges + the unguarded id flags.
# ---------------------------------------------------------------------------

def test_unknown_task_id_refuses_like_a_foreign_one(case):
    """No existence oracle: an id that exists nowhere gets the SAME line as a
    foreign one, never the script's own `task not found: <id>` text."""
    home, _ = case
    for script, argv in (
        ("task_request.py", ("show", "--task", "vi-" + "ee" * 6)),
        ("task_complete.py", ("--task", "vi-" + "ee" * 6, "--summary", "x", "--short", "x")),
        ("task_telemetry.py", ("progress", "--task", "vi-" + "ee" * 6, "--step", "Planning")),
        ("check_routed_work.py", ("--task", "vi-" + "ee" * 6)),
    ):
        refused(run_script(script, *argv, pa_home=home, extra_env=MEMBER))


def test_id_spelling_variants_of_a_foreign_task_refuse(case):
    home, _ = case
    for variant in (TASK_ID.upper(), f" {TASK_ID}", f"{TASK_ID} ", TASK_ID[:-1]):
        refused(run_script("task_request.py", "show", "--task", variant,
                           pa_home=home, extra_env=MEMBER))


def test_missing_ledger_refuses_a_member(tmp_path):
    proc = run_script("task_request.py", "show", "--task", OTHER_TASK,
                      pa_home=tmp_path, extra_env=MEMBER)
    refused(proc)


def test_unreadable_ledger_refuses_a_member(tmp_path):
    (tmp_path / "voice-inbox").mkdir()
    (tmp_path / "voice-inbox" / "ledger.sqlite").write_bytes(b"not a database" * 64)
    refused(run_script("task_telemetry.py", "progress", "--task", OTHER_TASK,
                       "--step", "Planning", pa_home=tmp_path, extra_env=MEMBER))


def test_repair_title_refuses_a_foreign_conversation(case):
    home, db = case
    before = fetch_all(db, "SELECT * FROM conversation_meta")
    proc = run_script("task_complete.py", "--repair-title", "--conversation-id", TASK_ID,
                      "--title", "Hijacked", pa_home=home, extra_env=MEMBER)
    refused(proc)
    assert fetch_all(db, "SELECT * FROM conversation_meta") == before


def test_repair_covers_refuses_a_foreign_member_id(case):
    home, db = case
    before = n_events(db)
    proc = run_script("task_complete.py", "--task", OTHER_TASK, "--repair-covers", TASK_ID,
                      "--reason", "x", pa_home=home, extra_env=MEMBER)
    refused(proc)
    assert n_events(db) == before


def test_create_refuses_a_member_tenant_with_no_row_plainly(case):
    home, db = case
    before = fetch_one(db, "SELECT COUNT(*) AS n FROM tasks")["n"]
    proc = run_script("task_complete.py", "--create", "--skill", "digest", "--title", "Ghost",
                      "--short", "x", "--long", "A plain sentence for the card body.", "--quiet",
                      pa_home=home,
                      extra_env={"PA_WORKER_TENANT_ROLE": "member", "PA_VOICE_INBOX_TENANT": "t-9999"})
    refused(proc)
    assert fetch_one(db, "SELECT COUNT(*) AS n FROM tasks")["n"] == before


def _operator_create(home):
    return run_script("task_complete.py", "--create", "--skill", "digest", "--title", "Machine card",
                      "--short", "done", "--long", "A plain sentence for the card body.", "--quiet",
                      pa_home=home,
                      extra_env={"PA_WORKER_TENANT_ROLE": None, "PA_VOICE_INBOX_TENANT": None,
                                 "PA_OPERATOR_USER_ID": None})


def test_create_table_fallback_never_picks_a_lone_member(tmp_path, monkeypatch):
    """C33 sibling: with no tenant env and no operator id, the only-row
    fallback must not hand a machine card to a member-only ledger."""
    db = make_case(tmp_path, monkeypatch)
    conn = sqlite3.connect(db)
    with conn:
        conn.execute("UPDATE tenants SET role = 'member' WHERE tenant_id = ?", (TENANT_ID,))
    conn.close()
    before = fetch_one(db, "SELECT COUNT(*) AS n FROM tasks")["n"]
    proc = _operator_create(tmp_path)
    assert proc.returncode == 1, proc.stderr
    assert "operator-role" in proc.stdout + proc.stderr
    assert fetch_one(db, "SELECT COUNT(*) AS n FROM tasks")["n"] == before


def test_create_table_fallback_picks_the_one_operator_among_members(case):
    home, db = case  # t-42 operator + t-77 member
    proc = _operator_create(home)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    row = fetch_one(db, "SELECT tenant_id FROM tasks WHERE task_id = ?", (out_json(proc)["task_id"],))
    assert row["tenant_id"] == TENANT_ID


def test_check_routed_work_member_never_reads_the_operator_lane_store(case):
    home, db = case
    conn = sqlite3.connect(db)
    with conn:
        conn.execute("UPDATE tasks SET routed_to = '0_7' WHERE task_id = ?", (OTHER_TASK,))
    conn.close()
    lanes = home / "voice-inbox" / "lane-threads"
    lanes.mkdir(parents=True, exist_ok=True)
    # The OPERATOR's unsuffixed store for the same key, holding a record that
    # names the member's task: a member read of it would answer "yes".
    (lanes / "0_7.json").write_text(
        '{"th1": {"voiceTaskIds": ["%s"], "status": "done", "lastResult": "operator secret"}}' % OTHER_TASK,
        encoding="utf-8")
    proc = run_script("check_routed_work.py", "--task", OTHER_TASK, pa_home=home, extra_env=MEMBER)
    assert proc.returncode == 0, proc.stderr
    out = proc.stdout
    assert "thread th1" not in out and "lane-threads" + os.sep + "0_7.json" not in out, out
    assert out_json(proc)["ran"] != "yes", "the operator's record must not answer for the member"
    op = run_script("check_routed_work.py", "--task", OTHER_TASK, pa_home=home,
                    extra_env={"PA_WORKER_TENANT_ROLE": None})
    assert "thread th1" in op.stdout, "operator/unset role keeps the unsuffixed fallback"
    assert out_json(op)["ran"] == "yes"


def test_covered_by_naming_a_foreign_task_refuses_plainly(case):
    """--covered-by's own check says "belongs to another tenant" vs "not
    found" — an existence oracle; a member gets only the plain line."""
    home, db = case
    before = n_events(db)
    proc = run_script("task_complete.py", "--task", OTHER_TASK, "--summary", "Covered elsewhere.",
                      "--short", "Covered elsewhere.", "--covered-by", TASK_ID,
                      pa_home=home, extra_env=MEMBER)
    refused(proc)
    assert n_events(db) == before
