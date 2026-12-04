#!/usr/bin/env python3
"""Channel wave W1 (2026-09-25) — route_task.py's --channel/--create-topic
mint resolution, resolve_conversation_channel, and the topic_registry_lock
contract on the python registry writers.

Reuses the shared harness from test_worker_scripts.py (make_case / run_script /
seed_topics / fetch_* / read_queue) — these tests run the real script as a
subprocess against a scratch PA_HOME, never against the live one.
"""

import json
import os
import subprocess
import sys
import time
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "scripts"))

import route_task  # noqa: E402
import rename_topics  # noqa: E402
from test_worker_scripts import (  # noqa: E402
    CHAT_ID,
    FORMED_NAME,
    FORMED_REQUEST,
    REQUEST_TEXT,
    SCRIPTS,
    TASK_ID,
    THREAD_ID,
    TOPIC_KEY,
    fetch_one,
    make_case,
    out_json,
    read_queue,
    run_script,
    seed_task,
)

PWA_MINT_NAME = "Personal Kanban"
PWA_MINT_NAME_2 = "Reading Queue"


def _seed_two_tasks(db_path: Path) -> tuple[str, str]:
    """Root task ids for sequential-mint tests (each mint needs its own task —
    route_task transitions the task to 'routed', and a routed task rejects a
    second --create-topic route under a different state gate)."""
    t2 = TASK_ID + "b2"
    seed_task(db_path, task_id=t2, request_text="second pwa lane")
    return TASK_ID, t2


def _registry(pa_home: Path) -> dict:
    return json.loads((pa_home / "telegram-topic-names.json").read_text(encoding="utf-8"))


def _routing_reason(db_path: Path, task_id: str) -> str:
    return fetch_one(db_path, "SELECT routing_reason FROM tasks WHERE task_id = ?",
                     (task_id,))["routing_reason"]


# --- (a) first pwa mint lands 0_0 with the stamped channel --------------------


def test_pwa_mint_forms_0_0_and_routes(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch)
    # phase-0 fixed mint policy (unified-routing-brain WP-0A): 'fixed' (the
    # default) refuses a first-time pwa mint — opt into 'open' to exercise the
    # mint path itself.
    (tmp_path / "config.yaml").write_text("topics:\n  mint_policy: open\n",
                                          encoding="utf-8")
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "new lane", "--create-topic",
                      "--topic-name", PWA_MINT_NAME, "--channel", "pwa",
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["ok"] is True
    assert payload["routed_to"] == "0_0"

    registry = _registry(tmp_path)
    assert registry["0"]["0"] == {"name": PWA_MINT_NAME,
                                  "description": REQUEST_TEXT,
                                  "channel": "pwa"}

    entries = [e for e in read_queue(tmp_path) if e["task_id"] == TASK_ID]
    assert len(entries) == 1
    assert entries[0]["chat_id"] == 0
    assert entries[0]["thread_id"] == 0


# --- (b) a second pwa mint allocates 0_1 --------------------------------------


def test_second_pwa_mint_allocates_0_1(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch)
    (tmp_path / "config.yaml").write_text("topics:\n  mint_policy: open\n",
                                          encoding="utf-8")
    first, second = _seed_two_tasks(db_path)
    p1 = run_script("route_task.py", "--task", first, "--topic", TOPIC_KEY,
                    "--reason", "r", "--create-topic", "--topic-name",
                    PWA_MINT_NAME, "--channel", "pwa", pa_home=tmp_path)
    assert p1.returncode == 0, p1.stderr
    p2 = run_script("route_task.py", "--task", second, "--topic", TOPIC_KEY,
                    "--reason", "r", "--create-topic", "--topic-name",
                    PWA_MINT_NAME_2, "--channel", "pwa", pa_home=tmp_path)
    assert p2.returncode == 0, p2.stderr
    assert out_json(p2)["routed_to"] == "0_1"
    registry = _registry(tmp_path)
    assert set(registry["0"].keys()) == {"0", "1"}
    assert registry["0"]["1"]["channel"] == "pwa"


