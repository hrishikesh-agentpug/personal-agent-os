#!/usr/bin/env python3
"""Brain carry on the route line (unified routing brain phase B, WP-B6).

The routing brain's decision (phase-B spec §2.2, a `BrainCarry`) rides the
route-queue line as the optional `decision` key, so the destination does not
ask the routing question a second time. `route_task.py` is the ONLY writer;
`parse_decision_json` is the python twin of pa `model-router/brain.ts`'s
`parseBrainCarry` and refuses any shape the TS twin would refuse, with one of
the four pinned texts E1-E4.

This file also pins the supersede carve-out (K5): the LANDING supersedes
instead of the join, so the join-time supersede block is skipped.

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
REPO = PROJECT.parents[1]
SCRIPTS = PROJECT / "scripts"
LEDGER_TS = PROJECT / "src" / "ledger.ts"
BRAIN_TS = REPO / "pa" / "src" / "lib" / "model-router" / "brain.ts"

sys.path.insert(0, str(SCRIPTS))
import route_task  # noqa: E402

TENANT_ID = "t-42"
CHAT_ID = -1001234567890
THREAD_ID = 1040
TOPIC_KEY = f"{CHAT_ID}_{THREAD_ID}"
TASK_ID = "vi-" + "ab" * 6
REQUEST_TEXT = "Summarize the Q3 report"

# A valid carry, shaped exactly as spec §2.2 pins it.
VALID_DECISION = {
    "v": 1,
    "tier": "standard",
    "score": 3,
    "chain": ["wb", "wc"],
    "hops": [{"worker": "wb", "model": "mb"}],
    "confidence": "low",
}


# ---------------------------------------------------------------------------
# Extraction + environment helpers (verbatim copies from test_route_home_lane.py)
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
              request_text: str = REQUEST_TEXT, source: str = "text",
              conversation_id: str | None = None,
              steer_mode: str | None = None,
              worker_dispatch_id: str | None = None,
              created_at: str | None = None,
              result_summary: str | None = None,
              feedback_about: str | None = None,
              routed_to: str | None = None,
              skill: str | None = None) -> None:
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
            " state, result_summary, created_at, updated_at, conversation_id, steer_mode,"
            " worker_dispatch_id, feedback_about, routed_to, skill)"
            " VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (task_id, TENANT_ID, source, request_text, state, result_summary,
             created_at if created_at is not None else iso_now(), iso_now(),
             conversation_id if conversation_id is not None else task_id,
             steer_mode, worker_dispatch_id, feedback_about, routed_to, skill),
        )
    conn.close()


def seed_topics(pa_home: Path) -> None:
    (pa_home / "telegram-topic-names.json").write_text(json.dumps({
        str(CHAT_ID): {str(THREAD_ID): {"name": "Reports", "description": "report tasks"}},
    }), encoding="utf-8")


def seed_config(pa_home: Path, yaml_text: str) -> None:
    (pa_home / "config.yaml").write_text(yaml_text, encoding="utf-8")


def run_script(name: str, *argv: str, pa_home: Path,
               extra_env: dict[str, str | None] | None = None) -> subprocess.CompletedProcess:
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
        return [dict(r) for r in conn.execute(sql, params).fetchall()]
    finally:
        conn.close()


def queue_lines(pa_home: Path, name: str = "route-queue.jsonl") -> list[str]:
    queue = pa_home / "voice-inbox" / name
    assert queue.exists(), f"{name} was not written"
    return [line for line in queue.read_text(encoding="utf-8").splitlines() if line.strip()]


def read_queue(pa_home: Path) -> list[dict]:
    return [json.loads(line) for line in queue_lines(pa_home)]


# ---------------------------------------------------------------------------
# Fixture
# ---------------------------------------------------------------------------


def make_case(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, **seed_kwargs) -> Path:
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_task(db_path, **seed_kwargs)
    seed_topics(tmp_path)
    return db_path


def route_with_decision(tmp_path: Path, raw: str, **seed_kwargs) -> subprocess.CompletedProcess:
    return run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "reports fit here",
                      "--decision-json", raw, pa_home=tmp_path)


# ---------------------------------------------------------------------------
# C1 — the carry rides the route line
# ---------------------------------------------------------------------------


def test_c1_decision_is_carried_on_the_queue_line(tmp_path, monkeypatch):
    """C1: a valid carry on a plain route entry lands as the LAST optional
    key, in the spec's canonical key order."""
    make_case(tmp_path, monkeypatch)
    proc = route_with_decision(tmp_path, json.dumps(VALID_DECISION))
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["state"] == "routed"

    entries = read_queue(tmp_path)
    assert len(entries) == 1
    entry = entries[0]
    assert list(entry.keys()) == [
        "q_id", "ts", "task_id", "tenant_id", "chat_id", "thread_id", "text", "ref_id",
        "decision",
    ]
    # Canonical order: v, tier, score, chain, hops, confidence, effort_proj; an
    # absent optional key is omitted (effort_proj is absent here).
    assert entry["decision"] == {
        "v": 1, "tier": "standard", "score": 3, "chain": ["wb", "wc"],
        "hops": [{"worker": "wb", "model": "mb"}], "confidence": "low",
    }
    assert list(entry["decision"].keys()) == [
        "v", "tier", "score", "chain", "hops", "confidence",
    ]


