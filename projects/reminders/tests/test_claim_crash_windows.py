"""
Crash-window tests for the reminder claim and requeue passes in process_reminders.py.

A kill is simulated by making os.replace (the primitive every store / journal write
goes through) raise a BaseException subclass on a chosen write, so `except Exception`
blocks cannot swallow it. The next tick is a plain process_reminders() call.
Everything runs against a temp PA_HOME; nothing touches ~/.pa.
"""
import json
import os
import sys
import tempfile
from datetime import datetime, timezone

import pytest

PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, PROJECT_DIR)

import process_reminders


class SimulatedKill(BaseException):
    """Stands in for the process dying between two file writes."""


@pytest.fixture
def home(monkeypatch):
    with tempfile.TemporaryDirectory() as tmpdir:
        monkeypatch.setenv("PA_HOME", tmpdir)
        monkeypatch.setattr(process_reminders, "pa_home", tmpdir)
        monkeypatch.setattr(process_reminders, "REMINDERS_FILE", os.path.join(tmpdir, "reminders.json"))
        monkeypatch.setattr(process_reminders, "PENDING_RESUME_FILE", os.path.join(tmpdir, "pending-reminder-resume.json"))
        monkeypatch.setattr(process_reminders, "INFLIGHT_FILE", os.path.join(tmpdir, "reminders-inflight.json"))
        monkeypatch.setattr(process_reminders, "DLQ_FILE", os.path.join(tmpdir, "reminders-dlq.json"))
        monkeypatch.setattr(process_reminders, "LIVENESS_FILE", os.path.join(tmpdir, "reminders-liveness.json"))
        monkeypatch.setenv("PA_TZ_OFFSET_MINUTES", "0")
        with open(os.path.join(tmpdir, "secrets.env"), "w", encoding="utf-8") as f:
            f.write("TELEGRAM_BOT_TOKEN=1:test-token\n")
        monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "1:test-token")
        yield tmpdir


def _read(tmpdir, name):
    path = os.path.join(tmpdir, name)
    if not os.path.exists(path):
        return []
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def _seed(tmpdir, name, rows):
    with open(os.path.join(tmpdir, name), "w", encoding="utf-8") as f:
        json.dump(rows, f, indent=2)


def _reminder(msg="crash-window reminder", **extra):
    r = {
        "due_at": "2020-01-01T00:00:00+00:00",
        "message": msg,
        "chat_id": "-1001234567890",
        "thread_id": 0,
    }
    r.update(extra)
    return r


RESUME_ACTION = {
    "type": "voice_inbox_resume",
    "conversation_id": "vi-0123456789ab",
    "prompt": "check the thing and report",
}


def _stub_send(monkeypatch, fail=False):
    sent = []

    def fake_send_text(*args, **kwargs):
        sent.append(args[0] if args else None)
        if fail:
            raise SystemExit(1)
        return "s-test"

    monkeypatch.setattr(process_reminders, "send_reminder_card", fake_send_text)
    return sent


def _kill_on_write(monkeypatch, home, files, nth):
    """Raise SimulatedKill on the nth os.replace (1-based) whose destination is one
    of `files` (basenames). Returns a callable that removes the patch."""
    real_replace = os.replace
    state = {"n": 0}

    def replace(src, dst, *a, **kw):
        if os.path.basename(str(dst)) in files:
            state["n"] += 1
            if state["n"] == nth:
                raise SimulatedKill(f"killed before write #{nth} to {os.path.basename(str(dst))}")
        return real_replace(src, dst, *a, **kw)

    monkeypatch.setattr(os, "replace", replace)

    def restore():
        monkeypatch.setattr(os, "replace", real_replace)

    return restore


def test_t1_claim_kill_at_first_journal_write(home, monkeypatch):
    sent = _stub_send(monkeypatch)
    _seed(home, "reminders.json", [_reminder()])
    restore = _kill_on_write(monkeypatch, home, {"reminders-inflight.json"}, 1)
    with pytest.raises(SimulatedKill):
        process_reminders.process_reminders()
    restore()
    process_reminders.process_reminders()
    assert len(sent) == 1
    assert _read(home, "reminders.json") == []
    assert _read(home, "reminders-inflight.json") == []
    assert _read(home, "reminders-dlq.json") == []