def test_same_name_pwa_mint_reuses_lane(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch)
    (tmp_path / "config.yaml").write_text("topics:\n  mint_policy: open\n",
                                          encoding="utf-8")
    first, second = _seed_two_tasks(db_path)
    p1 = run_script("route_task.py", "--task", first, "--topic", TOPIC_KEY,
                    "--reason", "r", "--create-topic", "--topic-name",
                    PWA_MINT_NAME, "--channel", "pwa", pa_home=tmp_path)
    assert p1.returncode == 0, p1.stderr
    p2 = run_script("route_task.py", "--task", second, "--topic", TOPIC_KEY,
                    "--reason", "r", "--create-topic", "--topic-name",
                    "PERSONAL Kanban", "--channel", "pwa", pa_home=tmp_path)
    assert p2.returncode == 0, p2.stderr
    assert out_json(p2)["routed_to"] == "0_0"
    assert _routing_reason(db_path, second) == "existing topic matched: PERSONAL Kanban"
    registry = _registry(tmp_path)
    assert set(registry["0"].keys()) == {"0"}
    assert registry["0"]["0"]["name"] == PWA_MINT_NAME


# --- (c) resolve_conversation_channel matrix -----------------------------------


def test_resolve_conversation_channel_matrix(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    (tmp_path / "telegram-topic-names.json").write_text(json.dumps({
        "0": {"5": {"name": "inbox-override", "channel": "telegram"},
              "7": {"name": "plain pwa lane", "channel": "pwa"},
              "9": "legacy string lane"},
        "-100111": {"1040": {"name": "Reports"},
                    "22": {"name": "explicit pwa", "channel": "pwa"}},
    }), encoding="utf-8")

    # Explicit field wins — even against the scope rule.
    assert route_task.resolve_conversation_channel("0_5")["channel"] == "telegram"
    assert route_task.resolve_conversation_channel("-100111_22")["channel"] == "pwa"
    # Scope: chat '0' absent field ⇒ pwa.
    r = route_task.resolve_conversation_channel("0_7")
    assert r["channel"] == "pwa"
    assert r["entry"]["name"] == "plain pwa lane"
    # Legacy string entry: present, channel derived by scope.
    r = route_task.resolve_conversation_channel("0_9")
    assert r["channel"] == "pwa"
    assert r["entry"] == {"name": "legacy string lane"}
    # Telegram chat, no field ⇒ telegram.
    assert route_task.resolve_conversation_channel("-100111_1040")["channel"] == "telegram"
    # Absent entries classify by scope alone.
    assert route_task.resolve_conversation_channel("0_99")["channel"] == "pwa"
    assert route_task.resolve_conversation_channel("-100111_99")["channel"] == "telegram"
    # Malformed keys never raise — same scope rule.
    assert route_task.resolve_conversation_channel("0")["channel"] == "pwa"
    assert route_task.resolve_conversation_channel("garbage")["channel"] == "telegram"


# --- (d) --channel without --create-topic refuses at parse ---------------------


def test_channel_without_create_topic_errors_exit_2(tmp_path, monkeypatch):
    make_case(tmp_path, monkeypatch)
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "r", "--channel", "pwa", pa_home=tmp_path)
    assert proc.returncode == 2, proc.stderr
    assert "--channel is only valid with --create-topic" in proc.stderr
    assert not (tmp_path / "voice-inbox" / "route-queue.jsonl").exists()


# --- (e) disabled channel demotes the mint to the --topic bucket ---------------


def test_disabled_pwa_channel_falls_back_to_bucket(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch)
    (tmp_path / "config.yaml").write_text(
        "channels:\n  pwa:\n    enabled: false\n", encoding="utf-8")
    pytest.importorskip("yaml", reason="channels config needs PyYAML")
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "new lane", "--create-topic",
                      "--topic-name", PWA_MINT_NAME, "--channel", "pwa",
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["routed_to"] == TOPIC_KEY
    reason = _routing_reason(db_path, TASK_ID)
    assert "is disabled" in reason, reason
    assert "0" not in _registry(tmp_path)


def test_disabled_default_channel_refuses_to_bucket(tmp_path, monkeypatch):
    """WP-06/WP-09 unified twin edges (pwa-only mint, 2026-11-14): an ABSENT
    --channel under a literally-disabled pwa DEFAULT refuses — there is no
    other channel to demote to. The task files to the caller's --topic bucket
    and the registry is never written. (The demote arm this test formerly
    pinned is deleted.)"""
    db_path = make_case(tmp_path, monkeypatch)
    pytest.importorskip("yaml", reason="channels config needs PyYAML")
    (tmp_path / "config.yaml").write_text(
        "channels:\n  default_mint_channel: pwa\n  pwa:\n    enabled: false\n"
        "topics:\n  mint_policy: open\n", encoding="utf-8")
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "new lane", "--create-topic",
                      "--topic-name", PWA_MINT_NAME, pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    payload = out_json(proc)
    assert payload["routed_to"] == TOPIC_KEY
    reason = _routing_reason(db_path, TASK_ID)
    assert "is disabled" in reason, reason
    assert "0" not in _registry(tmp_path)


