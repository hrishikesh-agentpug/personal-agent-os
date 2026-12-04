#!/usr/bin/env python3
"""WP-B (telegram-rehome wave, 2026-11-16): route_task.py dead-destination remap.

The incident (vi-51d188bc3d73): a route to a ``channel: "telegram"``-stamped
registry row landed in ``route-queue.jsonl`` — a transport with no consumer
since the bot excision — and the pa fallback re-placed into the same dead
topic every 5 minutes. Nothing ran.

The contract, end to end through the REAL script against a temp registry:

  when the destination classifies dead per wave SPEC §1 (a row outside chat
  ``0`` stamped/absent-channel telegram, or ``hidden``) AND a live pwa
  successor exists (§1 lookup order: ``area_id`` link, then ``lineage.parent``
  newest-``splitAt``, then case-insensitive same name), every target-selection
  seam carries the successor key — ledger ``routed_to``, queue-entry ids,
  decision trace. With NO successor the remap still never invents a
  destination — and since the 2026-11-17 telegram-residue sweep the append
  demux REFUSES the marker-stamped dead target outright (structured
  ``{"ok": false}``; the task falls to the never-injected fallback sweep),
  where WP-B originally let the dead line land byte-identically. A
  registry-read failure still fails OPEN (the remap is a no-op).

Harness: ``test_worker_scripts`` conventions (isolated per-test PA_HOME,
real subprocess; the unit tests import the real helper).
"""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

import test_worker_scripts as tws

route_task = tws.route_task

# The incident shape: the dead telegram-stamped row and its live pwa
# successor, in the exact §1 successor-row shape pinned by the wave SPEC
# (WP-A's writer test copies the same literal; the integration verifier
# diffs the two).
DEAD_KEY = "-1000000000000_20670"
DEAD_NAME = "Architects"
SUCCESSOR_KEY = "0_2"
DEAD_ROW = {"name": DEAD_NAME, "description": "", "channel": "telegram",
            "kind": "standing"}
SUCCESSOR_ROW = {
    "name": DEAD_NAME,
    "description": ("Architects (re-homed from telegram thread 20670, "
                    "telegram-rehome wave 2026-11-16)"),
    "channel": "pwa",
    "kind": "standing",
    "seed_id": "20670",
    "tokens": ["architects"],
    "area_id": DEAD_KEY,
    "lineage": {"parent": DEAD_KEY, "splitAt": "2026-11-16T10:30:00Z"},
}

REMAP_LOG_FRAGMENT = (
    f"[INFO] dead topic {DEAD_KEY} re-placed to successor {SUCCESSOR_KEY}")


def seed_registry(pa_home: Path, registry: dict) -> None:
    (pa_home / "telegram-topic-names.json").write_text(
        json.dumps(registry), encoding="utf-8")


def incident_registry() -> dict:
    """The §1 shape: the dead telegram row plus its live chat-`0` successor
    (area_id link), beside the reserved inbox lane."""
    return {
        "-1000000000000": {"20670": dict(DEAD_ROW)},
        "0": {
            "0": {"name": "Inbox", "description": "ops", "channel": "pwa",
                  "kind": "ops"},
            "2": dict(SUCCESSOR_ROW),
        },
    }


# ---------------------------------------------------------------------------
# T1 — the pure helper (real import, temp registry via PA_HOME)
# ---------------------------------------------------------------------------

