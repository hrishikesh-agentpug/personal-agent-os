"""WP-R (2026-11-17): reminders deliver through the pa card door (`pa notify`),
never through the deleted telegram_notify module. The subprocess seam is
monkeypatched; the real `pa` is never called."""
import json
import os
import subprocess
import sys
import tempfile
from datetime import datetime, timedelta, timezone

import pytest

PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, PROJECT_DIR)

import add_reminder
import process_reminders


@pytest.fixture
def home(monkeypatch):
    with tempfile.TemporaryDirectory() as tmpdir:
        monkeypatch.setenv("PA_HOME", tmpdir)
        monkeypatch.setenv("PA_TZ_OFFSET_MINUTES", "330")
        monkeypatch.setattr(add_reminder, "pa_home", tmpdir)
        monkeypatch.setattr(add_reminder, "REMINDERS_FILE", os.path.join(tmpdir, "reminders.json"))
        for name, fn in (("REMINDERS_FILE", "reminders.json"), ("PENDING_RESUME_FILE", "pending-reminder-resume.json"),
                         ("INFLIGHT_FILE", "reminders-inflight.json"), ("DLQ_FILE", "reminders-dlq.json"),
                         ("LIVENESS_FILE", "reminders-liveness.json")):
            monkeypatch.setattr(process_reminders, name, os.path.join(tmpdir, fn))
        monkeypatch.setattr(process_reminders, "pa_home", tmpdir)
        # No secrets.env and no TELEGRAM_BOT_TOKEN: delivery must not need them.
        monkeypatch.delenv("TELEGRAM_BOT_TOKEN", raising=False)
        yield tmpdir


def _past():
    return (datetime.now(timezone(timedelta(minutes=330))) - timedelta(minutes=5)).isoformat()


def _seed(home, rows):
    with open(os.path.join(home, "reminders.json"), "w", encoding="utf-8") as f:
        json.dump(rows, f)


def _read(home, name):
    p = os.path.join(home, name)
    if not os.path.exists(p):
        return []
    with open(p, encoding="utf-8") as f:
        return json.load(f)


class FakeRun:
    def __init__(self, returncode=0, raises=None, stdout="Alert sent (pwa card vi-abcdef123456)."):
        self.calls = []
        self.returncode = returncode
        self.raises = raises
        self.stdout = stdout

    def __call__(self, argv, **kw):
        self.calls.append((argv, kw))
        if self.raises:
            raise self.raises
        return subprocess.CompletedProcess(argv, self.returncode, self.stdout, "")


def _install(monkeypatch, fake):
    monkeypatch.setattr(process_reminders.shutil, "which", lambda name: "PA_BIN")
    monkeypatch.setattr(process_reminders.subprocess, "run", fake)


def test_import_succeeds_without_telegram_notify_on_path():
    # Fresh interpreter, only the project dir on sys.path (pa/src NOT added).
    code = ("import sys; sys.path.insert(0, %r); import process_reminders; "
            "assert 'telegram_notify' not in sys.modules" % PROJECT_DIR)
    r = subprocess.run([sys.executable, "-I", "-c", code], capture_output=True, text=True, cwd=tempfile.gettempdir())
    assert r.returncode == 0, r.stderr


def test_plain_reminder_telegram_chat_argv_has_topic_thread(home, monkeypatch):
    _seed(home, [{"message": "Reading list", "due_at": _past(), "chat_id": "-1000000000000", "thread_id": 8306, "id": "rem-1"}])
    fake = FakeRun()
    _install(monkeypatch, fake)
    process_reminders.process_reminders()
    assert len(fake.calls) == 1
    argv, kw = fake.calls[0]
    assert argv == ["PA_BIN", "notify", "--subject", "Reminder", "--body-stdin",
                    "--dedup-key", "reminder-rem-1", "--topic-thread", "-1000000000000_8306"]
    assert kw.get("input") == "⏰ *Reminder:* Reading list"
    assert kw.get("timeout") == 60 and kw.get("check") is False
    assert _read(home, "reminders-inflight.json") == []


