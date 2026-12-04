#!/usr/bin/env python3
"""Mint guard (2026-09-24): a mid-conversation task never mints a topic, and a
mint on a ROOT task requires an explicit valid --topic-name.

The incident this pins: three fragment Telegram topics were minted by non-root
tasks (turn 2+ of existing conversations) whose routing worker emitted
--create-topic; with no valid --topic-name the deterministic derivation named
the fragment from the transcript's first words ("Don't Still Looks Same
Refreshed Page"). The contract now:

  * --create-topic on a task whose conversation_id != task_id is refused and
    routes to the caller's --topic (unified routing brain phase E: the topic
    was chosen upstream) — form_topic_target is never reached, no
    createForumTopic call fires;
  * --create-topic on a root task without a valid --topic-name lands in the
    --topic bucket with a "--topic-name" reason note — never a
    transcript-derived mint;
  * a valid --topic-name keeps the mint/reuse path untouched.

Fixtures reuse test_worker_scripts (same isolated PA_HOME, real extracted TS
schema, real subprocess); the stub Telegram API proves no forum call fired.
"""

from __future__ import annotations

import json
import os
import sys
import threading
import time

import pytest

import test_worker_scripts as tws

# The stub fixture lives in test_worker_scripts (importing it registers it for
# this module's tests too — pytest fixture lookup is per-module namespace).
stub_telegram = tws.stub_telegram

ANCHOR_THREAD_ID = 5555
ANCHOR_KEY = f"{tws.CHAT_ID}_{ANCHOR_THREAD_ID}"
ROOT_ID = "vi-" + "11" * 6
SIBLING_ID = "vi-" + "22" * 6
JOINER_ID = "vi-" + "33" * 6


def make_continuation_case(tmp_path, monkeypatch, *, anchor: str | None,
                           anchor_registered: bool = True):
    """A conversation whose ROOT was never routed (the transcribe_failed /
    dead-root shape from the incident), plus JOINER_ID — a fresh received task
    already belonging to that conversation (conversation_id != task_id).

    `anchor` is the intermediate turn's routed_to value (None = no routed turn
    at all); `anchor_registered` controls whether the anchor's thread is ALSO
    present in the seeded registry (phase E: the validator never reads it — the
    routes-to-caller test registers it to prove a live anchor is ignored)."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = tws.make_ledger(tmp_path)
    tws.seed_task(db_path, task_id=ROOT_ID, state="transcribe_failed",
                  request_text="the original request that never routed")
    if anchor is not None:
        tws.seed_task(db_path, task_id=SIBLING_ID, state="done",
                      request_text="an earlier follow-up that did route",
                      conversation_id=ROOT_ID, routed_to=anchor)
    tws.seed_task(db_path, task_id=JOINER_ID, state="received",
                  request_text="a new follow-up in the same conversation",
                  conversation_id=ROOT_ID)
    entries = {str(tws.THREAD_ID): {"name": "Reports", "description": "report tasks"}}
    if anchor is not None and anchor_registered:
        entries[str(ANCHOR_THREAD_ID)] = {"name": "Anchor Lane",
                                          "description": "the conversation's live topic"}
    (tmp_path / "telegram-topic-names.json").write_text(
        json.dumps({str(tws.CHAT_ID): entries}), encoding="utf-8")
    return db_path


REGISTERED_THREADS = {str(tws.THREAD_ID), str(ANCHOR_THREAD_ID)}


def test_non_root_create_topic_routes_to_caller_topic(tmp_path, monkeypatch, stub_telegram):
    """Phase E validator: --create-topic on a continuation is refused and the
    task routes to the caller's --topic — even when an earlier turn routed to a
    live, registered topic (the retired anchor rule would have picked it).
    Zero createForumTopic calls."""
    db_path = make_continuation_case(tmp_path, monkeypatch, anchor=ANCHOR_KEY)
    proc = tws.run_script(
        "route_task.py", "--task", JOINER_ID, "--topic", tws.TOPIC_KEY,
        "--reason", "no listed topic fits", "--create-topic", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = tws.out_json(proc)
    assert payload["routed_to"] == tws.TOPIC_KEY

    task = tws.fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (JOINER_ID,))
    assert task["state"] == "routed"
    assert task["routed_to"] == tws.TOPIC_KEY
    assert task["routing_reason"] == (
        "no listed topic fits "
        "(mint refused — task continues an existing conversation)")

    assert stub_telegram.payloads == [], "a continuation must never mint a topic"
    registry = json.loads((tmp_path / "telegram-topic-names.json").read_text(encoding="utf-8"))
    assert set(registry[str(tws.CHAT_ID)]) == REGISTERED_THREADS

    queued = [line for line in tws.read_queue(tmp_path) if line["task_id"] == JOINER_ID]
    assert len(queued) == 1
    assert queued[0]["chat_id"] == tws.CHAT_ID
    assert queued[0]["thread_id"] == tws.THREAD_ID


def test_non_root_create_topic_without_routed_turn_uses_bucket(tmp_path, monkeypatch, stub_telegram):
    """No turn in the conversation ever routed: still no mint — the task lands
    in the caller's --topic bucket with the same mint-refused note."""
    db_path = make_continuation_case(tmp_path, monkeypatch, anchor=None)
    proc = tws.run_script(
        "route_task.py", "--task", JOINER_ID, "--topic", tws.TOPIC_KEY,
        "--reason", "no listed topic fits", "--create-topic", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    task = tws.fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (JOINER_ID,))
    assert task["state"] == "routed"
    assert task["routed_to"] == tws.TOPIC_KEY
    assert task["routing_reason"] == (
        "no listed topic fits "
        "(mint refused — task continues an existing conversation)")
    assert stub_telegram.payloads == []
    registry = json.loads((tmp_path / "telegram-topic-names.json").read_text(encoding="utf-8"))
    assert set(registry[str(tws.CHAT_ID)]) == {str(tws.THREAD_ID)}