def test_unit_area_id_link_successor(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    seed_registry(tmp_path, incident_registry())
    assert route_task.remap_dead_destination(DEAD_KEY) == SUCCESSOR_KEY


def test_unit_lineage_parent_successor(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    seed_registry(tmp_path, {
        "-1000000000000": {"20670": dict(DEAD_ROW)},
        "0": {"3": {**{k: v for k, v in SUCCESSOR_ROW.items() if k != "area_id"},
                    "name": DEAD_NAME, "area_id": "-1000000000000_99999",
                    "lineage": {"parent": DEAD_KEY,
                                "splitAt": "2026-11-16T10:30:00Z"}}},
    })
    assert route_task.remap_dead_destination(DEAD_KEY) == "0_3"


def test_unit_lineage_newest_split_at_wins(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    newer = {"name": DEAD_NAME, "channel": "pwa",
             "lineage": {"parent": DEAD_KEY,
                         "splitAt": "2026-11-16T12:00:00Z"}}
    older = {"name": DEAD_NAME, "channel": "pwa",
             "lineage": {"parent": DEAD_KEY,
                         "splitAt": "2026-11-16T09:00:00Z"}}
    # Newest wins in BOTH dict orders — never first-found.
    seed_registry(tmp_path, {
        "-1000000000000": {"20670": dict(DEAD_ROW)},
        "0": {"4": newer, "3": older},
    })
    assert route_task.remap_dead_destination(DEAD_KEY) == "0_4"
    seed_registry(tmp_path, {
        "-1000000000000": {"20670": dict(DEAD_ROW)},
        "0": {"3": older, "4": newer},
    })
    assert route_task.remap_dead_destination(DEAD_KEY) == "0_4"


def test_unit_name_fallback_successor(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    seed_registry(tmp_path, {
        "-1001234567890": {"1040": {"name": "Reports", "description": "x",
                                    "channel": "telegram"}},
        "0": {"5": {"name": "reports", "description": "", "channel": "pwa"}},
    })
    assert route_task.remap_dead_destination("-1001234567890_1040") == "0_5"


def test_unit_no_successor_passthrough(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    seed_registry(tmp_path, {
        "-1000000000000": {"20670": dict(DEAD_ROW)},
        "0": {"9": {"name": "Unrelated", "channel": "pwa"}},
    })
    assert route_task.remap_dead_destination(DEAD_KEY) == DEAD_KEY


def test_unit_hidden_pwa_row_is_dead_with_successor(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    seed_registry(tmp_path, {
        "-1000000000000": {"20670": {"name": DEAD_NAME, "channel": "pwa",
                                     "hidden": True}},
        "0": {"2": dict(SUCCESSOR_ROW)},
    })
    assert route_task.remap_dead_destination(DEAD_KEY) == SUCCESSOR_KEY


def test_unit_live_chat0_rows_never_remap(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    seed_registry(tmp_path, incident_registry())
    assert route_task.remap_dead_destination(SUCCESSOR_KEY) == SUCCESSOR_KEY
    assert route_task.remap_dead_destination("0_0") == "0_0"


def test_unit_absent_channel_row_is_dead(tmp_path, monkeypatch):
    """The §1 rule: channel absent outside chat `0` ⇒ telegram ⇒ dead."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    seed_registry(tmp_path, {
        "-1001234567890": {"1040": {"name": "Reports",
                                    "description": "report tasks"}},
        "0": {"6": {"name": "Reports", "channel": "pwa",
                    "area_id": "-1001234567890_1040"}},
    })
    assert route_task.remap_dead_destination("-1001234567890_1040") == "0_6"


def test_unit_legacy_bare_string_row_is_dead(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    seed_registry(tmp_path, {
        "-1001234567890": {"1040": "Reports"},
        "0": {"6": {"name": "Reports", "channel": "pwa",
                    "area_id": "-1001234567890_1040"}},
    })
    assert route_task.remap_dead_destination("-1001234567890_1040") == "0_6"


def test_unit_malformed_key_passthrough(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    seed_registry(tmp_path, incident_registry())
    for bad in ("nosep", "abc_def", "_12", "-100_"):
        assert route_task.remap_dead_destination(bad) == bad


def test_unit_area_id_beats_lineage_beats_name(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    seed_registry(tmp_path, {
        "-1000000000000": {"20670": dict(DEAD_ROW)},
        "0": {
            "7": {"name": DEAD_NAME, "channel": "pwa"},          # name only
            "8": {"name": "Other", "channel": "pwa",
                  "lineage": {"parent": DEAD_KEY,
                              "splitAt": "2026-11-16T09:00:00Z"}},
            "9": {"name": "Third", "channel": "pwa", "area_id": DEAD_KEY},
        },
    })
    assert route_task.remap_dead_destination(DEAD_KEY) == "0_9"


def test_unit_registry_read_failure_fails_open(tmp_path, monkeypatch):
    """A missing or corrupt registry is a fail-OPEN no-op — a registry glitch
    must never strand or park a deliverable task."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    assert route_task.remap_dead_destination(DEAD_KEY) == DEAD_KEY
    (tmp_path / "telegram-topic-names.json").write_text("{not json",
                                                        encoding="utf-8")
    assert route_task.remap_dead_destination(DEAD_KEY) == DEAD_KEY


# ---------------------------------------------------------------------------
# T1b — arm (0) merged_into (lane-librarian wave, 2026-11-18; SPEC §2.1):
# the dead row's own merged_into stamp outranks the mechanical arms
# ---------------------------------------------------------------------------

def test_unit_merged_into_arm_wins_over_area_id(tmp_path, monkeypatch):
    """Arm (0): a valid merged_into (matches ^0_\\d+$, existing non-hidden
    chat-`0` row, not the dead key itself) wins even when an area_id link
    could also resolve."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    dead = {**DEAD_ROW, "merged_into": "0_7"}
    seed_registry(tmp_path, {
        "-1000000000000": {"20670": dead},
        "0": {
            "2": dict(SUCCESSOR_ROW),          # area_id link present
            "7": {"name": "Merge Target", "channel": "pwa"},
        },
    })
    assert route_task.remap_dead_destination(DEAD_KEY) == "0_7"


def test_unit_merged_into_to_hidden_or_foreign_target_falls_through(tmp_path, monkeypatch):
    """Tolerant by construction (SPEC §2.1): a merged_into naming a hidden
    chat-`0` row — or a non-chat-`0` key — falls through to the mechanical
    arms, never raises."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    dead = {**DEAD_ROW, "merged_into": "0_8"}   # 0_8 is hidden
    seed_registry(tmp_path, {
        "-1000000000000": {"20670": dead},
        "0": {
            "2": dict(SUCCESSOR_ROW),          # area_id link present
            "8": {"name": "Hidden Lane", "channel": "pwa", "hidden": True},
        },
    })
    assert route_task.remap_dead_destination(DEAD_KEY) == SUCCESSOR_KEY

    seed_registry(tmp_path, {
        "-1000000000000": {"20670": {**DEAD_ROW,
                                     "merged_into": "-1001234567890_5"}},
        "0": {"2": dict(SUCCESSOR_ROW)},
    })
    assert route_task.remap_dead_destination(DEAD_KEY) == SUCCESSOR_KEY

    # self-referencing stamp falls through too
    seed_registry(tmp_path, {
        "-1000000000000": {"20670": {**DEAD_ROW, "merged_into": DEAD_KEY}},
        "0": {"2": dict(SUCCESSOR_ROW)},
    })
    assert route_task.remap_dead_destination(DEAD_KEY) == SUCCESSOR_KEY


def test_unit_marker_row_with_merged_into_resolves(tmp_path, monkeypatch):
    """The §3 marker row (hidden telegram-shaped, stamped merged_into) is
    itself the dead row — arm (0) resolves its deliveries to the mapped
    lane."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    seed_registry(tmp_path, {
        "-1000000000000": {
            "7366": {
                "name": "Credit Cards And Transfers",
                "description": ("Mapping marker for the lane-librarian wave "
                                "2026-11-18 - this telegram key had no "
                                "registry row; its deliveries map to 0_68 "
                                "(Money)."),
                "channel": "telegram",
                "hidden": True,
                "merged_into": "0_68",
            },
        },
        "0": {
            "0": {"name": "Inbox", "description": "ops", "channel": "pwa",
                  "kind": "ops"},
            "68": {"name": "Money", "description": "", "channel": "pwa"},
        },
    })
    assert route_task.remap_dead_destination(
        "-1000000000000_7366") == "0_68"


# ---------------------------------------------------------------------------
# T2 — the incident shape, end to end through the REAL script (can-fail)
# ---------------------------------------------------------------------------

def test_e2e_dead_telegram_route_replaces_to_pwa_successor(tmp_path, monkeypatch):
    db_path = tws.make_case(tmp_path, monkeypatch, topics=False)
    seed_registry(tmp_path, incident_registry())

    proc = tws.run_script(
        "route_task.py", "--task", tws.TASK_ID, "--topic", DEAD_KEY,
        "--reason", "test", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = tws.out_json(proc)
    assert payload["routed_to"] == SUCCESSOR_KEY, (
        f"pre-fix RED symptom: routed_to stayed {payload['routed_to']}")

    task = tws.fetch_one(db_path, "SELECT routed_to FROM tasks WHERE task_id = ?",
                         (tws.TASK_ID,))
    assert task["routed_to"] == SUCCESSOR_KEY

    event = tws.fetch_one(
        db_path, "SELECT payload_json FROM events WHERE task_id = ?"
                 " AND kind = 'task.routed'", (tws.TASK_ID,))
    assert json.loads(event["payload_json"])["routed_to"] == SUCCESSOR_KEY

    vi = tmp_path / "voice-inbox"
    pwa_lines = [json.loads(line) for line in
                 (vi / "route-queue-pwa.jsonl").read_text(encoding="utf-8").splitlines()
                 if line.strip()]
    assert len(pwa_lines) == 1
    assert pwa_lines[0]["chat_id"] == 0
    assert pwa_lines[0]["thread_id"] == 2
    assert pwa_lines[0]["task_id"] == tws.TASK_ID
    assert not (vi / "route-queue.jsonl").exists(), (
        "pre-fix RED symptom: the line landed in the dead telegram queue file")

    assert REMAP_LOG_FRAGMENT in proc.stderr


# ---------------------------------------------------------------------------
# T3 — continuation: the chain's inherited dead topic remaps too
# ---------------------------------------------------------------------------

def test_e2e_unify_chain_inherits_remapped_successor(tmp_path, monkeypatch):
    db_path = tws.make_case(tmp_path, monkeypatch, topics=False)
    seed_registry(tmp_path, incident_registry())

    root_id = "vi-" + "cd" * 6
    # The chain head is a PRIOR turn: the unify sibling scan reads rows with
    # created_at <= the arrival's, inside the 600 s window — seed the root a
    # minute back.
    root_created = (datetime.now(timezone.utc) - timedelta(seconds=60)).isoformat(
        timespec="milliseconds").replace("+00:00", "Z")
    tws.seed_task(db_path, task_id=root_id, state="routed",
                  routed_to=DEAD_KEY, request_text=tws.REQUEST_TEXT,
                  created_at=root_created)
    # tws.TASK_ID carries the same request_text — a rapid re-send the
    # supersede-unify path inherits into the chain conversation, whose
    # newest routed topic is the DEAD key.

    proc = tws.run_script(
        "route_task.py", "--task", tws.TASK_ID, "--topic", "0_0",
        "--reason", "follow-up", "--continues", root_id, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = tws.out_json(proc)
    assert payload["routed_to"] == SUCCESSOR_KEY, (
        f"pre-fix RED symptom: the chain inherit stayed {payload['routed_to']}")

    task = tws.fetch_one(db_path, "SELECT routed_to FROM tasks WHERE task_id = ?",
                         (tws.TASK_ID,))
    assert task["routed_to"] == SUCCESSOR_KEY

    vi = tmp_path / "voice-inbox"
    pwa_lines = [json.loads(line) for line in
                 (vi / "route-queue-pwa.jsonl").read_text(encoding="utf-8").splitlines()
                 if line.strip()]
    assert len(pwa_lines) == 1
    assert pwa_lines[0]["chat_id"] == 0
    assert pwa_lines[0]["thread_id"] == 2
    assert not (vi / "route-queue.jsonl").exists()
    assert REMAP_LOG_FRAGMENT in proc.stderr


# ---------------------------------------------------------------------------
# T4 — blast-radius: no successor ⇒ byte-identical old behavior
# ---------------------------------------------------------------------------

def test_e2e_dead_topic_without_successor_is_byte_identical(tmp_path, monkeypatch):
    """The suite's standing fixture shape: a telegram row with NO chat-`0`
    successor routes exactly as before — dead key everywhere, telegram queue
    file, no remap note."""
    db_path = tws.make_case(tmp_path, monkeypatch)  # topics=True: no chat-0 rows

    proc = tws.run_script(
        "route_task.py", "--task", tws.TASK_ID, "--topic", tws.TOPIC_KEY,
        "--reason", "reports fit here", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = tws.out_json(proc)
    assert payload["routed_to"] == tws.TOPIC_KEY

    task = tws.fetch_one(db_path, "SELECT routed_to FROM tasks WHERE task_id = ?",
                         (tws.TASK_ID,))
    assert task["routed_to"] == tws.TOPIC_KEY

    vi = tmp_path / "voice-inbox"
    tg_lines = [json.loads(line) for line in
                (vi / "route-queue.jsonl").read_text(encoding="utf-8").splitlines()
                if line.strip()]
    assert len(tg_lines) == 1
    assert tg_lines[0]["chat_id"] == tws.CHAT_ID
    assert tg_lines[0]["thread_id"] == tws.THREAD_ID
    assert not (vi / "route-queue-pwa.jsonl").exists()
    assert "re-placed to successor" not in proc.stderr


def test_e2e_incident_row_without_successor_is_untouched(tmp_path, monkeypatch):
    """telegram-residue sweep (2026-11-17) RE-ANCHOR of the no-successor
    byte-identity pin. With no successor the remap leaves the target on the
    dead key — it never invents a destination — but the APPEND no longer
    lands a dead route-queue.jsonl line: the marker-stamped row's refusal
    fires at the writer (structured {"ok": false}, exit 1), the task stays
    routed for the existing never-injected fallback sweep to replay, and the
    dead file stays empty (kept untouched, never deleted)."""
    db_path = tws.make_case(tmp_path, monkeypatch, topics=False)
    seed_registry(tmp_path, {
        "-1000000000000": {"20670": dict(DEAD_ROW)},
        "0": {"0": {"name": "Inbox", "channel": "pwa", "kind": "ops"}},
    })

    proc = tws.run_script(
        "route_task.py", "--task", tws.TASK_ID, "--topic", DEAD_KEY,
        "--reason", "test", pa_home=tmp_path)
    assert proc.returncode == 1
    assert "dead telegram route target" in proc.stdout
    assert DEAD_KEY in proc.stdout

    task = tws.fetch_one(db_path, "SELECT routed_to FROM tasks WHERE task_id = ?",
                         (tws.TASK_ID,))
    assert task["routed_to"] == DEAD_KEY

    vi = tmp_path / "voice-inbox"
    assert not (vi / "route-queue.jsonl").exists() or not [
        line for line in (vi / "route-queue.jsonl").read_text(encoding="utf-8").splitlines()
        if line.strip()]
    assert not (vi / "route-queue-pwa.jsonl").exists()
    assert "re-placed to successor" not in proc.stderr
