"""A cancelled (or met / exhausted) condition-resume must never fire.

Regression for 2026-11-25 ~07:51-08:10Z: a scheduled check-in was cancelled,
but its minted reminder stayed pending in reminders.json; it fired ~19 minutes
later and the fired turn started in the voice-inbox conversation, closing the
operator's open question card. Root cause: _mint_reminder never captured the
minted id and cmd_resolve never removed the still-pending entry.

Fix under test, three layers:
  1. add_reminder.add_reminder() returns the minted id; arm/rearm park it on
     the cr state as pending_reminder_id.
  2. cmd_resolve (ALL outcomes) removes the pending entry from the store.
  3. process_reminders consults the cr state before firing (defense in depth).

These drive the REAL arm -> resolve -> process_reminders() end to end over the
real store files in a temp PA_HOME (the trunk harness pattern); the Telegram
sender is stubbed and the conftest guard refuses any real subprocess, so
nothing can reach the live inbox or create a real voice-inbox task.
"""
import json
import os
import sys
import tempfile

import pytest

PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, PROJECT_DIR)

import add_reminder
import condition_resume
import process_reminders

PAST_DUE = "2020-01-01T00:00:00+00:00"


@pytest.fixture
def home(monkeypatch):
    """Temp PA_HOME wired into all three modules' module-level paths, so no
    test can read or write the real ~/.pa store."""
    with tempfile.TemporaryDirectory() as tmpdir:
        monkeypatch.setenv("PA_HOME", tmpdir)
        monkeypatch.setenv("PA_TZ_OFFSET_MINUTES", "0")
        monkeypatch.setattr(add_reminder, "pa_home", tmpdir)
        monkeypatch.setattr(add_reminder, "REMINDERS_FILE", os.path.join(tmpdir, "reminders.json"))
        monkeypatch.setattr(condition_resume, "pa_home", tmpdir)
        monkeypatch.setattr(condition_resume, "STATE_DIR", os.path.join(tmpdir, "condition-resume"))
        monkeypatch.setattr(process_reminders, "pa_home", tmpdir)
        for attr, name in (
            ("REMINDERS_FILE", "reminders.json"),
            ("PENDING_RESUME_FILE", "pending-reminder-resume.json"),
            ("INFLIGHT_FILE", "reminders-inflight.json"),
            ("DLQ_FILE", "reminders-dlq.json"),
            ("LIVENESS_FILE", "reminders-liveness.json"),
        ):
            monkeypatch.setattr(process_reminders, attr, os.path.join(tmpdir, name))
        # The resume path never sends a card, but pin the sender anyway: if a
        # code change ever routed a cr row to the plain-card door, this fails
        # instead of silently depending on pa being absent.
        monkeypatch.setattr(process_reminders, "send_reminder_card", lambda *a, **k: "s-test")
        yield tmpdir


def _arm_args(**overrides):
    argv = [
        "arm",
        "--conversation-id", overrides.pop("conversation_id", "vi-aaaaaaaaaaaa"),
        "--label", overrides.pop("label", "cr-cancel-regression"),
        "--condition", overrides.pop("condition", "pa claims shows app.js as free"),
        "--action", overrides.pop("action", "add scroll restoration to app.js"),
        "--due-at-iso", overrides.pop("due_at_iso", PAST_DUE),
    ]
    for flag, val in overrides.items():
        argv += [f"--{flag.replace('_', '-')}", str(val)]
    return condition_resume.build_parser().parse_args(argv)


def _arm_and_ids(home):
    """Arm via the real cmd_arm and return (cr_id, pending_reminder_id)."""
    condition_resume.cmd_arm(_arm_args())
    rows = _read(home, "reminders.json")
    assert len(rows) == 1, "arm must mint exactly one reminder"
    state_files = [f for f in os.listdir(os.path.join(home, "condition-resume"))
                   if f.endswith(".json")]
    assert len(state_files) == 1
    cr_id = state_files[0][:-len(".json")]
    state = _state(home, cr_id)
    return cr_id, rows[0], state