def test_root_create_topic_without_topic_name_falls_back(tmp_path, monkeypatch, stub_telegram):
    """Root task, --create-topic, no --topic-name: the 'failed' path — the
    caller's bucket with the --topic-name refusal in the reason, and NO
    createForumTopic call (the derived-name mint path is gone)."""
    db_path = tws.make_case(tmp_path, monkeypatch)
    proc = tws.run_script(
        "route_task.py", "--task", tws.TASK_ID, "--topic", tws.TOPIC_KEY,
        "--reason", "Placed by the deterministic fallback",
        "--create-topic", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    task = tws.fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (tws.TASK_ID,))
    assert task["state"] == "routed"
    assert task["routed_to"] == tws.TOPIC_KEY
    assert "--topic-name" in task["routing_reason"]
    assert task["routing_reason"] == (
        "Placed by the deterministic fallback "
        "(--create-topic requires a valid --topic-name)")
    assert stub_telegram.payloads == []
    registry = json.loads((tmp_path / "telegram-topic-names.json").read_text(encoding="utf-8"))
    assert set(registry[str(tws.CHAT_ID)]) == {str(tws.THREAD_ID)}


def test_root_create_topic_with_valid_name_forms(tmp_path, monkeypatch, stub_telegram):
    """WP-06/09 re-anchor (pwa-only mint): a valid --topic-name mints a PWA
    lane — no Bot API call, the registry gains the formed lane, the task
    routes to it."""
    db_path = tws.make_case(tmp_path, monkeypatch)
    (tmp_path / "config.yaml").write_text(OPEN_CONFIG, encoding="utf-8")
    proc = tws.run_script(
        "route_task.py", "--task", tws.TASK_ID, "--topic", tws.TOPIC_KEY,
        "--reason", "no listed topic fits", "--create-topic", "--topic-name", "Car Shopping",
        pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = tws.out_json(proc)
    assert payload["routed_to"] == "0_0"
    assert stub_telegram.payloads == [], "a pwa mint never calls the Bot API"
    task = tws.fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (tws.TASK_ID,))
    assert task["routed_to"] == "0_0"
    # A formed mint records the emitter's --reason between the topic name and
    # the formation detail (2026-09-24 amendment).
    assert task["routing_reason"] == (
        "formed Car Shopping: no listed topic fits (no existing topic matched by name)")
    registry = json.loads((tmp_path / "telegram-topic-names.json").read_text(encoding="utf-8"))
    assert registry["0"]["0"] == {
        "name": "Car Shopping", "description": tws.REQUEST_TEXT, "channel": "pwa"}