def test_t2_claim_kill_at_store_write(home, monkeypatch):
    sent = _stub_send(monkeypatch)
    _seed(home, "reminders.json", [_reminder()])
    restore = _kill_on_write(monkeypatch, home, {"reminders.json"}, 1)
    with pytest.raises(SimulatedKill):
        process_reminders.process_reminders()
    restore()
    process_reminders.process_reminders()
    assert len(sent) == 1
    assert _read(home, "reminders-dlq.json") == []
    assert _read(home, "reminders-inflight.json") == []


def test_t2b_claim_kill_at_store_write_resume_action(home, monkeypatch):
    sent = _stub_send(monkeypatch)
    _seed(home, "reminders.json", [_reminder(resume_action=dict(RESUME_ACTION))])
    restore = _kill_on_write(monkeypatch, home, {"reminders.json"}, 1)
    with pytest.raises(SimulatedKill):
        process_reminders.process_reminders()
    restore()
    process_reminders.process_reminders()
    assert len(_read(home, "pending-reminder-resume.json")) == 1
    assert _read(home, "reminders-dlq.json") == []


def test_t3_requeue_kill_at_second_write(home, monkeypatch):
    sent = _stub_send(monkeypatch)
    entry = _reminder("dead-owner entry", _fire_attempts=1)
    _seed(home, "reminders-inflight.json", [entry])
    _seed(home, "reminders.json", [])
    restore = _kill_on_write(monkeypatch, home, {"reminders.json", "reminders-inflight.json"}, 2)
    with pytest.raises(SimulatedKill):
        process_reminders.process_reminders()
    restore()
    process_reminders.process_reminders()
    assert len(sent) == 1
    assert _read(home, "reminders.json") == []
    assert _read(home, "reminders-inflight.json") == []
    assert _read(home, "reminders-dlq.json") == []


def _live_claim(r):
    r = dict(r)
    r["_fire_attempts"] = 1
    r["_claim_pid"] = os.getpid()
    r["_claimed_at"] = datetime.now(timezone.utc).isoformat()
    return r


def test_t4b_live_claim_plus_store_row_failed_send_keeps_one_journal_entry(home, monkeypatch):
    sent = _stub_send(monkeypatch, fail=True)
    base = _reminder("live claim and store row, send fails")
    _seed(home, "reminders-inflight.json", [_live_claim(base)])
    _seed(home, "reminders.json", [dict(base)])
    process_reminders.process_reminders()
    assert len(sent) == 1
    journal = _read(home, "reminders-inflight.json")
    ids = [process_reminders._reminder_identity(e) for e in journal]
    assert len(ids) == len(set(ids)) == 1
    assert _read(home, "reminders.json") == []


def test_t5_dead_journal_entry_not_shadowed_by_same_message_other_chat(home, monkeypatch):
    chats = []

    def fake_send_text(*args, **kwargs):
        chats.append(kwargs.get("chat_id"))
        return "s-test"

    monkeypatch.setattr(process_reminders, "send_reminder_card", fake_send_text)
    x = _reminder("Standup", chat_id="-100111", _fire_attempts=1)
    y = _reminder("Standup", chat_id="-100222")
    _seed(home, "reminders-inflight.json", [x])
    _seed(home, "reminders.json", [y])
    process_reminders.process_reminders()
    process_reminders.process_reminders()
    assert sorted(str(c) for c in chats) == ["-100111", "-100222"]


def test_t6_same_message_two_chats_second_send_fails_is_retried(home, monkeypatch):
    sent = []
    state = {"n": 0}

    def fake_send_text(*args, **kwargs):
        state["n"] += 1
        if state["n"] == 2:
            raise SystemExit(1)
        sent.append(kwargs.get("chat_id"))
        return "s-test"

    monkeypatch.setattr(process_reminders, "send_reminder_card", fake_send_text)
    _seed(home, "reminders.json", [
        _reminder("Standup", chat_id="-100111"),
        _reminder("Standup", chat_id="-100222"),
    ])
    process_reminders.process_reminders()
    # The next tick is a new process: the first tick's claims are dead by then.
    journal = _read(home, "reminders-inflight.json")
    for e in journal:
        e.pop("_claim_pid", None)
        e.pop("_claimed_at", None)
    _seed(home, "reminders-inflight.json", journal)
    process_reminders.process_reminders()
    assert sorted(str(c) for c in sent) == ["-100111", "-100222"]