def test_c1_canonical_order_is_rewritten_not_accepted_as_given(tmp_path, monkeypatch):
    """A carry supplied in a scrambled key order comes back CANONICAL — the
    serialized order is the contract, not the caller's dict order."""
    scrambled = {"confidence": "high", "hops": [{"effort": "high", "worker": "wa"}],
                 "chain": ["wa"], "score": 5, "tier": "deep_reasoning", "v": 1,
                 "effort_proj": "applied"}
    make_case(tmp_path, monkeypatch)
    proc = route_with_decision(tmp_path, json.dumps(scrambled))
    assert proc.returncode == 0, proc.stderr
    entry = read_queue(tmp_path)[0]
    # Spec §2.2's serialized order: v, tier, score, chain, hops, confidence,
    # effort_proj — NOT the caller's dict order, and not worker-first hops.
    assert list(entry["decision"].keys()) == [
        "v", "tier", "score", "chain", "hops", "confidence", "effort_proj",
    ]
    assert entry["decision"]["hops"] == [{"worker": "wa", "effort": "high"}]


def test_c1_no_decision_flag_writes_no_decision_key(tmp_path, monkeypatch):
    """The control: today's call shape is byte-unchanged — no `decision` key
    ever appears when the flag is absent."""
    make_case(tmp_path, monkeypatch)
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "reports fit here", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert "decision" not in read_queue(tmp_path)[0]


# ---------------------------------------------------------------------------
# C2 / C2b — the four pinned parser errors
# ---------------------------------------------------------------------------


def test_c2_e1_not_a_json_object(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch)
    proc = route_with_decision(tmp_path, "[1]")
    assert proc.returncode == 2, proc.stdout + proc.stderr
    assert "--decision-json must be a JSON object" in proc.stderr


def test_c2_e1_malformed_json(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch)
    proc = route_with_decision(tmp_path, "{not json")
    assert proc.returncode == 2, proc.stdout + proc.stderr
    assert "--decision-json must be a JSON object" in proc.stderr


def test_c2_e2_unknown_key(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch)
    raw = json.dumps({"v": 1, "tier": "standard", "score": 3, "chain": ["wb"],
                      "hops": [], "x": 1})
    proc = route_with_decision(tmp_path, raw)
    assert proc.returncode == 2, proc.stdout + proc.stderr
    assert "--decision-json has an unknown key: x" in proc.stderr


def test_c2_e3_invalid_field(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch)
    raw = json.dumps({"v": 1, "tier": "standard", "score": 9, "chain": ["wb"], "hops": []})
    proc = route_with_decision(tmp_path, raw)
    assert proc.returncode == 2, proc.stdout + proc.stderr
    assert "--decision-json field score is invalid" in proc.stderr


def test_c2_e4_too_long(tmp_path, monkeypatch):
    """E4 fires on the LENGTH of the raw argument, before any parse."""
    make_case(tmp_path, monkeypatch)
    raw = json.dumps({"v": 1, "tier": "standard", "score": 3,
                      "chain": ["w" * 2000], "hops": []})
    assert len(raw) > 2000
    proc = route_with_decision(tmp_path, raw)
    assert proc.returncode == 2, proc.stdout + proc.stderr
    assert "--decision-json is longer than 2000 characters" in proc.stderr


@pytest.mark.parametrize("raw,field", [
    (json.dumps({"v": 1, "tier": "standard", "score": 3, "chain": ["wb\n"], "hops": []}),
     "chain"),
    (json.dumps({"v": 1, "tier": "standard", "score": 3, "chain": ["wb"],
                 "hops": [{"worker": "wb\n"}]}), "hops"),
])
def test_c2b_trailing_newline_in_a_worker_name_is_rejected(tmp_path, monkeypatch, raw, field):
    """C2b: python's `$` also matches just before a trailing newline, so a
    `match()` would accept "wb\\n" while the TS twin's
    /^[A-Za-z0-9._-]{1,64}$/ rejects it. The twins must accept the same shape."""
    make_case(tmp_path, monkeypatch)
    proc = route_with_decision(tmp_path, raw)
    assert proc.returncode == 2, proc.stdout + proc.stderr
    assert f"--decision-json field {field} is invalid" in proc.stderr