def test_root_create_topic_name_matching_registry_reuses(tmp_path, monkeypatch, stub_telegram):
    """WP-06/09 re-anchor: a --topic-name matching an existing PWA lane JOINS
    it — 'reused', no mint. Reuse scans the pwa lane space (chat '0') only."""
    db_path = tws.make_case(tmp_path, monkeypatch)
    registry = json.loads((tmp_path / "telegram-topic-names.json").read_text(encoding="utf-8"))
    registry["0"] = {"0": {"name": "Reports", "description": "report tasks", "channel": "pwa"}}
    (tmp_path / "telegram-topic-names.json").write_text(json.dumps(registry), encoding="utf-8")
    proc = tws.run_script(
        "route_task.py", "--task", tws.TASK_ID, "--topic", tws.TOPIC_KEY,
        "--reason", "r", "--create-topic", "--topic-name", "Reports",
        pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert stub_telegram.payloads == []
    task = tws.fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (tws.TASK_ID,))
    assert task["routed_to"] == "0_0"
    assert task["routing_reason"] == "existing topic matched: Reports"
    registry = json.loads((tmp_path / "telegram-topic-names.json").read_text(encoding="utf-8"))
    assert registry["0"]["0"] == {
        "name": "Reports", "description": "report tasks", "channel": "pwa"}


# ---------------------------------------------------------------------------
# Phase-4 WP-C (2026-09-26): topics.mint_policy — the fixed-taxonomy mint
# refusal + the cross-process registry lock. Spec:
# plans/2026-09-25-architecture-foundations-PHASE4-SPEC.md §4.3/§4.6.
# An ABSENT topics: block means 'fixed' — a genuinely-new --create-topic name
# is refused BEFORE any Telegram call and files to the bucket with a
# best-effort `area_proposed` event; a same-name match still REUSES (reuse is
# not a mint); the non-root guard runs FIRST, unchanged.
# ---------------------------------------------------------------------------

OPEN_CONFIG = "topics:\n  mint_policy: open\n"
GARBAGE_CONFIG = "topics:\n  mint_policy: sometimes\n"


def make_mint_case(tmp_path, monkeypatch, config):
    """Root received task + a Reports registry row; `config` (when not None)
    is written as <PA_HOME>/config.yaml. config=None is the production
    default shape — no topics: block, so mint_policy 'fixed'."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    db_path = tws.make_ledger(tmp_path)
    tws.seed_task(db_path, state="received")
    (tmp_path / "telegram-topic-names.json").write_text(
        json.dumps({str(tws.CHAT_ID): {
            str(tws.THREAD_ID): {"name": "Reports", "description": "report tasks"}}}),
        encoding="utf-8")
    if config is not None:
        (tmp_path / "config.yaml").write_text(config, encoding="utf-8")
    return db_path


def stub_pa_on_path(tmp_path, monkeypatch):
    """A `pa.bat` PATH stub that logs its argv — the emit_proposal seam: the
    real event write is `pa topic-events add ...`, best-effort (C12)."""
    stub_dir = tmp_path / "stub-bin"
    stub_dir.mkdir()
    (stub_dir / "pa.bat").write_text(
        "@echo off\r\necho %* >> \"%PA_STUB_LOG%\"\r\n", encoding="ascii")
    log = tmp_path / "pa-stub.log"
    monkeypatch.setenv("PA_STUB_LOG", str(log))
    monkeypatch.setenv("PATH", f"{stub_dir}{os.pathsep}{os.environ.get('PATH', '')}")
    return str(log)


def test_root_create_topic_new_name_refused_under_fixed_default(
        tmp_path, monkeypatch, stub_telegram):
    """No config.yaml at all — the absent topics: block means 'fixed': a
    valid --topic-name matching NOTHING is refused BEFORE any Telegram call,
    routed to the caller's --topic bucket with the pinned reason."""
    db_path = make_mint_case(tmp_path, monkeypatch, config=None)
    proc = tws.run_script(
        "route_task.py", "--task", tws.TASK_ID, "--topic", tws.TOPIC_KEY,
        "--reason", "no listed topic fits", "--create-topic", "--topic-name",
        "Car Shopping", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    task = tws.fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (tws.TASK_ID,))
    assert task["state"] == "routed"
    assert task["routed_to"] == tws.TOPIC_KEY
    assert task["routing_reason"] == (
        "no listed topic fits "
        "(mint policy fixed: filed to bucket (proposed area: Car Shopping))")
    assert stub_telegram.payloads == [], "the refusal must fire BEFORE any Telegram call"
    registry = json.loads((tmp_path / "telegram-topic-names.json").read_text(encoding="utf-8"))
    assert set(registry[str(tws.CHAT_ID)]) == {str(tws.THREAD_ID)}