def _read(home, name):
    p = os.path.join(home, name)
    if not os.path.exists(p):
        return []
    with open(p, "r", encoding="utf-8") as f:
        return json.load(f)


def _state(home, cr_id):
    with open(os.path.join(home, "condition-resume", f"{cr_id}.json"), "r", encoding="utf-8") as f:
        return json.load(f)


def _resolve(home, cr_id, outcome, note="test"):
    condition_resume.cmd_resolve(condition_resume.build_parser().parse_args(
        ["resolve", "--id", cr_id, "--outcome", outcome, "--note", note]))


def _fire(home):
    """One real processor tick over the temp store."""
    process_reminders.process_reminders()


# ---- Layer 1: the minted id is knowable ----

def test_add_reminder_returns_the_minted_id(home):
    rid = add_reminder.add_reminder(PAST_DUE, "plain label", "voice-inbox")
    rows = _read(home, "reminders.json")
    assert len(rows) == 1
    assert rid == rows[0]["id"], "add_reminder must return the id it stored"


def test_arm_parks_the_minted_id_on_the_state(home):
    cr_id, row, state = _arm_and_ids(home)
    assert state["status"] == "active"
    assert state["pending_reminder_id"] == row["id"]
    # The prompt carries the cr id in the bracket shape the defense-in-depth
    # check parses — pin it, a prompt reformat would silently blind that check.
    assert f"[{cr_id}]" in row["resume_action"]["prompt"]


def test_rearm_replaces_the_pending_id_and_leaves_one_row(home):
    cr_id, row, state = _arm_and_ids(home)
    condition_resume.cmd_rearm(condition_resume.build_parser().parse_args(["rearm", "--id", cr_id]))

    rows = _read(home, "reminders.json")
    state = _state(home, cr_id)
    # The old (consumed-by-fire, here still-pending) entry is gone, the new
    # one is pending, and the state names the NEW id — never two live timers.
    assert len(rows) == 1
    assert rows[0]["id"] != row["id"]
    assert state["pending_reminder_id"] == rows[0]["id"]


# ---- Layer 2: resolve removes the pending entry, every outcome ----

@pytest.mark.parametrize("outcome", ["cancelled", "met", "exhausted"])
def test_resolve_removes_the_pending_reminder_for_every_outcome(home, outcome):
    cr_id, row, _state0 = _arm_and_ids(home)
    _resolve(home, cr_id, outcome)

    assert _read(home, "reminders.json") == [], \
        f"{outcome} resolve must remove the still-pending minted reminder"
    assert _state(home, cr_id)["status"] == outcome
    assert "pending_reminder_id" not in _state(home, cr_id)


def test_resolve_cancelled_then_tick_never_fires(home):
    """THE regression: arm -> cancel -> tick. The reminder must be gone from
    the store, and the tick must queue no resume and leave no journal row."""
    cr_id, row, _state0 = _arm_and_ids(home)
    _resolve(home, cr_id, "cancelled")
    _fire(home)

    assert _read(home, "reminders.json") == []
    assert _read(home, "pending-reminder-resume.json") == [], "resume was queued for a cancelled cr"
    assert _read(home, "reminders-inflight.json") == []
    assert _read(home, "reminders-dlq.json") == []


def test_resolve_tolerates_an_already_gone_pending_reminder(home):
    """Entry already fired or manually removed: resolve still succeeds."""
    cr_id, row, _state0 = _arm_and_ids(home)
    with open(os.path.join(home, "reminders.json"), "w", encoding="utf-8") as f:
        json.dump([], f)
    _resolve(home, cr_id, "cancelled")  # no exception, SUCCESS path

    assert _state(home, cr_id)["status"] == "cancelled"
    assert "pending_reminder_id" not in _state(home, cr_id)


