"""
E2E tests for the lossless fire path in process_reminders.py.
Each test MUST fail against the unmodified process_reminders.py (verified in Step 4).
"""
import json
import os
import sys
import tempfile

import pytest

PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, PROJECT_DIR)

import process_reminders


@pytest.fixture
def temp_pa_home(monkeypatch):
    with tempfile.TemporaryDirectory() as tmpdir:
        monkeypatch.setenv("PA_HOME", tmpdir)
        monkeypatch.setattr(process_reminders, "pa_home", tmpdir)
        monkeypatch.setattr(process_reminders, "REMINDERS_FILE", os.path.join(tmpdir, "reminders.json"))
        monkeypatch.setattr(process_reminders, "PENDING_RESUME_FILE", os.path.join(tmpdir, "pending-reminder-resume.json"))
        monkeypatch.setattr(process_reminders, "INFLIGHT_FILE", os.path.join(tmpdir, "reminders-inflight.json"))
        monkeypatch.setattr(process_reminders, "DLQ_FILE", os.path.join(tmpdir, "reminders-dlq.json"))
        monkeypatch.setattr(process_reminders, "LIVENESS_FILE", os.path.join(tmpdir, "reminders-liveness.json"))
        monkeypatch.setenv("PA_TZ_OFFSET_MINUTES", "0")
        # Dummy token so the processor passes its token gate
        with open(os.path.join(tmpdir, "secrets.env"), "w", encoding="utf-8") as f:
            f.write("TELEGRAM_BOT_TOKEN=1:test-token\n")
        monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "1:test-token")
        yield tmpdir


def _read_reminders(tmpdir):
    with open(os.path.join(tmpdir, "reminders.json"), "r", encoding="utf-8") as f:
        return json.load(f)


def _read_inflight(tmpdir):
    path = os.path.join(tmpdir, "reminders-inflight.json")
    if not os.path.exists(path):
        return []
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def _read_dlq(tmpdir):
    path = os.path.join(tmpdir, "reminders-dlq.json")
    if not os.path.exists(path):
        return []
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def _read_pending_resume(tmpdir):
    path = os.path.join(tmpdir, "pending-reminder-resume.json")
    if not os.path.exists(path):
        return []
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def _read_liveness(tmpdir):
    path = os.path.join(tmpdir, "reminders-liveness.json")
    if not os.path.exists(path):
        return None
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def test_killed_run_requeues_inflight(temp_pa_home, capsys, monkeypatch):
    """Seed inflight with one reminder (_fire_attempts: 1) and empty reminders.json;
    run process_reminders(); assert reminder was delivered, inflight is [], reminders.json is []."""
    sent_messages = []

    def fake_send_text(*args, **kwargs):
        sent_messages.append({"args": args, "kwargs": kwargs})
        return "s-test"

    monkeypatch.setattr(process_reminders, "send_reminder_card", fake_send_text)

    # Seed inflight with one reminder record (shape same as reminders.json entry, _fire_attempts: 1)
    inflight_record = {
        "id": "test-reminder-1",
        "message": "Test reminder from inflight",
        "due_at": "2020-01-01T00:00:00+00:00",
        "chat_id": "-1001234567890",
        "thread_id": 0,
        "_fire_attempts": 1,
    }
    with open(os.path.join(temp_pa_home, "reminders-inflight.json"), "w", encoding="utf-8") as f:
        json.dump([inflight_record], f, indent=2)

    # Empty reminders.json
    with open(os.path.join(temp_pa_home, "reminders.json"), "w", encoding="utf-8") as f:
        json.dump([], f)

    process_reminders.process_reminders()

    # Assert reminder was delivered
    assert len(sent_messages) == 1
    assert sent_messages[0]["args"][0] == "⏰ *Reminder:* Test reminder from inflight"

    # Assert inflight file is now []
    assert _read_inflight(temp_pa_home) == []

    # Assert reminders.json is []
    assert _read_reminders(temp_pa_home) == []


def test_attempts_exhausted_goes_to_dlq_loudly(temp_pa_home, capsys, monkeypatch):
    """Seed inflight with _fire_attempts: 3; run; assert DLQ contains the record,
    both files' stderr lines were emitted, reminders.json stays [], inflight [],
    and send_reminder_card was NOT called."""
    sent_messages = []

    def fake_send_text(*args, **kwargs):
        sent_messages.append({"args": args, "kwargs": kwargs})
        return "s-test"

    monkeypatch.setattr(process_reminders, "send_reminder_card", fake_send_text)

    # Seed inflight with _fire_attempts: 3 (MAX_FIRE_ATTEMPTS)
    inflight_record = {
        "id": "test-reminder-2",
        "message": "Exhausted reminder",
        "due_at": "2020-01-01T00:00:00+00:00",
        "chat_id": "-1001234567890",
        "thread_id": 0,
        "_fire_attempts": 3,
    }
    with open(os.path.join(temp_pa_home, "reminders-inflight.json"), "w", encoding="utf-8") as f:
        json.dump([inflight_record], f, indent=2)

    with open(os.path.join(temp_pa_home, "reminders.json"), "w", encoding="utf-8") as f:
        json.dump([], f)

    process_reminders.process_reminders()

    # Assert DLQ contains the record
    dlq = _read_dlq(temp_pa_home)
    assert len(dlq) == 1
    assert dlq[0]["id"] == "test-reminder-2"
    assert dlq[0]["_fire_attempts"] == 3

    # Assert both stdout and stderr lines were emitted
    out = capsys.readouterr()
    assert "LIVENESS: dropped to DLQ after 3 failed delivery attempts" in out.err
    assert "LIVENESS: dropped to DLQ after 3 failed delivery attempts" in out.out

    # Assert reminders.json stays []
    assert _read_reminders(temp_pa_home) == []

    # Assert inflight is []
    assert _read_inflight(temp_pa_home) == []

    # Assert send_reminder_card was NOT called
    assert len(sent_messages) == 0