# ---------------------------------------------------------------------------
# C3 — a steer entry carries no decision
# ---------------------------------------------------------------------------


def test_c3_steer_entry_never_carries_a_decision(tmp_path, monkeypatch):
    """A `kind:"steer"` entry is injected into a destination that is ALREADY
    running, so it starts no dispatch and needs no carry (spec §4.6 C3)."""
    make_case(tmp_path, monkeypatch, steer_mode="interrupt")
    proc = route_with_decision(tmp_path, json.dumps(VALID_DECISION))
    assert proc.returncode == 0, proc.stderr
    assert out_json(proc)["steer_outcome"] == "queued"
    entry = read_queue(tmp_path)[0]
    assert entry["kind"] == "steer"
    assert "decision" not in entry


# ---------------------------------------------------------------------------
# C4 — --self-reroute never combines with --decision-json
# ---------------------------------------------------------------------------


def test_c4_self_reroute_refuses_a_decision(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_task(db_path, state="running", routed_to=TOPIC_KEY)
    seed_topics(tmp_path)
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "moved", "--self-reroute",
                      "--decision-json", json.dumps(VALID_DECISION), pa_home=tmp_path)
    assert proc.returncode == 2, proc.stdout + proc.stderr
    assert "--self-reroute cannot be combined with --decision-json" in proc.stderr
    assert not (tmp_path / "voice-inbox" / "route-queue.jsonl").exists()


# ---------------------------------------------------------------------------
# C5 — the LANDING supersedes, not the join
# ---------------------------------------------------------------------------


def _serial_join_case(tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
                      config_yaml: str | None) -> Path:
    """A joiner (TASK_ID, received, self-rooted) --continues into a parent
    that is SELF-ROOTED and parked at awaiting_input — the same fixture shape
    as test_route_continues_supersedes_awaiting_sibling. Self-rooting matters:
    route_task.py SETS the joiner's conversation_id to the --continues target,
    so a sibling seeded into some OTHER conversation would never be seen by
    the supersede query and the 'stays awaiting_input' half would pass for the
    wrong reason in BOTH modes."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_task(db_path)                                   # TASK_ID, received, self-rooted
    parent_id = "vi-" + "55" * 6
    seed_task(db_path, task_id=parent_id, state="awaiting_input",
              request_text="parent request")            # self-rooted
    seed_topics(tmp_path)
    if config_yaml is not None:
        seed_config(tmp_path, config_yaml)
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "continues the parent", "--continues", parent_id,
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    return db_path


def test_c5_serial_mode_leaves_the_awaiting_sibling_alone(tmp_path, monkeypatch):
    """C5: the join-time supersede is skipped — task_steer.py's landing does
    the superseding instead."""
    db_path = _serial_join_case(tmp_path, monkeypatch, None)
    sibling = fetch_one(db_path, "SELECT state FROM tasks WHERE task_id = ?",
                        ("vi-" + "55" * 6,))
    assert sibling["state"] == "awaiting_input", sibling
    assert fetch_all(db_path,
                     "SELECT * FROM events WHERE task_id = ? AND kind = 'task.cancelled'",
                     ("vi-" + "55" * 6,)) == []
    assert len(read_queue(tmp_path)) == 1


# ---------------------------------------------------------------------------
# C7 — decision is serialized BEFORE fallback_from
# ---------------------------------------------------------------------------


@pytest.mark.skipif(
    __import__("importlib").util.find_spec("yaml") is None,
    reason="channels: demux needs PyYAML (load_channels_config)",
)
def test_c7_decision_precedes_fallback_from(tmp_path, monkeypatch):
    """C7: a demoted pwa destination still serializes `decision` immediately
    before `fallback_from`. A root task has no earlier routed turn, so lean_text
    is omitted (WP8 G1, 2026-10-21)."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = make_ledger(tmp_path)
    seed_task(db_path)
    (tmp_path / "telegram-topic-names.json").write_text(json.dumps({
        "0": {"5": {"name": "Inbox"}},
        "-100111": {"0": "General"},
    }), encoding="utf-8")
    seed_config(tmp_path,
                "channels:\n"
                "  pwa:\n"
                "    enabled: false\n"
                "  telegram:\n"
                '    default_conversation: "-100111_0"\n')
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", "0_5",
                      "--reason", "reports fit here",
                      "--decision-json", json.dumps(VALID_DECISION), pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr

    lines = queue_lines(tmp_path)
    assert len(lines) == 1
    line = lines[0].rstrip("\n")
    line_obj = json.loads(line)
    assert line_obj["fallback_from"] == "0_5"
    assert line_obj["decision"]["tier"] == "standard"
    assert list(line_obj.keys())[-2:] == ["decision", "fallback_from"]
    assert line.endswith('"decision":{"v":1,"tier":"standard","score":3,'
                         '"chain":["wb","wc"],"hops":[{"worker":"wb","model":"mb"}],'
                         '"confidence":"low"},'
                         '"fallback_from":"0_5"}')
    assert db_path.exists()