# --- (f) corrupt registry refuses the pwa mint (strict-parse inside lock) ------


def test_corrupt_registry_fails_pwa_mint_loudly(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    (tmp_path / "voice-inbox").mkdir(parents=True, exist_ok=True)
    (tmp_path / "telegram-topic-names.json").write_text("{not json", encoding="utf-8")
    with pytest.raises(SystemExit) as exc:
        route_task.mint_pwa_lane(PWA_MINT_NAME, "desc")
    assert exc.value.code == 1
    # The malformed file is never overwritten.
    assert (tmp_path / "telegram-topic-names.json").read_text(encoding="utf-8") == "{not json"


def test_non_object_chat_bucket_fails_pwa_mint(tmp_path, monkeypatch):
    """Verifier addendum: a non-object '0' bucket would {}-clobber live data —
    refuse instead of writing."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    (tmp_path / "telegram-topic-names.json").write_text(
        json.dumps({"0": 5, "-100111": {"1": {"name": "x"}}}), encoding="utf-8")
    with pytest.raises(SystemExit):
        route_task.mint_pwa_lane(PWA_MINT_NAME, "desc")
    registry = _registry(tmp_path)
    assert registry["0"] == 5 and "1" in registry["-100111"]


def test_corrupt_registry_fails_register_loudly(tmp_path, monkeypatch):
    """The in-lock load for register_new_topic is strict (§3.3.3): the
    tolerant {}-on-corrupt read would overwrite the whole registry with the
    one registered entry."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    (tmp_path / "telegram-topic-names.json").write_text("{not json", encoding="utf-8")
    with pytest.raises(SystemExit):
        route_task.register_new_topic(str(CHAT_ID), 777, "X", "d")
    assert (tmp_path / "telegram-topic-names.json").read_text(encoding="utf-8") == "{not json"


def test_corrupt_registry_fails_rename_loudly(tmp_path, monkeypatch):
    """rename_topics.rewrite_registry_entry gets the same strict in-lock
    read — RuntimeError in its house style (its apply loop prints FAILED)."""
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    (tmp_path / "telegram-topic-names.json").write_text("{not json", encoding="utf-8")
    with pytest.raises(RuntimeError, match="malformed"):
        rename_topics.rewrite_registry_entry("5", "3", "New Name")
    assert (tmp_path / "telegram-topic-names.json").read_text(encoding="utf-8") == "{not json"


# --- (g) register_new_topic under a held registry lock fails (plan gate e) ----


def test_register_new_topic_fails_under_held_lock(tmp_path, monkeypatch):
    monkeypatch.setenv("PA_HOME", str(tmp_path))
    (tmp_path / "telegram-topic-names.json").write_text("{}", encoding="utf-8")
    lock_dir = tmp_path / "telegram-topic-names.json.lock"
    lock_dir.mkdir()
    with pytest.raises(SystemExit) as exc:
        route_task.register_new_topic(str(CHAT_ID), 777, "Held Lock", "d")
    assert exc.value.code == 1
    assert _registry(tmp_path) == {}, "a refused write must never clobber the file"


# --- (h) a stale .lock dir is stolen and the write lands -----------------------


def test_stale_registry_lock_is_stolen(tmp_path, monkeypatch):
    db_path = make_case(tmp_path, monkeypatch)
    (tmp_path / "config.yaml").write_text("topics:\n  mint_policy: open\n",
                                          encoding="utf-8")
    lock_dir = tmp_path / "telegram-topic-names.json.lock"
    lock_dir.mkdir()
    aged = time.time() - (route_task.TOPIC_REGISTRY_LOCK_STALE_MS / 1000) - 5
    os.utime(lock_dir, (aged, aged))
    proc = run_script("route_task.py", "--task", TASK_ID, "--topic", TOPIC_KEY,
                      "--reason", "new lane", "--create-topic",
                      "--topic-name", PWA_MINT_NAME, "--channel", "pwa",
                      pa_home=tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert out_json(proc)["routed_to"] == "0_0"
    assert not lock_dir.exists()


# --- (plan gate a) two-process register+rename race — no lost update -----------


def test_concurrent_register_and_rename_lose_nothing(tmp_path, monkeypatch,
                                                       stub_telegram):
    """Subprocess A mints a PWA lane (mint_pwa_lane under the lock; WP-06/09
    pwa-only mint) while subprocess B renames an existing frozen telegram row
    (rewrite_registry_entry under the same lock). Without the lock the loser's
    whole-file save resurrects the winner's delta; with it both survive."""
    db_path = make_case(tmp_path, monkeypatch)
    # phase-4 mint policy (2026-09-26): 'fixed' (the install default) refuses
    # runtime mints — this test exercises the register path, so opt into
    # 'open' on the scratch PA_HOME.
    (tmp_path / "config.yaml").write_text("topics:\n  mint_policy: open\n",
                                          encoding="utf-8")
    import sqlite3
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute("UPDATE tasks SET request_text = ? WHERE task_id = ?",
                     (FORMED_REQUEST, TASK_ID))
    conn.close()
    (tmp_path / "telegram-topic-names.json").write_text(json.dumps({
        str(CHAT_ID): {
            str(THREAD_ID): {"name": "Reports", "description": "report tasks"},
            "3001": {"name": "Old Name", "description": "rename me"},
        },
    }), encoding="utf-8")
    rename_map = tmp_path / "rename-map.json"
    rename_map.write_text(json.dumps({f"{CHAT_ID}_3001": "Renamed Lane"}),
                          encoding="utf-8")

    scripts_env = {**os.environ, "PA_HOME": str(tmp_path), "PA_NOTIFY_DISABLED": "1"}
    mint = subprocess.Popen(
        [sys.executable, str(SCRIPTS / "route_task.py"), "--task", TASK_ID,
         "--topic", TOPIC_KEY, "--reason", "mint", "--create-topic",
         "--topic-name", FORMED_NAME],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        env=scripts_env, text=True)
    rename = subprocess.Popen(
        [sys.executable, str(SCRIPTS / "rename_topics.py"), "apply",
         "--map", str(rename_map), "--yes"],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        env=scripts_env, text=True)
    mint_out, mint_err = mint.communicate(timeout=60)
    rename_out, rename_err = rename.communicate(timeout=60)
    assert mint.returncode == 0, mint_err
    # rename apply exits 0 on a clean apply; a FAILED line means the lock or
    # the API seam broke — fail loudly either way.
    assert rename.returncode == 0, (rename_out, rename_err)
    assert "TOPIC_RENAME_RESULT: applied=1" in rename_out

    registry = _registry(tmp_path)
    assert registry["0"]["0"] == {"name": FORMED_NAME,
                                  "description": FORMED_REQUEST,
                                  "channel": "pwa"}
    assert registry[str(CHAT_ID)]["3001"]["name"] == "Renamed Lane"


# The concurrent test needs the stub_telegram fixture — it lives in
# test_worker_scripts.py, so re-declare a local copy here rather than dragging
# the whole module fixture surface over (the fixture is self-contained).
import http.server  # noqa: E402
import threading  # noqa: E402


class _StubTelegramHandler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):  # noqa: N802 — http.server naming
        length = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(length) or b"{}")
        self.server.payloads.append((self.path, body))
        data = json.dumps(self.server.response).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):  # keep pytest output clean
        pass


@pytest.fixture()
def stub_telegram(monkeypatch):
    """Local twin of test_worker_scripts.stub_telegram — same seam
    (VOICE_INBOX_TELEGRAM_API_BASE), never reaching api.telegram.org."""

    class _StubServer(http.server.ThreadingHTTPServer):
        def __init__(self, response):
            super().__init__(("127.0.0.1", 0), _StubTelegramHandler)
            self.payloads: list = []
            self.response = response

    server = _StubServer({"ok": True, "result": {"message_thread_id": 777}})
    threading.Thread(target=server.serve_forever, daemon=True).start()
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "12345:testtoken")
    monkeypatch.setenv("VOICE_INBOX_TELEGRAM_API_BASE",
                       f"http://127.0.0.1:{server.server_address[1]}")
    yield server
    server.shutdown()
    server.server_close()