def test_resolve_on_a_busy_store_still_succeeds_and_retries_on_re_resolve(home, monkeypatch, capsys):
    """A wedged store must not turn resolve into a failure; the state keeps
    pending_reminder_id so re-resolving the same outcome retries the removal."""
    cr_id, row, _state0 = _arm_and_ids(home)

    real_remove = add_reminder.remove_reminder
    flaky = {"busy": True}

    def remove_reminder(reminder_id, *a, **k):
        if flaky["busy"]:
            raise add_reminder.ReminderStoreBusy("test-busy")
        return real_remove(reminder_id, *a, **k)

    monkeypatch.setattr(add_reminder, "remove_reminder", remove_reminder)
    _resolve(home, cr_id, "cancelled")  # succeeds despite the busy store
    assert _state(home, cr_id)["status"] == "cancelled"
    assert _state(home, cr_id)["pending_reminder_id"] == row["id"]
    assert [r["id"] for r in _read(home, "reminders.json")] == [row["id"]]

    # Self-heal: re-resolve the same outcome once the store is healthy again.
    flaky["busy"] = False
    _resolve(home, cr_id, "cancelled")
    assert _read(home, "reminders.json") == []
    assert "pending_reminder_id" not in _state(home, cr_id)


def test_cancelled_cr_minted_before_the_fix_is_still_blocked_at_fire_time(home, capsys):
    """A pending row from an arm that predates pending_reminder_id: resolve
    cannot remove it by id, so the processor's cr-state check must drop it."""
    cr_id, row, _state0 = _arm_and_ids(home)
    # Simulate the pre-fix state: no pending id parked on the state.
    state = _state(home, cr_id)
    state.pop("pending_reminder_id")
    with open(os.path.join(home, "condition-resume", f"{cr_id}.json"), "w", encoding="utf-8") as f:
        json.dump(state, f, indent=2)
    # ... and resolve cannot remove what it cannot name: the row stays.
    _resolve(home, cr_id, "cancelled")
    assert [r["id"] for r in _read(home, "reminders.json")] == [row["id"]]

    _fire(home)
    assert _read(home, "reminders.json") == [], "resolved cr row must be dropped by the processor"
    assert _read(home, "pending-reminder-resume.json") == []
    assert _read(home, "reminders-inflight.json") == []
    assert "already resolved" in capsys.readouterr().err


# ---- Layer 3 pin: the processor guard fails OPEN, never over-blocks ----

def test_processor_still_fires_a_live_cr(home):
    """Control for the defense-in-depth layer: an ACTIVE cr with a due row
    must queue exactly as before the fix."""
    cr_id, row, state = _arm_and_ids(home)
    assert state["status"] == "active"
    _fire(home)

    queued = _read(home, "pending-reminder-resume.json")
    assert len(queued) == 1
    assert queued[0]["resume_action"]["conversation_id"] == "vi-aaaaaaaaaaaa"
    assert _read(home, "reminders.json") == []
    assert _read(home, "reminders-inflight.json") == []


@pytest.mark.parametrize("status", ["active", None, ""])
def test_cr_already_resolved_fail_open(home, status):
    """Only a positively resolved status suppresses; an active status, or a
    state with no status key at all, fires. A missing state file (cr id that
    was never armed) fails open too — exercised by the plain-reminder test."""
    cr_id, row, state = _arm_and_ids(home)
    if status is None:
        state.pop("status")
    else:
        state["status"] = status
    with open(os.path.join(home, "condition-resume", f"{cr_id}.json"), "w", encoding="utf-8") as f:
        json.dump(state, f, indent=2)
    assert process_reminders.cr_already_resolved(row) is False


def test_cr_already_resolved_ignores_non_cr_reminders(home):
    """A plain executable reminder with no cr bracket in the prompt is never
    suppressed, whatever its text says."""
    r = {
        "id": "r-plain",
        "message": "label",
        "due_at": PAST_DUE,
        "chat_id": "voice-inbox",
        "resume_action": {"type": "voice_inbox_resume", "conversation_id": "vi-aaaaaaaaaaaa",
                          "prompt": "no bracket here, and cr-notabacket does not match"},
    }
    assert process_reminders.cr_already_resolved(r) is False
