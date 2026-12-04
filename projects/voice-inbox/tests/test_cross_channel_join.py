#!/usr/bin/env python3
"""Cross-channel join writer and delivery back (unified routing brain phase B,
WP-B11).

Two halves of one contract:

1. `create_conversation_task.py` grows an explicit `--origin
   operator|system` (default `system` — the reminder resume keeps its hidden
   bubble) plus `--origin-topic` (valid only with `--origin operator`) and
   `--decision-json` (the brain carry passed through to `route_task.py`).
   `--origin operator` writes NO `origin` key on the `task.received` payload —
   hide-handoff D1: absent key = the operator's own words, which the app shows.
2. `task_complete.py` reads that turn's `origin_topic` back off the ledger and
   posts the answer to the chat topic the message came from, through
   `pa notify --topic-thread` (the delivery demux, never a raw Bot API call).

The F1 canary (J1b) is the shape the rest of the wave gets wrong: a
`<chatId>_<threadId>` key with a NEGATIVE chat id must be passed as
`--origin-topic=<key>`; the space form makes argparse read the value as an
option and exit 2.

Helpers are self-contained copies of test_route_home_lane.py's (same isolated
PA_HOME + real extracted TS schema + real subprocess pattern) — no cross-file
imports.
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

TENANT_ID = "t-42"
CHAT_ID = -1001234567890
TELEGRAM_THREAD = 5001
TELEGRAM_KEY = f"{CHAT_ID}_{TELEGRAM_THREAD}"
PWA_KEY = "0_5"

CONVERSATION_ID = "vi-00000000000b"  # 'b' as the 12th hex char — valid vi-<12 hex>
ROOT_ID = "vi-00000000000a"
SIBLING_ID = "vi-00000000000c"

JOIN_TEXT = "and the roses?"
JOIN_CHARS = len(JOIN_TEXT)

# Pinned strings (spec §2.5 T18 and the cross-channel announce copy).
JOIN_REASON = "Continued here from a message you sent elsewhere"
RESUME_REASON = "Resumed by a reminder into the conversation it was created from"
ORIGIN_DELIVERY_SUBJECT = "Answer from the app conversation"


# ---------------------------------------------------------------------------
# Extraction + environment helpers (verbatim copies from
# test_route_home_lane.py / test_worker_scripts.py)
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


def seed_task(db_path: Path, task_id: str, request_text: str = "the original request",
              state: str = "routed", routed_to: str | None = None,
              conversation_id: str | None = None) -> None:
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
            " state, created_at, updated_at, conversation_id, steer_mode, routed_to)"
            " VALUES (?, ?, 'text', NULL, ?, ?, ?, ?, ?, NULL, ?)",
            (task_id, TENANT_ID, request_text, state, iso_now(), iso_now(),
             conversation_id if conversation_id is not None else task_id, routed_to),
        )
    conn.close()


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


def received_payload(db_path: Path, task_id: str) -> dict:
    events = fetch_all(db_path, "SELECT * FROM events WHERE task_id = ? AND kind = 'task.received'"
                              " ORDER BY event_id", (task_id,))
    assert len(events) == 1, f"expected exactly one task.received event, got {len(events)}"
    return json.loads(events[0]["payload_json"])


def routing_reason(db_path: Path, task_id: str) -> str | None:
    """The reason recorded on the task.routed event (the row's routing_reason
    column carries the same text, but the event is the contract's record)."""
    events = fetch_all(db_path, "SELECT * FROM events WHERE task_id = ? AND kind = 'task.routed'"
                              " ORDER BY event_id DESC", (task_id,))
    assert events, f"no task.routed event for {task_id}"
    return json.loads(events[0]["payload_json"]).get("reason")


def run_script(name: str, *argv: str, pa_home: Path,
               extra_env: dict[str, str | None] | None = None) -> subprocess.CompletedProcess:
    env = {**os.environ, "PA_HOME": str(pa_home), "PA_NOTIFY_DISABLED": "1"}
    # The completion path's loopback guard compares identities only when the
    # CALLER has one, and the provenance stamps only fire on a non-empty env —
    # a manual invocation must fail open and stay clean.
    for key in ("PA_WORKER_DISPATCH_ID", "PA_WORKER_CLI",
                "PA_WORKER_MODEL", "PA_WORKER_EFFORT"):
        env.pop(key, None)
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


# ---------------------------------------------------------------------------
# Fixture: scratch PA_HOME with the registry, and an APP-ONLY conversation
# vi-00000000000b routed to the pwa lane 0_5.
# ---------------------------------------------------------------------------


REGISTRY = {
    str(CHAT_ID): {str(TELEGRAM_THREAD): {"name": "Shopping"}},
    "0": {"5": {"name": "Garden", "channel": "pwa"}},
}


def make_case(tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
              awaiting_sibling: bool = False) -> Path:
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    # The conversation's anchor turn is routed to the PWA lane 0_5, so a task
    # joining it is an app-only conversation — the cross-channel shape.
    seed_task(db_path, ROOT_ID, request_text="How are the roses doing?",
              state="done", routed_to=PWA_KEY, conversation_id=CONVERSATION_ID)
    if awaiting_sibling:
        seed_task(db_path, SIBLING_ID, request_text="Still waiting on your answer",
                  state="awaiting_input", conversation_id=CONVERSATION_ID)
    (tmp_path / "telegram-topic-names.json").write_text(
        json.dumps(REGISTRY), encoding="utf-8")
    return db_path


def pwa_queue_lines(tmp_path: Path) -> list[dict]:
    queue = tmp_path / "voice-inbox" / "route-queue-pwa.jsonl"
    assert queue.exists(), "route-queue-pwa.jsonl was not written"
    return [json.loads(line) for line in
            queue.read_text(encoding="utf-8").splitlines() if line.strip()]


def telegram_queue_lines(tmp_path: Path) -> list[dict]:
    queue = tmp_path / "voice-inbox" / "route-queue.jsonl"
    if not queue.exists():
        return []
    return [json.loads(line) for line in
            queue.read_text(encoding="utf-8").splitlines() if line.strip()]


def join_argv(*extra: str) -> list[str]:
    return ["--conversation-id", CONVERSATION_ID, "--text", JOIN_TEXT, *extra]


# ---------------------------------------------------------------------------
# J1b — the F1 canary. FIRST in the file: it is the argv shape every other
# phase-B caller must copy.
# ---------------------------------------------------------------------------


def test_j1b_space_form_refuses_negative_chat_id(tmp_path, monkeypatch):
    """J1b: J1's exact argv but with the SPACE form
    `--origin-topic -1001234567890_5001` must exit 2 naming `--origin-topic`,
    and write NO task row — argparse reads the bare negative chat id as an
    option.

    The assert pins the SPECIFIC argparse message (`expected one argument`),
    not merely 'names the flag': before the flag exists the same call fails
    with `unrecognized arguments`, which is a different failure. Asserting only
    the loose shape would let this canary pass for the wrong reason. `--origin
    operator` IS passed (spec J1b: "J1's exact argv but with the SPACE form"),
    so the only wrong thing about the call is the flag form."""
    db_path = make_case(tmp_path, monkeypatch)
    proc = run_script("create_conversation_task.py",
                      "--conversation-id", CONVERSATION_ID, "--text", JOIN_TEXT,
                      "--origin", "operator",
                      "--origin-topic", TELEGRAM_KEY, pa_home=tmp_path)
    assert proc.returncode == 2, proc.stdout + proc.stderr
    assert "--origin-topic" in proc.stderr, proc.stderr
    assert "expected one argument" in proc.stderr, proc.stderr
    rows = fetch_all(db_path, "SELECT * FROM tasks WHERE conversation_id = ?",
                     (CONVERSATION_ID,))
    assert len(rows) == 1, "a task row was written despite the argparse refusal"
    assert not (tmp_path / "voice-inbox" / "route-queue-pwa.jsonl").exists()


# ---------------------------------------------------------------------------
# J1 — the cross-channel join
# ---------------------------------------------------------------------------


def test_j1_operator_origin_joins_visible(tmp_path, monkeypatch):
    """J1: `--origin operator --origin-topic=-1001234567890_5001` writes a turn
    with NO `origin` key (the app shows the bubble) plus the origin topic, the
    cross-channel routing reason, and one pwa-queue line."""
    db_path = make_case(tmp_path, monkeypatch)
    proc = run_script("create_conversation_task.py",
                      *join_argv("--origin", "operator",
                                 f"--origin-topic={TELEGRAM_KEY}"),
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr + proc.stdout
    result = out_json(proc)
    assert result["ok"] is True, result
    task_id = result["task_id"]

    payload = received_payload(db_path, task_id)
    assert payload == {"source": "text", "chars": JOIN_CHARS,
                       "origin_topic": TELEGRAM_KEY}, payload
    assert "origin" not in payload
    assert routing_reason(db_path, task_id) == JOIN_REASON

    lines = pwa_queue_lines(tmp_path)
    assert len(lines) == 1, lines
    assert lines[0]["task_id"] == task_id
    assert lines[0]["chat_id"] == 0 and lines[0]["thread_id"] == 5
    assert telegram_queue_lines(tmp_path) == []


# ---------------------------------------------------------------------------
# J2 — the reminder resume keeps WP-H1's hidden bubble
# ---------------------------------------------------------------------------


def test_j2_default_reminder_resume_still_stamps_system(tmp_path, monkeypatch):
    """J2: neither `--origin` nor `--origin-topic` ⇒ the payload is byte-exactly
    WP-H1's `{"source","chars","origin":"system"}` and the reason is the
    reminder's. This is the guard that keeps the reminder resume hidden."""
    db_path = make_case(tmp_path, monkeypatch)
    proc = run_script("create_conversation_task.py", *join_argv(), pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr + proc.stdout
    task_id = out_json(proc)["task_id"]

    payload = received_payload(db_path, task_id)
    assert payload == {"source": "text", "chars": JOIN_CHARS, "origin": "system"}, payload
    assert routing_reason(db_path, task_id) == RESUME_REASON


# ---------------------------------------------------------------------------
# J3 — a chat-0 origin topic is refused
# ---------------------------------------------------------------------------


def test_j3_chat_zero_origin_topic_refused(tmp_path, monkeypatch):
    """J3: `--origin operator --origin-topic=0_5` exits 1 with the pinned error
    and writes no task row."""
    db_path = make_case(tmp_path, monkeypatch)
    proc = run_script("create_conversation_task.py",
                      *join_argv("--origin", "operator", "--origin-topic=0_5"),
                      pa_home=tmp_path)
    assert proc.returncode == 1, proc.stdout + proc.stderr
    payload = out_json(proc)
    assert payload["ok"] is False, payload
    assert payload["error"] == "origin_topic must be a <chatId>_<threadId> key outside chat 0"
    rows = fetch_all(db_path, "SELECT * FROM tasks WHERE conversation_id = ?",
                     (CONVERSATION_ID,))
    assert len(rows) == 1


# ---------------------------------------------------------------------------
# J4 — the join leaves the pending question alone
# ---------------------------------------------------------------------------


def test_j4_join_keeps_awaiting_sibling(tmp_path, monkeypatch):
    """J4: the join does NOT cancel an `awaiting_input` sibling (the landing
    supersedes instead)."""
    db_path = make_case(tmp_path, monkeypatch, awaiting_sibling=True)
    proc = run_script("create_conversation_task.py",
                      *join_argv("--origin", "operator", f"--origin-topic={TELEGRAM_KEY}"),
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr + proc.stdout
    sibling = fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?", (SIBLING_ID,))
    assert sibling["state"] == "awaiting_input", sibling
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                     (ROOT_ID,))["state"] == "done"


# ---------------------------------------------------------------------------
# J5 / J6 — delivery back
# ---------------------------------------------------------------------------


def test_j5_completion_posts_answer_back_to_origin_topic(tmp_path, monkeypatch):
    """J5: completing the J1 task delivers one line back to the origin topic
    through the delivery demux (the PA_ORIGIN_DELIVERY_LOG seam)."""
    db_path = make_case(tmp_path, monkeypatch)
    proc = run_script("create_conversation_task.py",
                      *join_argv("--origin", "operator", f"--origin-topic={TELEGRAM_KEY}"),
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr + proc.stdout
    task_id = out_json(proc)["task_id"]

    log_path = tmp_path / "origin-delivery.jsonl"
    done = run_script("task_complete.py", "--task", task_id,
                      "--summary", "Roses are fine.", "--short", "Fine.",
                      pa_home=tmp_path,
                      extra_env={"PA_ORIGIN_DELIVERY_LOG": str(log_path)})
    assert done.returncode == 0, done.stderr + done.stdout

    lines = [json.loads(l) for l in
             log_path.read_text(encoding="utf-8").splitlines() if l.strip()]
    assert lines == [{"origin_topic": TELEGRAM_KEY, "task_id": task_id,
                      "subject": ORIGIN_DELIVERY_SUBJECT, "body": "Roses are fine."}], lines
    assert fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                     (task_id,))["state"] == "done"


def test_j6_completion_without_origin_topic_delivers_nothing(tmp_path, monkeypatch):
    """J6: a task with no origin_topic never touches the delivery seam — the log
    file stays absent."""
    db_path = make_case(tmp_path, monkeypatch)
    proc = run_script("create_conversation_task.py", *join_argv(), pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr + proc.stdout
    task_id = out_json(proc)["task_id"]

    log_path = tmp_path / "origin-delivery.jsonl"
    done = run_script("task_complete.py", "--task", task_id,
                      "--summary", "Done.", "--short", "Done.",
                      pa_home=tmp_path,
                      extra_env={"PA_ORIGIN_DELIVERY_LOG": str(log_path)})
    assert done.returncode == 0, done.stderr + done.stdout
    assert not log_path.exists(), "a delivery line was written for a task with no origin_topic"


# ---------------------------------------------------------------------------
# J7 — the brain carry rides the same join
# ---------------------------------------------------------------------------


def test_j7_decision_json_rides_the_queue_line(tmp_path, monkeypatch):
    """J7: `--decision-json` passes the brain carry through to route_task.py,
    so the pwa queue line carries `decision`."""
    make_case(tmp_path, monkeypatch)
    carry = json.dumps({"v": 1, "tier": "standard", "score": 3,
                        "chain": ["wb"], "hops": []})
    proc = run_script("create_conversation_task.py",
                      *join_argv("--origin", "operator",
                                 f"--origin-topic={TELEGRAM_KEY}",
                                 "--decision-json", carry),
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr + proc.stdout
    lines = pwa_queue_lines(tmp_path)
    assert len(lines) == 1, lines
    assert lines[0]["decision"] == {"v": 1, "tier": "standard", "score": 3,
                                    "chain": ["wb"], "hops": []}, lines[0]


# ---------------------------------------------------------------------------
# J8 — --origin-topic without --origin operator
# ---------------------------------------------------------------------------


def test_j8_origin_topic_requires_operator_origin(tmp_path, monkeypatch):
    """J8: `--origin-topic=<key>` without `--origin operator` exits 1 with the
    pinned error and writes no task row (the default stays `system`)."""
    db_path = make_case(tmp_path, monkeypatch)
    proc = run_script("create_conversation_task.py",
                      *join_argv(f"--origin-topic={TELEGRAM_KEY}"), pa_home=tmp_path)
    assert proc.returncode == 1, proc.stdout + proc.stderr
    payload = out_json(proc)
    assert payload["ok"] is False, payload
    assert payload["error"] == "--origin-topic requires --origin operator"
    rows = fetch_all(db_path, "SELECT * FROM tasks WHERE conversation_id = ?",
                     (CONVERSATION_ID,))
    assert len(rows) == 1


# ---------------------------------------------------------------------------
# J9 — operator alone, and an invalid origin
# ---------------------------------------------------------------------------


def test_j9_operator_alone_writes_no_origin_keys(tmp_path, monkeypatch):
    """J9a: `--origin operator` with no topic writes neither key (the operator's
    words stay visible, nothing to deliver back to).
    J9b: `--origin bogus` is an argparse choice error (exit 2)."""
    db_path = make_case(tmp_path, monkeypatch)
    proc = run_script("create_conversation_task.py", *join_argv("--origin", "operator"),
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr + proc.stdout
    task_id = out_json(proc)["task_id"]
    payload = received_payload(db_path, task_id)
    assert "origin" not in payload, payload
    assert "origin_topic" not in payload, payload
    assert routing_reason(db_path, task_id) == JOIN_REASON

    bad = run_script("create_conversation_task.py", *join_argv("--origin", "bogus"),
                     pa_home=tmp_path)
    assert bad.returncode == 2, bad.stdout + bad.stderr
    assert "--origin" in bad.stderr, bad.stderr