def test_root_create_topic_refused_emits_proposal_event(
        tmp_path, monkeypatch, stub_telegram):
    """WP-06/09 re-anchor: the refused mint records a best-effort
    `area_proposed` event through `pa topic-events add <bucket_key> --kind
    area_proposed --ref <task_id> --detail "<name> | <reason>"` — the bucket
    key resolves on the pwa path (the Phase-D `_proposal_bucket_key` scan:
    the first kind:bucket row, here the seeded 0_5 bucket)."""
    db_path = make_mint_case(tmp_path, monkeypatch, config=None)
    registry = json.loads((tmp_path / "telegram-topic-names.json").read_text(encoding="utf-8"))
    registry.setdefault("0", {})["5"] = {
        "name": "Miscellaneous", "kind": "bucket", "seed_id": "miscellaneous",
        "channel": "pwa"}
    (tmp_path / "telegram-topic-names.json").write_text(json.dumps(registry), encoding="utf-8")
    log = stub_pa_on_path(tmp_path, monkeypatch)
    proc = tws.run_script(
        "route_task.py", "--task", tws.TASK_ID, "--topic", tws.TOPIC_KEY,
        "--reason", "no listed topic fits", "--create-topic", "--topic-name",
        "Car Shopping", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    logged = open(log, encoding="utf-8").read() if os.path.exists(log) else ""
    assert "topic-events" in logged and "add" in logged
    assert "0_5" in logged, f"the proposal lands on the seeded pwa bucket 0_5; got: {logged}"
    assert f"{tws.CHAT_ID}_0" not in logged
    assert "--kind" in logged and "area_proposed" in logged
    assert "--ref" in logged and tws.TASK_ID in logged
    assert "--detail" in logged and "Car Shopping | route_task --create-topic" in logged
    assert stub_telegram.payloads == []


def test_refused_mint_proposal_uses_registry_bucket_entry(
        tmp_path, monkeypatch, stub_telegram):
    """The bucket key is the registry's `kind: bucket` entry in the chat, not
    the blind thread-0 fallback."""
    db_path = make_mint_case(tmp_path, monkeypatch, config=None)
    registry = json.loads((tmp_path / "telegram-topic-names.json").read_text(encoding="utf-8"))
    registry[str(tws.CHAT_ID)]["42"] = {
        "name": "Miscellaneous", "kind": "bucket", "seed_id": "miscellaneous"}
    (tmp_path / "telegram-topic-names.json").write_text(json.dumps(registry), encoding="utf-8")
    log = stub_pa_on_path(tmp_path, monkeypatch)
    proc = tws.run_script(
        "route_task.py", "--task", tws.TASK_ID, "--topic", tws.TOPIC_KEY,
        "--reason", "r", "--create-topic", "--topic-name", "Car Shopping",
        pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    logged = open(log, encoding="utf-8").read() if os.path.exists(log) else ""
    assert f"{tws.CHAT_ID}_42" in logged
    assert f"{tws.CHAT_ID}_0" not in logged


def test_mint_policy_open_honored(tmp_path, monkeypatch, stub_telegram):
    """WP-06/09 re-anchor: `mint_policy: open` keeps the mint path — formed,
    a pwa lane registered, no Bot API call."""
    db_path = make_mint_case(tmp_path, monkeypatch, config=OPEN_CONFIG)
    proc = tws.run_script(
        "route_task.py", "--task", tws.TASK_ID, "--topic", tws.TOPIC_KEY,
        "--reason", "no listed topic fits", "--create-topic", "--topic-name",
        "Car Shopping", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = tws.out_json(proc)
    assert payload["routed_to"] == "0_0"
    assert stub_telegram.payloads == [], "a pwa mint never calls the Bot API"
    task = tws.fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (tws.TASK_ID,))
    assert task["routed_to"] == "0_0"


def test_mint_policy_garbage_warns_and_defaults_to_fixed(
        tmp_path, monkeypatch, stub_telegram):
    """An invalid mint_policy value warns once to stderr and keeps the
    'fixed' default (the parseIdle house style — never a crash)."""
    db_path = make_mint_case(tmp_path, monkeypatch, config=GARBAGE_CONFIG)
    proc = tws.run_script(
        "route_task.py", "--task", tws.TASK_ID, "--topic", tws.TOPIC_KEY,
        "--reason", "r", "--create-topic", "--topic-name", "Car Shopping",
        pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert "mint_policy" in proc.stderr and "[WARN]" in proc.stderr
    task = tws.fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (tws.TASK_ID,))
    assert "mint policy fixed" in task["routing_reason"]
    assert stub_telegram.payloads == []


def test_same_name_reuse_survives_under_fixed(tmp_path, monkeypatch, stub_telegram):
    """WP-06/09 re-anchor: reuse is not a mint — an existing same-name PWA
    lane is still JOINED under the fixed policy (spec §4.3's pinned position —
    refusing it would file the task to the bucket and emit a spurious
    area_proposed). The reuse scan covers the pwa lane space only."""
    db_path = make_mint_case(tmp_path, monkeypatch, config=None)
    registry = json.loads((tmp_path / "telegram-topic-names.json").read_text(encoding="utf-8"))
    registry["0"] = {"0": {"name": "Reports", "description": "report tasks", "channel": "pwa"}}
    (tmp_path / "telegram-topic-names.json").write_text(json.dumps(registry), encoding="utf-8")
    proc = tws.run_script(
        "route_task.py", "--task", tws.TASK_ID, "--topic", tws.TOPIC_KEY,
        "--reason", "r", "--create-topic", "--topic-name", "Reports",
        pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert stub_telegram.payloads == []
    task = tws.fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (tws.TASK_ID,))
    assert task["routed_to"] == "0_0"
    assert task["routing_reason"] == "existing topic matched: Reports"


def test_non_root_guard_runs_first_under_fixed(tmp_path, monkeypatch, stub_telegram):
    """The non-root guard's refusal reason is unchanged under the fixed
    policy — it runs BEFORE the mint-policy check (spec §4.3)."""
    db_path = make_continuation_case(tmp_path, monkeypatch, anchor=None)
    proc = tws.run_script(
        "route_task.py", "--task", JOINER_ID, "--topic", tws.TOPIC_KEY,
        "--reason", "no listed topic fits", "--create-topic", "--topic-name",
        "Car Shopping", pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    task = tws.fetch_one(db_path, "SELECT * FROM tasks WHERE task_id = ?", (JOINER_ID,))
    assert task["routing_reason"] == (
        "no listed topic fits "
        "(mint refused — task continues an existing conversation)")
    assert stub_telegram.payloads == []


# ---------------------------------------------------------------------------
# Phase-4 WP-C: the cross-process registry lock + spread-and-patch discipline
# (§4.6). These drive the REAL route_task module (imported, PA_HOME-isolated)
# — no hand-built fixtures standing in for the producer.
# ---------------------------------------------------------------------------

sys.path.insert(0, str(tws.SCRIPTS))
import route_task as rt  # noqa: E402


def _seed_registry(tmp_path, entries):
    (tmp_path / "telegram-topic-names.json").write_text(
        json.dumps(entries), encoding="utf-8")


def _read_registry(tmp_path):
    return json.loads(
        (tmp_path / "telegram-topic-names.json").read_text(encoding="utf-8"))


RICH_ENTRY = {"name": "Old", "description": "d", "tokens": ["health", "sleep"],
              "seed_id": "health", "channel": "telegram"}


def test_register_new_topic_spread_and_patch(tmp_path, monkeypatch):
    """register_new_topic MUTATES the loaded entry (never reconstructs):
    name/description/channel are set, every other key (tokens, seed_id)
    survives, and other threads' entries are untouched."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    _seed_registry(tmp_path, {"-100": {"5": dict(RICH_ENTRY), "6": {"name": "Keep"}}})
    rt.register_new_topic("-100", 5, "New Name", "new desc")
    data = _read_registry(tmp_path)
    assert data["-100"]["5"] == {"name": "New Name", "description": "new desc",
                                 "tokens": ["health", "sleep"], "seed_id": "health",
                                 "channel": "telegram"}
    assert data["-100"]["6"] == {"name": "Keep"}


def test_register_new_topic_sets_channel_on_fresh_entry(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    _seed_registry(tmp_path, {"-100": {}})
    rt.register_new_topic("-100", 7, "Fresh", "desc")
    assert _read_registry(tmp_path)["-100"]["7"] == {
        "name": "Fresh", "description": "desc", "channel": "telegram"}


def test_register_new_topic_promotes_legacy_string_entry(tmp_path, monkeypatch):
    """A bare-string entry is promoted to the dict shape {"name": <old>, ...}
    preserving nothing else (there is nothing else) — then the writer's own
    fields land on top."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    _seed_registry(tmp_path, {"-100": {"8": "Legacy Name"}})
    rt.register_new_topic("-100", 8, "New Name", "desc")
    assert _read_registry(tmp_path)["-100"]["8"] == {
        "name": "New Name", "description": "desc", "channel": "telegram"}


def test_ensure_topic_description_preserves_other_keys(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    entry = dict(RICH_ENTRY)
    entry["description"] = ""
    _seed_registry(tmp_path, {"-100": {"9": entry}})
    rt.ensure_topic_description("-100", 9, "backfilled")
    data = _read_registry(tmp_path)
    assert data["-100"]["9"]["description"] == "backfilled"
    assert data["-100"]["9"]["tokens"] == ["health", "sleep"]
    assert data["-100"]["9"]["seed_id"] == "health"


def test_register_new_topic_lock_race_both_land(tmp_path, monkeypatch):
    """Two threads racing register_new_topic on one temp file: both land,
    neither clobbers, the pre-existing entry survives (a threaded test with a
    barrier — spec WP-C edit list 6)."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    _seed_registry(tmp_path, {"-100": {"1": {"name": "Survivor"}}})
    barrier = threading.Barrier(2, timeout=10)
    errors = []

    def worker(tid):
        try:
            barrier.wait()
            rt.register_new_topic("-100", tid, f"T{tid}", "d")
        except Exception as exc:  # noqa: BLE001 — collected, raised in the main thread
            errors.append(exc)

    threads = [threading.Thread(target=worker, args=(t,)) for t in (2, 3)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=15)
    assert errors == []
    data = _read_registry(tmp_path)
    assert sorted(data["-100"]) == ["1", "2", "3"]
    assert data["-100"]["2"]["name"] == "T2"
    assert data["-100"]["3"]["name"] == "T3"
    assert data["-100"]["1"] == {"name": "Survivor"}


def test_bucket_key_resolution(tmp_path, monkeypatch):
    """_bucket_key_for_chat: the registry's kind:bucket entry wins; the
    fallback is <chatId>_0; chat 0 never resolves (the RESERVED PWA inbox
    lane `0_0` is never a proposal target)."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    _seed_registry(tmp_path, {"-100": {
        "42": {"name": "Miscellaneous", "kind": "bucket"},
        "7": {"name": "Reports"}}})
    assert rt._bucket_key_for_chat(-100) == "-100_42"
    _seed_registry(tmp_path, {"-100": {"7": {"name": "Reports"}}})
    assert rt._bucket_key_for_chat(-100) == "-100_0"
    assert rt._bucket_key_for_chat(0) is None


def test_emit_proposal_chat_zero_skips_with_warn(tmp_path, monkeypatch, capsys):
    """A chat-0 caller skips the event with the same [WARN] — `0_0` is the
    RESERVED PWA inbox lane (root CLAUDE.md)."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    rt.emit_proposal(0, "Car Shopping", "route_task --create-topic", "vi-abc")
    captured = capsys.readouterr()
    assert "[WARN]" in captured.err
    assert "PWA inbox" in captured.err
