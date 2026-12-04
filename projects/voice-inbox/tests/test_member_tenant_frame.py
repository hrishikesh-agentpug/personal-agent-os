#!/usr/bin/env python3
"""WP-7 (member-tenant leak fence, 2026-11-18): the member requester frame,
the role-conditional injection slots, the member briefing tenant filter, the
member work contract, and the mint fence.

Everything here drives the REAL route_task.py subprocess against a ledger
built from the EXTRACTED TS schema (the same harness rules as
test_worker_scripts.py). Operator byte-identity is pinned over there — every
existing golden render passes OPERATOR_SLOT_KWARGS, whose values reproduce
HEAD's bytes exactly; this module pins the member side and the fence:

  - tenant_role_for: fail-closed (missing row / missing table → 'member').
  - the pinned §3.2 member frame (her tenant id interpolated) renders FIRST
    in the target injection text, before {request_text}.
  - no operator-audience/paging/--next wording survives in a member render.
  - the member briefing lookup line carries the tenant filter in the SQL plus
    the filter teaching sentence.
  - --create-topic on a member-class task refuses with the pinned note and
    falls through to the caller's --topic bucket; no lane is minted.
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
REPO = PROJECT.parents[1]
SCRIPTS = PROJECT / "scripts"

sys.path.insert(0, str(SCRIPTS))
import route_task  # noqa: E402

MEMBER_TENANT_ID = "t-1700000000001"  # fictional (public-tracked fixture)
OPERATOR_TENANT_ID = "t-42"
MEMBER_CHAT_ID = 999001
MEMBER_THREAD_ID = 500
MEMBER_TOPIC_KEY = f"{MEMBER_CHAT_ID}_{MEMBER_THREAD_ID}"
MEMBER_TASK_ID = "vi-" + "cd" * 6
MEMBER_REQUEST = "What is on my calendar today?"
MEMBER_TASK_NAME = "Family Planning"


def iso_now() -> str:
    from datetime import datetime, timezone
    return datetime.now(timezone.utc).isoformat(
        timespec="milliseconds").replace("+00:00", "Z")


def make_ledger(tmp_path: Path) -> Path:
    """The ledger built by executing the SQL extracted from the committed TS
    (same harness rule as test_worker_scripts.make_ledger)."""
    vi_dir = tmp_path / "voice-inbox"
    vi_dir.mkdir(parents=True, exist_ok=True)
    db_path = vi_dir / "ledger.sqlite"
    conn = sqlite3.connect(db_path)
    conn.execute("PRAGMA journal_mode = WAL")
    conn.executescript(_extract_schema_sql())
    conn.execute(f"PRAGMA user_version = {_extract_schema_version()}")
    conn.commit()
    conn.close()
    return db_path


def _extract_schema_sql() -> str:
    text = (PROJECT / "src" / "ledger.ts").read_text(encoding="utf-8")
    import re
    match = re.search(r"LEDGER_SCHEMA_SQL = `(.*?)`;", text, re.S)
    assert match, "LEDGER_SCHEMA_SQL template literal not found in ledger.ts"
    return match.group(1)


def _extract_schema_version() -> int:
    import re
    text = (PROJECT / "src" / "ledger.ts").read_text(encoding="utf-8")
    match = re.search(r"export const LEDGER_SCHEMA_VERSION = (\d+);", text)
    assert match, "LEDGER_SCHEMA_VERSION not found in ledger.ts"
    return int(match.group(1))


def seed_tenant(db_path: Path, tenant_id: str, role: str) -> None:
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT OR IGNORE INTO tenants"
            " (tenant_id, telegram_user_id, telegram_chat_id, display_name,"
            "  created_at, role)"
            " VALUES (?, ?, ?, ?, ?, ?)",
            (tenant_id, 42 if role == "operator" else 1700000000001,
             MEMBER_CHAT_ID if role == "member" else 1040, "Tenant", iso_now(),
             role),
        )
    conn.close()


def seed_task(db_path: Path, task_id: str, tenant_id: str,
              request_text: str = MEMBER_REQUEST, state: str = "received",
              conversation_id: str | None = None,
              device_os: str | None = None, device_install: str | None = None,
              device_timezone: str | None = None,
              device_locale: str | None = None) -> None:
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text,"
            " state, created_at, updated_at, conversation_id,"
            " device_os, device_install, device_timezone, device_locale)"
            " VALUES (?, ?, 'text', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (task_id, tenant_id, request_text, state, iso_now(), iso_now(),
             conversation_id if conversation_id is not None else task_id,
             device_os, device_install, device_timezone, device_locale),
        )
    conn.close()


def seed_topics(pa_home: Path) -> None:
    """K2 re-anchor (account-isolation WP-9, 2026-11-26): the member's bucket
    row carries `"tenant"` — it is HER row (§3.9.2), so the ownership gate
    lets her route into it; no assertion changed."""
    (pa_home / "telegram-topic-names.json").write_text(json.dumps({
        str(MEMBER_CHAT_ID): {
            str(MEMBER_THREAD_ID): {"name": "Bucket", "description": "family asks",
                                    "tenant": MEMBER_TENANT_ID},
        },
    }), encoding="utf-8")


def run_script(name: str, *argv: str, pa_home: Path) -> subprocess.CompletedProcess:
    env = {**os.environ, "PA_HOME": str(pa_home), "PA_NOTIFY_DISABLED": "1"}
    for key in [k for k in env if k.startswith(("PA_WORKER_", "PA_ROUTING_"))]:
        del env[key]
    return subprocess.run(
        [sys.executable, str(SCRIPTS / name), *argv],
        capture_output=True, encoding="utf-8", errors="replace", env=env, timeout=60,
    )


def out_json(proc: subprocess.CompletedProcess) -> dict:
    lines = [line for line in proc.stdout.strip().splitlines() if line.strip()]
    assert lines, f"no stdout: rc={proc.returncode} stderr={proc.stderr}"
    return json.loads(lines[-1])


def read_queue(pa_home: Path) -> list[dict]:
    path = pa_home / "voice-inbox" / "route-queue.jsonl"
    if not path.exists():
        return []
    return [json.loads(line) for line in
            path.read_text(encoding="utf-8").splitlines() if line.strip()]


def make_member_case(tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
                     task_id: str = MEMBER_TASK_ID,
                     **task_kwargs) -> Path:
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_tenant(db_path, MEMBER_TENANT_ID, "member")
    seed_tenant(db_path, OPERATOR_TENANT_ID, "operator")
    seed_task(db_path, task_id, MEMBER_TENANT_ID, **task_kwargs)
    seed_topics(tmp_path)
    return db_path


# --- tenant_role_for: fail-closed role read -----------------------------------

def test_tenant_role_for_operator_row(tmp_path):
    db_path = make_ledger(tmp_path)
    seed_tenant(db_path, OPERATOR_TENANT_ID, "operator")
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        assert route_task.tenant_role_for(conn, OPERATOR_TENANT_ID) == "operator"
    finally:
        conn.close()


def test_tenant_role_for_member_row(tmp_path):
    db_path = make_ledger(tmp_path)
    seed_tenant(db_path, MEMBER_TENANT_ID, "member")
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        assert route_task.tenant_role_for(conn, MEMBER_TENANT_ID) == "member"
    finally:
        conn.close()


def test_tenant_role_for_missing_row_and_bad_schema_fail_closed():
    """A missing row reads 'member' (never operator). A schema without the
    tenants table (or the role column) ALSO reads 'member' — the inverse
    failure is a leak."""
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("CREATE TABLE tenants (tenant_id TEXT PRIMARY KEY)")
        conn.execute("INSERT INTO tenants VALUES ('t-someone')")
        assert route_task.tenant_role_for(conn, "t-someone") == "member"
        assert route_task.tenant_role_for(conn, "t-absent") == "member"
        assert route_task.tenant_role_for(conn, "") == "member"
        conn.execute("DROP TABLE tenants")
        assert route_task.tenant_role_for(conn, "t-anything") == "member"
    finally:
        conn.close()


# --- pinned member copy: frame, slots, work contract, briefing line -----------

def test_member_frame_golden():
    """The pinned §3.2 frame copy, with {tenant_id} interpolated, and its own
    trailing blank line (the slot renders first, immediately before
    {request_text})."""
    frame = route_task.injection_slots_for_role("member", MEMBER_TENANT_ID)["requester_frame"]
    assert frame == (
        f"This request comes from a family member's account (tenant {MEMBER_TENANT_ID}), "
        "not the operator. "
        '"My", "me" and "you" in the request mean the requester, never the operator. '
        "The operator's personal state is out of bounds for this request: their "
        "profile, memory, reminders, open promises and condition-resume items, "
        "and open cards in other tenants — do not read them and do not answer "
        "from them. "
        "When you query the assistant's database, filter every tasks/input_requests "
        f"query by tenant_id = '{MEMBER_TENANT_ID}'. "
        "Questions, choices and anything you need from the person go through the "
        "task input question action — never through the operator's channels or "
        "pa ping."
        "\n\n"
    )


def test_operator_slots_are_head_byte_identity():
    """The operator slot values are exactly HEAD's static bytes — this is the
    pin that makes every untouched operator golden render byte-identical."""
    slots = route_task.injection_slots_for_role("operator", "t-x")
    assert slots == {
        "requester_frame": "",
        "summary_audience": "operator",
        "paging_clause": "page via pa ping only if the operator must act",
        "next_parenthetical":
            "operator's next step only; omitted when nothing runnable by operator",
        "auth_clause": (
            "If a tool needs authorization (URL, code, key, password, or an "
            "unanswerable yes/no): pa auth request with the shape, pa auth wait, "
            "then re-run non-interactively — never stall or ask in chat. "
        ),
        "self_reroute_clause": (
            "Choose the topic autonomously — never ask which (torn: the closest "
            "match; state the reason); if it proves wrong mid-task, move it "
            "silently: "
            "python \"{repo}/projects/voice-inbox/scripts/route_task.py\" --task {task_id} "
            "--topic <chatId>_<threadId> --reason \"<one short plain line — where it "
            "was sent and why, in words; no internal ids or codes (AI-230, vi-, "
            "tt-, cr-, WP 1), no file paths, no tool names>\" --self-reroute — "
            "never ask in chat; further turns "
            "land in the new topic. "
        ),
    }


def test_member_template_render_golden():
    """A full member render: the frame rides FIRST, the member wording
    replaces all three operator strings, the work contract is the member
    contract, and no operator-audience/paging wording survives."""
    slots = route_task.injection_slots_for_role("member", MEMBER_TENANT_ID)
    text = route_task.TARGET_INJECTION_TEMPLATE.format(
        task_id=MEMBER_TASK_ID, reason="family ask", request_text=MEMBER_REQUEST,
        repo="REPO", briefing="", framing="", attachments="",
        device_segment=route_task.build_device_segment(
            "Android", "app", "Asia/Kolkata", "en-IN", role="member"),
        work_contract=route_task.work_contract_for_framing("", "member"),
        **slots)
    assert text.startswith(slots["requester_frame"] + MEMBER_REQUEST)
    assert "Asked from the requester's device:" in text
    assert "Asked from the operator's device:" not in text
    assert "The summary is what the requester reads" in text
    assert "The summary is what the operator reads" not in text
    assert "never page — anything you need from the person goes through the task " \
           "input question action" in text
    assert "page via pa ping" not in text
    assert "--next (requester's next step only; omitted when nothing runnable by requester)" in text
    assert "operator's next step only" not in text
    assert "Execute exactly the requester's request text — it is the task." in text
    assert route_task.ORIGINAL_WORK_CONTRACT.strip() not in text


def test_member_work_contract_golden():
    assert route_task.work_contract_for_framing("", "member") == (
        "Execute exactly the requester's request text — it is the task. "
        '"My", "me" and "you" in it refer to the requester, never the operator. '
    )
    # The feedback contract wins over the member arm on feedback turns —
    # role only swaps the STANDING order.
    assert route_task.work_contract_for_framing(
        "x " + route_task.FEEDBACK_TURN_CONTRACT, "member") == \
        route_task.FEEDBACK_TURN_CONTRACT
    # Operator default unchanged.
    assert route_task.work_contract_for_framing("") == route_task.ORIGINAL_WORK_CONTRACT


def test_member_briefing_lookup_line_golden():
    """§3.2 A2: the member lookup query itself carries the tenant filter, plus
    the filter teaching sentence (A4's rule) — and the operator form is
    byte-identical to HEAD."""
    member = route_task._briefing_lookup_line(
        "vi-aaaaaaaaaaaa", "C:/tmp/l.sqlite", role="member",
        tenant_id=MEMBER_TENANT_ID)
    assert member == (
        'Full turn-by-turn record: sqlite3 "C:/tmp/l.sqlite" "SELECT created_at, '
        "request_text, result_summary FROM tasks WHERE conversation_id = "
        f"'vi-aaaaaaaaaaaa' AND tenant_id = '{MEMBER_TENANT_ID}' ORDER BY "
        "created_at ASC\". "
        f"Filter every tasks/input_requests query by tenant_id = '{MEMBER_TENANT_ID}'.\n"
    )
    operator = route_task._briefing_lookup_line("vi-aaaaaaaaaaaa", "C:/tmp/l.sqlite")
    assert operator == (
        'Full turn-by-turn record: sqlite3 "C:/tmp/l.sqlite" "SELECT created_at, '
        "request_text, result_summary FROM tasks WHERE conversation_id = "
        "'vi-aaaaaaaaaaaa' ORDER BY created_at ASC\".\n"
    )


def test_member_lookup_line_escapes_tenant_id():
    """The tenant id never rides the query text raw: it passes the SQLite
    single-quote literal convention (doubled quotes) before interpolation —
    an id carrying a quote cannot break out of the surrounding literals."""
    line = route_task._briefing_lookup_line(
        "vi-aaaaaaaaaaaa", "C:/tmp/l.sqlite", role="member",
        tenant_id="t-1'--DROP")
    assert "tenant_id = 't-1''--DROP'" in line
    assert "tenant_id = 't-1'--DROP'" not in line
    assert route_task._sql_prompt_literal("plain") == "plain"


def test_member_briefing_floor_matches_member_lookup():
    """The floor must grow with the member lookup line — a floor that ignored
    it passes budgets the builder then drops (the WP-2 floor-drift lesson)."""
    member_floor = route_task.conversation_briefing_floor(
        "vi-aaaaaaaaaaaa", "C:/tmp/l.sqlite", role="member",
        tenant_id=MEMBER_TENANT_ID)
    operator_floor = route_task.conversation_briefing_floor(
        "vi-aaaaaaaaaaaa", "C:/tmp/l.sqlite")
    assert member_floor > operator_floor


# --- E2E: real route_task.py, member task -------------------------------------

def test_member_route_e2e_renders_frame(tmp_path, monkeypatch):
    """A member ask routed through the real script: the queue entry text opens
    with her frame (her id in it), carries the member wording everywhere, and
    never the operator frame/audience/paging."""
    db_path = make_member_case(tmp_path, monkeypatch)
    proc = run_script("route_task.py", "--task", MEMBER_TASK_ID,
                      "--topic", MEMBER_TOPIC_KEY,
                      "--reason", "family ask", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    entries = read_queue(tmp_path)
    assert len(entries) == 1
    text = entries[0]["text"]
    assert text.startswith(
        f"This request comes from a family member's account (tenant {MEMBER_TENANT_ID}), ")
    assert f"tenant_id = '{MEMBER_TENANT_ID}'" in text
    assert "The summary is what the requester reads" in text
    assert "page via pa ping" not in text
    assert "operator's next step" not in text
    assert "Execute exactly the operator's request text" not in text
    assert "Asked from the operator's device" not in text
    # The row's routing_reason is untouched by the fence (no refusal note).
    row = sqlite3.connect(db_path).execute(
        "SELECT routing_reason FROM tasks WHERE task_id = ?", (MEMBER_TASK_ID,)).fetchone()
    assert row[0] == "family ask"


def test_member_route_e2e_briefing_carries_tenant_filter(tmp_path, monkeypatch):
    """A member continuation (prior turns exist): the rendered briefing's
    lookup query carries her tenant filter."""
    db_path = make_member_case(tmp_path, monkeypatch)
    seed_task(db_path, "vi-" + "ee" * 6, MEMBER_TENANT_ID,
              request_text="earlier ask", state="done",
              conversation_id=MEMBER_TASK_ID)
    proc = run_script("route_task.py", "--task", MEMBER_TASK_ID,
                      "--topic", MEMBER_TOPIC_KEY,
                      "--reason", "family ask", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    entries = read_queue(tmp_path)
    assert len(entries) == 1
    assert "Conversation so far (" in entries[0]["text"]
    assert (f"AND tenant_id = '{MEMBER_TENANT_ID}' ORDER BY created_at ASC\""
            in entries[0]["text"])
    assert (f"Filter every tasks/input_requests query by tenant_id = "
            f"'{MEMBER_TENANT_ID}'") in entries[0]["text"]


# --- mint fence ----------------------------------------------------------------

def test_member_mint_refusal_falls_through_to_bucket(tmp_path, monkeypatch):
    """--create-topic on a member-class ROOT task refuses with the pinned
    note and falls through to the caller's --topic bucket: no lane minted,
    the routing reason carries the note, the task routes to the bucket."""
    db_path = make_member_case(tmp_path, monkeypatch)
    registry_path = tmp_path / "telegram-topic-names.json"
    proc = run_script("route_task.py", "--task", MEMBER_TASK_ID,
                      "--topic", MEMBER_TOPIC_KEY, "--create-topic",
                      "--topic-name", MEMBER_TASK_NAME,
                      "--reason", "family ask", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    row = sqlite3.connect(db_path).execute(
        "SELECT routed_to, routing_reason FROM tasks WHERE task_id = ?",
        (MEMBER_TASK_ID,)).fetchone()
    assert row[0] == MEMBER_TOPIC_KEY
    assert "(mint refused — topic creation is operator-only for now)" in row[1]
    assert payload["routed_to"] == MEMBER_TOPIC_KEY
    # No lane minted: the registry's chat-0 section is absent/unchanged.
    registry = json.loads(registry_path.read_text(encoding="utf-8"))
    assert "0" not in registry
    # The queue entry went to the bucket key, not a minted 0_<seq> lane.
    entries = read_queue(tmp_path)
    assert len(entries) == 1
    assert entries[0]["chat_id"] == MEMBER_CHAT_ID
    assert entries[0]["thread_id"] == MEMBER_THREAD_ID


# --- check_routed_work: member suffixed store read (WP-7 spec item 3) ----------

def _write_lane_thread(pa_home: Path, key: str, record: dict) -> None:
    d = pa_home / "voice-inbox" / "lane-threads"
    d.mkdir(parents=True, exist_ok=True)
    path = d / f"{key}.json"
    registry = {}
    if path.exists():
        registry = json.loads(path.read_text(encoding="utf-8"))
    registry.update(record)
    path.write_text(json.dumps(registry), encoding="utf-8")


def _seed_routed_member_task(tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
                             task_id: str) -> None:
    make_member_case(tmp_path, monkeypatch, task_id=task_id)
    conn = sqlite3.connect(tmp_path / "voice-inbox" / "ledger.sqlite")
    with conn:
        conn.execute("UPDATE tasks SET state = 'running', routed_to = '0_0'"
                     " WHERE task_id = ?", (task_id,))
    conn.close()


def test_member_routed_work_reads_suffixed_store(tmp_path, monkeypatch):
    """WP-7 spec item 3: a member task's destination evidence lives in
    lane-threads/<key>.t-<tenant>.json — the suffixed file wins, the
    unsuffixed file is the fallback, and neither existing still answers
    'unknown' (never a false 'no')."""
    import sys
    sys.path.insert(0, str(SCRIPTS))
    import check_routed_work as crw

    def check(task_id):
        proc = run_script("check_routed_work.py", "--task", task_id, pa_home=tmp_path)
        assert proc.returncode == 0, proc.stderr
        return json.loads(proc.stdout.strip().splitlines()[-1])

    task_id = "vi-" + "11" * 6
    _seed_routed_member_task(tmp_path, monkeypatch, task_id)
    # Nothing on disk yet → unknown (never 'no').
    assert check(task_id)["ran"] == "unknown"
    # Only the OPERATOR's unsuffixed store exists (the pre-wave shape) —
    # fallback still answers, but the record it holds is not hers.
    _write_lane_thread(tmp_path, "0_0", {"th1": {
        "voiceTaskIds": [task_id], "status": "done", "lastResult": "old answer"}})
    assert check(task_id)["ran"] == "yes"
    # Her own suffixed store carries a RUNNING record for the same task — the
    # verdict flips from 'yes' to 'unknown', which is only possible if the
    # SUFFIXED file was consulted (the unsuffixed file alone still says done).
    # The filename is the PRODUCER's shape — pa lane-key.ts memberLaneStoreKey
    # = `${routingKey}.${tenantId}`, and a tenant id carries its own `t-`
    # (leak-fence code recheck 2026-11-23: this fixture once wrote
    # `0_0.t-t-<id>`, mirroring a reader bug instead of the real store).
    her_store_key = "0_0." + MEMBER_TENANT_ID
    assert her_store_key == "0_0.t-1700000000001"
    _write_lane_thread(tmp_path, her_store_key, {"th1": {
        "voiceTaskIds": [task_id], "status": "running", "lastResult": ""}})
    assert check(task_id)["ran"] == "unknown"
    # And her store completing flips the verdict back via the SUFFIXED read.
    _write_lane_thread(tmp_path, her_store_key, {"th1": {
        "voiceTaskIds": [task_id], "status": "done",
        "lastResult": "her answer"}})
    assert check(task_id)["ran"] == "yes"
    # Path helper unit pins: suffixed-first, unsuffixed fallback.
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    assert crw.topic_threads_path("0_0", MEMBER_TENANT_ID) == str(
        tmp_path / "voice-inbox" / "lane-threads" / f"{her_store_key}.json")
    assert crw.topic_threads_path("0_0", "t-absent") == str(
        tmp_path / "voice-inbox" / "lane-threads" / "0_0.json")
    assert crw.topic_threads_path("0_0") == str(
        tmp_path / "voice-inbox" / "lane-threads" / "0_0.json")


def test_operator_mint_still_mints(tmp_path, monkeypatch):
    """The fence is role-conditional: an operator-class root task with the
    same flags still mints a pwa lane. `topics.mint_policy: open` is required
    — the 'fixed' default (runtime never mints) files every mint to the
    bucket before the role fence is even reached, on both roles."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_tenant(db_path, OPERATOR_TENANT_ID, "operator")
    seed_task(db_path, MEMBER_TASK_ID, OPERATOR_TENANT_ID)
    (tmp_path / "telegram-topic-names.json").write_text(json.dumps({
        str(MEMBER_CHAT_ID): {
            str(MEMBER_THREAD_ID): {"name": "Bucket", "description": "ops"},
        },
    }), encoding="utf-8")
    (tmp_path / "config.yaml").write_text(
        "topics:\n  mint_policy: open\n", encoding="utf-8")
    proc = run_script("route_task.py", "--task", MEMBER_TASK_ID,
                      "--topic", MEMBER_TOPIC_KEY, "--create-topic",
                      "--topic-name", "Weekly-report",
                      "--reason", "ops ask", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    registry = json.loads(
        (tmp_path / "telegram-topic-names.json").read_text(encoding="utf-8"))
    assert "0" in registry, "operator mint must still create the chat-0 section"
    row = sqlite3.connect(db_path).execute(
        "SELECT routed_to, routing_reason FROM tasks WHERE task_id = ?",
        (MEMBER_TASK_ID,)).fetchone()
    assert row[1].startswith("formed ")
    assert "mint refused" not in row[1]