def test_resume_notice_skipped_for_non_telegram_chat(temp_pa_home, capsys, monkeypatch):
    """reminders.json holds one record with resume_action (voice_inbox_resume)
    and chat_id: 'voice-inbox' with due_at in the past; fake send_reminder_card raises
    AssertionError if called; run; assert send_reminder_card was NOT called,
    pending-reminder-resume.json gained exactly one record with that resume_action,
    stdout contains 'Queued executable reminder', inflight is []."""
    def fake_send_text(*args, **kwargs):
        raise AssertionError("send_reminder_card must not be called for voice-inbox chat")

    monkeypatch.setattr(process_reminders, "send_reminder_card", fake_send_text)

    # Seed reminders.json with one executable reminder with voice-inbox chat_id
    reminder = {
        "id": "test-reminder-3",
        "message": "Executable reminder",
        "due_at": "2020-01-01T00:00:00+00:00",
        "chat_id": "voice-inbox",
        "thread_id": 0,
        "resume_action": {
            "type": "voice_inbox_resume",
            "conversation_id": "vi-0123456789ab",
            "prompt": "Test prompt",
        },
    }
    with open(os.path.join(temp_pa_home, "reminders.json"), "w", encoding="utf-8") as f:
        json.dump([reminder], f, indent=2)

    process_reminders.process_reminders()

    # Assert send_reminder_card was NOT called (fake would raise)
    # Assert pending-reminder-resume.json gained exactly one record with that resume_action
    pending = _read_pending_resume(temp_pa_home)
    assert len(pending) == 1
    assert pending[0]["resume_action"]["type"] == "voice_inbox_resume"
    assert pending[0]["resume_action"]["conversation_id"] == "vi-0123456789ab"

    # Assert stdout contains "Queued executable reminder"
    out = capsys.readouterr()
    assert "Queued executable reminder" in out.out

    # Assert inflight is []
    assert _read_inflight(temp_pa_home) == []


def test_send_failure_requeues_not_loses(temp_pa_home, capsys, monkeypatch):
    """reminders.json holds one PLAIN text reminder (no resume_action) due in the past;
    fake send_reminder_card raises Exception('network down'); run; assert the reminder is recoverable
    — it is present in reminders.json OR in the inflight journal with _fire_attempts >= 1,
    stderr contains 'LIVENESS', and nothing was silently dropped (not in DLQ yet, attempts < max)."""
    def fake_send_text(*args, **kwargs):
        raise Exception("network down")

    monkeypatch.setattr(process_reminders, "send_reminder_card", fake_send_text)

    # Seed reminders.json with one plain text reminder due in the past
    reminder = {
        "id": "test-reminder-4",
        "message": "Plain reminder",
        "due_at": "2020-01-01T00:00:00+00:00",
        "chat_id": "-1001234567890",
        "thread_id": 0,
    }
    with open(os.path.join(temp_pa_home, "reminders.json"), "w", encoding="utf-8") as f:
        json.dump([reminder], f, indent=2)

    process_reminders.process_reminders()

    # Assert reminder is recoverable — present in reminders.json OR in inflight with _fire_attempts >= 1
    reminders = _read_reminders(temp_pa_home)
    inflight = _read_inflight(temp_pa_home)
    dlq = _read_dlq(temp_pa_home)

    found_in_reminders = any(r.get("id") == "test-reminder-4" for r in reminders)
    found_in_inflight = any(r.get("id") == "test-reminder-4" and r.get("_fire_attempts", 0) >= 1 for r in inflight)
    found_in_dlq = any(r.get("id") == "test-reminder-4" for r in dlq)

    assert found_in_reminders or found_in_inflight, "Reminder was silently dropped"
    assert not found_in_dlq, "Reminder should not be in DLQ yet (attempts < max)"

    # Assert stderr contains 'LIVENESS'
    err = capsys.readouterr().err
    assert "LIVENESS" in err


def test_heartbeat_written_every_run(temp_pa_home, capsys, monkeypatch):
    """Empty store; run; assert reminders-liveness.json exists, parses, and its
    last_tick_at parses as an offset-aware ISO datetime within the last minute."""
    def fake_send_text(*args, **kwargs):
        return "s-test"

    monkeypatch.setattr(process_reminders, "send_reminder_card", fake_send_text)

    # Empty reminders.json
    with open(os.path.join(temp_pa_home, "reminders.json"), "w", encoding="utf-8") as f:
        json.dump([], f)

    process_reminders.process_reminders()

    # Assert liveness file exists and parses
    liveness = _read_liveness(temp_pa_home)
    assert liveness is not None
    assert "last_tick_at" in liveness

    # Parse the ISO datetime and verify it's offset-aware and within the last minute
    from datetime import datetime, timezone, timedelta
    tick_at = datetime.fromisoformat(liveness["last_tick_at"])
    assert tick_at.tzinfo is not None, "last_tick_at must be offset-aware"

    now = datetime.now(timezone.utc)
    diff = abs((now - tick_at).total_seconds())
    assert diff < 60, f"last_tick_at {tick_at} is not within the last minute (diff={diff}s)"

    # Also verify tz_offset_env is present
    assert "tz_offset_env" in liveness