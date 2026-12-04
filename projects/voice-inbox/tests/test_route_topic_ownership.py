#!/usr/bin/env python3
"""WP-9 (account-isolation §3.9.6): topic ownership at route_task.py's two
`routed_to` writers.

Rule (SPEC §3.9.6): a task's owner is `null` for an operator-role tenant,
else its `tenant_id`. A write of `routed_to = K` is allowed iff K is the
inbox key or the registry row's owner equals the task owner; a disallowed
target is REPLACED by the inbox key (never an error). The one exception is
P5's member `--self-reroute` refusal (C35): it keeps its refusal, narrowed
to keys she does not own.

Harness: fixtures via test_worker_scripts (make_ledger / seed_task /
run_script / fetch helpers) plus member tenant rows and member tasks via
test_member_tenant_frame (seed_tenant / seed_task — its signature carries
the tenant). The §8 E5 registry is seeded here: `0_0` Inbox, `0_4` Health
(operator standing), `0_61` Investments (operator), `0_62`/`0_63` Health
rows for fictional members A and B, `0_99` a row whose `tenant` is not a
non-empty string. All ids are fictional (public-tracked fixture shapes).

The not-yet-existing topic_ownership functions are reached through guarded
dynamic imports so this file RUNS red before the implementation lands
(never a collection error) — the W3 red-first discipline.
"""

from __future__ import annotations

import importlib
import json
import sqlite3
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parent
SCRIPTS = PROJECT / "scripts"

sys.path.insert(0, str(HERE))
sys.path.insert(0, str(SCRIPTS))

import test_worker_scripts as tws  # noqa: E402
import test_member_tenant_frame as tmtf  # noqa: E402
import route_task  # noqa: E402

# Fictional tenants: the operator fixture tenant from test_worker_scripts and
# two member tenants in the member-frame file's shape.
OPERATOR_TENANT = tws.TENANT_ID            # t-42 (role row seeded explicitly)
MEMBER_A = tmtf.MEMBER_TENANT_ID           # t-1700000000001
MEMBER_B = "t-1700000000002"               # fictional second member (E5e)

INBOX_KEY = "0_0"
OP_HEALTH = "0_4"
OP_INVEST = "0_61"
A_HEALTH = "0_62"
B_HEALTH = "0_63"
BROKEN_KEY = "0_99"                        # `tenant` present, not a string

CALLER_REASON = "better placement"
REASON_MEMBER = "Placed in your inbox."
REASON_OPERATOR = "Placed in the inbox: the chosen topic belongs to another account."
P5_REFUSAL_TEXT = ("This request stays in this account's inbox and can't be "
                   "moved to another topic.")
COMPOSITE_SUFFIX = " (task moved here mid-task — continue the running work, do not start over)"


def assert_no_queue_file(pa_home: Path) -> None:
    """No route entry was written on ANY channel (the landed refusal test's
    absence proof)."""
    vi = pa_home / "voice-inbox"
    assert not (vi / "route-queue.jsonl").exists()
    assert not (vi / "route-queue-pwa.jsonl").exists()

MEMBER_TASK = "vi-" + "a1" * 6
OPERATOR_TASK = "vi-" + "a2" * 6
MEMBER_ROOT = "vi-" + "b1" * 6
MEMBER_WORK = "vi-" + "b2" * 6
OPERATOR_ROOT = "vi-" + "c1" * 6
OPERATOR_WORK = "vi-" + "c2" * 6


def own_fn(name: str):
    """Reach a topic_ownership function through a guarded dynamic import so
    the pre-implementation run is a clean per-test red, never a collection
    error (W3 red-first rule)."""
    try:
        mod = importlib.import_module("topic_ownership")
    except ModuleNotFoundError as exc:
        pytest.fail(f"red-first: scripts/topic_ownership.py does not exist yet ({exc})")
    fn = getattr(mod, name, None)
    if fn is None:
        pytest.fail(f"red-first: topic_ownership.{name} is not defined yet")
    return fn


