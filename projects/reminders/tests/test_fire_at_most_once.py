"""
E2E tests: a reminder with a resume action fires AT MOST ONCE.

Regression for 2026-11-09: a voice_inbox_resume reminder resumed its conversation
twice (two identical ledger tasks 2 min apart, one dispatch notice between). The
in-flight journal treated every non-empty journal as a dead run and requeued it,
so a slow tick's still-running (or notice-failed / killed-after-queue) reminder
was claimed and queued a second time.

These drive the REAL process_reminders() end to end over the real store files in a
temp PA_HOME; only the Telegram sender is faked (nothing reaches Telegram or any
conversation).
"""
import json
import os
import sys
import tempfile
import threading

import pytest

PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, PROJECT_DIR)

import process_reminders

TG_CHAT = "-1000000000000"


class Crash(BaseException):
    """Simulated process death: not caught by process_reminders' handlers."""


@pytest.fixture
def home(monkeypatch):
    with tempfile.TemporaryDirectory() as tmpdir:
        monkeypatch.setenv("PA_HOME", tmpdir)
        monkeypatch.setattr(process_reminders, "pa_home", tmpdir)
        for attr, name in (
            ("REMINDERS_FILE", "reminders.json"),
            ("PENDING_RESUME_FILE", "pending-reminder-resume.json"),
            ("INFLIGHT_FILE", "reminders-inflight.json"),
            ("DLQ_FILE", "reminders-dlq.json"),
            ("LIVENESS_FILE", "reminders-liveness.json"),
        ):
            monkeypatch.setattr(process_reminders, attr, os.path.join(tmpdir, name))
        monkeypatch.setenv("PA_TZ_OFFSET_MINUTES", "0")
        monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "1:test-token")
        with open(os.path.join(tmpdir, "secrets.env"), "w", encoding="utf-8") as f:
            f.write("TELEGRAM_BOT_TOKEN=1:test-token\n")
        yield tmpdir


def _read(home, name):
    p = os.path.join(home, name)
    if not os.path.exists(p):
        return []
    with open(p, "r", encoding="utf-8") as f:
        return json.load(f)


def _seed(home, reminder):
    with open(os.path.join(home, "reminders.json"), "w", encoding="utf-8") as f:
        json.dump([reminder], f)


def _resume_reminder():
    return {
        "id": "r-resume-1",
        "message": "Answer: stay in the turn during background work",
        "due_at": "2020-01-01T00:00:00+00:00",
        "chat_id": TG_CHAT,
        "thread_id": None,
        "requires_user_decision": False,
        "resume_action": {
            "type": "voice_inbox_resume",
            "conversation_id": "vi-0123456789ab",
            "prompt": "resume please",
        },
    }


def test_concurrent_passes_deliver_resume_once(home, monkeypatch):
    """Tick A is slow inside the resume-queue append (loaded machine); tick B
    starts meanwhile. Exactly ONE resume record may be queued."""
    _seed(home, _resume_reminder())
    in_send = threading.Event()
    release = threading.Event()
    calls = []
    lock = threading.Lock()
    real_append = process_reminders.append_resume_record

    def fake_send(r):
        with lock:
            calls.append(r)
            first = len(calls) == 1
        if first:
            in_send.set()
            assert release.wait(20)
        return real_append(r)

    monkeypatch.setattr(process_reminders, "append_resume_record", fake_send)

    t = threading.Thread(target=process_reminders.process_reminders)
    t.start()
    assert in_send.wait(20), "tick A never reached the resume append"
    process_reminders.process_reminders()  # tick B, while A is still in flight
    release.set()
    t.join(30)
    assert not t.is_alive()

    assert len(_read(home, "pending-reminder-resume.json")) == 1
    assert _read(home, "reminders.json") == []
    assert _read(home, "reminders-inflight.json") == []