def test_voice_inbox_chat_omits_topic_thread(home, monkeypatch):
    _seed(home, [{"message": "Stretch", "due_at": _past(), "chat_id": "voice-inbox", "thread_id": 5}])
    fake = FakeRun()
    _install(monkeypatch, fake)
    process_reminders.process_reminders()
    argv = fake.calls[0][0]
    assert "--topic-thread" not in argv
    # no id => due_at is the dedup identity
    assert argv[argv.index("--dedup-key") + 1].startswith("reminder-20")


def test_no_chat_id_is_delivered_to_default_conversation(home, monkeypatch):
    _seed(home, [{"message": "Nochat", "due_at": _past()}])
    fake = FakeRun()
    _install(monkeypatch, fake)
    process_reminders.process_reminders()
    assert len(fake.calls) == 1 and "--topic-thread" not in fake.calls[0][0]
    assert _read(home, "reminders-inflight.json") == []


NOT_SENT = "Alert not sent (missing token or delivery failure)."


@pytest.mark.parametrize("stdout", [NOT_SENT, "", "something else"])
def test_exit_zero_without_confirmation_requeues(home, monkeypatch, stdout):
    # The real `pa notify` exits 0 even when undelivered: stdout is the verdict.
    _seed(home, [{"message": "Undelivered", "due_at": _past(), "chat_id": "voice-inbox"}])
    _install(monkeypatch, FakeRun(returncode=0, stdout=stdout))
    process_reminders.process_reminders()
    inflight = _read(home, "reminders-inflight.json")
    assert len(inflight) == 1 and inflight[0]["_fire_attempts"] == 1


@pytest.mark.parametrize("stdout", ["Alert sent.", "Alert sent (pwa card vi-0123456789ab).", "Alert suppressed (dedup)."])
def test_real_success_strings_drop_the_journal_entry(home, monkeypatch, stdout):
    _seed(home, [{"message": "Delivered", "due_at": _past(), "chat_id": "voice-inbox"}])
    _install(monkeypatch, FakeRun(returncode=0, stdout=stdout))
    process_reminders.process_reminders()
    assert _read(home, "reminders-inflight.json") == []


def test_body_with_newline_and_percent_var_goes_via_stdin_only(home, monkeypatch):
    body_msg = "line1\nline2 %PATH% \"q\""
    _seed(home, [{"message": body_msg, "due_at": _past(), "chat_id": "voice-inbox"}])
    fake = FakeRun()
    _install(monkeypatch, fake)
    process_reminders.process_reminders()
    argv, kw = fake.calls[0]
    assert kw["input"] == process_reminders.reminder_message_text(body_msg)
    assert "%PATH%" in kw["input"] and "\n" in kw["input"]
    assert not any("%PATH%" in a or "line1" in a for a in argv)
    assert "--body" not in argv and "--body-stdin" in argv


def test_nonzero_exit_requeues_with_attempt_count(home, monkeypatch):
    _seed(home, [{"message": "Flaky", "due_at": _past(), "chat_id": "voice-inbox"}])
    _install(monkeypatch, FakeRun(returncode=1, stdout=NOT_SENT))
    process_reminders.process_reminders()
    inflight = _read(home, "reminders-inflight.json")
    assert len(inflight) == 1 and inflight[0]["_fire_attempts"] == 1
    monkeypatch.setattr(process_reminders, "_pid_is_alive", lambda pid, *a, **k: False)
    _install(monkeypatch, FakeRun())
    process_reminders.process_reminders()
    assert _read(home, "reminders-inflight.json") == []
    assert _read(home, "reminders-dlq.json") == []


def test_timeout_counts_as_send_failure(home, monkeypatch):
    _seed(home, [{"message": "Slow", "due_at": _past(), "chat_id": "voice-inbox"}])
    _install(monkeypatch, FakeRun(raises=subprocess.TimeoutExpired("pa", 60)))
    process_reminders.process_reminders()
    assert len(_read(home, "reminders-inflight.json")) == 1


def test_resume_reminder_writes_record_and_sends_nothing(home, monkeypatch):
    action = {"type": "voice_inbox_resume", "conversation_id": "vi-abcdef123456", "prompt": "go"}
    _seed(home, [{"message": "Resume", "due_at": _past(), "chat_id": "voice-inbox", "resume_action": action}])
    fake = FakeRun()
    _install(monkeypatch, fake)
    process_reminders.process_reminders()
    assert fake.calls == []
    recs = _read(home, "pending-reminder-resume.json")
    assert len(recs) == 1 and recs[0]["resume_action"] == action
    assert _read(home, "reminders-inflight.json") == []


