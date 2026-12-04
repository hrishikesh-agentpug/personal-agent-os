#!/usr/bin/env python3
"""Supersede-unify join gate (2026-11-12 incident, operator directive).

Ground truth (ledger rows, 2026-11-12 05:45-05:51): one operator ask re-sent
5x in 6 minutes. Each send superseded the previous sibling at CREATE (correct:
one live question per conversation), but each new turn made its OWN join
decision from its reply anchor — the survivors landed in TWO different
conversations and both dispatched, running in parallel for ~an hour. Net
violation: the supersede chain did not unify — it fanned out.

The invariant under test: a superseding turn JOINS the conversation of the
chain it belongs to — the whole chain of rapid re-sends stays in ONE
conversation. Enforced at the route-stage join (route_task.py --continues);
the join cancels nothing, the landing (task_steer.py) supersedes.

Red-first: the fixture test below reproduced the incident shape on the
pre-fix code (each send landing in its own anchor conversation).

Helpers are self-contained copies of test_route_conversation_linkage.py's
(same isolated PA_HOME + real extracted TS schema + real subprocess pattern)
— no cross-file imports.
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

import pytest

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parent
SCRIPTS = PROJECT / "scripts"
LEDGER_TS = PROJECT / "src" / "ledger.ts"

TENANT_ID = "t-42"
CHAT_ID = -1001234567890
TOPIC_A = f"{CHAT_ID}_1001"
TOPIC_B = f"{CHAT_ID}_1002"
TOPIC_C = f"{CHAT_ID}_1003"
TOPIC_HOME = f"{CHAT_ID}_2001"
REASON = "Sent to Technology & Accounts automatically - it continues the conversation it came from."
CHAIN_TEXT = ("Brannik already has a login into this machine by the way. But she needs "
              "to be able to access all the folders is what I think is necessary.")
OTHER_TEXT = "A genuinely different request for another thread."

ROOT_A = "vi-" + "aa" * 6
ROOT_B = "vi-" + "bb" * 6
ROOT_C = "vi-" + "cc" * 6


# ---------------------------------------------------------------------------
# Extraction + environment helpers (from test_route_conversation_linkage.py)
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


def iso_stamp(offset_s: float = 0.0) -> str:
    return (datetime.now(timezone.utc) + timedelta(seconds=offset_s)).isoformat(
        timespec="milliseconds").replace("+00:00", "Z")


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


def seed_task(db_path: Path, task_id: str, request_text: str, state: str = "received",
              conversation_id: str | None = None, created_at: str | None = None,
              routed_to: str | None = None, routing_reason: str | None = None,
              source: str = "text") -> None:
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT OR IGNORE INTO tenants"
            " (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)"
            " VALUES (?, 42, ?, 'Operator', ?)",
            (TENANT_ID, CHAT_ID, iso_stamp(-3600)),
        )
        conn.execute(
            "INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text,"
            " state, created_at, updated_at, conversation_id, routed_to, routing_reason)"
            " VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)",
            (task_id, TENANT_ID, source, request_text, state,
             created_at if created_at is not None else iso_stamp(),
             created_at if created_at is not None else iso_stamp(),
             conversation_id if conversation_id is not None else task_id,
             routed_to, routing_reason),
        )
    conn.close()


def seed_topics(pa_home: Path) -> None:
    (pa_home / "telegram-topic-names.json").write_text(json.dumps({
        str(CHAT_ID): {
            "1001": {"name": "Technology & Accounts", "description": "tech thread"},
            "1002": {"name": "Shopping", "description": "shopping thread"},
            "1003": {"name": "Errands", "description": "errands thread"},
        },
    }), encoding="utf-8")


def run_script(name: str, *argv: str, pa_home: Path,
               extra_env: dict[str, str] | None = None) -> subprocess.CompletedProcess:
    env = {k: v for k, v in os.environ.items()
           if k != "PA_WORKER_DISPATCH_ID" and not k.startswith("PA_ROUTE_SUPERSEDE")}
    env["PA_HOME"] = str(pa_home)
    env["PA_NOTIFY_DISABLED"] = "1"
    if extra_env:
        env.update(extra_env)
    return subprocess.run(
        [sys.executable, str(SCRIPTS / name), *argv],
        capture_output=True, encoding="utf-8", errors="replace", env=env, timeout=60,
    )


def route(task_id: str, anchor: str, topic: str, pa_home: Path,
          extra_env: dict[str, str] | None = None) -> subprocess.CompletedProcess:
    return run_script("route_task.py", "--task", task_id, "--topic", topic,
                      "--continues", anchor, "--reason", REASON,
                      pa_home=pa_home, extra_env=extra_env)


def rows(db_path: Path, sql: str, params: tuple = ()) -> list[sqlite3.Row]:
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    out = conn.execute(sql, params).fetchall()
    conn.close()
    return out


def event_payloads(db_path: Path, task_id: str, kind: str) -> list[dict]:
    return [json.loads(r["payload_json"])
            for r in rows(db_path, "SELECT payload_json FROM events"
                                 " WHERE task_id = ? AND kind = ? ORDER BY ts",
                                 (task_id, kind))
            if r["payload_json"]]


@pytest.fixture()
def env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    db_path = make_ledger(tmp_path)
    seed_topics(tmp_path)
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    # Three prior conversations, each already routed to its own topic.
    base = datetime.now(timezone.utc) - timedelta(minutes=30)
    for root, topic in ((ROOT_A, TOPIC_A), (ROOT_B, TOPIC_B), (ROOT_C, TOPIC_C)):
        seed_task(db_path, root, f"the root turn of {root}", state="routed",
                  conversation_id=root, created_at=base.isoformat().replace("+00:00", "Z"),
                  routed_to=topic, routing_reason=REASON)
    return {"pa_home": tmp_path, "db": db_path}


# ---------------------------------------------------------------------------
# The incident fixture: three rapid re-sends, three different anchors
# ---------------------------------------------------------------------------


def test_rapid_resends_across_different_anchors_unify_into_one_conversation(env):
    """Send 1/2/3 carry the SAME words but anchor three DIFFERENT prior
    conversations. All three must land in ONE conversation (the chain's);
    the join no longer cancels elders (the landing supersedes). This test
    reproduced the incident shape (two surviving conversations) on the
    pre-fix join."""
    db = env["db"]
    now = datetime.now(timezone.utc)
    n1, n2, n3 = "vi-" + "d1" * 6, "vi-" + "d2" * 6, "vi-" + "d3" * 6
    seed_task(db, n1, CHAIN_TEXT, state="received", conversation_id=ROOT_A,
              created_at=now.isoformat().replace("+00:00", "Z"))
    seed_task(db, n2, CHAIN_TEXT, state="received", conversation_id=ROOT_B,
              created_at=(now + timedelta(seconds=60)).isoformat().replace("+00:00", "Z"))
    seed_task(db, n3, CHAIN_TEXT, state="received", conversation_id=ROOT_C,
              created_at=(now + timedelta(seconds=120)).isoformat().replace("+00:00", "Z"))

    r1 = route(n1, ROOT_A, TOPIC_A, env["pa_home"])
    assert r1.returncode == 0, r1.stderr
    r2 = route(n2, ROOT_B, TOPIC_B, env["pa_home"])
    assert r2.returncode == 0, r2.stderr
    r3 = route(n3, ROOT_C, TOPIC_C, env["pa_home"])
    assert r3.returncode == 0, r3.stderr

    states = {r["task_id"]: (r["state"], r["conversation_id"], r["routed_to"])
              for r in rows(db, "SELECT task_id, state, conversation_id, routed_to"
                                " FROM tasks WHERE task_id IN (?,?,?)", (n1, n2, n3))}
    # All three land in ONE conversation - the chain's (send 1's).
    assert states[n1][1] == ROOT_A, states
    assert states[n2][1] == ROOT_A, "re-send 2 must inherit the chain's conversation"
    assert states[n3][1] == ROOT_A, "re-send 3 must inherit the chain's conversation"
    # The join cancels nothing: every turn of the chain stays routed.
    assert states[n1][0] == "routed", states
    assert states[n2][0] == "routed", states
    assert states[n3][0] == "routed", states
    # The survivor dispatches to the CHAIN conversation's topic, never its own
    # anchor's.
    assert states[n3][2] == TOPIC_A, states
    # The redirect is auditable on the routed event.
    routed_payloads = event_payloads(db, n3, "task.routed")
    assert routed_payloads and routed_payloads[-1].get("supersede_unified_from") == n2


def test_stale_same_text_outside_the_window_does_not_hijack(env):
    """A verbatim repeat of an ask from >10 minutes ago is a fresh request:
    it must keep its own anchor conversation. (Discriminating half - the
    unify gate must be able to stay closed.)"""
    db = env["db"]
    now = datetime.now(timezone.utc)
    old, fresh = "vi-" + "e1" * 6, "vi-" + "e2" * 6
    seed_task(db, old, CHAIN_TEXT, state="received", conversation_id=ROOT_A,
              created_at=(now - timedelta(minutes=20)).isoformat().replace("+00:00", "Z"))
    seed_task(db, fresh, CHAIN_TEXT, state="received", conversation_id=ROOT_B,
              created_at=now.isoformat().replace("+00:00", "Z"))
    assert route(old, ROOT_A, TOPIC_A, env["pa_home"]).returncode == 0
    r2 = route(fresh, ROOT_B, TOPIC_B, env["pa_home"])
    assert r2.returncode == 0, r2.stderr
    got = {r["task_id"]: (r["state"], r["conversation_id"])
           for r in rows(db, "SELECT task_id, state, conversation_id FROM tasks"
                             " WHERE task_id IN (?,?)", (old, fresh))}
    assert got[fresh] == ("routed", ROOT_B), "outside the window the join keeps its anchor"
    assert got[old] == ("routed", ROOT_A), got


def test_old_disable_key_is_silent_and_the_resend_still_joins(env):
    """The retired on/off env key has no effect: with it set to "0" the re-send
    still joins the chain conversation."""
    db = env["db"]
    now = datetime.now(timezone.utc)
    n1, n2 = "vi-" + "f1" * 6, "vi-" + "f2" * 6
    seed_task(db, n1, CHAIN_TEXT, state="received", conversation_id=ROOT_A,
              created_at=now.isoformat().replace("+00:00", "Z"))
    seed_task(db, n2, CHAIN_TEXT, state="received", conversation_id=ROOT_B,
              created_at=(now + timedelta(seconds=60)).isoformat().replace("+00:00", "Z"))
    assert route(n1, ROOT_A, TOPIC_A, env["pa_home"]).returncode == 0
    r2 = route(n2, ROOT_B, TOPIC_B, env["pa_home"],
               extra_env={"PA_ROUTE_SUPERSEDE_UNIFY": "0"})
    assert r2.returncode == 0, r2.stderr
    got = {r["task_id"]: r["conversation_id"]
           for r in rows(db, "SELECT task_id, conversation_id FROM tasks"
                             " WHERE task_id IN (?,?)", (n1, n2))}
    assert got == {n1: ROOT_A, n2: ROOT_A}, "the retired key must not stop the join"


def test_wholly_cancelled_chain_conversation_is_not_inherited(env):
    """The chain conversation was cancelled wholesale (operator stop): the
    anchor join stands instead of failing the route."""
    db = env["db"]
    now = datetime.now(timezone.utc)
    prior, fresh = "vi-" + "a7" * 6, "vi-" + "a8" * 6
    seed_task(db, prior, CHAIN_TEXT, state="cancelled", conversation_id=ROOT_A,
              created_at=(now - timedelta(seconds=60)).isoformat().replace("+00:00", "Z"))
    # The operator stopped the whole chain conversation: its newest turn (the
    # root itself) reads cancelled.
    conn = sqlite3.connect(db)
    with conn:
        conn.execute("UPDATE tasks SET state = 'cancelled' WHERE task_id = ?", (ROOT_A,))
    conn.close()
    seed_task(db, fresh, CHAIN_TEXT, state="received", conversation_id=ROOT_B,
              created_at=now.isoformat().replace("+00:00", "Z"))
    r = route(fresh, ROOT_B, TOPIC_B, env["pa_home"])
    assert r.returncode == 0, r.stderr
    got = {r_["task_id"]: r_["conversation_id"]
           for r_ in rows(db, "SELECT task_id, conversation_id FROM tasks"
                              " WHERE task_id = ?", (fresh,))}
    assert got[fresh] == ROOT_B, "a cancelled conversation must not inherit the join"


def test_different_texts_are_not_a_chain(env):
    """Different words are different asks, however close together: each keeps
    its own anchor conversation. (Known-bad control for a text-blind join.)"""
    db = env["db"]
    now = datetime.now(timezone.utc)
    first, second = "vi-" + "b7" * 6, "vi-" + "b8" * 6
    seed_task(db, first, CHAIN_TEXT, state="received", conversation_id=ROOT_A,
              created_at=now.isoformat().replace("+00:00", "Z"))
    seed_task(db, second, OTHER_TEXT, state="received", conversation_id=ROOT_B,
              created_at=(now + timedelta(seconds=30)).isoformat().replace("+00:00", "Z"))
    assert route(first, ROOT_A, TOPIC_A, env["pa_home"]).returncode == 0
    r2 = route(second, ROOT_B, TOPIC_B, env["pa_home"])
    assert r2.returncode == 0, r2.stderr
    got = {r_["task_id"]: (r_["state"], r_["conversation_id"])
           for r_ in rows(db, "SELECT task_id, state, conversation_id FROM tasks"
                              " WHERE task_id IN (?,?)", (first, second))}
    assert got == {first: ("routed", ROOT_A), second: ("routed", ROOT_B)}, got


# ---------------------------------------------------------------------------
# Same-conversation re-sends + the inherited skill-home refusal (2026-11-12
# verifier findings 1+2 on the landed unify, LEG A2)
# ---------------------------------------------------------------------------


def test_same_conversation_resend_joins_and_keeps_the_queued_elder(env):
    """A verbatim re-send anchored INTO the chain conversation itself takes no
    redirect (the anchor already IS the chain conversation) - the routed
    elder used to stay standing and the ask ran twice, sequentially
    (verifier LEG A2). The arrival joins the chain conversation; the elder
    stays routed (the landing supersedes, not the join)."""
    db = env["db"]
    now = datetime.now(timezone.utc)
    elder, resend = "vi-" + "c1" * 6, "vi-" + "c2" * 6
    seed_task(db, elder, CHAIN_TEXT, state="routed", conversation_id=ROOT_A,
              created_at=(now - timedelta(seconds=30)).isoformat().replace("+00:00", "Z"),
              routed_to=TOPIC_A, routing_reason=REASON)
    seed_task(db, resend, CHAIN_TEXT, state="received",
              created_at=now.isoformat().replace("+00:00", "Z"))
    r = route(resend, elder, TOPIC_B, env["pa_home"])
    assert r.returncode == 0, r.stderr
    got = {r_["task_id"]: (r_["state"], r_["conversation_id"])
           for r_ in rows(db, "SELECT task_id, state, conversation_id FROM tasks"
                             " WHERE task_id IN (?,?)", (elder, resend))}
    assert got[elder] == ("routed", ROOT_A), "the join must not cancel the elder"
    assert got[resend] == ("routed", ROOT_A), got
    payloads = event_payloads(db, resend, "task.routed")
    assert payloads and payloads[-1].get("supersede_unified_from") == elder


def test_same_conversation_resend_with_a_running_elder_keeps_the_steer_path(env):
    """The chain turn is RUNNING: the unify marks the join but the running
    elder is never cancelled - the steer machinery owns live work, and the
    arrival's entry rides the normal steer path (queue/interrupt), never a
    second parallel dispatch."""
    db = env["db"]
    now = datetime.now(timezone.utc)
    elder, resend = "vi-" + "c4" * 6, "vi-" + "c5" * 6
    seed_task(db, elder, CHAIN_TEXT, state="running", conversation_id=ROOT_A,
              created_at=(now - timedelta(seconds=30)).isoformat().replace("+00:00", "Z"),
              routed_to=TOPIC_A, routing_reason=REASON)
    seed_task(db, resend, CHAIN_TEXT, state="received",
              created_at=now.isoformat().replace("+00:00", "Z"))
    r = route(resend, elder, TOPIC_A, env["pa_home"])
    assert r.returncode == 0, r.stderr
    got = {r_["task_id"]: (r_["state"], r_["conversation_id"])
           for r_ in rows(db, "SELECT task_id, state, conversation_id FROM tasks"
                             " WHERE task_id IN (?,?)", (elder, resend))}
    assert got[elder] == ("running", ROOT_A), "a running elder is the steer machinery's"
    assert got[resend] == ("routed", ROOT_A), got
    payloads = event_payloads(db, resend, "task.routed")
    assert payloads and payloads[-1].get("supersede_unified_from") == elder


def _seed_skill_homed_chain(db, now, elder_topic, arrival_routed_to=None):
    """A skill-rooted conversation homed to TOPIC_HOME, holding a chain turn
    routed to `elder_topic`. Returns (skill_root, elder, fresh) - `fresh` is
    an un-routed same-text arrival in its own conversation. `arrival_routed_to`
    seeds the arrival's OWN prior routed_to: the lineage resolution's first
    candidate (WP-5 order - the arrival's own routed_to, then the ROOT's), and
    the way an inherited redirect target can land off the skill home (the
    skill ROOT's routed_to IS the home, so the refusal can only fire when the
    arrival carries its own off-home placement)."""
    skill_root = "vi-" + "s1" * 6
    elder, fresh = "vi-" + "s2" * 6, "vi-" + "s3" * 6
    seed_task(db, skill_root, "a skill deliverable card", state="done",
              conversation_id=skill_root, source="skill",
              created_at=(now - timedelta(minutes=5)).isoformat().replace("+00:00", "Z"),
              routed_to=TOPIC_HOME)
    seed_task(db, elder, CHAIN_TEXT, state="routed", conversation_id=skill_root,
              created_at=(now - timedelta(seconds=60)).isoformat().replace("+00:00", "Z"),
              routed_to=elder_topic, routing_reason=REASON)
    seed_task(db, fresh, CHAIN_TEXT, state="received",
              created_at=now.isoformat().replace("+00:00", "Z"),
              routed_to=arrival_routed_to)
    return skill_root, elder, fresh


def test_redirect_into_a_skill_homed_conversation_refuses_the_rehome(env):
    """The INHERITED conversation's root is a skill deliverable homed to a
    topic, and the redirect would land off-home: the route must refuse the
    re-home exactly like an anchor homing refuses (verifier finding 2 - the
    anchor check covers only the anchor's own root), writing nothing. The
    arrival carries its own off-home routed_to (TOPIC_C) - the lineage
    resolution's first candidate since the WP-5 root-lineage amendment; the
    elder sibling's topic no longer feeds the inherited target."""
    db = env["db"]
    now = datetime.now(timezone.utc)
    _, _, fresh = _seed_skill_homed_chain(db, now, elder_topic=TOPIC_C,
                                          arrival_routed_to=TOPIC_C)
    r = route(fresh, ROOT_B, TOPIC_B, env["pa_home"])
    assert r.returncode != 0, "a skill-homed conversation must refuse the re-home"
    body = r.stdout + r.stderr
    assert TOPIC_HOME in body and "--reroute" in body, body
    state = rows(db, "SELECT state FROM tasks WHERE task_id = ?", (fresh,))
    assert state[0]["state"] == "received", "the refusal must write nothing"


def test_redirect_onto_the_skill_home_topic_itself_still_succeeds(env):
    """The chain conversation already lives on its skill home lane: the
    redirect places the arrival ON the home topic and must NOT refuse
    (the discriminating half of the inherited-refusal gate)."""
    db = env["db"]
    now = datetime.now(timezone.utc)
    skill_root, _, fresh = _seed_skill_homed_chain(db, now, elder_topic=TOPIC_HOME)
    r = route(fresh, ROOT_B, TOPIC_B, env["pa_home"])
    assert r.returncode == 0, r.stderr
    got = rows(db, "SELECT state, conversation_id, routed_to FROM tasks"
                   " WHERE task_id = ?", (fresh,))
    assert (got[0]["state"], got[0]["conversation_id"], got[0]["routed_to"]) == \
        ("routed", skill_root, TOPIC_HOME), got