def test_crash_after_queue_then_restart_does_not_resend(home, monkeypatch, capsys):
    """Tick A queues the resume then the process dies (reboot / bot restart) before
    the journal is cleared. After a restart (claimer dead) the next pass must NOT
    queue it again, and must say so loudly."""
    _seed(home, _resume_reminder())

    def dying_journal_edit(*a, **k):
        raise Crash()  # dies after append_resume_record, before the journal is cleared

    real_edit = process_reminders._journal_edit
    monkeypatch.setattr(process_reminders, "_journal_edit", dying_journal_edit)
    monkeypatch.setattr(process_reminders, "send_reminder_card", lambda *a, **k: "s")
    with pytest.raises(Crash):
        process_reminders.process_reminders()
    monkeypatch.setattr(process_reminders, "_journal_edit", real_edit)
    assert len(_read(home, "pending-reminder-resume.json")) == 1
    assert len(_read(home, "reminders-inflight.json")) == 1  # claimed, never confirmed

    # Restart: the claiming process is gone.
    monkeypatch.setattr(process_reminders, "_pid_is_alive", lambda pid, *a, **k: False)
    sent = []
    monkeypatch.setattr(process_reminders, "send_reminder_card", lambda *a, **k: sent.append(a) or "s")
    process_reminders.process_reminders()

    assert len(_read(home, "pending-reminder-resume.json")) == 1, "resume was queued twice"
    assert sent == []
    assert _read(home, "reminders.json") == []
    assert _read(home, "reminders-inflight.json") == []
    out = capsys.readouterr()
    assert "NOT resent" in out.err
    assert len(_read(home, "reminders-dlq.json")) == 1


def test_concurrent_passes_send_plain_reminder_once(home, monkeypatch):
    """Same overlap for a plain text reminder: the live tick's entry is not requeued."""
    r = _resume_reminder()
    r.pop("resume_action")
    r["message"] = "plain"
    _seed(home, r)
    in_send = threading.Event()
    release = threading.Event()
    calls = []
    lock = threading.Lock()

    def fake_send(*a, **k):
        with lock:
            calls.append(a[0])
            first = len(calls) == 1
        if first:
            in_send.set()
            assert release.wait(20)
        return "s"

    monkeypatch.setattr(process_reminders, "send_reminder_card", fake_send)
    t = threading.Thread(target=process_reminders.process_reminders)
    t.start()
    assert in_send.wait(20)
    process_reminders.process_reminders()
    release.set()
    t.join(30)

    assert len(calls) == 1
    assert _read(home, "reminders-inflight.json") == []


def test_dead_plain_claim_is_still_requeued_and_delivered(home, monkeypatch):
    """At-least-once is kept for plain reminders: a claim whose process died
    before sending is requeued and delivered (once)."""
    r = _resume_reminder()
    r.pop("resume_action")
    _seed(home, r)

    def dying_send(*a, **k):
        raise Crash()

    monkeypatch.setattr(process_reminders, "send_reminder_card", dying_send)
    with pytest.raises(Crash):
        process_reminders.process_reminders()

    monkeypatch.setattr(process_reminders, "_pid_is_alive", lambda pid, *a, **k: False)
    sent = []
    monkeypatch.setattr(process_reminders, "send_reminder_card", lambda *a, **k: sent.append(a) or "s")
    process_reminders.process_reminders()
    process_reminders.process_reminders()
    assert len(sent) == 1


def test_owner_in_progress_is_bounded_on_both_sides(monkeypatch):
    """A reused (alive) PID pins an entry for at most CLAIM_LIVE_S, also when the
    clock stepped back and the claim looks like it is in the future."""
    from datetime import datetime, timedelta, timezone
    monkeypatch.setattr(process_reminders, "_pid_is_alive", lambda pid, *a, **k: True)
    now = datetime.now(timezone.utc)
    fresh = {"_claim_pid": 123, "_claimed_at": now.isoformat()}
    assert process_reminders._owner_in_progress(fresh) is True
    old = {"_claim_pid": 123, "_claimed_at": (now - timedelta(seconds=700)).isoformat()}
    assert process_reminders._owner_in_progress(old) is False
    future = {"_claim_pid": 123, "_claimed_at": (now + timedelta(hours=3)).isoformat()}
    assert process_reminders._owner_in_progress(future) is False
