#!/usr/bin/env python3
"""WP-B13 — `scripts/task_steer.py`: steer-outcome and landing markers.

The script under test is the python twin of `src/contracts.ts` §2.3 (phase-B
spec). It is the ONLY writer of phase-B markers: `task.progress` rows whose
payload carries `steer_outcome` or `landed` — never a step, never a state
change, never an `updated_at` bump (the `events.kind` CHECK has no spare slot,
F11). pa core calls it fire-and-forget; this suite drives the REAL script as a
subprocess against an isolated PA_HOME whose ledger is built from the committed
TS schema, so nothing here can touch live state.

Helpers are self-contained copies of `tests/test_route_home_lane.py`'s (same
isolated PA_HOME + real extracted schema + real subprocess pattern) — no
cross-file imports.
"""

from __future__ import annotations

import importlib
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
CONTRACTS_TS = PROJECT / "src" / "contracts.ts"

TENANT_ID = "t-42"
CHAT_ID = -1001234567890

# Synthetic ids only (SPEC §1 Fixtures): conversations are roots, follow-ups
# carry the root's id.
ROOT = "vi-" + "01" * 6
FOLLOW_UP = "vi-" + "02" * 6
RUNNING = "vi-" + "03" * 6
ASKING = "vi-" + "04" * 6
OTHER_ROOT = "vi-" + "05" * 6
OTHER_FOLLOW_UP = "vi-" + "06" * 6
BATCH_HEAD = "vi-" + "07" * 6
BATCH_SECOND = "vi-" + "08" * 6
PLAIN = "vi-" + "09" * 6
BAD_ID = "bad"

SUMMARY_QUEUED = "Waiting for the current task — next up"
SUMMARY_REDIRECTED = "Took over from your earlier message"
SUMMARY_STARTED = "The earlier work had already finished — started right away"
SUMMARY_REDIRECT_CANCEL = "Redirected by your next message"
SUMMARY_SUPERSEDED = "Superseded by a newer request in this conversation."
SUMMARY_BATCH_LANDED = "Picked up together with your other messages"
SUMMARY_SINGLE_LANDED = "Picked up — the earlier task finished"
SUMMARY_TURN_GROUP = "Answered together with your other messages in one reply"


# ---------------------------------------------------------------------------
# Extraction + environment helpers (copied from test_route_home_lane.py)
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


def seed_task(db_path: Path, task_id: str, state: str = "received",
              conversation_id: str | None = None,
              request_text: str = "a request in this conversation",
              created_at: str | None = None) -> None:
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
            (task_id, TENANT_ID, request_text, state,
             created_at if created_at is not None else iso_now(),
             iso_now(),
             conversation_id if conversation_id is not None else task_id),
        )
    conn.close()


def seed_marker(db_path: Path, task_id: str, summary: str, payload: dict) -> None:
    """A pre-existing phase-B marker, written directly so setup never depends
    on the script under test."""
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)"
            " VALUES (?, ?, ?, 'task.progress', ?, ?, ?)",
            (TENANT_ID, task_id, "s-" + "ff" * 6, summary,
             json.dumps(payload, ensure_ascii=False), iso_now()),
        )
    conn.close()


def write_config(pa_home: Path, body: str = "") -> None:
    (pa_home / "config.yaml").write_text(body, encoding="utf-8")


SERIAL_CONFIG = "voice_inbox:\n  inbox_topic: 0_0\n"


def run_steer(*argv: str, pa_home: Path) -> subprocess.CompletedProcess:
    env = {**os.environ, "PA_HOME": str(pa_home), "PA_NOTIFY_DISABLED": "1"}
    return subprocess.run(
        [sys.executable, str(SCRIPTS / "task_steer.py"), *argv],
        capture_output=True, encoding="utf-8", errors="replace", env=env, timeout=60,
    )


def out_json(proc: subprocess.CompletedProcess) -> dict:
    lines = [line for line in proc.stdout.strip().splitlines() if line.strip()]
    assert lines, f"no stdout: rc={proc.returncode} stderr={proc.stderr}"
    return json.loads(lines[-1])


def fetch_all(db_path: Path, sql: str, params: tuple = ()) -> list[dict]:
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        return [dict(row) for row in conn.execute(sql, params).fetchall()]
    finally:
        conn.close()


def task_state(db_path: Path, task_id: str) -> str:
    rows = fetch_all(db_path, "SELECT state FROM tasks WHERE task_id = ?", (task_id,))
    assert rows, f"task {task_id} is missing"
    return rows[0]["state"]


def markers(db_path: Path, task_id: str) -> list[dict]:
    return fetch_all(db_path, "SELECT kind, summary, payload_json FROM events"
                           " WHERE task_id = ? ORDER BY event_id ASC", (task_id,))


def marker_payloads(db_path: Path, task_id: str) -> list[dict]:
    return [json.loads(row["payload_json"]) for row in markers(db_path, task_id)]


def latest_event(db_path: Path, task_id: str, kind: str) -> dict:
    rows = fetch_all(db_path, "SELECT summary, payload_json FROM events"
                           " WHERE task_id = ? AND kind = ? ORDER BY event_id DESC LIMIT 1",
                     (task_id, kind))
    assert rows, f"no {kind} event on {task_id}"
    return rows[0]


# ---------------------------------------------------------------------------
# TS1 — outcome: one marker, and a repeat writes nothing
# ---------------------------------------------------------------------------