def seed_ownership_registry(pa_home: Path) -> None:
    """The §8 E5 registry: operator rows carry no `tenant`; member rows are
    the §3.9.2 shape (channel pwa, kind ops, hidden, tenant, template_id)."""
    (pa_home / "telegram-topic-names.json").write_text(json.dumps({
        "0": {
            "0": {"name": "Inbox", "description": "the inbox lane"},
            "4": {"name": "Health", "description": "standing operator area"},
            "61": {"name": "Investments", "description": "operator investments area"},
            "62": {"name": f"Health ({MEMBER_A})", "description": "her own health area",
                   "channel": "pwa", "kind": "ops", "hidden": True,
                   "tenant": MEMBER_A, "template_id": "health"},
            "63": {"name": f"Health ({MEMBER_B})", "description": "B's own health area",
                   "channel": "pwa", "kind": "ops", "hidden": True,
                   "tenant": MEMBER_B, "template_id": "health"},
            "99": {"name": "Broken", "description": "bad tenant shape", "tenant": 42},
        },
    }), encoding="utf-8")


def seed_tenants(db_path: Path) -> None:
    tmtf.seed_tenant(db_path, MEMBER_A, "member")
    tmtf.seed_tenant(db_path, OPERATOR_TENANT, "operator")
    # MEMBER_B needs her OWN telegram_user_id: tmtf.seed_tenant hardcodes the
    # member id and the UNIQUE column would silently IGNORE a second member
    # row. E5e's ownership check reads the REGISTRY row's tenant, never the
    # tenants table — the ledger row here keeps the fixture honest.
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute(
            "INSERT OR IGNORE INTO tenants"
            " (tenant_id, telegram_user_id, telegram_chat_id, display_name,"
            "  created_at, role)"
            " VALUES (?, 1700000000002, 999002, 'Tenant', ?, 'member')",
            (MEMBER_B, tmtf.iso_now()),
        )
    conn.close()


def seed_task_for(db_path: Path, task_id: str, tenant_id: str, state: str = "received",
                  routed_to: str | None = None,
                  conversation_id: str | None = None,
                  source: str = "text") -> None:
    """A task under an explicit tenant: the member-frame seeder carries the
    tenant argument; the worker-scripts seeder pins the operator tenant."""
    if tenant_id == OPERATOR_TENANT:
        tws.seed_task(db_path, task_id=task_id, state=state, routed_to=routed_to,
                      conversation_id=conversation_id, source=source)
    else:
        tmtf.seed_task(db_path, task_id, tenant_id, state=state,
                       conversation_id=conversation_id)
        if routed_to is not None or source != "text":
            conn = sqlite3.connect(db_path)
            with conn:
                if routed_to is not None:
                    conn.execute("UPDATE tasks SET routed_to = ? WHERE task_id = ?",
                                 (routed_to, task_id))
                if source != "text":
                    conn.execute("UPDATE tasks SET source = ? WHERE task_id = ?",
                                 (source, task_id))
            conn.close()


def make_route_case(tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
                    task_id: str, tenant_id: str, **task_kwargs) -> Path:
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = tws.make_ledger(tmp_path)
    seed_tenants(db_path)
    seed_task_for(db_path, task_id, tenant_id, **task_kwargs)
    seed_ownership_registry(tmp_path)
    return db_path


def make_self_reroute_case(tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
                           tenant_id: str, old_key: str) -> Path:
    """The seed_self_reroute_case shape under an explicit tenant: a done
    skill-root home task plus the running work turn executing under it."""
    root = MEMBER_ROOT if tenant_id == MEMBER_A else OPERATOR_ROOT
    work = MEMBER_WORK if tenant_id == MEMBER_A else OPERATOR_WORK
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = tws.make_ledger(tmp_path)
    seed_tenants(db_path)
    seed_task_for(db_path, root, tenant_id, state="done", routed_to=old_key,
                  conversation_id=root, source="skill")
    seed_task_for(db_path, work, tenant_id, state="running", routed_to=old_key,
                  conversation_id=root)
    seed_ownership_registry(tmp_path)
    return db_path