def _boom(_r):
    raise OSError("disk")


def test_resume_append_failure_sends_no_card_and_requeues(home, monkeypatch, capsys):
    action = {"type": "voice_inbox_resume", "conversation_id": "vi-abcdef123456", "prompt": "go"}
    _seed(home, [{"message": "Resume", "due_at": _past(), "chat_id": "-1000000000000", "thread_id": 8306,
                  "resume_action": action}])
    fake = FakeRun()
    _install(monkeypatch, fake)
    monkeypatch.setattr(process_reminders, "append_resume_record", _boom)
    process_reminders.process_reminders()
    assert fake.calls == []
    inflight = _read(home, "reminders-inflight.json")
    assert len(inflight) == 1 and "_action_started" not in inflight[0] and inflight[0]["_fire_attempts"] == 1
    err = capsys.readouterr().err
    assert "OSError: disk" in err and "Traceback" in err
    # next ticks: attempt counted, then DLQ after MAX_FIRE_ATTEMPTS; still never a card
    monkeypatch.setattr(process_reminders, "_pid_is_alive", lambda pid, *a, **k: False)
    for _ in range(process_reminders.MAX_FIRE_ATTEMPTS + 1):
        process_reminders.process_reminders()
    assert fake.calls == []
    assert len(_read(home, "reminders-dlq.json")) == 1
    assert _read(home, "reminders-inflight.json") == []
    assert _read(home, "reminders.json") == []


def test_append_resume_record_retries_permission_error_on_replace(home, monkeypatch):
    real_replace = os.replace
    n = {"c": 0}

    def flaky(src, dst):
        n["c"] += 1
        if n["c"] < 3:
            raise PermissionError(13, "in use")
        return real_replace(src, dst)

    monkeypatch.setattr(process_reminders.os, "replace", flaky)
    monkeypatch.setattr(process_reminders.time, "sleep", lambda s: None)
    rec = process_reminders.append_resume_record({"due_at": "d", "chat_id": "voice-inbox", "resume_action": {"type": "x"}})
    assert n["c"] == 3
    assert [r["id"] for r in _read(home, "pending-reminder-resume.json")] == [rec["id"]]


def test_append_resume_record_gives_up_after_bounded_retries(home, monkeypatch):
    n = {"c": 0}

    def always(src, dst):
        n["c"] += 1
        raise PermissionError(13, "in use")

    monkeypatch.setattr(process_reminders.os, "replace", always)
    monkeypatch.setattr(process_reminders.time, "sleep", lambda s: None)
    with pytest.raises(PermissionError):
        process_reminders.append_resume_record({"due_at": "d", "resume_action": {"type": "x"}})
    assert n["c"] == process_reminders.REPLACE_ATTEMPTS


def test_guard_blocks_real_pa_when_a_test_forgets_to_stub(home):
    _seed(home, [{"message": "NoStub", "due_at": _past(), "chat_id": "voice-inbox"}])
    process_reminders.process_reminders()  # guard: which()->None => send fails, requeued, nothing real run
    assert len(_read(home, "reminders-inflight.json")) == 1


def test_source_has_no_telegram_send_reference():
    src = open(os.path.join(PROJECT_DIR, "process_reminders.py"), encoding="utf-8").read().lower()
    assert "telegram_notify" not in src and "telegram_bot_token" not in src


def test_same_due_at_different_messages_get_distinct_dedup_keys():
    k1 = process_reminders.reminder_dedup_key({"message": "A", "due_at": "2026-11-19T20:00:00+02:00"})
    k2 = process_reminders.reminder_dedup_key({"message": "B", "due_at": "2026-11-19T20:00:00+02:00"})
    assert k1 != k2
    assert k1.startswith("reminder-2026-11-19T20:00:00+02:00-") and len(k1.rsplit("-", 1)[1]) == 8
    assert process_reminders.reminder_dedup_key({"id": "x1", "message": "A", "due_at": "d"}) == "reminder-x1"