def test_TS1_outcome_queued_writes_one_marker_and_dedupes(tmp_path):
    db_path = make_ledger(tmp_path)
    seed_task(db_path, ROOT, state="routed")
    write_config(tmp_path, SERIAL_CONFIG)

    first = run_steer("outcome", "--task", ROOT, "--outcome", "queued", pa_home=tmp_path)
    assert first.returncode == 0, first.stderr
    payload = out_json(first)
    assert payload["ok"] is True
    assert payload["written"] is True
    assert payload["task_id"] == ROOT

    rows = markers(db_path, ROOT)
    assert len(rows) == 1, rows
    assert rows[0]["kind"] == "task.progress"
    assert rows[0]["summary"] == SUMMARY_QUEUED
    assert json.loads(rows[0]["payload_json"]) == {"steer_outcome": "queued"}

    second = run_steer("outcome", "--task", ROOT, "--outcome", "queued", pa_home=tmp_path)
    assert second.returncode == 0, second.stderr
    assert '"written": false' in second.stdout, second.stdout
    assert out_json(second)["reason"] == "duplicate"
    assert len(markers(db_path, ROOT)) == 1


# ---------------------------------------------------------------------------
# TS2 — outcome redirected cancels the named live sibling
# ---------------------------------------------------------------------------


def test_TS2_redirected_cancels_the_named_live_sibling(tmp_path):
    db_path = make_ledger(tmp_path)
    seed_task(db_path, ROOT, state="done")
    seed_task(db_path, RUNNING, state="running", conversation_id=ROOT)
    seed_task(db_path, FOLLOW_UP, state="received", conversation_id=ROOT)
    write_config(tmp_path, SERIAL_CONFIG)

    proc = run_steer("outcome", "--task", FOLLOW_UP, "--outcome", "redirected",
                     "--redirected", RUNNING, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["cancelled"] == [RUNNING], payload

    assert task_state(db_path, RUNNING) == "cancelled"
    cancel = latest_event(db_path, RUNNING, "task.cancelled")
    assert cancel["summary"] == SUMMARY_REDIRECT_CANCEL
    assert json.loads(cancel["payload_json"]) == {"redirected_by": FOLLOW_UP}

    head = markers(db_path, FOLLOW_UP)
    assert len(head) == 1 and head[0]["summary"] == SUMMARY_REDIRECTED
    assert json.loads(head[0]["payload_json"]) == {"steer_outcome": "redirected"}


# ---------------------------------------------------------------------------
# TS3 — a --redirected id in ANOTHER conversation is never touched
# ---------------------------------------------------------------------------


def test_TS3_redirected_ignores_another_conversations_task(tmp_path):
    db_path = make_ledger(tmp_path)
    seed_task(db_path, ROOT, state="done")
    seed_task(db_path, RUNNING, state="running", conversation_id=ROOT)
    seed_task(db_path, OTHER_ROOT, state="done")
    seed_task(db_path, OTHER_FOLLOW_UP, state="running", conversation_id=OTHER_ROOT)
    seed_task(db_path, FOLLOW_UP, state="received", conversation_id=ROOT)
    write_config(tmp_path, SERIAL_CONFIG)

    proc = run_steer("outcome", "--task", FOLLOW_UP, "--outcome", "redirected",
                     "--redirected", OTHER_FOLLOW_UP, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert out_json(proc)["cancelled"] == [], out_json(proc)
    assert task_state(db_path, OTHER_FOLLOW_UP) == "running"
    assert markers(db_path, OTHER_FOLLOW_UP) == []


# ---------------------------------------------------------------------------
# TS4 — serial mode supersedes the conversation's awaiting_input siblings
# ---------------------------------------------------------------------------


def _seed_asking_conversation(tmp_path) -> Path:
    db_path = make_ledger(tmp_path)
    seed_task(db_path, ROOT, state="done")
    seed_task(db_path, ASKING, state="awaiting_input", conversation_id=ROOT)
    seed_task(db_path, FOLLOW_UP, state="received", conversation_id=ROOT)
    return db_path


def test_TS4_started_supersedes_awaiting_input_in_serial_mode(tmp_path):
    db_path = _seed_asking_conversation(tmp_path)
    write_config(tmp_path, SERIAL_CONFIG)

    proc = run_steer("outcome", "--task", FOLLOW_UP, "--outcome", "started",
                     pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["superseded"] == [ASKING], payload

    assert task_state(db_path, ASKING) == "cancelled"
    cancel = latest_event(db_path, ASKING, "task.cancelled")
    assert cancel["summary"] == SUMMARY_SUPERSEDED
    assert json.loads(cancel["payload_json"]) == {"superseded_by": FOLLOW_UP}

    head = markers(db_path, FOLLOW_UP)
    assert len(head) == 1 and head[0]["summary"] == SUMMARY_STARTED
    assert json.loads(head[0]["payload_json"]) == {"steer_outcome": "started"}


# ---------------------------------------------------------------------------
# TS5 — land: a batch of two gets one batched marker each
# ---------------------------------------------------------------------------


def test_TS5_land_batch_marks_every_live_task(tmp_path):
    db_path = make_ledger(tmp_path)
    seed_task(db_path, ROOT, state="done")
    seed_task(db_path, BATCH_HEAD, state="routed", conversation_id=ROOT)
    seed_task(db_path, BATCH_SECOND, state="routed", conversation_id=ROOT)
    write_config(tmp_path, SERIAL_CONFIG)

    proc = run_steer("land", "--task", BATCH_HEAD, "--task", BATCH_SECOND, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["marked"] == [BATCH_HEAD, BATCH_SECOND], payload

    for task_id in (BATCH_HEAD, BATCH_SECOND):
        rows = markers(db_path, task_id)
        assert len(rows) == 1, rows
        assert rows[0]["summary"] == SUMMARY_BATCH_LANDED
        assert json.loads(rows[0]["payload_json"]) == {
            "landed": True, "batch_head": BATCH_HEAD, "batch": [BATCH_HEAD, BATCH_SECOND],
        }


# ---------------------------------------------------------------------------
# TS6 — land: a single waiting task lands once; a non-waiting one never does
# ---------------------------------------------------------------------------


def test_TS6_land_marks_only_a_waiting_task_and_only_once(tmp_path):
    db_path = make_ledger(tmp_path)
    seed_task(db_path, ROOT, state="done")
    seed_task(db_path, PLAIN, state="routed", conversation_id=ROOT)
    seed_task(db_path, BATCH_SECOND, state="routed", conversation_id=ROOT)
    seed_marker(db_path, PLAIN, SUMMARY_QUEUED, {"steer_outcome": "queued"})
    write_config(tmp_path, SERIAL_CONFIG)

    landed = run_steer("land", "--task", PLAIN, pa_home=tmp_path)
    assert landed.returncode == 0, landed.stderr
    assert out_json(landed)["marked"] == [PLAIN], out_json(landed)
    rows = markers(db_path, PLAIN)
    assert len(rows) == 2, rows
    assert rows[1]["summary"] == SUMMARY_SINGLE_LANDED
    assert json.loads(rows[1]["payload_json"]) == {
        "landed": True, "batch_head": PLAIN, "batch": [PLAIN],
    }

    unmarked = run_steer("land", "--task", BATCH_SECOND, pa_home=tmp_path)
    assert unmarked.returncode == 0, unmarked.stderr
    assert out_json(unmarked)["marked"] == [], out_json(unmarked)
    assert markers(db_path, BATCH_SECOND) == []

    repeat = run_steer("land", "--task", PLAIN, pa_home=tmp_path)
    assert repeat.returncode == 0, repeat.stderr
    assert out_json(repeat)["marked"] == [], out_json(repeat)
    assert len(markers(db_path, PLAIN)) == 2


# ---------------------------------------------------------------------------
# TS7 — land across two conversations refuses and writes nothing
# ---------------------------------------------------------------------------


def test_TS7_land_across_conversations_refuses(tmp_path):
    db_path = make_ledger(tmp_path)
    seed_task(db_path, ROOT, state="done")
    seed_task(db_path, BATCH_HEAD, state="routed", conversation_id=ROOT)
    seed_task(db_path, OTHER_ROOT, state="done")
    seed_task(db_path, OTHER_FOLLOW_UP, state="routed", conversation_id=OTHER_ROOT)
    write_config(tmp_path, SERIAL_CONFIG)

    proc = run_steer("land", "--task", BATCH_HEAD, "--task", OTHER_FOLLOW_UP,
                     pa_home=tmp_path)
    assert proc.returncode == 1, f"stdout={proc.stdout!r} stderr={proc.stderr!r}"
    payload = out_json(proc)
    assert payload["ok"] is False
    assert payload["error"] == "every landed task must belong to one conversation", payload
    assert markers(db_path, BATCH_HEAD) == []
    assert markers(db_path, OTHER_FOLLOW_UP) == []


# ---------------------------------------------------------------------------
# TS8 — argv validation exits 2 (never a partial write)
# ---------------------------------------------------------------------------


def test_TS8_bad_task_id_and_bad_outcome_exit_two(tmp_path):
    # A MISSING script file also exits 2, so this case would pass vacuously
    # before the script exists. Pin the file's presence first.
    assert (SCRIPTS / "task_steer.py").exists(), "scripts/task_steer.py is absent"
    db_path = make_ledger(tmp_path)
    seed_task(db_path, ROOT, state="routed")
    write_config(tmp_path, SERIAL_CONFIG)

    bad_id = run_steer("outcome", "--task", BAD_ID, "--outcome", "queued", pa_home=tmp_path)
    assert bad_id.returncode == 2, bad_id.stdout + bad_id.stderr

    bad_outcome = run_steer("outcome", "--task", ROOT, "--outcome", "maybe", pa_home=tmp_path)
    assert bad_outcome.returncode == 2, bad_outcome.stdout + bad_outcome.stderr

    assert markers(db_path, ROOT) == []


# ---------------------------------------------------------------------------
# TS9 — the twin pin: every python constant is byte-equal to contracts.ts
# ---------------------------------------------------------------------------


def _load_steer_module():
    if str(SCRIPTS) not in sys.path:
        sys.path.insert(0, str(SCRIPTS))
    return importlib.import_module("task_steer")


def _contracts_block(name: str) -> str:
    text = CONTRACTS_TS.read_text(encoding="utf-8")
    # An explicit type annotation may sit between the name and `=`
    # (`STEER_OUTCOME_SUMMARIES: Readonly<Record<...>> = {`), so skip to the
    # first `=` and read the initializer up to its terminating `;` at line end.
    match = re.search(rf"export const {name}[^=\n]*= (.*?);\n", text, re.S)
    assert match, f"{name} not found in contracts.ts"
    return match.group(1)


def test_TS9_python_vocabulary_is_byte_equal_to_contracts_ts():
    steer = _load_steer_module()

    ts_outcomes = re.findall(r"'([^']+)'", _contracts_block("STEER_OUTCOMES"))
    assert ts_outcomes == list(steer.STEER_OUTCOMES), ts_outcomes

    summaries_block = _contracts_block("STEER_OUTCOME_SUMMARIES")
    ts_summaries: dict[str, str] = {}
    for match in re.finditer(
            r"(?:'([^']+)'|([A-Za-z][A-Za-z0-9-]*)):\s*'([^']*)'", summaries_block):
        ts_summaries[match.group(1) or match.group(2)] = match.group(3)
    assert ts_summaries, summaries_block
    assert ts_summaries == dict(steer.STEER_OUTCOME_SUMMARIES), ts_summaries

    for const in ("REDIRECTED_CANCEL_SUMMARY", "SUPERSEDED_CANCEL_SUMMARY",
                  "BATCH_LANDED_SUMMARY", "SINGLE_LANDED_SUMMARY",
                  "TURN_GROUP_SUMMARY"):
        ts_value = re.search(r"'([^']*)'", _contracts_block(const))
        assert ts_value, f"{const} is not a plain quoted string"
        assert ts_value.group(1) == getattr(steer, const), const


# ---------------------------------------------------------------------------
# TS10–TS12 — land in serial mode: the chase-up skip (WP-3, vi-visibility
# wave 2026-10-15). A status chase ("status", "any update", …) that lands
# must NOT supersede-cancel the conversation's awaiting_input sibling — the
# ACS incident: three chases landed and each landing killed the run parked
# at awaiting_input. A non-chase (or mixed) batch keeps the supersede.
# ---------------------------------------------------------------------------


def _seed_land_conversation(db_path: Path, head_request: str) -> None:
    seed_task(db_path, ROOT, state="done")
    seed_task(db_path, ASKING, state="awaiting_input", conversation_id=ROOT,
              request_text="the parked request waiting on the operator")
    seed_task(db_path, PLAIN, state="routed", conversation_id=ROOT,
              request_text=head_request)


def test_TS10_non_chase_landing_still_supersedes_awaiting_sibling(tmp_path):
    """Regression guard: a real work turn that lands in serial mode keeps
    today's supersede — the chase skip must narrow it, never remove it."""
    db_path = make_ledger(tmp_path)
    _seed_land_conversation(db_path, "now also file the expense report")
    write_config(tmp_path, SERIAL_CONFIG)

    proc = run_steer("land", "--task", PLAIN, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["superseded"] == [ASKING], payload
    assert task_state(db_path, ASKING) == "cancelled"
    cancel = latest_event(db_path, ASKING, "task.cancelled")
    assert json.loads(cancel["payload_json"]) == {"superseded_by": PLAIN}
    # The landed task itself is untouched by the supersede.
    assert task_state(db_path, PLAIN) == "routed"


def test_TS11_chase_landing_leaves_the_awaiting_sibling_alive(tmp_path):
    """The load-bearing edit: a chase-shaped landing in serial mode still
    lands its own task but supersedes NOTHING — the parked awaiting_input
    sibling (the open question) survives the chase."""
    db_path = make_ledger(tmp_path)
    _seed_land_conversation(db_path, "status")
    write_config(tmp_path, SERIAL_CONFIG)

    proc = run_steer("land", "--task", PLAIN, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["superseded"] == [], payload
    assert task_state(db_path, ASKING) == "awaiting_input"
    assert markers(db_path, ASKING) == []
    # The landing itself still happened for the chase task.
    assert task_state(db_path, PLAIN) == "routed"


def test_TS12_mixed_batch_landing_keeps_the_supersede(tmp_path):
    """A real work turn in the landing batch dominates: chase + work supersedes
    like any batch — the skip fires only when EVERY id is chase-shaped."""
    db_path = make_ledger(tmp_path)
    seed_task(db_path, ROOT, state="done")
    seed_task(db_path, ASKING, state="awaiting_input", conversation_id=ROOT,
              request_text="the parked request waiting on the operator")
    seed_task(db_path, BATCH_HEAD, state="routed", conversation_id=ROOT,
              request_text="any update?")
    seed_task(db_path, BATCH_SECOND, state="routed", conversation_id=ROOT,
              request_text="and also book the flights")
    write_config(tmp_path, SERIAL_CONFIG)

    proc = run_steer("land", "--task", BATCH_HEAD, "--task", BATCH_SECOND,
                     pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["superseded"] == [ASKING], payload
    assert task_state(db_path, ASKING) == "cancelled"


# ---------------------------------------------------------------------------
# TS13–TS15 — outcome: the same chase skip for `started`/`redirected` (WP-3
# delta fix, 2026-10-15, verifier finding F1). cmd_outcome's serial supersede
# was UNCONDITIONAL while cmd_land got the all-chase gate — the kill sequence:
# a task asks a mid-run question (row awaiting_input), the operator chases
# ("any update?"), the chase queues behind the parked run (steer=queue) and
# then records `started` — and supersede_awaiting cancelled the live run. A
# chase-shaped steer task supersedes NOTHING (either arm); an explicit
# non-chase redirect keeps the supersede — the documented deliberate bypass.
# ---------------------------------------------------------------------------


def test_TS13_chase_outcome_started_never_supersedes_the_parked_run(tmp_path):
    """The exact F1 kill sequence: chase text + outcome `started` in serial
    mode must not cancel the parked awaiting_input run."""
    db_path = make_ledger(tmp_path)
    seed_task(db_path, ROOT, state="done")
    seed_task(db_path, ASKING, state="awaiting_input", conversation_id=ROOT,
              request_text="the parked request waiting on the operator")
    seed_task(db_path, FOLLOW_UP, state="received", conversation_id=ROOT,
              request_text="any update?")
    write_config(tmp_path, SERIAL_CONFIG)

    proc = run_steer("outcome", "--task", FOLLOW_UP, "--outcome", "started",
                     pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["superseded"] == [], payload
    assert task_state(db_path, ASKING) == "awaiting_input"
    assert markers(db_path, ASKING) == []
    # The steer marker itself is still written for the chase task — the skip
    # narrows the supersede, never the marker.
    assert marker_payloads(db_path, FOLLOW_UP) == [{"steer_outcome": "started"}]


def test_TS14_explicit_non_chase_redirect_still_supersedes(tmp_path):
    """Regression guard: the deliberate-bypass arm survives the gate — a real
    redirect (non-chase text) in serial mode supersedes like today."""
    db_path = make_ledger(tmp_path)
    seed_task(db_path, ROOT, state="done")
    seed_task(db_path, ASKING, state="awaiting_input", conversation_id=ROOT,
              request_text="the parked request waiting on the operator")
    seed_task(db_path, FOLLOW_UP, state="received", conversation_id=ROOT,
              request_text="forget that — book the flight instead")
    write_config(tmp_path, SERIAL_CONFIG)

    proc = run_steer("outcome", "--task", FOLLOW_UP, "--outcome", "redirected",
                     pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["superseded"] == [ASKING], payload
    assert task_state(db_path, ASKING) == "cancelled"
    cancel = latest_event(db_path, ASKING, "task.cancelled")
    assert cancel["summary"] == SUMMARY_SUPERSEDED
    assert json.loads(cancel["payload_json"]) == {"superseded_by": FOLLOW_UP}


def test_TS15_chase_text_redirect_supersedes_nothing(tmp_path):
    """A chase phrase NEVER supersedes — including through the `redirected`
    arm; only non-chase redirect text is the deliberate bypass."""
    db_path = make_ledger(tmp_path)
    seed_task(db_path, ROOT, state="done")
    seed_task(db_path, ASKING, state="awaiting_input", conversation_id=ROOT,
              request_text="the parked request waiting on the operator")
    seed_task(db_path, FOLLOW_UP, state="received", conversation_id=ROOT,
              request_text="any update?")
    write_config(tmp_path, SERIAL_CONFIG)

    proc = run_steer("outcome", "--task", FOLLOW_UP, "--outcome", "redirected",
                     pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert out_json(proc)["superseded"] == [], out_json(proc)
    assert task_state(db_path, ASKING) == "awaiting_input"
    assert markers(db_path, ASKING) == []


# ---------------------------------------------------------------------------
# L1-L8 — land --claimed-at (AI-475). A `land` with a claim stamp makes a
# batch member parked at `awaiting_input` supersede-eligible when its newest
# pending ask predates the claim instant; an ask at/after the claim is the
# fresh dispatch's own question and the member is kept. Without the flag the
# keep set is the whole landed set (legacy). Can-fail proof: L1 written and
# run BEFORE the fix — it must fail exit 2 (unrecognized argument).
# ---------------------------------------------------------------------------

CLAIM_AT = "2026-10-21T13:50:40.155Z"
ASK_BEFORE = "2026-10-21T13:50:40.000Z"   # before CLAIM_AT
ASK_AT_CLAIM = "2026-10-21T13:50:40.155Z"  # equal to CLAIM_AT (at, not before)
ASK_AFTER = "2026-10-21T13:50:41.000Z"     # after CLAIM_AT
SIBLING = "vi-" + "0a" * 6


def seed_pending_ask(db_path: Path, task_id: str,
                     request_id: str = "ir-" + "cc" * 6,
                     created_at: str | None = None) -> None:
    """A pending input_request on `task_id` with a specific created_at (for
    controlling the ask-vs-claim timing in L2–L5)."""
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT INTO input_requests"
            " (request_id, task_id, tenant_id, kind, prompt, params_json, status, created_at)"
            " VALUES (?, ?, ?, 'text', 'a question', '{}', 'pending', ?)",
            (request_id, task_id, TENANT_ID,
             created_at if created_at is not None else iso_now()),
        )
    conn.close()


def test_L1_land_claimed_at_exits_zero_and_writes_markers(tmp_path):
    db_path = make_ledger(tmp_path)
    seed_task(db_path, ROOT, state="done", request_text="root")
    seed_task(db_path, PLAIN, state="routed", conversation_id=ROOT,
              request_text="do the thing")
    seed_task(db_path, BATCH_SECOND, state="routed", conversation_id=ROOT,
              request_text="also do this")
    write_config(tmp_path, SERIAL_CONFIG)

    proc = run_steer("land", "--task", PLAIN, "--task", BATCH_SECOND,
                     "--claimed-at", CLAIM_AT, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["ok"] is True
    assert set(payload["marked"]) == {PLAIN, BATCH_SECOND}, payload

    for task_id in (PLAIN, BATCH_SECOND):
        rows = markers(db_path, task_id)
        assert len(rows) == 1, rows
        assert rows[0]["summary"] == SUMMARY_BATCH_LANDED
        assert json.loads(rows[0]["payload_json"]) == {
            "landed": True, "batch_head": PLAIN, "batch": [PLAIN, BATCH_SECOND],
        }


def test_L2_batch_member_with_stale_ask_is_superseded(tmp_path):
    """A batch member parked at awaiting_input whose newest pending ask
    predates the claim stamp is superseded (cancelled)."""
    db_path = make_ledger(tmp_path)
    seed_task(db_path, ROOT, state="done", request_text="root request")
    seed_task(db_path, PLAIN, state="routed", conversation_id=ROOT,
              request_text="do the thing")
    seed_task(db_path, ASKING, state="awaiting_input", conversation_id=ROOT,
              request_text="a question from the operator")
    seed_pending_ask(db_path, ASKING, created_at=ASK_BEFORE)
    write_config(tmp_path, SERIAL_CONFIG)

    proc = run_steer("land", "--task", PLAIN, "--task", ASKING,
                     "--claimed-at", CLAIM_AT, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert ASKING in payload["superseded"], payload
    assert task_state(db_path, ASKING) == "cancelled", task_state(db_path, ASKING)
    cancel = latest_event(db_path, ASKING, "task.cancelled")
    assert cancel["summary"] == SUMMARY_SUPERSEDED
    assert json.loads(cancel["payload_json"]) == {"superseded_by": PLAIN}, \
        cancel["payload_json"]


def test_L3_batch_member_with_fresh_ask_is_kept(tmp_path):
    """A batch member at awaiting_input whose newest pending ask was created
    at the claim instant is kept — it is the fresh dispatch's own question."""
    db_path = make_ledger(tmp_path)
    seed_task(db_path, ROOT, state="done", request_text="root request")
    seed_task(db_path, PLAIN, state="routed", conversation_id=ROOT,
              request_text="do the thing")
    seed_task(db_path, ASKING, state="awaiting_input", conversation_id=ROOT,
              request_text="a question from the operator")
    seed_pending_ask(db_path, ASKING, created_at=ASK_AT_CLAIM)
    write_config(tmp_path, SERIAL_CONFIG)

    proc = run_steer("land", "--task", PLAIN, "--task", ASKING,
                     "--claimed-at", CLAIM_AT, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert ASKING not in payload["superseded"], payload
    assert task_state(db_path, ASKING) == "awaiting_input", task_state(db_path, ASKING)


def test_L4_no_claimed_at_keeps_batch_members_legacy(tmp_path):
    """Without --claimed-at the whole landed set is kept — legacy behavior."""
    db_path = make_ledger(tmp_path)
    seed_task(db_path, ROOT, state="done", request_text="root request")
    seed_task(db_path, PLAIN, state="routed", conversation_id=ROOT,
              request_text="do the thing")
    seed_task(db_path, ASKING, state="awaiting_input", conversation_id=ROOT,
              request_text="a question from the operator")
    seed_pending_ask(db_path, ASKING, created_at=ASK_BEFORE)
    write_config(tmp_path, SERIAL_CONFIG)

    proc = run_steer("land", "--task", PLAIN, "--task", ASKING,
                     pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert ASKING not in payload["superseded"], payload
    assert task_state(db_path, ASKING) == "awaiting_input", task_state(db_path, ASKING)


def test_L5_sibling_outside_batch_superseded_regardless(tmp_path):
    """A sibling at awaiting_input OUTSIDE the landed batch is superseded
    unconditionally — the claim stamp only protects batch members."""
    db_path = make_ledger(tmp_path)
    seed_task(db_path, ROOT, state="done", request_text="root request")
    seed_task(db_path, PLAIN, state="routed", conversation_id=ROOT,
              request_text="do the thing")
    seed_task(db_path, ASKING, state="awaiting_input", conversation_id=ROOT,
              request_text="a question from the operator")
    seed_pending_ask(db_path, ASKING, created_at=ASK_BEFORE)
    seed_task(db_path, SIBLING, state="awaiting_input", conversation_id=ROOT,
              request_text="a sibling question")
    write_config(tmp_path, SERIAL_CONFIG)

    proc = run_steer("land", "--task", PLAIN, "--task", ASKING,
                     "--claimed-at", CLAIM_AT, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert SIBLING in payload["superseded"], payload
    assert ASKING in payload["superseded"], payload
    assert task_state(db_path, SIBLING) == "cancelled"
    assert task_state(db_path, ASKING) == "cancelled"
    sibling_cancel = latest_event(db_path, SIBLING, "task.cancelled")
    assert json.loads(sibling_cancel["payload_json"]) == {"superseded_by": PLAIN}


def test_L6_microsecond_plus_zero_offset_parses():
    """parse_iso_utc accepts microsecond precision with +00:00, Z suffix,
    and returns None for unparseable input."""
    steer = _load_steer_module()

    dt = steer.parse_iso_utc("2026-10-21T13:50:40.155123+00:00")
    assert dt is not None, "microsecond +00:00 should parse"
    assert dt.tzinfo is not None
    assert dt.microsecond == 155123
    assert dt.utcoffset().total_seconds() == 0

    dt_z = steer.parse_iso_utc("2026-10-21T13:50:40.155Z")
    assert dt_z is not None, "Z suffix should parse"
    assert dt_z.utcoffset().total_seconds() == 0

    dt_cmp = steer.parse_iso_utc("2026-10-21T13:50:40.155+00:00")
    assert dt_z == dt_cmp, "Z and +00:00 forms of the same instant must parse equal"

    assert steer.parse_iso_utc("not a timestamp") is None
    assert steer.parse_iso_utc("") is None


def test_L7_unparseable_claimed_at_warns_and_keeps_legacy(tmp_path):
    """An unparseable --claimed-at warns on stderr and falls back to legacy
    behavior (the whole landed set is kept) — never a non-zero exit."""
    db_path = make_ledger(tmp_path)
    seed_task(db_path, ROOT, state="done", request_text="root request")
    seed_task(db_path, PLAIN, state="routed", conversation_id=ROOT,
              request_text="do the thing")
    seed_task(db_path, ASKING, state="awaiting_input", conversation_id=ROOT,
              request_text="a question from the operator")
    seed_pending_ask(db_path, ASKING, created_at=ASK_BEFORE)
    write_config(tmp_path, SERIAL_CONFIG)

    proc = run_steer("land", "--task", PLAIN, "--task", ASKING,
                     "--claimed-at", "not-a-timestamp", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert "could not parse" in proc.stderr, proc.stderr
    assert "--claimed-at" in proc.stderr, proc.stderr
    payload = out_json(proc)
    assert ASKING not in payload["superseded"], payload
    assert task_state(db_path, ASKING) == "awaiting_input", task_state(db_path, ASKING)


def test_L8_chase_gate_wins_over_the_claim_stamp(tmp_path):
    """The status-chase gate runs FIRST: a landing whose every task is a
    status chase supersedes nothing at all, claim stamp or not."""
    db_path = make_ledger(tmp_path)
    seed_task(db_path, ROOT, state="done", request_text="root request")
    seed_task(db_path, PLAIN, state="routed", conversation_id=ROOT,
              request_text="any update?")
    seed_task(db_path, ASKING, state="awaiting_input", conversation_id=ROOT,
              request_text="status?")
    seed_pending_ask(db_path, ASKING, created_at=ASK_BEFORE)
    write_config(tmp_path, SERIAL_CONFIG)

    proc = run_steer("land", "--task", PLAIN, "--task", ASKING,
                     "--claimed-at", CLAIM_AT, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["superseded"] == [], payload
    assert task_state(db_path, ASKING) == "awaiting_input", task_state(db_path, ASKING)


# ---------------------------------------------------------------------------
# TT1-TT4 — turn marker writer (WP-B1, D6)
# turn --task <ids> --turn-id <opaque>; live = routed|running only;
# fewer than 2 live → {"turn": false}, no write; else one task.progress marker
# per live task not already carrying this turn_group. Payload:
# {"turn_group": <id>, "turn_tasks": [<live ids ordered by created_at, task_id>]}.
# ---------------------------------------------------------------------------

TURN_ID = "turn-group-abc"
TURN_T0 = "2026-10-21T13:50:37.000Z"
TURN_T1 = "2026-10-21T13:50:40.000Z"


def _seed_turn_conversation(db_path: Path) -> None:
    """ROOT (done) + BATCH_HEAD (routed, earlier) + BATCH_SECOND (running,
    later), all in one conversation."""
    seed_task(db_path, ROOT, state="done", request_text="root")
    seed_task(db_path, BATCH_HEAD, state="routed", conversation_id=ROOT,
              created_at=TURN_T0, request_text="first")
    seed_task(db_path, BATCH_SECOND, state="running", conversation_id=ROOT,
              created_at=TURN_T1, request_text="second")


def test_TT1_two_live_tasks_get_equal_turn_group_and_ordered_tasks(tmp_path):
    db_path = make_ledger(tmp_path)
    _seed_turn_conversation(db_path)
    write_config(tmp_path, SERIAL_CONFIG)

    proc = run_steer("turn", "--task", BATCH_HEAD, "--task", BATCH_SECOND,
                     "--turn-id", TURN_ID, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["ok"] is True
    assert payload["turn"] is True, payload
    assert payload["turn_id"] == TURN_ID, payload
    assert set(payload["marked"]) == {BATCH_HEAD, BATCH_SECOND}, payload

    for task_id in (BATCH_HEAD, BATCH_SECOND):
        rows = markers(db_path, task_id)
        assert len(rows) == 1, rows
        assert rows[0]["kind"] == "task.progress"
        assert rows[0]["summary"] == SUMMARY_TURN_GROUP
        p = json.loads(rows[0]["payload_json"])
        # both carry the same turn_group
        assert p["turn_group"] == TURN_ID
        # both carry the same ordered turn_tasks (by created_at, then task_id)
        assert p["turn_tasks"] == [BATCH_HEAD, BATCH_SECOND], p

    # state never changes
    assert task_state(db_path, BATCH_HEAD) == "routed"
    assert task_state(db_path, BATCH_SECOND) == "running"


def test_TT2_one_live_one_awaiting_writes_nothing(tmp_path):
    db_path = make_ledger(tmp_path)
    seed_task(db_path, ROOT, state="done", request_text="root")
    seed_task(db_path, BATCH_HEAD, state="routed", conversation_id=ROOT,
              request_text="live")
    seed_task(db_path, ASKING, state="awaiting_input", conversation_id=ROOT,
              request_text="waiting")
    write_config(tmp_path, SERIAL_CONFIG)

    proc = run_steer("turn", "--task", BATCH_HEAD, "--task", ASKING,
                     "--turn-id", TURN_ID, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["turn"] is False, payload
    # no markers written on either task
    assert markers(db_path, BATCH_HEAD) == [], markers(db_path, BATCH_HEAD)
    assert markers(db_path, ASKING) == [], markers(db_path, ASKING)


def test_TT3_rerun_same_turn_id_writes_no_duplicates(tmp_path):
    db_path = make_ledger(tmp_path)
    _seed_turn_conversation(db_path)
    write_config(tmp_path, SERIAL_CONFIG)

    first = run_steer("turn", "--task", BATCH_HEAD, "--task", BATCH_SECOND,
                      "--turn-id", TURN_ID, pa_home=tmp_path)
    assert first.returncode == 0, first.stderr
    assert out_json(first)["marked"] == [BATCH_HEAD, BATCH_SECOND]

    second = run_steer("turn", "--task", BATCH_HEAD, "--task", BATCH_SECOND,
                       "--turn-id", TURN_ID, pa_home=tmp_path)
    assert second.returncode == 0, second.stderr
    payload = out_json(second)
    assert payload["turn"] is True, payload
    assert payload["marked"] == [], payload  # already had markers for this turn_group

    # still exactly one marker per task — no duplicate written
    assert len(markers(db_path, BATCH_HEAD)) == 1
    assert len(markers(db_path, BATCH_SECOND)) == 1


def test_TT4_cross_conversation_exits_nonzero(tmp_path):
    db_path = make_ledger(tmp_path)
    seed_task(db_path, ROOT, state="done", request_text="root")
    seed_task(db_path, BATCH_HEAD, state="routed", conversation_id=ROOT,
              request_text="in root conv")
    seed_task(db_path, OTHER_ROOT, state="done", request_text="other root")
    seed_task(db_path, OTHER_FOLLOW_UP, state="running", conversation_id=OTHER_ROOT,
              request_text="in other conv")
    write_config(tmp_path, SERIAL_CONFIG)

    proc = run_steer("turn", "--task", BATCH_HEAD, "--task", OTHER_FOLLOW_UP,
                     "--turn-id", TURN_ID, pa_home=tmp_path)
    assert proc.returncode != 0, f"stdout={proc.stdout!r} stderr={proc.stderr!r}"
    payload = out_json(proc)
    assert payload["ok"] is False, payload
    assert payload["error"] == "every turned task must belong to one conversation", payload
    assert markers(db_path, BATCH_HEAD) == [], markers(db_path, BATCH_HEAD)
    assert markers(db_path, OTHER_FOLLOW_UP) == [], markers(db_path, OTHER_FOLLOW_UP)


# ---------------------------------------------------------------------------
# TS16–TS17 — the shared state spec (request-status wave 1, WP-03):
# newest_marker pinned to tests/fixtures/steer-marker-cases.json (the ONE
# WAITING-rule vector set, twinned by contracts.ts newestSteerMarker and
# public/app.js isWaitingTask), and the terminal set imported from route_task.
# ---------------------------------------------------------------------------

STEER_MARKER_FIXTURE = HERE / "fixtures" / "steer-marker-cases.json"


def test_TS16_newest_marker_matches_shared_fixture(tmp_path):
    """task_steer.newest_marker is the python twin of the WAITING rule: for
    every fixture case it returns the payload `newest` names, and its
    steer_outcome is a WAITING outcome exactly when `waiting` says."""
    task_steer = _load_steer_module()
    fixture = json.loads(STEER_MARKER_FIXTURE.read_text(encoding="utf-8"))
    for case in fixture["cases"]:
        db_path = make_ledger(tmp_path / case["name"])
        task_id = "vi-" + "aa" * 6
        seed_task(db_path, task_id, state="received")
        conn = sqlite3.connect(db_path)
        with conn:
            for index, payload in enumerate(case["payloads"]):
                raw = payload.get("__raw__") if isinstance(payload, dict) else None
                conn.execute(
                    "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary,"
                    " payload_json, ts) VALUES (?, ?, ?, 'task.progress', ?, ?, ?)",
                    (TENANT_ID, task_id, f"s-{index:012x}", "marker",
                     raw if raw is not None else json.dumps(payload), iso_now()))
        newest = case["newest"]
        payloads = case["payloads"]
        got = task_steer.newest_marker(conn, task_id)
        conn.close()
        expected = payloads[newest] if newest is not None else None
        assert got == expected, (case["name"], got, expected)
        newest_payload = payloads[newest] if newest is not None else None
        waiting = (newest is not None
                   and newest_payload.get("steer_outcome") in task_steer.WAITING_OUTCOMES)
        assert waiting == case["waiting"], (case["name"], waiting, case["waiting"])


def test_TS17_task_steer_uses_the_shared_terminal_set():
    """task_steer imports TERMINAL_TASK_STATES from route_task (the shared
    helper's declared set) instead of hand-copying TERMINAL_STATES."""
    task_steer = _load_steer_module()
    route_task = importlib.import_module("route_task")
    assert task_steer.TERMINAL_TASK_STATES is route_task.TERMINAL_TASK_STATES
    assert not hasattr(task_steer, "TERMINAL_STATES")