# ---------------------------------------------------------------------------
# §8 E5 — the normal routing path (route_task.py without --self-reroute)
# ---------------------------------------------------------------------------


def test_e5a_member_to_an_operator_area_lands_in_the_inbox(tmp_path, monkeypatch):
    db_path = make_route_case(tmp_path, monkeypatch, MEMBER_TASK, MEMBER_A)
    proc = tws.run_script("route_task.py", "--task", MEMBER_TASK,
                          "--topic", OP_INVEST, "--reason", CALLER_REASON,
                          pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    row = tws.fetch_one(db_path, "SELECT routed_to, routing_reason FROM tasks"
                                 " WHERE task_id = ?", (MEMBER_TASK,))
    assert row["routed_to"] == INBOX_KEY
    assert row["routing_reason"] == REASON_MEMBER
    assert "[INFO] topic ownership: 0_61 -> 0_0" in proc.stderr


def test_e5b_member_to_her_own_area_keeps_the_caller_reason(tmp_path, monkeypatch):
    db_path = make_route_case(tmp_path, monkeypatch, MEMBER_TASK, MEMBER_A)
    proc = tws.run_script("route_task.py", "--task", MEMBER_TASK,
                          "--topic", A_HEALTH, "--reason", CALLER_REASON,
                          pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    row = tws.fetch_one(db_path, "SELECT routed_to, routing_reason FROM tasks"
                                 " WHERE task_id = ?", (MEMBER_TASK,))
    assert row["routed_to"] == A_HEALTH
    assert row["routing_reason"] == CALLER_REASON


def test_e5c_operator_to_a_member_area_lands_in_the_inbox(tmp_path, monkeypatch):
    db_path = make_route_case(tmp_path, monkeypatch, OPERATOR_TASK, OPERATOR_TENANT)
    proc = tws.run_script("route_task.py", "--task", OPERATOR_TASK,
                          "--topic", A_HEALTH, "--reason", CALLER_REASON,
                          pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    row = tws.fetch_one(db_path, "SELECT routed_to, routing_reason FROM tasks"
                                 " WHERE task_id = ?", (OPERATOR_TASK,))
    assert row["routed_to"] == INBOX_KEY
    assert row["routing_reason"] == REASON_OPERATOR
    assert "[INFO] topic ownership: 0_62 -> 0_0" in proc.stderr


def test_e5d_operator_to_an_operator_area_is_untouched(tmp_path, monkeypatch):
    db_path = make_route_case(tmp_path, monkeypatch, OPERATOR_TASK, OPERATOR_TENANT)
    proc = tws.run_script("route_task.py", "--task", OPERATOR_TASK,
                          "--topic", OP_INVEST, "--reason", CALLER_REASON,
                          pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    row = tws.fetch_one(db_path, "SELECT routed_to, routing_reason FROM tasks"
                                 " WHERE task_id = ?", (OPERATOR_TASK,))
    assert row["routed_to"] == OP_INVEST
    assert row["routing_reason"] == CALLER_REASON
    assert "topic ownership" not in proc.stderr


def test_e5e_member_a_to_member_bs_area_lands_in_the_inbox(tmp_path, monkeypatch):
    db_path = make_route_case(tmp_path, monkeypatch, MEMBER_TASK, MEMBER_A)
    proc = tws.run_script("route_task.py", "--task", MEMBER_TASK,
                          "--topic", B_HEALTH, "--reason", CALLER_REASON,
                          pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    row = tws.fetch_one(db_path, "SELECT routed_to, routing_reason FROM tasks"
                                 " WHERE task_id = ?", (MEMBER_TASK,))
    assert row["routed_to"] == INBOX_KEY
    assert row["routing_reason"] == REASON_MEMBER
    assert "[INFO] topic ownership: 0_63 -> 0_0" in proc.stderr


def test_operator_to_operator_row_golden_byte_equality(tmp_path, monkeypatch):
    """E5d's full-column golden: every ledger column, the task.routed event
    payload and the queue entry must stay byte-equal to the pre-guard run
    (captured red-first, 2026-11-26). `updated_at` is the run's own stamp and
    is pinned by shape, not bytes; everything else is byte-pinned."""
    db_path = make_route_case(tmp_path, monkeypatch, OPERATOR_TASK, OPERATOR_TENANT)
    proc = tws.run_script("route_task.py", "--task", OPERATOR_TASK,
                          "--topic", OP_INVEST, "--reason", CALLER_REASON,
                          pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = tws.out_json(proc)
    row = tws.fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?",
                        (OPERATOR_TASK,))
    # Every column of the pre-guard run, byte-equal (updated_at excluded —
    # the run's own now_iso() stamp; asserted parseable below).
    golden_row = {
        "task_id": OPERATOR_TASK,
        "tenant_id": OPERATOR_TENANT,
        "source": "text",
        "transcript": None,
        "request_text": tws.REQUEST_TEXT,
        "state": "routed",
        "routed_to": OP_INVEST,
        "routing_reason": CALLER_REASON,
        "result_summary": None,
        "created_at": row["created_at"],
        "conversation_id": OPERATOR_TASK,
        "worker_resource": None,
        "worker_dispatch_id": None,
        "steer_mode": None,
        "feedback_about": None,
        "result_short": None,
        "suggested_items": None,
        "tg_message_id": None,
        "result_structured": None,
        "surface": None,
        "retried_by": None,
        "worker_cli": None,
        "worker_model": None,
        "worker_effort": None,
        "router_decision": None,
        "router_placement": None,
        "router_target": None,
        "router_steer": None,
        "router_steer_by": None,
        "router_effort_proj": None,
        "router_failovers": None,
        "skill": None,
        "device_os": None,
        "device_install": None,
        "device_timezone": None,
        "device_locale": None,
        "router_confidence": None,
        "router_decline": None,
        "router_resume": None,
        "router_operator_select": None,
        "manual_select": None,
    }
    assert {k: row[k] for k in golden_row} == golden_row
    from datetime import datetime, timezone
    datetime.fromisoformat(row["updated_at"].replace("Z", "+00:00")).astimezone(timezone.utc)

    event = tws.fetch_one(db_path, "SELECT * FROM events WHERE task_id = ?"
                                   " AND kind = 'task.routed'", (OPERATOR_TASK,))
    assert json.loads(event["payload_json"]) == {"routed_to": OP_INVEST,
                                                 "reason": CALLER_REASON}
    entries = tws.read_queue(tmp_path)
    assert len(entries) == 1
    entry = entries[0]
    assert entry["task_id"] == OPERATOR_TASK
    assert entry["tenant_id"] == OPERATOR_TENANT
    assert entry["chat_id"] == 0 and entry["thread_id"] == 61
    assert entry["text"] == route_task.TARGET_INJECTION_TEMPLATE.format(
        task_id=OPERATOR_TASK, reason=route_task.render_reason(CALLER_REASON),
        request_text=tws.REQUEST_TEXT, repo=route_task.repo_root(), briefing="",
        framing="", attachments="",
        device_segment=route_task.build_device_segment(
            None, None, None, None, role="operator"),
        work_contract=route_task.ORIGINAL_WORK_CONTRACT,
        **tws.OPERATOR_SLOT_KWARGS)
    assert payload["routed_to"] == OP_INVEST
    assert sorted(payload) == ["conversation_id", "ok", "q_id", "ref_id",
                               "routed_to", "state", "steer_outcome", "task_id"]


# ---------------------------------------------------------------------------
# --self-reroute (C35): the refusal narrows to keys she does not own
# ---------------------------------------------------------------------------


def test_member_self_reroute_into_her_own_area_moves(tmp_path, monkeypatch):
    """The headline case: a RUNNING member task self-reroutes from the inbox
    into her OWN Health row — allowed by the narrowed refusal (red against
    P5's landed refusal before the implementation)."""
    db_path = make_self_reroute_case(tmp_path, monkeypatch, MEMBER_A, INBOX_KEY)
    proc = tws.run_script("route_task.py", "--task", MEMBER_WORK,
                          "--topic", A_HEALTH, "--reason", "better fit",
                          "--self-reroute", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = tws.out_json(proc)
    assert payload["moved"] is True
    assert payload["routed_to"] == A_HEALTH
    row = tws.fetch_one(db_path, "SELECT routed_to, routing_reason FROM tasks"
                                 " WHERE task_id = ?", (MEMBER_WORK,))
    assert row["routed_to"] == A_HEALTH
    assert row["routing_reason"] == "better fit" + COMPOSITE_SUFFIX
    root = tws.fetch_one(db_path, "SELECT routed_to FROM tasks WHERE task_id = ?",
                         (MEMBER_ROOT,))
    assert root["routed_to"] == A_HEALTH
    entry = tws.read_queue(tmp_path)[0]
    assert entry["chat_id"] == 0 and entry["thread_id"] == 62


def test_member_self_reroute_into_an_operator_key_is_refused(tmp_path, monkeypatch):
    """P5 keeps its refusal — byte-identical text — for a key she does not
    own (a control: refused before AND after the narrowing)."""
    db_path = make_self_reroute_case(tmp_path, monkeypatch, MEMBER_A, INBOX_KEY)
    proc = tws.run_script("route_task.py", "--task", MEMBER_WORK,
                          "--topic", OP_INVEST, "--reason", "better fit",
                          "--self-reroute", pa_home=tmp_path)
    payload = tws.expect_fail(proc, "can't be moved to another topic")
    assert payload["error"] == P5_REFUSAL_TEXT
    row = tws.fetch_one(db_path, "SELECT routed_to FROM tasks WHERE task_id = ?",
                        (MEMBER_WORK,))
    assert row["routed_to"] == INBOX_KEY
    root = tws.fetch_one(db_path, "SELECT routed_to FROM tasks WHERE task_id = ?",
                         (MEMBER_ROOT,))
    assert root["routed_to"] == INBOX_KEY
    assert tws.fetch_all(db_path, "SELECT * FROM events WHERE kind = 'task.rerouted'") == []
    assert_no_queue_file(tmp_path)


def test_operator_self_reroute_into_a_member_row_retargets_to_the_inbox(
        tmp_path, monkeypatch):
    """An operator task moved into a member's row is re-placed onto the inbox
    key — task row, root home and queue entry ids all consume the enforced
    key (never an error)."""
    db_path = make_self_reroute_case(tmp_path, monkeypatch, OPERATOR_TENANT,
                                     OP_INVEST)
    proc = tws.run_script("route_task.py", "--task", OPERATOR_WORK,
                          "--topic", A_HEALTH, "--reason", "better fit",
                          "--self-reroute", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = tws.out_json(proc)
    assert payload["moved"] is True
    assert payload["from"] == OP_INVEST
    assert payload["routed_to"] == INBOX_KEY
    assert payload["root_moved"] is True
    row = tws.fetch_one(db_path, "SELECT routed_to, routing_reason FROM tasks"
                                 " WHERE task_id = ?", (OPERATOR_WORK,))
    assert row["routed_to"] == INBOX_KEY
    assert row["routing_reason"] == "better fit" + COMPOSITE_SUFFIX
    root = tws.fetch_one(db_path, "SELECT routed_to FROM tasks WHERE task_id = ?",
                         (OPERATOR_ROOT,))
    assert root["routed_to"] == INBOX_KEY
    event = tws.fetch_one(db_path, "SELECT payload_json FROM events WHERE task_id = ?"
                                   " AND kind = 'task.rerouted'", (OPERATOR_WORK,))
    assert json.loads(event["payload_json"])["to"] == INBOX_KEY
    entry = tws.read_queue(tmp_path)[0]
    assert entry["chat_id"] == 0 and isinstance(entry["chat_id"], int)
    assert entry["thread_id"] == 0 and isinstance(entry["thread_id"], int)


def test_operator_self_reroute_from_the_inbox_into_a_member_row_is_a_noop(
        tmp_path, monkeypatch):
    """The retargeted key IS the old key: the existing same-topic no-op arm
    runs — no ledger write, no event, no queue line."""
    db_path = make_self_reroute_case(tmp_path, monkeypatch, OPERATOR_TENANT,
                                     INBOX_KEY)
    proc = tws.run_script("route_task.py", "--task", OPERATOR_WORK,
                          "--topic", A_HEALTH, "--reason", "better fit",
                          "--self-reroute", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = tws.out_json(proc)
    assert payload["moved"] is False
    assert payload["queue_append"] == "none"
    assert payload["routed_to"] == INBOX_KEY
    row = tws.fetch_one(db_path, "SELECT routed_to FROM tasks WHERE task_id = ?",
                        (OPERATOR_WORK,))
    assert row["routed_to"] == INBOX_KEY
    root = tws.fetch_one(db_path, "SELECT routed_to FROM tasks WHERE task_id = ?",
                         (OPERATOR_ROOT,))
    assert root["routed_to"] == INBOX_KEY
    assert tws.fetch_all(db_path, "SELECT * FROM events WHERE kind = 'task.rerouted'") == []
    assert_no_queue_file(tmp_path)


# ---------------------------------------------------------------------------
# read_inbox_topic — the inbox key is CONFIG, never a hardcoded 0_0 (C26)
# ---------------------------------------------------------------------------


def test_read_inbox_topic_reads_the_config_key(tmp_path):
    read_inbox_topic = own_fn("read_inbox_topic")
    (tmp_path / "config.yaml").write_text(
        "voice_inbox:\n  inbox_topic: 0_5\n", encoding="utf-8")
    assert read_inbox_topic(str(tmp_path)) == "0_5"
    (tmp_path / "config.yaml").write_text(
        "voice_inbox:\n  inbox_topic: '0_7'  # pinned\n", encoding="utf-8")
    assert read_inbox_topic(str(tmp_path)) == "0_7"


def test_read_inbox_topic_defaults_and_failures(tmp_path):
    read_inbox_topic = own_fn("read_inbox_topic")
    # No config file at all.
    assert read_inbox_topic(str(tmp_path)) == "0_0"
    # A config without the key — default_topic is a DIFFERENT key and must
    # never be consulted (the key list is inbox_topic ONLY).
    (tmp_path / "config.yaml").write_text(
        "voice_inbox:\n  default_topic: 0_7\n", encoding="utf-8")
    assert read_inbox_topic(str(tmp_path)) == "0_0"
    # A malformed value reads the default.
    (tmp_path / "config.yaml").write_text(
        "voice_inbox:\n  inbox_topic: not-a-key\n", encoding="utf-8")
    assert read_inbox_topic(str(tmp_path)) == "0_0"


def test_disallowed_target_lands_on_the_configured_inbox(tmp_path, monkeypatch):
    """`inbox_topic: 0_5` in a temp config.yaml: the same E5a drive lands on
    0_5, not on the built-in default."""
    db_path = make_route_case(tmp_path, monkeypatch, MEMBER_TASK, MEMBER_A)
    (tmp_path / "config.yaml").write_text(
        "voice_inbox:\n  inbox_topic: 0_5\n", encoding="utf-8")
    (tmp_path / "telegram-topic-names.json").write_text(json.dumps({
        "0": {
            "0": {"name": "Inbox", "description": "the inbox lane"},
            "5": {"name": "Second inbox", "description": "configured inbox"},
            "61": {"name": "Investments", "description": "operator investments area"},
            "62": {"name": f"Health ({MEMBER_A})", "description": "her own health area",
                   "channel": "pwa", "kind": "ops", "hidden": True,
                   "tenant": MEMBER_A, "template_id": "health"},
        },
    }), encoding="utf-8")
    proc = tws.run_script("route_task.py", "--task", MEMBER_TASK,
                          "--topic", OP_INVEST, "--reason", CALLER_REASON,
                          pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    row = tws.fetch_one(db_path, "SELECT routed_to, routing_reason FROM tasks"
                                 " WHERE task_id = ?", (MEMBER_TASK,))
    assert row["routed_to"] == "0_5"
    assert row["routing_reason"] == REASON_MEMBER
    assert "[INFO] topic ownership: 0_61 -> 0_5" in proc.stderr


# ---------------------------------------------------------------------------
# registry_row_owner / ownership_allows / tenant_role — the row-shape contract
# ---------------------------------------------------------------------------


def test_registry_row_owner_three_outcomes(tmp_path):
    registry_row_owner = own_fn("registry_row_owner")
    (tmp_path / "telegram-topic-names.json").write_text(json.dumps({
        "0": {
            "0": {"name": "Inbox"},
            "4": {"name": "Health", "tenant": MEMBER_A},
            "5": {"name": "Empty tenant", "tenant": ""},
            "6": {"name": "Numeric tenant", "tenant": 42},
            "7": {"name": "Null tenant", "tenant": None},
            "8": "legacy-bare-name",
        },
    }), encoding="utf-8")
    # No tenant key → operator-owned.
    assert registry_row_owner("0_0", str(tmp_path)) is None
    # A non-empty string → that string.
    assert registry_row_owner("0_4", str(tmp_path)) == MEMBER_A
    # Present but not a non-empty string → owned by nobody.
    assert registry_row_owner("0_5", str(tmp_path)) == "!invalid"
    assert registry_row_owner("0_6", str(tmp_path)) == "!invalid"
    assert registry_row_owner("0_7", str(tmp_path)) == "!invalid"
    # Legacy bare-string row → no tenant key → operator-owned.
    assert registry_row_owner("0_8", str(tmp_path)) is None
    # Missing row → operator-owned.
    assert registry_row_owner("0_77", str(tmp_path)) is None


def test_registry_row_owner_tolerates_file_faults(tmp_path):
    registry_row_owner = own_fn("registry_row_owner")
    # Missing file.
    assert registry_row_owner("0_0", str(tmp_path)) is None
    # Malformed JSON.
    (tmp_path / "telegram-topic-names.json").write_text("{not json", encoding="utf-8")
    assert registry_row_owner("0_0", str(tmp_path)) is None
    # A non-object top level.
    (tmp_path / "telegram-topic-names.json").write_text("[]", encoding="utf-8")
    assert registry_row_owner("0_0", str(tmp_path)) is None


def test_tenant_role_is_fail_closed():
    tenant_role = own_fn("tenant_role")
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("CREATE TABLE tenants (tenant_id TEXT PRIMARY KEY, role TEXT)")
        conn.execute("INSERT INTO tenants VALUES ('t-x', 'operator')")
        assert tenant_role(conn, "t-x") == "operator"
        assert tenant_role(conn, "t-absent") == "member"
        assert tenant_role(conn, "") == "member"
        conn.execute("DROP TABLE tenants")
        assert tenant_role(conn, "t-x") == "member"
    finally:
        conn.close()


def test_ownership_allows_inbox_and_owner_rows(tmp_path):
    ownership_allows = own_fn("ownership_allows")
    seed_ownership_registry(tmp_path)
    pa = str(tmp_path)
    # The inbox key is open to ANY task owner.
    assert ownership_allows(INBOX_KEY, "member", MEMBER_A, pa) is True
    assert ownership_allows(INBOX_KEY, "operator", OPERATOR_TENANT, pa) is True
    # Her own row passes; another member's row refuses.
    assert ownership_allows(A_HEALTH, "member", MEMBER_A, pa) is True
    assert ownership_allows(A_HEALTH, "member", MEMBER_B, pa) is False
    # Operator rows: operator-owned only.
    assert ownership_allows(OP_INVEST, "operator", OPERATOR_TENANT, pa) is True
    assert ownership_allows(OP_INVEST, "member", MEMBER_A, pa) is False
    # A missing registry row is operator-only.
    assert ownership_allows("0_77", "operator", OPERATOR_TENANT, pa) is True
    assert ownership_allows("0_77", "member", MEMBER_A, pa) is False
    # A '!invalid' row refuses EVERYONE.
    assert ownership_allows(BROKEN_KEY, "operator", OPERATOR_TENANT, pa) is False
    assert ownership_allows(BROKEN_KEY, "member", MEMBER_A, pa) is False


def test_enforce_topic_ownership_returns_allowed_unchanged(tmp_path, capsys):
    enforce = own_fn("enforce_topic_ownership")
    seed_ownership_registry(tmp_path)
    pa = str(tmp_path)
    got = enforce(A_HEALTH, CALLER_REASON, "member", MEMBER_A, pa)
    assert got == (A_HEALTH, CALLER_REASON, False)
    assert "topic ownership" not in capsys.readouterr().err
    got = enforce(OP_INVEST, CALLER_REASON, "operator", OPERATOR_TENANT, pa)
    assert got == (OP_INVEST, CALLER_REASON, False)
    assert "topic ownership" not in capsys.readouterr().err


def test_enforce_topic_ownership_retargets_with_the_s8_reason(tmp_path, capsys):
    enforce = own_fn("enforce_topic_ownership")
    seed_ownership_registry(tmp_path)
    pa = str(tmp_path)
    got = enforce(OP_INVEST, CALLER_REASON, "member", MEMBER_A, pa)
    assert got == (INBOX_KEY, REASON_MEMBER, True)
    assert "[INFO] topic ownership: 0_61 -> 0_0" in capsys.readouterr().err
    got = enforce(A_HEALTH, CALLER_REASON, "operator", OPERATOR_TENANT, pa)
    assert got == (INBOX_KEY, REASON_OPERATOR, True)
    assert "[INFO] topic ownership: 0_62 -> 0_0" in capsys.readouterr().err
    # A missing registry row for a member task lands in the inbox too.
    got = enforce("0_77", CALLER_REASON, "member", MEMBER_A, pa)
    assert got == (INBOX_KEY, REASON_MEMBER, True)
    capsys.readouterr()


def test_operator_task_to_an_invalid_owner_row_lands_in_the_inbox(tmp_path, monkeypatch):
    """'!invalid' rows are owned by nobody: even an OPERATOR task routed at
    one is re-placed onto the inbox key."""
    db_path = make_route_case(tmp_path, monkeypatch, OPERATOR_TASK, OPERATOR_TENANT)
    proc = tws.run_script("route_task.py", "--task", OPERATOR_TASK,
                          "--topic", BROKEN_KEY, "--reason", CALLER_REASON,
                          pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    row = tws.fetch_one(db_path, "SELECT routed_to, routing_reason FROM tasks"
                                 " WHERE task_id = ?", (OPERATOR_TASK,))
    assert row["routed_to"] == INBOX_KEY
    assert row["routing_reason"] == REASON_OPERATOR
    assert "[INFO] topic ownership: 0_99 -> 0_0" in proc.stderr