# ---------------------------------------------------------------------------
# C8 — twin pin against pa's brain.ts
# ---------------------------------------------------------------------------


def test_c8_carry_keys_twin_pins_brain_ts():
    """The python CARRY_KEYS tuple and the TS CARRY_KEYS array literal name
    the same fields in the same order — a drift here would let a carry
    through one language and be rejected by the other."""
    source = BRAIN_TS.read_text(encoding="utf-8")
    match = re.search(r"CARRY_KEYS[^=]*=\s*\[([^\]]*)\]", source)
    assert match, "CARRY_KEYS array literal not found in pa/src/lib/model-router/brain.ts"
    ts_keys = tuple(re.findall(r"'([^']*)'", match.group(1)))
    assert ts_keys, "no quoted names extracted from the TS CARRY_KEYS literal"
    assert route_task.CARRY_KEYS == ts_keys, (route_task.CARRY_KEYS, ts_keys)


def test_c8_brain_carry_max_chars_twin_pins_brain_ts():
    source = BRAIN_TS.read_text(encoding="utf-8")
    match = re.search(r"export const BRAIN_CARRY_MAX_CHARS = (\d+);", source)
    assert match, "BRAIN_CARRY_MAX_CHARS not found in brain.ts"
    assert route_task.BRAIN_CARRY_MAX_CHARS == int(match.group(1))


# ---------------------------------------------------------------------------
# Phase C (WP-C4) — the carry carries the rung. Case ids C9/C10, from
# PHASE-C SPEC §4.6. C8 above is the twin pin both sides must keep green.
# ---------------------------------------------------------------------------


def test_c9_rung_two_rides_the_queue_line_last(tmp_path, monkeypatch):
    """C9: a rung-2 (backup judge) carry lands on the route line with `rung`
    as the LAST key. Compared PARSED, never as a raw string: the queue line is
    the canonical `json.dumps` output and will not byte-match the compact
    input literal."""
    raw = {"v": 1, "tier": "standard", "score": 3, "chain": ["wb"],
           "hops": [], "rung": 2}
    make_case(tmp_path, monkeypatch)
    proc = route_with_decision(tmp_path, json.dumps(raw))
    assert proc.returncode == 0, proc.stdout + proc.stderr

    entries = read_queue(tmp_path)
    assert len(entries) == 1
    decision = entries[0]["decision"]
    assert decision == raw, "the parsed decision is the input dict"
    assert list(decision.keys())[-1] == "rung", "the rung serializes LAST"


def test_c9_absent_rung_omits_the_key(tmp_path, monkeypatch):
    """The control: a rung-1 carry is byte-identical to phase B — the key is
    omitted, never written as null or 1."""
    make_case(tmp_path, monkeypatch)
    proc = route_with_decision(tmp_path, json.dumps(VALID_DECISION))
    assert proc.returncode == 0, proc.stdout + proc.stderr
    decision = read_queue(tmp_path)[0]["decision"]
    assert "rung" not in decision
    assert list(decision.keys()) == ["v", "tier", "score", "chain", "hops", "confidence"]


def test_c10_rung_three_is_refused(tmp_path, monkeypatch):
    """C10: rung 3 writes NO carry — the value is invalid, which is a
    different pinned message than the unknown-key E2."""
    raw = json.dumps({"v": 1, "tier": "standard", "score": 3, "chain": ["wb"],
                      "hops": [], "rung": 3})
    make_case(tmp_path, monkeypatch)
    proc = route_with_decision(tmp_path, raw)
    assert proc.returncode == 2, proc.stdout + proc.stderr
    assert "--decision-json field rung is invalid" in proc.stderr


@pytest.mark.parametrize("value", [1, 3, "2", True])
def test_c10_any_rung_outside_two_is_refused(tmp_path, monkeypatch, value):
    """The whole rung vocabulary is {2}; everything else refuses the carry.
    `True` is pinned because python's True == 1 but the twins must agree."""
    raw = json.dumps({"v": 1, "tier": "standard", "score": 3, "chain": ["wb"],
                      "hops": [], "rung": value})
    make_case(tmp_path, monkeypatch)
    proc = route_with_decision(tmp_path, raw)
    assert proc.returncode == 2, proc.stdout + proc.stderr
    assert "--decision-json field rung is invalid" in proc.stderr
