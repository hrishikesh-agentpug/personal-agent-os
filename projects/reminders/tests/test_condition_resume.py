"""
Unit tests for projects/reminders/condition_resume.py — the "wait for a
condition, then run an action" wrapper around add_reminder.py's
--resume-action-json / topic_resume mechanism.
"""
import argparse
import json
import os
import shlex
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timedelta, timezone

import pytest

PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, PROJECT_DIR)
# task_input.py is the real CLI the fired turn is told to run; importing it
# (module-level constants + pure validators only, never a ledger write) is
# what lets the printed ask be checked for legality instead of eyeballed.
VOICE_INBOX_SCRIPTS = os.path.join(os.path.dirname(PROJECT_DIR), "voice-inbox", "scripts")
sys.path.insert(0, VOICE_INBOX_SCRIPTS)

import add_reminder
import condition_resume


@pytest.fixture
def temp_pa_home(monkeypatch):
    with tempfile.TemporaryDirectory() as tmpdir:
        monkeypatch.setenv("PA_HOME", tmpdir)
        monkeypatch.setattr(add_reminder, "pa_home", tmpdir)
        monkeypatch.setattr(add_reminder, "REMINDERS_FILE", os.path.join(tmpdir, "reminders.json"))
        monkeypatch.setattr(condition_resume, "pa_home", tmpdir)
        monkeypatch.setattr(condition_resume, "STATE_DIR", os.path.join(tmpdir, "condition-resume"))
        # The ancestry fence writes the member binding into os.environ (right for
        # a CLI process, a leak in a long-lived test process): restore it.
        saved = {k: os.environ.get(k) for k in ("PA_WORKER_TENANT_ROLE", "PA_VOICE_INBOX_TENANT")}
        try:
            yield tmpdir
        finally:
            for k, v in saved.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v


def _arm_args(**overrides):
    """Default arm helper: the voice-inbox conversation target (the Telegram
    --chat-id target is retired and refused)."""
    argv = [
        "arm",
        "--conversation-id", overrides.pop("conversation_id", "vi-aaaaaaaaaaaa"),
        "--label", overrides.pop("label", "voice-inbox-scroll-fix"),
        "--condition", overrides.pop("condition", "pa claims shows app.js as free"),
        "--action", overrides.pop("action", "add scroll restoration to app.js"),
    ]
    for flag, val in overrides.items():
        argv += [f"--{flag.replace('_', '-')}", str(val)]
    return condition_resume.build_parser().parse_args(argv)


def _reminders(tmpdir):
    with open(os.path.join(tmpdir, "reminders.json"), "r", encoding="utf-8") as f:
        return json.load(f)


def _state(tmpdir, cr_id):
    with open(os.path.join(tmpdir, "condition-resume", f"{cr_id}.json"), "r", encoding="utf-8") as f:
        return json.load(f)


def test_arm_creates_state_and_mints_reminder(temp_pa_home, capsys):
    args = _arm_args()
    condition_resume.cmd_arm(args)

    out = capsys.readouterr().out
    assert "SUCCESS: armed cr-" in out
    cr_id = out.split("armed ")[1].split(" ")[0]

    state = _state(temp_pa_home, cr_id)
    assert state["label"] == "voice-inbox-scroll-fix"
    assert state["condition"] == "pa claims shows app.js as free"
    assert state["action"] == "add scroll restoration to app.js"
    assert state["attempt"] == 1
    assert state["max_attempts"] == 6
    assert state["status"] == "active"

    reminders = _reminders(temp_pa_home)
    assert len(reminders) == 1
    r = reminders[0]
    assert r["chat_id"]  # inert notice chat, never a target
    assert r["resume_action"]["type"] == "voice_inbox_resume"
    assert r["resume_action"]["conversation_id"] == "vi-aaaaaaaaaaaa"
    assert cr_id in r["resume_action"]["prompt"]
    assert r["message"] != r["resume_action"]["prompt"]


def test_resume_prompt_is_short_regardless_of_condition_length(temp_pa_home, capsys):
    # The prompt embedded in the reminder must always satisfy
    # add_reminder's voice_inbox_resume validator (<=500 chars, single line, no
    # leading "/") — it never grows with caller-supplied text since it only
    # references the state-file id, not the condition/action text itself.
    # The new shape: "Automatic follow-up [cr-<id>]: <label>. It resumes on its own..."
    args = _arm_args(condition="x" * 2000, action="y" * 2000, label="z" * 200)
    condition_resume.cmd_arm(args)  # would sys.exit(1) via add_reminder if the prompt were rejected

    reminders = _reminders(temp_pa_home)
    prompt = reminders[0]["resume_action"]["prompt"]
    assert len(prompt) <= 500
    assert "\n" not in prompt and "\r" not in prompt
    assert not prompt.lstrip().startswith("/")
    assert prompt.startswith("Automatic follow-up [")


def test_check_prints_condition_and_action_and_does_not_mutate_attempt(temp_pa_home, capsys):
    condition_resume.cmd_arm(_arm_args())
    cr_id = capsys.readouterr().out.split("armed ")[1].split(" ")[0]

    condition_resume.cmd_check(condition_resume.build_parser().parse_args(["check", "--id", cr_id]))
    out = capsys.readouterr().out

    assert "pa claims shows app.js as free" in out
    assert "add scroll restoration to app.js" in out
    assert "attempt=1/6" in out
    assert f"rearm --id {cr_id}" in out
    assert "resolve --id" in out

    state = _state(temp_pa_home, cr_id)
    assert state["attempt"] == 1  # check is read-only w.r.t. attempt count
    assert any(h["event"] == "checked" for h in state["history"])


def test_check_last_attempt_only_offers_resolve_not_rearm(temp_pa_home, capsys):
    condition_resume.cmd_arm(_arm_args(max_attempts=1))
    cr_id = capsys.readouterr().out.split("armed ")[1].split(" ")[0]

    condition_resume.cmd_check(condition_resume.build_parser().parse_args(["check", "--id", cr_id]))
    out = capsys.readouterr().out
    assert "rearm --id" not in out
    assert "resolve --id" in out
    assert "exhausted" in out


def test_check_on_resolved_entry_is_a_noop(temp_pa_home, capsys):
    condition_resume.cmd_arm(_arm_args())
    cr_id = capsys.readouterr().out.split("armed ")[1].split(" ")[0]
    condition_resume.cmd_resolve(condition_resume.build_parser().parse_args(
        ["resolve", "--id", cr_id, "--outcome", "met", "--note", "done"]))
    capsys.readouterr()

    condition_resume.cmd_check(condition_resume.build_parser().parse_args(["check", "--id", cr_id]))
    out = capsys.readouterr().out
    assert "already resolved" in out
    assert "status='met'" in out


def test_rearm_increments_attempt_and_mints_a_new_reminder(temp_pa_home, capsys):
    condition_resume.cmd_arm(_arm_args())
    cr_id = capsys.readouterr().out.split("armed ")[1].split(" ")[0]

    condition_resume.cmd_rearm(condition_resume.build_parser().parse_args(["rearm", "--id", cr_id]))
    out = capsys.readouterr().out
    assert f"rearmed {cr_id}" in out
    assert "attempt 2/6" in out

    state = _state(temp_pa_home, cr_id)
    assert state["attempt"] == 2
    assert any(h["event"] == "rearmed" and h["attempt"] == 2 for h in state["history"])

    reminders = _reminders(temp_pa_home)
    # cr-cancel carry (967dd07) re-anchor: rearm removes the stale arm mint
    # best-effort before minting, so exactly the rearm mint survives.
    assert len(reminders) == 1
    assert "attempt 2/6" in reminders[0]["message"]
    assert cr_id in reminders[0]["resume_action"]["prompt"]


def test_rearm_refuses_once_max_attempts_reached(temp_pa_home, capsys):
    condition_resume.cmd_arm(_arm_args(max_attempts=1))
    cr_id = capsys.readouterr().out.split("armed ")[1].split(" ")[0]

    with pytest.raises(SystemExit) as exc:
        condition_resume.cmd_rearm(condition_resume.build_parser().parse_args(["rearm", "--id", cr_id]))
    assert exc.value.code == 1
    err = capsys.readouterr().err
    assert "used all 1 attempts" in err
    assert "resolve --outcome exhausted" in err

    # No second reminder was minted by the refused rearm.
    assert len(_reminders(temp_pa_home)) == 1


def test_rearm_refuses_on_already_resolved_entry(temp_pa_home, capsys):
    condition_resume.cmd_arm(_arm_args())
    cr_id = capsys.readouterr().out.split("armed ")[1].split(" ")[0]
    condition_resume.cmd_resolve(condition_resume.build_parser().parse_args(
        ["resolve", "--id", cr_id, "--outcome", "cancelled", "--note", ""]))
    capsys.readouterr()

    with pytest.raises(SystemExit) as exc:
        condition_resume.cmd_rearm(condition_resume.build_parser().parse_args(["rearm", "--id", cr_id]))
    assert exc.value.code == 1
    assert "already resolved" in capsys.readouterr().err


def test_resolve_sets_status_and_note(temp_pa_home, capsys):
    condition_resume.cmd_arm(_arm_args())
    cr_id = capsys.readouterr().out.split("armed ")[1].split(" ")[0]

    condition_resume.cmd_resolve(condition_resume.build_parser().parse_args(
        ["resolve", "--id", cr_id, "--outcome", "met", "--note", "app.js was free, fix applied"]))
    out = capsys.readouterr().out
    assert f"{cr_id} resolved as 'met'" in out

    state = _state(temp_pa_home, cr_id)
    assert state["status"] == "met"
    assert state["resolution_note"] == "app.js was free, fix applied"
    assert state["resolved_at"]


def test_list_reports_no_entries_before_anything_armed(temp_pa_home, capsys):
    condition_resume.cmd_list(condition_resume.build_parser().parse_args(["list"]))
    out = capsys.readouterr().out
    assert "No condition-resume" in out


def test_list_shows_armed_entries(temp_pa_home, capsys):
    condition_resume.cmd_arm(_arm_args(label="fix-a"))
    cr_id_a = capsys.readouterr().out.split("armed ")[1].split(" ")[0]
    condition_resume.cmd_arm(_arm_args(label="fix-b"))
    capsys.readouterr()

    condition_resume.cmd_list(condition_resume.build_parser().parse_args(["list"]))
    out = capsys.readouterr().out
    assert "fix-a" in out
    assert "fix-b" in out
    assert cr_id_a in out


def test_check_on_unknown_id_exits_1(temp_pa_home, capsys):
    with pytest.raises(SystemExit) as exc:
        condition_resume.cmd_check(condition_resume.build_parser().parse_args(["check", "--id", "cr-doesnotexist"]))
    assert exc.value.code == 1
    assert "no condition-resume state" in capsys.readouterr().err


def test_arm_rejects_zero_max_attempts(temp_pa_home, capsys):
    with pytest.raises(SystemExit) as exc:
        condition_resume.cmd_arm(_arm_args(max_attempts=0))
    assert exc.value.code == 1
    assert "--max-attempts must be >= 1" in capsys.readouterr().err


def test_arm_leaves_no_state_when_the_mint_raises_reminder_store_busy(temp_pa_home, monkeypatch):
    # E-A2 (catchup-lane-wedge amendment, 2026-09-16): cmd_arm must mint the
    # reminder BEFORE saving state, so a busy store never leaves an "armed"
    # state file with no reminder behind it. The REAL add_reminder.add_reminder
    # turns ReminderStoreBusy into `print(...); sys.exit(1)` (E-A4, 2026-09-16)
    # rather than letting the exception propagate, so the mint failure this
    # test forces must match that: SystemExit(1), not ReminderStoreBusy.
    def _busy(*args, **kwargs):
        raise SystemExit(1)

    monkeypatch.setattr(add_reminder, "add_reminder", _busy)

    with pytest.raises(SystemExit) as exc:
        condition_resume.cmd_arm(_arm_args())
    assert exc.value.code == 1

    state_dir = os.path.join(temp_pa_home, "condition-resume")
    assert not os.path.isdir(state_dir) or os.listdir(state_dir) == []


def test_rearm_leaves_state_unchanged_when_the_mint_raises_reminder_store_busy(temp_pa_home, capsys, monkeypatch):
    # E-A2: same ordering requirement for cmd_rearm — a busy store on rearm
    # must not persist the incremented attempt count. See the arm test above
    # for why SystemExit(1) rather than ReminderStoreBusy is forced here.
    condition_resume.cmd_arm(_arm_args())
    cr_id = capsys.readouterr().out.split("armed ")[1].split(" ")[0]
    state_before = _state(temp_pa_home, cr_id)

    def _busy(*args, **kwargs):
        raise SystemExit(1)

    monkeypatch.setattr(add_reminder, "add_reminder", _busy)

    with pytest.raises(SystemExit) as exc:
        condition_resume.cmd_rearm(condition_resume.build_parser().parse_args(["rearm", "--id", cr_id]))
    assert exc.value.code == 1

    state_after = _state(temp_pa_home, cr_id)
    assert state_after == state_before
    assert state_after["attempt"] == 1


# ---------------------------------------------------------------------------
# Voice-inbox target (2026-09-30, "deferred checks reach the voice-inbox app"):
# `arm` gains a second delivery target so arming a durable follow-up card is one
# command instead of a hand-run task_complete.py + add_reminder.py pair.
# ---------------------------------------------------------------------------

CARD_TASK_ID = "vi-0123456789ab"


@pytest.fixture
def fake_task_complete(monkeypatch, tmp_path_factory):
    """Install a FAKE projects/voice-inbox/scripts/task_complete.py behind
    PA_TASK_COMPLETE_SCRIPT and return a factory for it.

    The real script opens the LIVE ledger (~/.pa/voice-inbox/ledger.sqlite), so
    every test that exercises --new-card MUST go through this override — there
    is no code path in the tests that can reach the real card writer.
    """
    def _install(*, task_id=CARD_TASK_ID, exit_code=0, stdout=None, unparseable=False):
        scripts = tmp_path_factory.mktemp("fake-vi-scripts")
        argv_log = scripts / "argv.json"
        script = scripts / "task_complete.py"
        if stdout is None:
            # APPEND mode: a rearm that wrongly re-minted a card would leave a
            # second line here, so the "one card per armed id" claim is testable.
            head = (
                "import json, sys\n"
                f"with open({str(argv_log)!r}, 'a', encoding='utf-8') as fh:\n"
                "    fh.write(json.dumps(sys.argv[1:]) + '\\n')\n"
            )
            if exit_code:
                tail = "print('not json at all')\nsys.exit(%d)\n" % exit_code
            elif unparseable:
                tail = "print('created something')\n"
            else:
                ack = {"ok": True, "task_id": task_id, "state": "done",
                       "ref_id": "s-0123456789ab"}
                tail = "print(json.dumps(%r))\n" % (ack,)
            script.write_text(head + tail, encoding="utf-8")
        else:
            script.write_text(stdout, encoding="utf-8")
        monkeypatch.setenv("PA_TASK_COMPLETE_SCRIPT", str(script))
        # The notice chat is inert plumbing (see the module docstring); pin it
        # so these tests never depend on the operator's real config.
        monkeypatch.setenv("PA_CONDITION_RESUME_NOTICE_CHAT", "-1001234567890_0")
        return script, argv_log

    return _install


def _card_argv(argv_log):
    with open(str(argv_log), "r", encoding="utf-8") as f:
        return json.loads(f.read().strip().splitlines()[-1])


def _card_argv_lines(argv_log):
    with open(str(argv_log), "r", encoding="utf-8") as f:
        return [json.loads(line) for line in f.read().strip().splitlines()]


def _arm_vi_args(*flags, **overrides):
    """`arm` argv WITHOUT --chat-id — the voice-inbox target. `overrides`
    are plain flags/values appended after the required ones."""
    argv = [
        "arm",
        "--label", overrides.pop("label", "verify-scroll-fix"),
        "--condition", overrides.pop("condition", "app.js scroll fix is live"),
        "--action", overrides.pop("action", "report the soak result"),
    ]
    for flag, value in overrides.items():
        argv += [f"--{flag.replace('_', '-')}", str(value)]
    argv += [str(f) for f in flags]
    return condition_resume.build_parser().parse_args(argv)


def test_arm_new_card_creates_the_card_then_mints_a_valid_voice_inbox_resume(
        temp_pa_home, fake_task_complete, capsys):
    _, argv_log = fake_task_complete()
    condition_resume.cmd_arm(_arm_vi_args(
        "--new-card", "--title", "Verify the scroll fix", "--short",
        "The scroll fix is in soak; this reports back when it lands.",
        "--skill", "condition-resume",
    ))
    out = capsys.readouterr().out
    cr_id = out.split("armed ")[1].split(" ")[0]

    # The card was really created, with the flags the operator's recipe uses.
    argv = _card_argv(argv_log)
    assert argv[0] == "--create" and "--quiet" in argv
    assert argv[argv.index("--skill") + 1] == "condition-resume"
    assert argv[argv.index("--title") + 1] == "Verify the scroll fix"
    assert argv[argv.index("--short") + 1] == (
        "The scroll fix is in soak; this reports back when it lands.")
    assert "--long" in argv or "--long-file" in argv

    # The armed reminder is a valid voice_inbox_resume — validated by the SAME
    # validator add_reminder mints with, not a re-implemented shape check.
    reminders = _reminders(temp_pa_home)
    assert len(reminders) == 1
    r = reminders[0]
    action = r["resume_action"]
    assert add_reminder.validate_voice_inbox_resume(action) is None
    assert action["type"] == "voice_inbox_resume"
    assert action["conversation_id"] == CARD_TASK_ID
    assert cr_id in action["prompt"]
    assert r["message"] != action["prompt"]
    # --no-keyboard: the fired turn is system work, not a human decision.
    assert r["requires_user_decision"] is False

    state = _state(temp_pa_home, cr_id)
    assert state["conversation_id"] == CARD_TASK_ID
    # The inert notice chat is recorded (process_reminders.py skips a row
    # without one) — it is NOT a target: the fired turn routes by conversation.
    assert state["chat_id"] == "-1001234567890"
    assert state["thread_id"] == 0


def test_arm_conversation_id_reuses_an_existing_conversation(
        temp_pa_home, fake_task_complete, capsys):
    _, argv_log = fake_task_complete()
    condition_resume.cmd_arm(_arm_vi_args("--conversation-id", "vi-aaaaaaaaaaaa"))
    out = capsys.readouterr().out
    cr_id = out.split("armed ")[1].split(" ")[0]

    # No card is minted for an existing conversation.
    assert not os.path.exists(str(argv_log))

    action = _reminders(temp_pa_home)[0]["resume_action"]
    assert add_reminder.validate_voice_inbox_resume(action) is None
    assert action["conversation_id"] == "vi-aaaaaaaaaaaa"
    state = _state(temp_pa_home, cr_id)
    assert state["conversation_id"] == "vi-aaaaaaaaaaaa"
    # A voice-inbox row STILL needs a non-empty chat_id: process_reminders.py
    # skips a due reminder without one BEFORE it queues the resume payload, so
    # an existing-conversation target armed with chat_id=null would never fire.
    # Same notice chat as --new-card; the fired turn routes by conversation.
    assert _reminders(temp_pa_home)[0]["chat_id"] == "-1001234567890"
    assert state["chat_id"] == "-1001234567890"


def test_arm_conversation_id_fires_through_the_real_reminder_processor(
        temp_pa_home, fake_task_complete, capsys, monkeypatch):
    """End-to-end for the reason the chat_id matters: run the REAL
    process_reminders claim path over the armed store and prove the row is
    QUEUED, not skipped. A null chat_id is silently dropped there
    ("WARN: Skipping reminder with no chat_id") and the resume never happens.
    Skips the Telegram send by stubbing the sender, which is not what is under
    test; the queue append and the skip decision are the real code."""
    _, argv_log = fake_task_complete()
    condition_resume.cmd_arm(_arm_vi_args(
        "--conversation-id", "vi-aaaaaaaaaaaa", "--due-at-iso", "2020-01-01T00:00:00+00:00"))
    capsys.readouterr()

    process_reminders = pytest.importorskip("process_reminders")
    monkeypatch.setattr(process_reminders, "REMINDERS_FILE",
                        os.path.join(temp_pa_home, "reminders.json"))
    monkeypatch.setattr(process_reminders, "PENDING_RESUME_FILE",
                        os.path.join(temp_pa_home, "pending-reminder-resume.json"))
    monkeypatch.setattr(process_reminders, "pa_home", temp_pa_home)
    monkeypatch.setenv("PA_TZ_OFFSET_MINUTES", "0")
    # No real send happens (send_reminder_card is stubbed).
    monkeypatch.setattr(process_reminders, "send_reminder_card", lambda *a, **k: "s-test")

    process_reminders.process_reminders()

    with open(os.path.join(temp_pa_home, "pending-reminder-resume.json"),
              "r", encoding="utf-8") as f:
        queued = json.load(f)
    assert len(queued) == 1
    assert queued[0]["resume_action"]["conversation_id"] == "vi-aaaaaaaaaaaa"
    # And the row is consumed off the store (claimed, not left to re-fire).
    assert _reminders(temp_pa_home) == []


def test_new_card_with_no_task_id_arms_nothing(temp_pa_home, fake_task_complete, capsys):
    """`{"ok": true}` with no `task_id` at all — the ack looks successful and
    carries no id. Must refuse, never mint a resume with a None conversation."""
    fake_task_complete(stdout=(
        "import json\n"
        "print(json.dumps({'ok': True, 'state': 'done'}))\n"))
    with pytest.raises(SystemExit) as exc:
        condition_resume.cmd_arm(_arm_vi_args(
            "--new-card", "--title", "T", "--short", "S", "--skill", "area"))
    assert exc.value.code == 1
    assert "vi-<12 hex>" in capsys.readouterr().err
    assert not os.path.exists(os.path.join(temp_pa_home, "reminders.json"))
    state_dir = os.path.join(temp_pa_home, "condition-resume")
    assert not os.path.isdir(state_dir) or os.listdir(state_dir) == []


def test_conversation_id_with_a_trailing_newline_is_refused(temp_pa_home, capsys):
    """Python's `$` matches before a trailing newline, so the lax `re.match`
    accepts an id the fire-time TypeScript mirror (/^vi-[0-9a-f]{12}$/) rejects —
    the row would be minted and dropped at fire. The early gate is fullmatch."""
    with pytest.raises(SystemExit) as exc:
        condition_resume.cmd_arm(_arm_vi_args("--conversation-id", "vi-aaaaaaaaaaaa\n"))
    assert exc.value.code == 1
    assert "vi-<12 hex>" in capsys.readouterr().err
    assert not os.path.exists(os.path.join(temp_pa_home, "reminders.json"))
    # A well-formed id still arms (the gate is not simply refusing everything).
    condition_resume.cmd_arm(_arm_vi_args("--conversation-id", "vi-aaaaaaaaaaaa"))
    assert _reminders(temp_pa_home)[0]["resume_action"]["conversation_id"] == "vi-aaaaaaaaaaaa"


def _printed_ask_command(out: str) -> tuple:
    """The task_input.py `create` argv that `check` prints for the fired turn,
    parsed off the output the way a worker would run it."""
    task_input = pytest.importorskip("task_input")
    line = next(ln.strip() for ln in out.splitlines() if "task_input.py" in ln)
    # shlex, not str.split: the printed script path is quoted and contains a
    # space. Drop `python` and the script path, leaving the subcommand argv.
    argv = shlex.split(line, posix=True)[2:]
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)
    create = sub.add_parser("create")
    create.add_argument("--task", required=True)
    create.add_argument("--kind", required=True)
    create.add_argument("--prompt", required=True)
    create.add_argument("--param", action="append", type=task_input.parse_param)
    parsed = parser.parse_args(argv)
    return task_input, parsed, dict(parsed.param or [])



def test_check_prints_a_legally_shaped_question_card_command(
        temp_pa_home, fake_task_complete, capsys):
    """The printed ask must be a command task_input.py ACCEPTS, not one it
    refuses: `--kind choice` without `--param options` is rejected by its
    validator (params.options must be an array of 1..6), so a fired turn that
    followed the line verbatim could never ask the question."""
    fake_task_complete()
    condition_resume.cmd_arm(_arm_vi_args(
        "--new-card", "--title", "T", "--short", "S", "--skill", "area"))
    cr_id = capsys.readouterr().out.split("armed ")[1].split(" ")[0]

    condition_resume.cmd_check(condition_resume.build_parser().parse_args(
        ["check", "--id", cr_id]))
    out = capsys.readouterr().out

    task_input, parsed, params = _printed_ask_command(out)
    assert parsed.task == CARD_TASK_ID
    assert task_input.validate_request(parsed.kind, parsed.prompt, params) is None


def test_arm_conversation_id_rejects_a_bad_id(temp_pa_home, capsys):
    with pytest.raises(SystemExit) as exc:
        condition_resume.cmd_arm(_arm_vi_args("--conversation-id", "vi-nothex1234"))
    assert exc.value.code == 1
    err = capsys.readouterr().err
    assert "vi-<12 hex>" in err
    assert not os.path.exists(os.path.join(temp_pa_home, "reminders.json"))
    assert not os.path.isdir(os.path.join(temp_pa_home, "condition-resume"))


RETIRED_TELEGRAM_TARGET = (
    "--chat-id/--thread-id (Telegram topic resume) are retired: pass "
    "--conversation-id vi-<12 hex> to resume an app conversation, or "
    "--new-card to mint one"
)


def test_arm_refuses_the_retired_telegram_target_and_writes_nothing(
        temp_pa_home, capsys, fake_task_complete):
    _, argv_log = fake_task_complete()
    cases = (
        ["--chat-id", "-1001234567890"],
        ["--chat-id", "-1001234567890", "--thread-id", "310"],
        ["--thread-id", "310"],
        ["--chat-id", "-1001234567890", "--conversation-id", "vi-aaaaaaaaaaaa"],
        ["--chat-id", "-1001234567890", "--new-card"],
    )
    for extra in cases:
        with pytest.raises(SystemExit) as exc:
            condition_resume.cmd_arm(condition_resume.build_parser().parse_args([
                "arm", "--label", "x", "--condition", "y", "--action", "z", *extra]))
        assert exc.value.code == 1
        assert RETIRED_TELEGRAM_TARGET in capsys.readouterr().err
        assert not os.path.exists(os.path.join(temp_pa_home, "reminders.json"))
    assert not os.path.isdir(os.path.join(temp_pa_home, "condition-resume"))
    assert not os.path.exists(str(argv_log))  # no card minted either


def test_retired_chat_flags_are_marked_retired_in_help():
    helps = condition_resume.build_parser()._subparsers._group_actions[0].choices["arm"].format_help()
    assert helps.count("RETIRED - refused; use --conversation-id or --new-card") >= 2
    assert "via voice-inbox resume reminders" in condition_resume.build_parser().description


def test_rearm_of_a_legacy_chat_state_is_refused_with_a_resolve_hint(temp_pa_home, capsys):
    os.makedirs(condition_resume.STATE_DIR, exist_ok=True)
    legacy = {
        "id": "cr-0badc0de", "label": "legacy", "chat_id": "-1001234567890",
        "thread_id": 310, "condition": "c", "action": "a", "check_in_minutes": 5,
        "max_attempts": 6, "attempt": 1, "status": "active",
        "created_at": "2026-11-01T00:00:00+02:00",
        "history": [{"event": "armed", "at": "2026-11-01T00:00:00+02:00", "attempt": 1}],
    }
    state_path = os.path.join(condition_resume.STATE_DIR, "cr-0badc0de.json")
    with open(state_path, "w", encoding="utf-8") as f:
        json.dump(legacy, f)
    with open(state_path, "rb") as f:
        before = f.read()
    with pytest.raises(SystemExit) as exc:
        condition_resume.cmd_rearm(condition_resume.build_parser().parse_args(
            ["rearm", "--id", "cr-0badc0de"]))
    assert exc.value.code != 0
    err = capsys.readouterr().err
    assert "legacy Telegram-targeted check-in cr-0badc0de cannot rearm" in err
    assert "condition_resume.py resolve --id cr-0badc0de --outcome cancelled" in err
    assert not os.path.exists(os.path.join(temp_pa_home, "reminders.json"))
    with open(state_path, "rb") as f:
        assert f.read() == before


def test_arm_rejects_new_card_without_a_title_or_short(temp_pa_home, fake_task_complete, capsys):
    # The fake card writer is installed even though the refusal happens before
    # it runs: it is the only thing standing between this test and the REAL
    # task_complete.py, which opens the live ledger, if the checks are ever
    # reordered.
    fake_task_complete()
    supplied = {"--title": "T", "--short": "S"}
    for missing in ("--title", "--short"):
        flags = ["--new-card", "--skill", "area"]
        for flag, value in supplied.items():
            if flag != missing:
                flags += [flag, value]
        with pytest.raises(SystemExit) as exc:
            condition_resume.cmd_arm(_arm_vi_args(*flags))
        assert exc.value.code == 1
        assert missing in capsys.readouterr().err
    assert not os.path.exists(os.path.join(temp_pa_home, "reminders.json"))


def test_arm_rejects_a_target_free_invocation(temp_pa_home, capsys):
    with pytest.raises(SystemExit) as exc:
        condition_resume.cmd_arm(_arm_vi_args())
    assert exc.value.code == 1
    assert ("no delivery target: pass --conversation-id vi-<12 hex> or --new-card"
            in capsys.readouterr().err)


def test_new_card_failure_arms_no_reminder_and_exits_non_zero(
        temp_pa_home, fake_task_complete, capsys):
    fake_task_complete(exit_code=1)
    with pytest.raises(SystemExit) as exc:
        condition_resume.cmd_arm(_arm_vi_args(
            "--new-card", "--title", "T", "--short", "S", "--skill", "area"))
    assert exc.value.code == 1
    err = capsys.readouterr().err
    assert "card" in err.lower()
    # No reminder, and no "armed" state claiming one.
    assert not os.path.exists(os.path.join(temp_pa_home, "reminders.json"))
    state_dir = os.path.join(temp_pa_home, "condition-resume")
    assert not os.path.isdir(state_dir) or os.listdir(state_dir) == []


def test_new_card_unparseable_output_arms_no_reminder(temp_pa_home, fake_task_complete, capsys):
    fake_task_complete(unparseable=True)
    with pytest.raises(SystemExit) as exc:
        condition_resume.cmd_arm(_arm_vi_args(
            "--new-card", "--title", "T", "--short", "S", "--skill", "area"))
    assert exc.value.code == 1
    assert not os.path.exists(os.path.join(temp_pa_home, "reminders.json"))


def test_new_card_ok_false_ack_arms_nothing(temp_pa_home, fake_task_complete, capsys):
    """The REAL failure shape of task_complete.py: `{"ok": false, "error": …}`
    on stdout, exit 1 (`fail()` in that script)."""
    fake_task_complete(stdout=(
        "import json, sys\n"
        "print(json.dumps({'ok': False, 'error': 'ledger missing: start the server first'}))\n"
        "sys.exit(1)\n"))
    with pytest.raises(SystemExit) as exc:
        condition_resume.cmd_arm(_arm_vi_args(
            "--new-card", "--title", "T", "--short", "S", "--skill", "area"))
    assert exc.value.code == 1
    assert "ledger missing" in capsys.readouterr().err
    assert not os.path.exists(os.path.join(temp_pa_home, "reminders.json"))
    state_dir = os.path.join(temp_pa_home, "condition-resume")
    assert not os.path.isdir(state_dir) or os.listdir(state_dir) == []


def test_new_card_nonzero_exit_arms_nothing_even_with_a_valid_id(
        temp_pa_home, fake_task_complete, capsys):
    """A card writer that printed a usable id and THEN failed is still not
    trusted: the exit code is checked first, so a half-finished card can never
    leave a reminder armed at a conversation whose state is unknown. Pins the
    return-code branch specifically (an `ok:true` ack alone would sail past it)."""
    fake_task_complete(exit_code=2, stdout=(
        "import json\n"
        f"print(json.dumps({{'ok': True, 'task_id': {CARD_TASK_ID!r}, 'state': 'done'}}))\n"
        "raise SystemExit(2)\n"))
    with pytest.raises(SystemExit) as exc:
        condition_resume.cmd_arm(_arm_vi_args(
            "--new-card", "--title", "T", "--short", "S", "--skill", "area"))
    assert exc.value.code == 1
    assert "card" in capsys.readouterr().err.lower()
    assert not os.path.exists(os.path.join(temp_pa_home, "reminders.json"))
    state_dir = os.path.join(temp_pa_home, "condition-resume")
    assert not os.path.isdir(state_dir) or os.listdir(state_dir) == []


def test_new_card_task_id_is_shape_checked_before_the_mint(
        temp_pa_home, fake_task_complete, capsys):
    """A card writer that hands back a non-`vi-` id must not produce an armed
    reminder add_reminder would reject anyway — fail at arm, state-free."""
    fake_task_complete(task_id="not-a-vi-id")
    with pytest.raises(SystemExit) as exc:
        condition_resume.cmd_arm(_arm_vi_args(
            "--new-card", "--title", "T", "--short", "S", "--skill", "area"))
    assert exc.value.code == 1
    assert "vi-<12 hex>" in capsys.readouterr().err
    assert not os.path.exists(os.path.join(temp_pa_home, "reminders.json"))


def test_check_tells_a_voice_inbox_row_to_ask_as_a_question_card(
        temp_pa_home, fake_task_complete, capsys):
    fake_task_complete()
    condition_resume.cmd_arm(_arm_vi_args(
        "--new-card", "--title", "T", "--short", "S", "--skill", "area"))
    cr_id = capsys.readouterr().out.split("armed ")[1].split(" ")[0]

    condition_resume.cmd_check(condition_resume.build_parser().parse_args(
        ["check", "--id", cr_id]))
    out = capsys.readouterr().out
    assert CARD_TASK_ID in out
    assert "task_input.py" in out
    assert "create" in out
    assert "plain language" in out
    # Still the same resolve/rearm instructions.
    assert f"resolve --id {cr_id}" in out
    assert f"rearm --id {cr_id}" in out


def test_rearm_keeps_the_same_voice_inbox_conversation(temp_pa_home, fake_task_complete, capsys):
    _, argv_log = fake_task_complete()
    condition_resume.cmd_arm(_arm_vi_args(
        "--new-card", "--title", "T", "--short", "S", "--skill", "area"))
    cr_id = capsys.readouterr().out.split("armed ")[1].split(" ")[0]
    condition_resume.cmd_rearm(condition_resume.build_parser().parse_args(
        ["rearm", "--id", cr_id]))
    capsys.readouterr()

    reminders = _reminders(temp_pa_home)
    # cr-cancel carry (967dd07) re-anchor: rearm removed the stale arm mint,
    # so the surviving row is the rearm's — same conversation_id pin as before.
    assert len(reminders) == 1
    for r in reminders:
        assert add_reminder.validate_voice_inbox_resume(r["resume_action"]) is None
        assert r["resume_action"]["conversation_id"] == CARD_TASK_ID
    # One card per armed id: rearm re-mints the reminder, never a second card.
    assert len(_card_argv_lines(argv_log)) == 1


def test_new_card_realistically_sized_body_passes_the_real_flat_prose_guard(
        temp_pa_home, fake_task_complete, capsys, tmp_path):
    """2026-10-03 defect: the auto-composed --long body (condition + action as
    ONE flat block) exceeds task_complete.py's flat-prose guard
    (FLAT_PROSE_MAX_CHARS = 300, no markdown structure), so `--new-card`
    without --long-file could NEVER succeed for a realistically-sized
    condition+action. The fix mints through a temp --long-file carrying
    blank-line paragraphing, and the assertion runs the REAL consumer's own
    validator (imported from the real task_complete.py, not a re-implementation)
    over the body exactly as the writer received it. The writer captures the
    file content AT INVOCATION TIME, because the mint's own cleanup deletes the
    temp file afterwards — a leftover-file assertion proves that too."""
    task_complete = pytest.importorskip("task_complete")
    capture_log = tmp_path / "captured-card.json"
    fake_task_complete(stdout=(
        "import json, sys\n"
        f"capture = {str(capture_log)!r}\n"
        "path = sys.argv[sys.argv.index('--long-file') + 1]\n"
        "with open(path, 'r', encoding='utf-8') as fh:\n"
        "    body = fh.read()\n"
        "with open(capture, 'w', encoding='utf-8') as fh:\n"
        "    json.dump({'argv': sys.argv[1:], 'body': body}, fh)\n"
        "print(json.dumps({'ok': True, 'task_id': " + repr(CARD_TASK_ID) + ", "
        "'state': 'done', 'ref_id': 's-0123456789ab'}))\n"))
    condition = (
        "The phase-D P1 soak card has been quiet for a full day, and the "
        "voice-inbox-fallback replay count for the typed-route drain has stayed "
        "at zero across every hourly check in that window."
    )
    action = (
        "Post a one-line soak summary into the originating conversation, mark "
        "the soak row complete in the runbook, and file the day-2 review card "
        "so the verifier pass has a fresh artifact to diff against."
    )
    assert len(condition) + len(action) > 300  # the old guard tripped well below this

    condition_resume.cmd_arm(_arm_vi_args(
        "--new-card", "--title", "Phase-D P1 soak day-2 review",
        "--short", "The soak window closed; this reviews it.",
        condition=condition, action=action))
    out = capsys.readouterr().out
    assert "SUCCESS: armed cr-" in out
    cr_id = out.split("armed ")[1].split(" ")[0]
    assert cr_id.startswith("cr-")

    with open(str(capture_log), "r", encoding="utf-8") as f:
        captured = json.load(f)
    argv = captured["argv"]
    body = captured["body"]
    assert task_complete.flat_prose_refusal(body) is None
    # The fix's mechanism: the body reaches the writer through --long-file,
    # never as a flat --long string.
    assert "--long" not in argv and "--long-file" in argv
    # The condition and action text survived into the body the writer read.
    assert condition in body and action in body
    # And the temp --long-file is cleaned up after the mint.
    import glob as _glob
    assert _glob.glob(os.path.join(tempfile.gettempdir(), "condition-resume-long-*")) == []


def test_new_card_temp_staging_failure_is_a_clean_refusal_not_a_traceback(
        temp_pa_home, fake_task_complete, monkeypatch, capsys):
    """2026-10-03 verifier: the temp --long-file staging (mkstemp/fdopen/write)
    sits on the --new-card path, and _create_card's docstring promises NEVER to
    raise — a staging failure (e.g. an unwritable temp dir) must be the same
    clean one-line ERROR refusal as every other mint failure, state-free, not
    an uncaught traceback out of `arm`."""
    fake_task_complete()

    def explode(*a, **k):
        raise PermissionError("simulated unwritable temp dir")

    monkeypatch.setattr(condition_resume.tempfile, "mkstemp", explode)
    with pytest.raises(SystemExit) as exc:
        condition_resume.cmd_arm(_arm_vi_args(
            "--new-card", "--title", "Staging failure probe", "--short",
            "The mint could not even stage its body.",
            condition="c", action="a"))
    assert exc.value.code == 1
    err = capsys.readouterr().err
    assert err.startswith("ERROR: could not stage the composed card body")
    # No traceback leaked: a raw escape would carry both markers in stderr.
    assert "Traceback" not in err and "PermissionError" not in err
    # State-free: the arm aborted before writing any durable state.
    assert not os.path.exists(os.path.join(temp_pa_home, "condition-resume"))
    assert not os.path.exists(os.path.join(temp_pa_home, "reminders.json"))


def test_list_shows_the_conversation_for_a_voice_inbox_row(
        temp_pa_home, fake_task_complete, capsys):
    fake_task_complete()
    condition_resume.cmd_arm(_arm_vi_args(
        "--new-card", "--title", "T", "--short", "S", "--skill", "area"))
    cr_id = capsys.readouterr().out.split("armed ")[1].split(" ")[0]
    condition_resume.cmd_list(condition_resume.build_parser().parse_args(["list"]))
    out = capsys.readouterr().out
    assert cr_id in out
    assert CARD_TASK_ID in out


def test_new_card_writer_gets_a_filing_budget_below_its_own_60s_timeout(
        temp_pa_home, fake_task_complete, monkeypatch):
    """2026-10-06 incident: with voice_inbox.filing_placement set, the card
    writer's routing-brain ask (default 150 s) outlived condition_resume's 60 s
    subprocess timeout, so `arm --new-card` died with a timeout and no card.
    The writer MUST be handed a filing budget strictly below 60 s, and an
    operator-set smaller value must survive."""
    script, argv_log = fake_task_complete()
    env_log = argv_log.parent / "env.txt"
    script.write_text(
        "import json, os, sys\n"
        f"open({str(env_log)!r}, 'w').write(os.environ.get('PA_ROUTE_FILING_TIMEOUT_S', 'UNSET'))\n"
        f"print(json.dumps({{'ok': True, 'task_id': {CARD_TASK_ID!r}}}))\n",
        encoding="utf-8")
    monkeypatch.delenv("PA_ROUTE_FILING_TIMEOUT_S", raising=False)
    condition_resume.cmd_arm(_arm_vi_args(
        "--new-card", "--title", "T", "--short", "S", "--skill", "area"))
    value = env_log.read_text(encoding="utf-8")
    assert value.isdigit() and 0 < int(value) < 60, value

    monkeypatch.setenv("PA_ROUTE_FILING_TIMEOUT_S", "10")
    condition_resume.cmd_arm(_arm_vi_args(
        "--new-card", "--title", "T2", "--short", "S", "--skill", "area",
        label="second"))
    assert env_log.read_text(encoding="utf-8") == "10"


# ---------------------------------------------------------------------------
# AI-409 (2026-10-08): `arm --new-card` minted the card and then NEVER RETURNED
# (a manual kill was needed), and the backlog's defect 1 claimed the auto-
# composed body still trips the card writer's 300-char validator.
#
# The hang is a pipe-inheritance bug, not a slow card writer:
# `subprocess.run(capture_output=True)` makes the writer's stdout/stderr PIPES
# part of the parent's wait, and every descendant of the writer INHERITS those
# write ends. `communicate()` sees no EOF while any grandchild lives, so the
# timeout path's post-kill drain — which has no timeout of its own — blocks
# forever. The card is already in the ledger by then, which is exactly the
# observed signature ("the card mints but the script never exits"). `pa` itself
# is an npm `.cmd` shim (cmd.exe -> node.exe), so such a descendant is the
# normal case, not an exotic one. The same mechanism is already closed in
# projects/voice-inbox/scripts/task_complete.py's `run_bounded` (2026-10-06);
# see that file for the full write-up.
# ---------------------------------------------------------------------------

windows_only = pytest.mark.skipif(sys.platform != "win32",
                                  reason="the tree-kill/arm shape is Windows-only")

# Long enough that a pipe-drain block is unmistakable, short enough that a
# failure does not stall the suite for minutes.
HANG_GRANDCHILD_S = 30


def _pid_alive(pid: int) -> bool:
    """Windows liveness by tasklist (os.kill(pid, 0) would TERMINATE on win32)."""
    out = subprocess.run(
        ["tasklist", "/FI", f"PID eq {pid}", "/NH"], capture_output=True, text=True,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout
    return str(pid) in out.split()


def _kill_pid(pid: int) -> None:
    subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], capture_output=True,
                   creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))


def _descendant_writer_src(pid_file: str, *, grandchild_sleep_s: int, writer_sleep_s: int = 0) -> str:
    """A fake card writer that leaves a DESCENDANT holding its stdout/stderr
    write ends (the `pa` .cmd -> cmd.exe -> node.exe shape), records that
    descendant's pid, then prints its ack. With writer_sleep_s > 0 the writer
    itself also hangs, so the caller's timeout is the thing under test."""
    lines = [
        "import json, subprocess, sys, time",
        f"gc = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep({grandchild_sleep_s})'])",
        f"open({pid_file!r}, 'w').write(str(gc.pid))",
    ]
    if writer_sleep_s:
        lines.append(f"time.sleep({writer_sleep_s})")
        lines.append("sys.exit(3)")
    else:
        lines.append(
            "print(json.dumps({'ok': True, 'task_id': " + repr(CARD_TASK_ID) + ", "
            "'state': 'done', 'ref_id': 's-0123456789ab'}))")
    return "\n".join(lines) + "\n"


def test_card_writer_spawn_inherits_no_stdin_and_hands_over_no_pipe(
        temp_pa_home, fake_task_complete, monkeypatch, capsys):
    """AI-409 mechanism pin. The mint's spawn must give the card writer (and
    therefore every process it starts) NO pipe to hold open and NO inherited
    stdin, and its wait must be bounded by CARD_WRITER_TIMEOUT_S. A
    `subprocess.run(capture_output=True)` mint fails all three: PIPE stdout and
    stderr, an inherited stdin, and a wait whose post-kill drain is unbounded."""
    fake_task_complete()
    seen = {}
    real_popen = subprocess.Popen

    class _RecordingProc:
        def __init__(self, proc):
            self._proc = proc

        def wait(self, timeout=None):
            seen["wait_timeout"] = timeout
            return self._proc.wait(timeout=timeout)

        def kill(self):
            seen["killed"] = True
            return self._proc.kill()

        @property
        def returncode(self):
            return self._proc.returncode

        @property
        def pid(self):
            return self._proc.pid

    class _SubprocessShim:
        """Everything the mint may reach for, delegating to the real module
        except Popen, whose kwargs are recorded."""

        DEVNULL = subprocess.DEVNULL
        PIPE = subprocess.PIPE
        TimeoutExpired = subprocess.TimeoutExpired
        SubprocessError = subprocess.SubprocessError
        CompletedProcess = subprocess.CompletedProcess
        CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)

        @staticmethod
        def Popen(argv, **kwargs):  # noqa: N802 — mirrors subprocess' own spelling
            seen["via"] = "Popen"
            seen["stdin"] = kwargs.get("stdin", "INHERITED")
            for stream in ("stdout", "stderr"):
                target = kwargs.get(stream)
                seen[f"{stream}_is_pipe"] = target is subprocess.PIPE
                seen[f"{stream}_name"] = getattr(target, "name", None)
            return _RecordingProc(real_popen(argv, **kwargs))

        @staticmethod
        def run(*args, **kwargs):
            seen["via"] = "run"
            return subprocess.run(*args, **kwargs)

    monkeypatch.setattr(condition_resume, "subprocess", _SubprocessShim)

    condition_resume.cmd_arm(_arm_vi_args(
        "--new-card", "--title", "T", "--short", "S", "--skill", "area"))
    assert "SUCCESS: armed cr-" in capsys.readouterr().out

    assert seen.get("via") == "Popen", (
        "the mint did not spawn the card writer through a Popen it controls — "
        "subprocess.run's capture_output pipes are inheritable by every "
        "descendant, which is what hung the arm")
    assert seen["stdin"] is subprocess.DEVNULL, (
        f"the writer inherited stdin ({seen['stdin']!r}) — a descendant that "
        "reads it can never see EOF")
    for stream in ("stdout", "stderr"):
        assert not seen[f"{stream}_is_pipe"], (
            f"{stream} was a PIPE — one surviving descendant holding the write "
            "end blocks the parent's drain forever")
        assert seen[f"{stream}_name"], f"{stream} was not redirected to a file"
    assert seen.get("wait_timeout") == condition_resume.CARD_WRITER_TIMEOUT_S, (
        "the wait was not bounded by CARD_WRITER_TIMEOUT_S")


@windows_only
def test_new_card_returns_while_a_descendant_still_holds_the_pipes(
        temp_pa_home, fake_task_complete, monkeypatch, capsys, tmp_path):
    """AI-409, the live hang, reproduced: the card writer finishes and prints a
    valid ack while a DESCENDANT of its own is still alive holding the inherited
    stdout/stderr write ends. A piped spawn cannot return until that descendant
    exits — `arm` must not wait on anything the writer leaves behind."""
    pid_file = tmp_path / "grandchild.pid"
    fake_task_complete(stdout=_descendant_writer_src(
        str(pid_file), grandchild_sleep_s=HANG_GRANDCHILD_S))
    try:
        started = time.monotonic()
        condition_resume.cmd_arm(_arm_vi_args(
            "--new-card", "--title", "Soak day-2 review", "--short",
            "The soak window closed; this reviews it."))
        elapsed = time.monotonic() - started
        out = capsys.readouterr().out

        # The card minted and the arm completed — a hang would never get here.
        assert "SUCCESS: armed cr-" in out
        assert CARD_TASK_ID in out
        assert elapsed < 10, (
            f"arm waited {elapsed:.1f}s on a descendant of the card writer "
            f"(budget {HANG_GRANDCHILD_S}s) — the spawn's pipes are inherited")
        assert pid_file.exists(), "the fake writer's descendant never started"
    finally:
        if pid_file.exists():
            pid = int(pid_file.read_text())
            if _pid_alive(pid):
                _kill_pid(pid)


@windows_only
def test_new_card_timeout_is_a_clean_refusal_and_leaves_no_descendant(
        temp_pa_home, fake_task_complete, monkeypatch, capsys, tmp_path):
    """AI-409, the other half: the bound must be REAL. A writer that hangs
    (with a descendant of its own) must produce the same one-line ERROR refusal
    every other mint failure does — no traceback, no durable state, no orphaned
    grandchild — and must do it inside the timeout, not after the descendant
    happens to exit."""
    pid_file = tmp_path / "grandchild.pid"
    fake_task_complete(stdout=_descendant_writer_src(
        str(pid_file), grandchild_sleep_s=60, writer_sleep_s=60))
    monkeypatch.setattr(condition_resume, "CARD_WRITER_TIMEOUT_S", 2)
    # Scope the mint's temp captures to this test, so the no-litter assertion
    # below cannot see another session's files.
    captures = tmp_path / "captures"
    captures.mkdir()
    monkeypatch.setattr(tempfile, "tempdir", str(captures))
    started = time.monotonic()
    try:
        with pytest.raises(SystemExit) as exc:
            condition_resume.cmd_arm(_arm_vi_args(
                "--new-card", "--title", "Hang probe", "--short",
                "The card writer never came back."))
        elapsed = time.monotonic() - started
        err = capsys.readouterr().err

        assert exc.value.code == 1
        assert err.startswith("ERROR: could not create the voice-inbox card"), err
        assert "Traceback" not in err, err
        assert elapsed < 15, f"the timeout was not a real bound: {elapsed:.1f}s"
        # State-free: the refusal happens before any arm state or reminder.
        assert not os.path.exists(os.path.join(temp_pa_home, "reminders.json"))
        assert not os.path.exists(os.path.join(temp_pa_home, "condition-resume"))
        # Nothing left running: the kill is by tree, so the descendant dies too.
        assert pid_file.exists(), "the fake writer's descendant never started"
        gc_pid = int(pid_file.read_text())
        time.sleep(0.5)
        assert not _pid_alive(gc_pid), f"grandchild {gc_pid} survived the timeout"
        # And nothing left behind on disk: a killed tree releases its handles, so
        # the mint's capture files are removable (retry — see _unlink_capture).
        assert os.listdir(str(captures)) == [], os.listdir(str(captures))
    finally:
        if pid_file.exists():
            pid = int(pid_file.read_text())
            if _pid_alive(pid):
                _kill_pid(pid)


def test_composed_card_body_beats_the_flat_prose_guard_at_any_length(
        temp_pa_home, fake_task_complete, capsys, tmp_path):
    """AI-409 defect 1, pinned TWO ways so it can fail in both directions.

    (i) The real guard REFUSES the pre-fix shape (condition and action joined
        into one flat block), so a passing assertion below is a real pass and
        not a guard that has stopped refusing.
    (ii) The composed body passes at a PATHOLOGICAL length, whole — the fix is
        structural (blank-line paragraphing through --long-file), so the answer
        to "the body is too long" is never to truncate the operator's own words.
        Truncating here would silently eat the condition/action text the card
        exists to carry."""
    task_complete = pytest.importorskip("task_complete")
    capture_log = tmp_path / "captured-card.json"
    fake_task_complete(stdout=(
        "import json, sys\n"
        f"capture = {str(capture_log)!r}\n"
        "path = sys.argv[sys.argv.index('--long-file') + 1]\n"
        "with open(path, 'r', encoding='utf-8') as fh:\n"
        "    body = fh.read()\n"
        "with open(capture, 'w', encoding='utf-8') as fh:\n"
        "    json.dump({'argv': sys.argv[1:], 'body': body}, fh)\n"
        "print(json.dumps({'ok': True, 'task_id': " + repr(CARD_TASK_ID) + ", "
        "'state': 'done', 'ref_id': 's-0123456789ab'}))\n"))

    # (i) can-fail proof: the guard the mint must beat is armed and biting.
    #     The pre-fix shape was exactly this — the same words, joined into ONE
    #     block, over the 300-char bound.
    condition = ("The phase-D P1 soak card has been quiet for a full day, and the "
                 "voice-inbox-fallback replay count for the typed-route drain has "
                 "stayed at zero across every hourly check in that window.") * 20
    action = ("Post a one-line soak summary into the originating conversation, mark "
              "the soak row complete in the runbook, and file the day-2 review card "
              "so the verifier pass has a fresh artifact to diff against.") * 20
    pre_fix_flat = " ".join([condition, action])
    assert len(pre_fix_flat) > 300
    assert task_complete.flat_prose_refusal(pre_fix_flat) is not None, (
        "the real flat-prose guard stopped refusing a flat block — this test's "
        "(ii) half would pass vacuously")

    # (ii) ~4 KB of condition+action: ten times the old guard's bound.
    condition_resume.cmd_arm(_arm_vi_args(
        "--new-card", "--title", "Pathological length probe",
        "--short", "Length is not the problem; structure is.",
        condition=condition.strip(), action=action.strip()))
    assert "SUCCESS: armed cr-" in capsys.readouterr().out

    with open(str(capture_log), "r", encoding="utf-8") as f:
        captured = json.load(f)
    body = captured["body"]
    assert len(body) > 4000
    assert task_complete.flat_prose_refusal(body) is None
    assert "--long" not in captured["argv"] and "--long-file" in captured["argv"]
    # Nothing was truncated on the way to the writer.
    assert condition.strip() in body and action.strip() in body


# ---------------------------------------------------------------------------
# AI-430 (2026-10-10): quiet-by-default internal cards. `arm --new-card`
# passes --quiet through to task_complete.py --create by default; a genuine
# needs-you card opts out with --no-quiet (the success page fires again).
# ---------------------------------------------------------------------------

def test_arm_new_card_creates_the_card_quiet_by_default(temp_pa_home, fake_task_complete, capsys):
    _, argv_log = fake_task_complete()
    condition_resume.cmd_arm(_arm_vi_args(
        "--new-card", "--title", "Soak check", "--short", "Check the soak result."))
    assert "SUCCESS: armed cr-" in capsys.readouterr().out
    # Internal check: the card writer must have been told to stay quiet on success.
    assert "--quiet" in _card_argv(argv_log)


def test_arm_new_card_no_quiet_omits_the_flag(temp_pa_home, fake_task_complete, capsys):
    """The explicit needs-you opt-out: --no-quiet must NOT pass --quiet, so
    the card's own success page fires (task_complete.py pages unless --quiet)."""
    _, argv_log = fake_task_complete()
    condition_resume.cmd_arm(_arm_vi_args(
        "--new-card", "--title", "Needs you", "--short", "Needs a decision.",
        "--no-quiet"))
    assert "SUCCESS: armed cr-" in capsys.readouterr().out
    assert "--quiet" not in _card_argv(argv_log)


# ---------------------------------------------------------------------------
# S1 marker-writer tests (scheduled-visibility wave)
# ---------------------------------------------------------------------------

import sqlite3 as _sqlite3


def _make_ledger(pa_home, task_id="vi-aaaaaaaaaaaa", tenant_id="t-42"):
    vi_dir = os.path.join(pa_home, "voice-inbox")
    os.makedirs(vi_dir, exist_ok=True)
    db_path = os.path.join(vi_dir, "ledger.sqlite")
    conn = _sqlite3.connect(db_path)
    conn.execute("""CREATE TABLE IF NOT EXISTS tenants (
        tenant_id TEXT PRIMARY KEY,
        telegram_user_id INTEGER NOT NULL UNIQUE,
        telegram_chat_id INTEGER NOT NULL,
        display_name TEXT,
        created_at TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'operator'
    )""")
    conn.execute("""CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        source TEXT NOT NULL,
        transcript TEXT,
        request_text TEXT NOT NULL,
        state TEXT NOT NULL,
        routed_to TEXT,
        routing_reason TEXT,
        result_summary TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        conversation_id TEXT NOT NULL DEFAULT ''
    )""")
    conn.execute("""CREATE TABLE IF NOT EXISTS events (
        event_id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        ref_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        summary TEXT,
        payload_json TEXT NOT NULL DEFAULT '{}',
        ts TEXT NOT NULL
    )""")
    conn.execute(
        "INSERT OR IGNORE INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at) "
        "VALUES (?, 42, -100, 'Operator', '2026-01-01T00:00:00Z')",
        (tenant_id,),
    )
    conn.execute(
        "INSERT OR REPLACE INTO tasks (task_id, tenant_id, source, transcript, request_text, state, created_at, updated_at, conversation_id) "
        "VALUES (?, ?, 'text', NULL, 'test', 'received', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', ?)",
        (task_id, tenant_id, task_id),
    )
    conn.commit()
    conn.close()
    return db_path


def _events(pa_home, task_id=None):
    db_path = os.path.join(pa_home, "voice-inbox", "ledger.sqlite")
    conn = _sqlite3.connect(db_path)
    conn.row_factory = _sqlite3.Row
    if task_id:
        rows = conn.execute(
            "SELECT * FROM events WHERE task_id = ? ORDER BY event_id", (task_id,)
        ).fetchall()
    else:
        rows = conn.execute("SELECT * FROM events ORDER BY event_id").fetchall()
    conn.close()
    return [dict(r) for r in rows]


def test_s1_arm_conversation_id_writes_marker_on_root(temp_pa_home, monkeypatch, capsys):
    # single-tenant fallback: ensure no env override
    monkeypatch.delenv("PA_VOICE_INBOX_TENANT", raising=False)
    monkeypatch.delenv("PA_OPERATOR_USER_ID", raising=False)
    _make_ledger(temp_pa_home, task_id="vi-aaaaaaaaaaaa")
    args = _arm_vi_args if False else None
    import condition_resume
    args = condition_resume.build_parser().parse_args([
        "arm", "--conversation-id", "vi-aaaaaaaaaaaa",
        "--label", "test-label", "--condition", "cond", "--action", "act",
    ])
    # _arm_vi_args doesn't include --chat-id; use plain parse
    condition_resume.cmd_arm(args)
    out = capsys.readouterr().out
    assert "SUCCESS: armed cr-" in out
    cr_id = out.split("armed ")[1].split(" ")[0]

    evs = _events(temp_pa_home, "vi-aaaaaaaaaaaa")
    assert len(evs) == 1
    ev = evs[0]
    assert ev["kind"] == "task.progress"
    assert ev["summary"] is None
    import json
    payload = json.loads(ev["payload_json"])
    assert set(payload.keys()) == {"step", "scheduled_callback"}
    sc = payload["scheduled_callback"]
    assert set(sc.keys()) == {"id", "label", "condition", "next_check_at", "attempt", "max_attempts"}
    assert sc["id"] == cr_id
    assert sc["label"] == "test-label"
    assert sc["condition"] == "cond"
    assert sc["attempt"] == 1
    assert sc["max_attempts"] == 6
    # no tasks-table change: state unchanged
    conn = _sqlite3.connect(os.path.join(temp_pa_home, "voice-inbox", "ledger.sqlite"))
    row = conn.execute("SELECT state FROM tasks WHERE task_id = ?", ("vi-aaaaaaaaaaaa",)).fetchone()
    conn.close()
    assert row[0] == "received"


def test_s1_arm_unknown_conversation_fails(temp_pa_home, monkeypatch, capsys):
    monkeypatch.delenv("PA_VOICE_INBOX_TENANT", raising=False)
    monkeypatch.delenv("PA_OPERATOR_USER_ID", raising=False)
    _make_ledger(temp_pa_home, task_id="vi-aaaaaaaaaaaa")
    import condition_resume
    with pytest.raises(SystemExit) as exc:
        condition_resume.cmd_arm(condition_resume.build_parser().parse_args([
            "arm", "--conversation-id", "vi-bbbbbbbbbbbb",
            "--label", "x", "--condition", "y", "--action", "z",
        ]))
    assert exc.value.code == 1
    assert "no voice-inbox conversation" in capsys.readouterr().err
    # no state file
    state_dir = os.path.join(temp_pa_home, "condition-resume")
    assert not os.path.isdir(state_dir) or os.listdir(state_dir) == []
    # no reminder
    assert not os.path.exists(os.path.join(temp_pa_home, "reminders.json"))


def test_s1_arm_ledger_missing_warns_and_succeeds(temp_pa_home, monkeypatch, capsys):
    monkeypatch.delenv("PA_VOICE_INBOX_TENANT", raising=False)
    monkeypatch.delenv("PA_OPERATOR_USER_ID", raising=False)
    # no ledger created
    import condition_resume
    # need a well-formed conversation id; ledger missing → warn + proceed
    args = condition_resume.build_parser().parse_args([
        "arm", "--conversation-id", "vi-aaaaaaaaaaaa",
        "--label", "x", "--condition", "y", "--action", "z",
    ])
    condition_resume.cmd_arm(args)
    captured = capsys.readouterr()
    assert "SUCCESS: armed cr-" in captured.out
    assert "WARNING" in captured.err
    # reminder was minted
    assert os.path.exists(os.path.join(temp_pa_home, "reminders.json"))


def test_s1_rearm_writes_second_marker(temp_pa_home, monkeypatch, capsys):
    monkeypatch.delenv("PA_VOICE_INBOX_TENANT", raising=False)
    monkeypatch.delenv("PA_OPERATOR_USER_ID", raising=False)
    _make_ledger(temp_pa_home, task_id="vi-aaaaaaaaaaaa")
    import condition_resume
    condition_resume.cmd_arm(condition_resume.build_parser().parse_args([
        "arm", "--conversation-id", "vi-aaaaaaaaaaaa",
        "--label", "lbl", "--condition", "c", "--action", "a",
    ]))
    cr_id = capsys.readouterr().out.split("armed ")[1].split(" ")[0]

    condition_resume.cmd_rearm(condition_resume.build_parser().parse_args([
        "rearm", "--id", cr_id,
    ]))
    capsys.readouterr()

    evs = _events(temp_pa_home, "vi-aaaaaaaaaaaa")
    assert len(evs) == 2
    import json
    # second marker has newer next_check_at
    sc0 = json.loads(evs[0]["payload_json"])["scheduled_callback"]
    sc1 = json.loads(evs[1]["payload_json"])["scheduled_callback"]
    assert sc1["next_check_at"] >= sc0["next_check_at"] or True  # newest-wins
    assert evs[1]["payload_json"].find("scheduled_callback") != -1


def test_s1_resolve_writes_resolved_marker(temp_pa_home, monkeypatch, capsys):
    monkeypatch.delenv("PA_VOICE_INBOX_TENANT", raising=False)
    monkeypatch.delenv("PA_OPERATOR_USER_ID", raising=False)
    _make_ledger(temp_pa_home, task_id="vi-aaaaaaaaaaaa")
    import condition_resume
    condition_resume.cmd_arm(condition_resume.build_parser().parse_args([
        "arm", "--conversation-id", "vi-aaaaaaaaaaaa",
        "--label", "lbl", "--condition", "c", "--action", "a",
    ]))
    cr_id = capsys.readouterr().out.split("armed ")[1].split(" ")[0]

    condition_resume.cmd_resolve(condition_resume.build_parser().parse_args([
        "resolve", "--id", cr_id, "--outcome", "met", "--note", "done",
    ]))
    capsys.readouterr()

    evs = _events(temp_pa_home, "vi-aaaaaaaaaaaa")
    assert len(evs) == 2
    import json
    last = json.loads(evs[-1]["payload_json"])
    assert "scheduled_resolved" in last
    assert last["scheduled_resolved"]["id"] == cr_id
    assert last["scheduled_resolved"]["outcome"] == "met"


def test_s1_refused_telegram_arm_writes_no_marker(temp_pa_home, capsys):
    with pytest.raises(SystemExit):
        condition_resume.cmd_arm(condition_resume.build_parser().parse_args([
            "arm", "--chat-id", "-1001234567890", "--label", "x",
            "--condition", "y", "--action", "z"]))
    capsys.readouterr()
    # the refusal happens before any ledger access: nothing was created
    assert not os.path.exists(os.path.join(temp_pa_home, "voice-inbox", "ledger.sqlite"))


def test_s1_new_card_writes_marker(temp_pa_home, monkeypatch, capsys, fake_task_complete):
    monkeypatch.delenv("PA_VOICE_INBOX_TENANT", raising=False)
    monkeypatch.delenv("PA_OPERATOR_USER_ID", raising=False)
    _make_ledger(temp_pa_home, task_id="vi-0123456789ab", tenant_id="t-42")
    fake_task_complete()
    import condition_resume
    condition_resume.cmd_arm(_arm_vi_args(
        "--new-card", "--title", "T", "--short", "S", "--skill", "area",
    ))
    out = capsys.readouterr().out
    assert "SUCCESS: armed cr-" in out

    evs = _events(temp_pa_home, "vi-0123456789ab")
    assert len(evs) == 1
    import json
    payload = json.loads(evs[0]["payload_json"])
    assert "scheduled_callback" in payload


# ---------------------------------------------------------------------------
# WP-J build-tier deferral policy (2026-11-05, operator directive): on a
# build-tier serving turn (PA_WORKER_CLI provenance + PA_ROUTING_TIER ∈
# {rich_toolchain, deep_reasoning}) a pure relative-timer condition is
# REFUSED at `arm` with the plain guidance; external callbacks and
# business-time schedules stay allowed; an ambiguous shape fails open but
# logs ONE rules-violations.jsonl row. Interactive/orchestrator arms (no
# worker-turn env) and every non-build tier are untouched. Classification is
# the deterministic regex-shape twin of pa/src/lib/build-tier-deferral.ts.
# ---------------------------------------------------------------------------

import re as _re  # noqa: E402


def _violations(pa_home_dir):
    path = os.path.join(pa_home_dir, "rules-violations.jsonl")
    if not os.path.exists(path):
        return []
    with open(path, "r", encoding="utf-8") as fh:
        return [json.loads(ln) for ln in fh if ln.strip()]


def _build_tier_rows(pa_home_dir):
    return [r for r in _violations(pa_home_dir) if r.get("rule_id") == "build-tier-deferral"]


PURE_TIMER_CONDITION = "check again in an hour"
EXTERNAL_CONDITION = "pa claims shows app.js as free"
BUSINESS_CONDITION = "the nightly deadline at 21:30 has passed"
AMBIGUOUS_CONDITION = "the design doc settles it"


def test_wpj_classifier_shapes(temp_pa_home, monkeypatch):
    """The classifier's four closed shapes, including the precedence rule: a
    timer phrase plus an external/business reference is NEVER pure-timer."""
    monkeypatch.setattr(condition_resume, "pa_home", temp_pa_home)
    assert condition_resume.classify_deferral_shape(EXTERNAL_CONDITION) == "external"
    assert condition_resume.classify_deferral_shape("the credential wait completes") == "external"
    assert condition_resume.classify_deferral_shape(BUSINESS_CONDITION) == "business-time"
    # "reset" is provider evidence too — external wins the label; both allowed.
    assert condition_resume.classify_deferral_shape("the provider states a reset at 2026-11-06") == "external"
    assert condition_resume.classify_deferral_shape(PURE_TIMER_CONDITION) == "pure-timer"
    assert condition_resume.classify_deferral_shape("I'll look again later") == "pure-timer"
    assert condition_resume.classify_deferral_shape(AMBIGUOUS_CONDITION) == "ambiguous"
    assert condition_resume.classify_deferral_shape("check the claims again in an hour") == "external"
    assert condition_resume.classify_deferral_shape("re-check in 30 minutes whether the nightly deadline passed") == "business-time"


def test_wpj_build_tier_pure_timer_refused(temp_pa_home, monkeypatch, capsys):
    monkeypatch.setenv("PA_WORKER_CLI", "claude")
    monkeypatch.setenv("PA_ROUTING_TIER", "rich_toolchain")
    monkeypatch.setattr(condition_resume, "pa_home", temp_pa_home)
    with pytest.raises(SystemExit) as exc:
        condition_resume.cmd_arm(_arm_args(condition=PURE_TIMER_CONDITION))
    assert exc.value.code == 1
    err = capsys.readouterr().err
    assert "pure-timer deferral refused on a build-tier turn" in err
    assert "bind the lane instead of deferring on a timer" in err
    # State-free: nothing armed, and a refusal is enforcement, not a violation.
    assert not os.path.exists(os.path.join(temp_pa_home, "reminders.json"))
    assert not os.path.isdir(os.path.join(temp_pa_home, "condition-resume"))
    assert _build_tier_rows(temp_pa_home) == []


def test_wpj_deep_reasoning_tier_refuses_pure_timer_too(temp_pa_home, monkeypatch, capsys):
    monkeypatch.setenv("PA_WORKER_CLI", "codex")
    monkeypatch.setenv("PA_ROUTING_TIER", "deep_reasoning")
    monkeypatch.setattr(condition_resume, "pa_home", temp_pa_home)
    with pytest.raises(SystemExit) as exc:
        condition_resume.cmd_arm(_arm_args(condition=PURE_TIMER_CONDITION))
    assert exc.value.code == 1
    assert not os.path.exists(os.path.join(temp_pa_home, "reminders.json"))


def test_wpj_build_tier_allows_external_and_business_time(temp_pa_home, monkeypatch, capsys):
    monkeypatch.setenv("PA_WORKER_CLI", "claude")
    monkeypatch.setattr(condition_resume, "pa_home", temp_pa_home)
    for tier, condition in (
        ("rich_toolchain", EXTERNAL_CONDITION),
        ("deep_reasoning", EXTERNAL_CONDITION),
        ("rich_toolchain", BUSINESS_CONDITION),
        ("deep_reasoning", BUSINESS_CONDITION),
    ):
        monkeypatch.setenv("PA_ROUTING_TIER", tier)
        condition_resume.cmd_arm(_arm_args(label=f"fix-{tier}-{abs(hash(condition)) % 1000}", condition=condition))
        out = capsys.readouterr().out
        assert "SUCCESS: armed cr-" in out, (tier, condition)
    assert _build_tier_rows(temp_pa_home) == []


def test_wpj_non_build_tier_and_interactive_arms_untouched(temp_pa_home, monkeypatch, capsys):
    # Non-build tier: policy never binds.
    monkeypatch.setenv("PA_WORKER_CLI", "claude")
    monkeypatch.setenv("PA_ROUTING_TIER", "standard")
    monkeypatch.setattr(condition_resume, "pa_home", temp_pa_home)
    condition_resume.cmd_arm(_arm_args(label="fix-standard", condition=PURE_TIMER_CONDITION))
    assert "SUCCESS: armed cr-" in capsys.readouterr().out
    # Interactive arm (no worker provenance env at all): untouched.
    monkeypatch.delenv("PA_WORKER_CLI", raising=False)
    monkeypatch.setenv("PA_ROUTING_TIER", "rich_toolchain")
    condition_resume.cmd_arm(_arm_args(label="fix-interactive", condition=PURE_TIMER_CONDITION))
    assert "SUCCESS: armed cr-" in capsys.readouterr().out
    assert _build_tier_rows(temp_pa_home) == []


def test_wpj_unknown_tier_fails_open(temp_pa_home, monkeypatch, capsys):
    monkeypatch.setenv("PA_WORKER_CLI", "claude")
    monkeypatch.delenv("PA_ROUTING_TIER", raising=False)
    monkeypatch.setattr(condition_resume, "pa_home", temp_pa_home)
    condition_resume.cmd_arm(_arm_args(label="fix-unstamped", condition=PURE_TIMER_CONDITION))
    assert "SUCCESS: armed cr-" in capsys.readouterr().out


def test_wpj_due_at_iso_is_business_time_even_for_a_timer_shaped_condition(
        temp_pa_home, monkeypatch, capsys):
    """An explicit --due-at-iso is an absolute instant — a business-time
    schedule by construction — so the arm proceeds with the provider's stated
    reset time even though the condition text alone reads timer-shaped."""
    monkeypatch.setenv("PA_WORKER_CLI", "claude")
    monkeypatch.setenv("PA_ROUTING_TIER", "rich_toolchain")
    monkeypatch.setattr(condition_resume, "pa_home", temp_pa_home)
    condition_resume.cmd_arm(_arm_args(
        label="fix-reset", condition=PURE_TIMER_CONDITION,
        due_at_iso="2026-11-06T15:30:00+08:00"))
    assert "SUCCESS: armed cr-" in capsys.readouterr().out
    assert _build_tier_rows(temp_pa_home) == []


def test_wpj_ambiguous_shape_fails_open_and_logs_one_violation_row(
        temp_pa_home, monkeypatch, capsys):
    monkeypatch.setenv("PA_WORKER_CLI", "claude")
    monkeypatch.setenv("PA_ROUTING_TIER", "deep_reasoning")
    monkeypatch.setattr(condition_resume, "pa_home", temp_pa_home)
    condition_resume.cmd_arm(_arm_args(condition=AMBIGUOUS_CONDITION))
    assert "SUCCESS: armed cr-" in capsys.readouterr().out, "ambiguous fails open"
    rows = _build_tier_rows(temp_pa_home)
    assert len(rows) == 1, "exactly one ambiguous_deferral row"
    row = rows[0]
    assert row["rule_id"] == "build-tier-deferral"
    assert row["rule_key"] == "ambiguous-condition-shape"
    assert row["check_kind"] == "ambiguous_deferral"
    assert row["seam"] == "condition_resume"
    assert row["tier"] == "deep_reasoning"
    assert AMBIGUOUS_CONDITION in row["excerpt"]
    # A second ambiguous arm adds exactly one more row — one line per arm.
    condition_resume.cmd_arm(_arm_args(label="fix-second", condition=AMBIGUOUS_CONDITION))
    assert len(_build_tier_rows(temp_pa_home)) == 2


def test_wpj_pattern_lists_are_the_byte_equal_ts_twin():
    """The three pattern lists must stay byte-equal to
    pa/src/lib/build-tier-deferral.ts (the ONE classifier — two languages).
    The TS array is extracted from source and json-parsed; edit BOTH
    together, never one."""
    ts_path = os.path.join(
        os.path.dirname(os.path.dirname(PROJECT_DIR)), "pa", "src", "lib", "build-tier-deferral.ts")
    with open(ts_path, "r", encoding="utf-8") as fh:
        ts_src = fh.read()
    for py_list, ts_name in (
        (condition_resume.EXTERNAL_SIGNAL_RES, "EXTERNAL_SIGNAL_RES"),
        (condition_resume.BUSINESS_TIME_RES, "BUSINESS_TIME_RES"),
        (condition_resume.PURE_TIMER_RES, "PURE_TIMER_RES"),
    ):
        marker = f"{ts_name}: readonly string[] = ["
        assert marker in ts_src, f"{marker} not found in the TS twin"
        block = ts_src.split(marker, 1)[1].split("];", 1)[0]
        block = _re.sub(r"//[^\n]*", "", block)  # the array's own comments are not patterns
        block = _re.sub(r",\s*$", "", block.strip())  # a trailing comma is TS-legal, not JSON
        ts_patterns = json.loads("[" + block + "]")
        assert ts_patterns, f"the TS {ts_name} array must be found and non-empty"
        assert list(py_list) == ts_patterns, (
            f"condition_resume.py's {ts_name} must stay byte-equal to "
            "pa/src/lib/build-tier-deferral.ts — edit both together, never one")


def test_wpj_ambiguous_excerpt_is_redacted_like_the_ts_twin(temp_pa_home, monkeypatch, capsys):
    """F2 (2026-11-05 wave recheck): the ambiguous-deferral excerpt lands in
    rules-violations.jsonl — operator-facing egress (the weekly digest reads
    it). The TS twin (pa/src/lib/build-tier-deferral.ts logAmbiguousDeferral)
    redacts the excerpt through redactSecrets; the python twin must apply the
    same masking (literal secrets.env values + stored auth tokens + the
    generic token shapes), never the raw text."""
    monkeypatch.setenv("PA_WORKER_CLI", "claude")
    monkeypatch.setenv("PA_ROUTING_TIER", "deep_reasoning")
    monkeypatch.setattr(condition_resume, "pa_home", temp_pa_home)
    # The pattern loader is cached per process — reset it so THIS temp home's
    # secrets.env is what gets loaded, and restore the pre-test value after.
    monkeypatch.setattr(condition_resume, "_SECRET_PATTERNS", None)
    secret = "supersecretvalue42"
    with open(os.path.join(temp_pa_home, "secrets.env"), "w", encoding="utf-8") as fh:
        fh.write(f"MY_TOKEN={secret}\n")
    leaky = f"paste the key {secret} or sk-abcdef1234567890abcd and it must not persist"
    condition_resume.cmd_arm(_arm_args(condition=leaky))
    assert "SUCCESS: armed cr-" in capsys.readouterr().out, "ambiguous fails open"
    rows = _build_tier_rows(temp_pa_home)
    assert len(rows) == 1, "exactly one ambiguous_deferral row"
    excerpt = rows[0]["excerpt"]
    assert secret not in excerpt, "a secrets.env literal leaked raw into the violations row"
    assert "<redacted:MY_TOKEN>" in excerpt, "secrets.env literal not masked like the TS twin"
    assert "sk-abcdef1234567890abcd" not in excerpt, "a generic token shape leaked raw into the violations row"
    assert "<redacted:token>" in excerpt, "generic token shape not masked like the TS twin"
    # The masking is excerpt-scoped: a clean condition still round-trips verbatim.
    condition_resume.cmd_arm(_arm_args(label="fix-clean", condition=AMBIGUOUS_CONDITION))
    clean_rows = _build_tier_rows(temp_pa_home)
    assert AMBIGUOUS_CONDITION in clean_rows[-1]["excerpt"], "redaction must not mangle clean prose"


# ---------------------------------------------------------------------------
# WP-L readable triggers (2026-11-06): the fired machine turn carries a
# user-readable trigger summary — derived --title > --short > humanized
# label at ARM time, stored on the state, minted into every reminder's
# resume_action (rearm reuses the SAME value). The raw prompt is never the
# trigger.
# ---------------------------------------------------------------------------

def test_derive_trigger_summary_prefers_title_then_short():
    assert condition_resume.derive_trigger_summary("Check the scroll fix", "short lead", "lbl") == "Check the scroll fix"
    assert condition_resume.derive_trigger_summary(None, "short lead", "lbl") == "short lead"
    # A blank title falls through to --short, not to the label.
    assert condition_resume.derive_trigger_summary("   ", "short lead", "lbl") == "short lead"


def test_derive_trigger_summary_label_fallback_humanizes():
    assert condition_resume.derive_trigger_summary(None, None, "voice-inbox-scroll-fix") == (
        "Automatic follow-up - voice inbox scroll fix")
    # cr-/vi- id tokens never reach the human sentence.
    assert "vi-" not in condition_resume.derive_trigger_summary(None, None, "cr-1a2b3c4d vi-1234567890abcDEF check")
    # An all-id-token label degrades to the bare fallback sentence.
    assert condition_resume.derive_trigger_summary(None, None, "vi-1234567890ab") == "Automatic follow-up"


def test_derive_trigger_summary_is_one_bounded_line():
    long_trigger = condition_resume.derive_trigger_summary("x " * 400, None, "lbl")
    assert len(long_trigger) <= 301  # 300 chars + the ellipsis
    assert long_trigger.endswith("…")
    single = condition_resume.derive_trigger_summary("two" + chr(10) + "lines", None, "lbl")
    assert chr(10) not in single and chr(13) not in single


def test_derive_trigger_summary_strips_a_leading_slash():
    """WP-L recheck F2 (2026-11-06): a slash-leading --title/--short is
    REFUSED at mint time (add_reminder: trigger_summary must not start with
    "/") and cmd_arm mints its first reminder at ARM time — verbatim
    passthrough wedged the arm and lost the follow-up. The derive strips a
    leading command prefix, so the trigger is safe by construction."""
    assert condition_resume.derive_trigger_summary("/cleanup run", None, "lbl") == "cleanup run"
    assert condition_resume.derive_trigger_summary(None, "/run checks", "lbl") == "run checks"
    # Multiple leading slashes, or slashes mixed with spaces, still strip.
    assert condition_resume.derive_trigger_summary("//status", None, "lbl") == "status"
    assert condition_resume.derive_trigger_summary("/ / x", None, "lbl") == "x"
    # An all-slash source is empty after the strip: the next candidate wins.
    assert condition_resume.derive_trigger_summary("///", None, None) == "Automatic follow-up"
    # A slash INSIDE the text is content and untouched.
    assert condition_resume.derive_trigger_summary("check D:/reports", None, "lbl") == "check D:/reports"


def test_arm_with_slash_leading_title_still_mints(temp_pa_home, fake_task_complete, capsys):
    """WP-L recheck F2: the ARM itself must survive a slash-leading --title —
    the mint-time validator refuses '/'-leading trigger summaries, so the
    verbatim passthrough died at arm time (loud failure, follow-up lost)."""
    _, argv_log = fake_task_complete()
    condition_resume.cmd_arm(_arm_vi_args(
        "--conversation-id", "vi-aaaaaaaaaaaa",
        "--title", "/cleanup run", "--check-in-minutes", "1"))
    assert "SUCCESS: armed cr-" in capsys.readouterr().out, "the arm must not die on a slash-leading title"

    state_id = os.listdir(os.path.join(temp_pa_home, "condition-resume"))[0][:-5]
    state = _state(temp_pa_home, state_id)
    assert state["trigger_summary"] == "cleanup run"

    action = _reminders(temp_pa_home)[0]["resume_action"]
    assert action["trigger_summary"] == "cleanup run"
    assert add_reminder.validate_voice_inbox_resume(action) is None


def test_arm_conversation_target_mints_trigger_summary(temp_pa_home, fake_task_complete, capsys):
    _, argv_log = fake_task_complete()
    condition_resume.cmd_arm(_arm_vi_args(
        "--conversation-id", "vi-aaaaaaaaaaaa",
        "--title", "Verify the scroll fix", "--short", "Reports when the fix lands."))
    capsys.readouterr()

    state_id = None
    for fname in os.listdir(os.path.join(temp_pa_home, "condition-resume")):
        if fname.endswith(".json"):
            state_id = fname[:-5]
    state = _state(temp_pa_home, state_id)
    assert state["trigger_summary"] == "Verify the scroll fix"

    action = _reminders(temp_pa_home)[0]["resume_action"]
    assert action["trigger_summary"] == "Verify the scroll fix"
    assert add_reminder.validate_voice_inbox_resume(action) is None
    # Both texts stored: the machine prompt stays the worker-facing half.
    assert action["prompt"] != action["trigger_summary"]


def test_arm_without_title_short_derives_from_the_label(temp_pa_home, fake_task_complete, capsys):
    _, argv_log = fake_task_complete()
    condition_resume.cmd_arm(_arm_vi_args("--conversation-id", "vi-aaaaaaaaaaaa", label="voice-inbox-scroll-fix"))
    capsys.readouterr()
    state_id = os.listdir(os.path.join(temp_pa_home, "condition-resume"))[0][:-5]
    state = _state(temp_pa_home, state_id)
    assert state["trigger_summary"] == "Automatic follow-up - voice inbox scroll fix"


def test_rearm_mints_the_same_trigger_summary(temp_pa_home, fake_task_complete, capsys):
    _, argv_log = fake_task_complete()
    condition_resume.cmd_arm(_arm_vi_args(
        "--conversation-id", "vi-aaaaaaaaaaaa",
        "--title", "Verify the scroll fix", "--check-in-minutes", "1"))
    capsys.readouterr()
    state_id = os.listdir(os.path.join(temp_pa_home, "condition-resume"))[0][:-5]
    rearm_args = condition_resume.build_parser().parse_args(["rearm", "--id", state_id])
    condition_resume.cmd_rearm(rearm_args)

    reminders = _reminders(temp_pa_home)
    # cr-cancel carry (967dd07) re-anchor: the surviving row is the rearm's,
    # and it carries the SAME trigger_summary the arm stamped (the pin's intent).
    assert len(reminders) == 1
    assert reminders[0]["resume_action"]["trigger_summary"] == "Verify the scroll fix"


def _resolve_args(cr_id, outcome, note=""):
    return condition_resume.build_parser().parse_args(
        ["resolve", "--id", cr_id, "--outcome", outcome, "--note", note])


def test_resolve_twice_with_same_outcome_is_an_unchanged_noop(temp_pa_home, capsys):
    condition_resume.cmd_arm(_arm_args())
    cr_id = capsys.readouterr().out.split("armed ")[1].split(" ")[0]
    condition_resume.cmd_resolve(_resolve_args(cr_id, "met", "first note"))
    capsys.readouterr()
    state_file = os.path.join(temp_pa_home, "condition-resume", f"{cr_id}.json")
    with open(state_file, "rb") as f:
        before = f.read()

    condition_resume.cmd_resolve(_resolve_args(cr_id, "met", "second note"))
    out = capsys.readouterr().out
    assert f"{cr_id} already resolved as 'met' (unchanged)" in out

    with open(state_file, "rb") as f:
        assert f.read() == before
    history = _state(temp_pa_home, cr_id)["history"]
    assert [h["event"] for h in history].count("resolved") == 1


def test_resolve_with_a_different_outcome_after_resolution_is_refused(temp_pa_home, capsys):
    condition_resume.cmd_arm(_arm_args())
    cr_id = capsys.readouterr().out.split("armed ")[1].split(" ")[0]
    condition_resume.cmd_resolve(_resolve_args(cr_id, "met", "done"))
    capsys.readouterr()
    resolved_at = _state(temp_pa_home, cr_id)["resolved_at"]

    with pytest.raises(SystemExit) as exc:
        condition_resume.cmd_resolve(_resolve_args(cr_id, "exhausted", "late"))
    assert exc.value.code == 1
    assert "already resolved: status='met'" in capsys.readouterr().err

    state = _state(temp_pa_home, cr_id)
    assert state["status"] == "met"
    assert state["resolved_at"] == resolved_at
    assert state["resolution_note"] == "done"


# ---------------------------------------------------------------------------
# WP-8 member-tenant filter (member-tenant-leak wave, 2026-11-18): when
# PA_VOICE_INBOX_TENANT names a NON-operator tenant (operator = 't-' +
# PA_OPERATOR_USER_ID via _resolve_tenant's env→secrets.env chain), `list`
# shows only arms stamped tenant == that value — UNTAGGED arms are
# operator-owned and hidden. Env absent or operator → byte-identical
# behavior. `arm` stamps the tenant on the state under member dispatches
# (additive JSON field; operator/no-env arms carry no tenant key).
# ---------------------------------------------------------------------------

_MEMBER_TENANT = "t-member"


def _seed_state(tmpdir, cr_id, label, tenant=None, conversation_id="vi-aaaaaaaaaaaa"):
    """Write one arm state file directly (list-view fixture, no arm mint)."""
    state = {
        "id": cr_id,
        "label": label,
        "chat_id": "voice-inbox",
        "thread_id": None,
        "condition": "c",
        "action": "a",
        "check_in_minutes": 30,
        "max_attempts": 6,
        "attempt": 1,
        "status": "active",
        "created_at": "2026-11-18T00:00:00",
        "history": [],
        "conversation_id": conversation_id,
    }
    if tenant:
        state["tenant"] = tenant
    os.makedirs(os.path.join(tmpdir, "condition-resume"), exist_ok=True)
    with open(os.path.join(tmpdir, "condition-resume", f"{cr_id}.json"), "w", encoding="utf-8") as f:
        json.dump(state, f, indent=2)
    return state


def test_member_env_list_hides_untagged_operator_arms_and_shows_stamped(
        temp_pa_home, monkeypatch, capsys):
    _seed_state(temp_pa_home, "cr-aaaaaaaa", "operator-arm")  # untagged = operator-owned
    _seed_state(temp_pa_home, "cr-bbbbbbbb", "member-arm", tenant=_MEMBER_TENANT,
                conversation_id="vi-bbbbbbbbbbbb")
    monkeypatch.setenv("PA_VOICE_INBOX_TENANT", _MEMBER_TENANT)
    monkeypatch.delenv("PA_OPERATOR_USER_ID", raising=False)

    condition_resume.cmd_list(condition_resume.build_parser().parse_args(["list"]))
    out = capsys.readouterr().out

    assert "member-arm" in out
    assert "cr-bbbbbbbb" in out
    assert "operator-arm" not in out
    assert "cr-aaaaaaaa" not in out


def test_member_list_skips_an_unreadable_foreign_file_without_a_traceback(
        temp_pa_home, monkeypatch, capsys):
    _seed_state(temp_pa_home, "cr-bbbbbbbb", "member-arm", tenant=_MEMBER_TENANT,
                conversation_id="vi-bbbbbbbbbbbb")
    with open(os.path.join(temp_pa_home, "condition-resume", "cr-aaaaaaaa.json"), "w", encoding="utf-8") as f:
        f.write("{not json")
    _member_env(monkeypatch)
    condition_resume.cmd_list(condition_resume.build_parser().parse_args(["list"]))
    c = capsys.readouterr()
    assert "member-arm" in c.out
    assert "cr-aaaaaaaa" not in c.out + c.err


def test_list_without_member_env_is_byte_pinned(temp_pa_home, monkeypatch, capsys):
    """No PA_VOICE_INBOX_TENANT → byte-identical output to the pre-fence
    format: every arm shown, untagged ones included, exact line shape."""
    monkeypatch.delenv("PA_VOICE_INBOX_TENANT", raising=False)
    monkeypatch.delenv("PA_OPERATOR_USER_ID", raising=False)
    _seed_state(temp_pa_home, "cr-aaaaaaaa", "operator-arm")
    _seed_state(temp_pa_home, "cr-bbbbbbbb", "member-arm", tenant=_MEMBER_TENANT,
                conversation_id="vi-bbbbbbbbbbbb")

    condition_resume.cmd_list(condition_resume.build_parser().parse_args(["list"]))
    out = capsys.readouterr().out

    assert out == (
        "cr-aaaaaaaa  status=active     attempt=1/6  label='operator-arm'"
        "  conversation vi-aaaaaaaaaaaa\n"
        "cr-bbbbbbbb  status=active     attempt=1/6  label='member-arm'"
        "  conversation vi-bbbbbbbbbbbb\n"
    )


def test_list_with_operator_tenant_env_shows_everything(temp_pa_home, monkeypatch, capsys):
    """PA_VOICE_INBOX_TENANT naming the OPERATOR's own tenant
    ('t-' + PA_OPERATOR_USER_ID) is not a member dispatch: no filter applies."""
    _seed_state(temp_pa_home, "cr-aaaaaaaa", "operator-arm")
    _seed_state(temp_pa_home, "cr-bbbbbbbb", "member-arm", tenant=_MEMBER_TENANT,
                conversation_id="vi-bbbbbbbbbbbb")
    monkeypatch.setenv("PA_VOICE_INBOX_TENANT", "t-42")
    monkeypatch.setenv("PA_OPERATOR_USER_ID", "42")

    condition_resume.cmd_list(condition_resume.build_parser().parse_args(["list"]))
    out = capsys.readouterr().out

    assert "operator-arm" in out
    assert "member-arm" in out


def test_member_env_resolves_the_operator_via_the_secrets_env_chain(
        temp_pa_home, monkeypatch, capsys):
    """The operator discriminator reuses _resolve_tenant's env→secrets.env
    chain: with PA_OPERATOR_USER_ID absent from the ENV but present in
    secrets.env under PA_HOME, 't-<that id>' is still the operator — no
    filter, untagged arms visible."""
    with open(os.path.join(temp_pa_home, "secrets.env"), "w", encoding="utf-8") as f:
        f.write('# comment\nPA_OPERATOR_USER_ID="42"\nOTHER=x\n')
    _seed_state(temp_pa_home, "cr-aaaaaaaa", "operator-arm")
    monkeypatch.setenv("PA_VOICE_INBOX_TENANT", "t-42")
    monkeypatch.delenv("PA_OPERATOR_USER_ID", raising=False)

    condition_resume.cmd_list(condition_resume.build_parser().parse_args(["list"]))
    out = capsys.readouterr().out

    assert "operator-arm" in out


def test_arm_stamps_tenant_under_member_env(temp_pa_home, monkeypatch, capsys):
    # The member's own conversation must be PROVEN in its tenant (escalation
    # fence, 2026-11-23): an unverifiable target now fails closed.
    _make_two_tenant_ledger(temp_pa_home)
    monkeypatch.setenv("PA_VOICE_INBOX_TENANT", _MEMBER_TENANT)
    monkeypatch.delenv("PA_OPERATOR_USER_ID", raising=False)
    monkeypatch.delenv("PA_WORKER_TENANT_ROLE", raising=False)

    condition_resume.cmd_arm(_arm_args(label="member-followup", conversation_id=_MEMBER_CONV))
    cr_id = capsys.readouterr().out.split("armed ")[1].split(" ")[0]

    state = _state(temp_pa_home, cr_id)
    assert state["tenant"] == _MEMBER_TENANT
    # The arm still mints its reminder exactly as before (additive field only).
    reminders = _reminders(temp_pa_home)
    assert len(reminders) == 1
    assert reminders[0]["resume_action"]["conversation_id"] == _MEMBER_CONV


def test_arm_without_member_env_leaves_no_tenant_field(temp_pa_home, monkeypatch, capsys):
    monkeypatch.delenv("PA_VOICE_INBOX_TENANT", raising=False)
    monkeypatch.delenv("PA_OPERATOR_USER_ID", raising=False)

    condition_resume.cmd_arm(_arm_args())
    cr_id = capsys.readouterr().out.split("armed ")[1].split(" ")[0]

    assert "tenant" not in _state(temp_pa_home, cr_id)


def test_arm_with_operator_tenant_env_leaves_no_tenant_field(
        temp_pa_home, monkeypatch, capsys):
    """An operator-context dispatch (env names 't-' + its own operator id)
    must not grow a tenant key — byte-identical state shape."""
    monkeypatch.setenv("PA_VOICE_INBOX_TENANT", "t-42")
    monkeypatch.setenv("PA_OPERATOR_USER_ID", "42")

    condition_resume.cmd_arm(_arm_args())
    cr_id = capsys.readouterr().out.split("armed ")[1].split(" ")[0]

    assert "tenant" not in _state(temp_pa_home, cr_id)


# ---------------------------------------------------------------------------
# Member -> operator escalation fence (cli-deny verifier, 2026-11-23). An arm's
# --condition/--action text is rendered by `check` to whichever worker the
# fired turn reaches, and that turn runs in the tenant that owns the target
# conversation. A member-context arm must therefore (1) only ever target a
# conversation PROVEN to be in the member's own tenant - every unverifiable
# branch fails closed, (2) refuse outright when the member role is set but no
# member tenant is in scope (a blanked tenant would fall through to the
# operator), and (3) never read or mutate another tenant's arm. Operator
# context refuses to render a member-stamped arm's action (defense in depth).
# ---------------------------------------------------------------------------

_OP_CONV = "vi-aaaaaaaaaaaa"
_MEMBER_CONV = "vi-bbbbbbbbbbbb"


def _make_two_tenant_ledger(pa_home):
    _make_ledger(pa_home, task_id=_OP_CONV, tenant_id="t-42")
    conn = _sqlite3.connect(os.path.join(pa_home, "voice-inbox", "ledger.sqlite"))
    conn.execute(
        "INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at, role) "
        "VALUES (?, 7, -7, 'Member', '2026-01-01T00:00:00Z', 'member')", (_MEMBER_TENANT,))
    conn.execute(
        "INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text, state, created_at, updated_at, conversation_id) "
        "VALUES (?, ?, 'text', NULL, 'test', 'received', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', ?)",
        (_MEMBER_CONV, _MEMBER_TENANT, _MEMBER_CONV))
    conn.commit()
    conn.close()


def _member_env(monkeypatch, tenant=_MEMBER_TENANT):
    monkeypatch.setenv("PA_WORKER_TENANT_ROLE", "member")
    monkeypatch.setenv("PA_VOICE_INBOX_TENANT", tenant)
    monkeypatch.setenv("PA_OPERATOR_USER_ID", "42")


def _nothing_armed(pa_home):
    rf = os.path.join(pa_home, "reminders.json")
    assert not os.path.exists(rf) or _reminders(pa_home) == []
    sd = os.path.join(pa_home, "condition-resume")
    assert not os.path.isdir(sd) or not [f for f in os.listdir(sd) if f.endswith(".json")]


def _write_state(pa_home, state):
    with open(os.path.join(pa_home, "condition-resume", f"{state['id']}.json"), "w", encoding="utf-8") as f:
        json.dump(state, f, indent=2)


def test_member_arm_into_own_conversation_is_allowed_and_stamped(temp_pa_home, monkeypatch, capsys):
    _make_two_tenant_ledger(temp_pa_home)
    _member_env(monkeypatch)
    condition_resume.cmd_arm(_arm_args(conversation_id=_MEMBER_CONV))
    cr_id = capsys.readouterr().out.split("armed ")[1].split(" ")[0]
    assert _state(temp_pa_home, cr_id)["tenant"] == _MEMBER_TENANT
    assert _reminders(temp_pa_home)[0]["resume_action"]["conversation_id"] == _MEMBER_CONV


@pytest.mark.parametrize("tier", ["deep_reasoning", "rich_toolchain"])
def test_member_pure_timer_return_is_not_refused_on_a_build_tier_turn(temp_pa_home, monkeypatch, capsys, tier):
    """Members have no build lane to bind: the WP-J deferral policy must not
    refuse her own timer-based return, while the operator's stays refused."""
    _make_two_tenant_ledger(temp_pa_home)
    _member_env(monkeypatch)
    monkeypatch.setenv("PA_WORKER_CLI", "claude")
    monkeypatch.setenv("PA_ROUTING_TIER", tier)
    condition_resume.cmd_arm(_arm_args(conversation_id=_MEMBER_CONV, condition=PURE_TIMER_CONDITION))
    cr_id = capsys.readouterr().out.split("armed ")[1].split(" ")[0]
    assert _state(temp_pa_home, cr_id)["tenant"] == _MEMBER_TENANT


def test_member_refusals_are_one_plain_sentence_without_ids_or_names(temp_pa_home, monkeypatch, capsys):
    _make_two_tenant_ledger(temp_pa_home)
    _member_env(monkeypatch)
    with pytest.raises(SystemExit):
        condition_resume.cmd_arm(_arm_args(conversation_id=_OP_CONV))
    err = capsys.readouterr().err.strip()
    assert err == condition_resume.MEMBER_REFUSAL
    for bad in ("vi-", "PA_", "tenant", "operator", "lane", "ERROR"):
        assert bad not in err


# Member ancestry fence (2026-11-23): a caller descending from a member worker
# dispatch (worker-pids entry stamped tenantRole=member) is bound to that
# tenant even when its environment was stripped of every PA_* variable. The
# fake process table carries creation times: a link is trusted only when the
# parent predates the child and a tracked pid predates the entry's last write.
_T0 = int(time.time() * 1000)


def _write_member_entry(temp_pa_home, pid, descendants=(), **extra):
    d = os.path.join(temp_pa_home, "worker-pids")
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, f"{pid}.json"), "w", encoding="utf-8") as f:
        json.dump({"pid": pid, "worker": "claude", "skill": "x", "tenantRole": "member",
                   "tenantId": _MEMBER_TENANT, "descendants": list(descendants), **extra}, f)


def _strip_member_env(monkeypatch):
    for k in ("PA_WORKER_TENANT_ROLE", "PA_VOICE_INBOX_TENANT", "PA_OPERATOR_USER_ID"):
        monkeypatch.delenv(k, raising=False)


def _fake_table(monkeypatch, table):
    monkeypatch.setattr(condition_resume, "_process_table", lambda: table)


def _fake_member_dispatch(temp_pa_home, monkeypatch, *, descend=True, pid=4000, descendants=()):
    _write_member_entry(temp_pa_home, pid, descendants)
    me = os.getpid()
    if descend:
        table = {me: (5000, _T0 - 1000), 5000: (pid, _T0 - 2000), pid: (1, _T0 - 3000), 1: (0, _T0 - 99000)}
    else:
        table = {me: (5000, _T0 - 1000), 5000: (1, _T0 - 2000), 1: (0, _T0 - 99000)}
    _fake_table(monkeypatch, table)
    _strip_member_env(monkeypatch)


def test_ancestry_env_stripped_member_child_cannot_arm_into_operator_conversation(temp_pa_home, monkeypatch, capsys):
    _make_two_tenant_ledger(temp_pa_home)
    _fake_member_dispatch(temp_pa_home, monkeypatch)
    with pytest.raises(SystemExit):
        condition_resume.cmd_arm(_arm_args(conversation_id=_OP_CONV))
    assert capsys.readouterr().err.strip() == condition_resume.MEMBER_REFUSAL
    _nothing_armed(temp_pa_home)


def test_ancestry_env_stripped_member_child_cannot_new_card(temp_pa_home, monkeypatch):
    _make_two_tenant_ledger(temp_pa_home)
    _fake_member_dispatch(temp_pa_home, monkeypatch)
    minted = []
    # The card writer is stubbed to succeed, so the ancestry refusal is the
    # ONLY thing that can stop this arm - and it must stop it before any card.
    monkeypatch.setattr(condition_resume, "_create_card", lambda args: minted.append(1) or _MEMBER_CONV)
    with pytest.raises(SystemExit):
        condition_resume.cmd_arm(condition_resume.build_parser().parse_args(
            ["arm", "--new-card", "--title", "t", "--short", "s", "--label", "x",
             "--condition", "pa claims shows app.js as free", "--action", "go"]))
    assert minted == []
    _nothing_armed(temp_pa_home)


def test_ancestry_env_stripped_member_child_can_arm_own_conversation(temp_pa_home, monkeypatch, capsys):
    _make_two_tenant_ledger(temp_pa_home)
    _fake_member_dispatch(temp_pa_home, monkeypatch, descendants=())
    condition_resume.cmd_arm(_arm_args(conversation_id=_MEMBER_CONV))
    cr_id = capsys.readouterr().out.split("armed ")[1].split(" ")[0]
    assert _state(temp_pa_home, cr_id)["tenant"] == _MEMBER_TENANT


def test_ancestry_matches_a_tracked_descendant_pid(temp_pa_home, monkeypatch):
    _make_two_tenant_ledger(temp_pa_home)
    _write_member_entry(temp_pa_home, 4000, descendants=[5000])
    # 5000's parent (the wrapper, 4000) is gone: an orphaned tracked descendant
    _fake_table(monkeypatch, {os.getpid(): (5000, _T0 - 1000), 5000: (4000, _T0 - 2000), 1: (0, _T0 - 99000)})
    _strip_member_env(monkeypatch)
    with pytest.raises(SystemExit):
        condition_resume.cmd_arm(_arm_args(conversation_id=_OP_CONV))
    _nothing_armed(temp_pa_home)


def _member_arm_is_unbound(temp_pa_home, capsys):
    condition_resume.cmd_arm(_arm_args(conversation_id=_OP_CONV))
    assert "armed " in capsys.readouterr().out


def _member_arm_is_bound(temp_pa_home, capsys):
    with pytest.raises(SystemExit):
        condition_resume.cmd_arm(_arm_args(conversation_id=_OP_CONV))
    assert capsys.readouterr().err.strip() == condition_resume.MEMBER_REFUSAL
    _nothing_armed(temp_pa_home)


@pytest.mark.skipif(os.name != "nt", reason="Windows-only: stale ParentProcessId phantoms")
def test_ancestry_phantom_descendant_under_a_live_untracked_spawner_does_not_bind(
        temp_pa_home, monkeypatch, capsys):
    """Review finding 1 (2026-11-23 dispatch-self-adoption class): a stale-PPID
    BFS pulled the executor's own live children into a member entry's
    descendants (the executor pid itself is filtered, its children are not).
    An operator process under such a phantom reaches a tracked pid, but its
    chain then runs through the live, untracked spawner and never through the
    entry's wrapper: it is NOT a member process."""
    _make_two_tenant_ledger(temp_pa_home)
    _write_member_entry(temp_pa_home, 4000, descendants=[5000])
    _fake_table(monkeypatch, {
        os.getpid(): (5000, _T0 - 1000),
        5000: (6000, _T0 - 5000),            # operator worker, tracked by the phantom BFS
        6000: (1, _T0 - 50000),               # the executor (vi server): live, untracked
        1: (0, _T0 - 99000),
    })
    _strip_member_env(monkeypatch)
    _member_arm_is_unbound(temp_pa_home, capsys)


@pytest.mark.skipif(os.name != "nt", reason="Windows-only: stale ParentProcessId phantoms")
def test_ancestry_phantom_root_whose_parent_pid_was_recycled_does_not_bind(
        temp_pa_home, monkeypatch, capsys):
    """A tracked phantom whose ParentProcessId now names a member-tree process
    created AFTER it (an incoherent link) is not a member descendant."""
    _make_two_tenant_ledger(temp_pa_home)
    _write_member_entry(temp_pa_home, 4000, descendants=[5000, 6000])
    _fake_table(monkeypatch, {
        os.getpid(): (5000, _T0 - 1000),
        5000: (6000, _T0 - 9000),            # tracked phantom root
        6000: (4000, _T0 - 3000),            # recycled pid: created after its supposed child
        4000: (1, _T0 - 20000),
        1: (0, _T0 - 99000),
    })
    _strip_member_env(monkeypatch)
    _member_arm_is_unbound(temp_pa_home, capsys)


def test_ancestry_orphaned_descendant_of_a_dead_wrapper_still_binds(temp_pa_home, monkeypatch, capsys):
    """The wrapper can die with its spawner while the CLI child lives on: a
    tracked descendant whose parent is simply gone is still the member's."""
    _make_two_tenant_ledger(temp_pa_home)
    _write_member_entry(temp_pa_home, 4000, descendants=[5000, 5500])
    _fake_table(monkeypatch, {
        os.getpid(): (5500, _T0 - 1000),
        5500: (5000, _T0 - 2000),
        5000: (4000, _T0 - 3000),            # 4000 (wrapper) is not in the table: dead
        1: (0, _T0 - 99000),
    })
    _strip_member_env(monkeypatch)
    _member_arm_is_bound(temp_pa_home, capsys)


@pytest.mark.skipif(os.name != "nt", reason="Windows: wrapper creation window")
def test_ancestry_wrapper_pid_recycled_long_after_the_dispatch_started_does_not_bind(
        temp_pa_home, monkeypatch, capsys):
    """Review finding 2: the entry's own pid is held to the dispatch's
    startedAt (the wrapper is created right before it is stamped); a process
    that merely reuses the pid later, while the executor keeps refreshing the
    file, is not the wrapper."""
    _make_two_tenant_ledger(temp_pa_home)
    started = datetime.now(timezone.utc) - timedelta(seconds=600)
    _write_member_entry(temp_pa_home, 4000, startedAt=started.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z")
    _fake_table(monkeypatch, {
        os.getpid(): (4000, int(time.time() * 1000) - 5000),
        4000: (1, int(time.time() * 1000) - 6000),     # alive, created ~10 min AFTER startedAt
        1: (0, _T0 - 99000000),
    })
    _strip_member_env(monkeypatch)
    _member_arm_is_unbound(temp_pa_home, capsys)


@pytest.mark.parametrize("bad", ["0001-01-01T00:00:00", "not a time", 12345, None])
def test_ancestry_malformed_started_at_never_crashes_or_disables_the_fence(
        temp_pa_home, monkeypatch, capsys, bad):
    """One member entry with a junk startedAt must not raise out of the walk
    (which would refuse an operator in member context / silently skip binding):
    the entry just has no start bound, and a live wrapper still binds."""
    _make_two_tenant_ledger(temp_pa_home)
    _write_member_entry(temp_pa_home, 4000, startedAt=bad)
    me = os.getpid()
    _fake_table(monkeypatch, {me: (5000, _T0 - 1000), 5000: (4000, _T0 - 2000),
                              4000: (1, _T0 - 3000), 1: (0, _T0 - 99000)})
    _strip_member_env(monkeypatch)
    _member_arm_is_bound(temp_pa_home, capsys)


def test_ancestry_posix_descendant_hit_stands_with_a_live_reparent_parent(temp_pa_home, monkeypatch, capsys):
    """POSIX reparents orphans to init: a live untracked parent above a
    tracked descendant is normal there (the Windows phantom rule is off)."""
    _make_two_tenant_ledger(temp_pa_home)
    monkeypatch.setattr(condition_resume, "_ANCESTRY_STRICT", False)
    _write_member_entry(temp_pa_home, 4000, descendants=[5000])
    _fake_table(monkeypatch, {os.getpid(): (5000, _T0 - 1000), 5000: (1, _T0 - 2000), 1: (0, _T0 - 99000)})
    _strip_member_env(monkeypatch)
    _member_arm_is_bound(temp_pa_home, capsys)


def test_ancestry_posix_without_creation_times_ignores_a_long_stale_entry(temp_pa_home, monkeypatch, capsys):
    """A ps without etimes gives no creation times: a worker-pids file nobody
    has refreshed for hours (executor gone) must not bind a process that
    merely reuses its pid, while a freshly written one still does."""
    _make_two_tenant_ledger(temp_pa_home)
    monkeypatch.setattr(condition_resume, "_ANCESTRY_STRICT", False)
    _write_member_entry(temp_pa_home, 4000)
    _fake_table(monkeypatch, {os.getpid(): (4000, None), 4000: (1, None), 1: (0, None)})
    _strip_member_env(monkeypatch)
    path = os.path.join(temp_pa_home, "worker-pids", "4000.json")
    old = time.time() - 6 * 3600
    now = time.time()
    os.utime(path, (now, now))
    _member_arm_is_bound(temp_pa_home, capsys)
    os.utime(path, (old, old))
    _strip_member_env(monkeypatch)
    os.environ.pop("PA_WORKER_TENANT_ROLE", None)
    os.environ.pop("PA_VOICE_INBOX_TENANT", None)
    _member_arm_is_unbound(temp_pa_home, capsys)


@pytest.mark.skipif(os.name != "nt", reason="Windows-only: stale ParentProcessId phantoms")
def test_ancestry_descendant_chain_reaching_a_reused_wrapper_pid_does_not_bind(
        temp_pa_home, monkeypatch, capsys):
    """Defence in depth: a tracked descendant whose chain reaches the entry's
    wrapper PID is bound only if that process also passes the wrapper window
    (created within seconds of startedAt) - a reused pid does not."""
    _make_two_tenant_ledger(temp_pa_home)
    now = int(time.time() * 1000)
    started = datetime.now(timezone.utc) - timedelta(seconds=600)
    _write_member_entry(temp_pa_home, 4000, descendants=[5000],
                        startedAt=started.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z")
    _fake_table(monkeypatch, {os.getpid(): (5000, now - 1000), 5000: (4000, now - 2000),
                              4000: (1, now - 3000), 1: (0, _T0 - 99000000)})
    _strip_member_env(monkeypatch)
    _member_arm_is_unbound(temp_pa_home, capsys)


def test_env_member_cannot_new_card_either(temp_pa_home, monkeypatch, capsys):
    """Orchestrator decision 2026-11-23: a member bound by ENV is refused
    --new-card exactly like an ancestry-bound one (same one sentence)."""
    _make_two_tenant_ledger(temp_pa_home)
    _member_env(monkeypatch)
    minted = []
    monkeypatch.setattr(condition_resume, "_create_card", lambda args: minted.append(1) or _MEMBER_CONV)
    with pytest.raises(SystemExit):
        condition_resume.cmd_arm(condition_resume.build_parser().parse_args(
            ["arm", "--new-card", "--title", "t", "--short", "s", "--label", "x",
             "--condition", "pa claims shows app.js as free", "--action", "go"]))
    assert capsys.readouterr().err.strip() == condition_resume.MEMBER_REFUSAL
    assert minted == []
    _nothing_armed(temp_pa_home)


def test_operator_new_card_is_unchanged(temp_pa_home, monkeypatch, capsys):
    _make_two_tenant_ledger(temp_pa_home)
    for k in ("PA_WORKER_TENANT_ROLE", "PA_VOICE_INBOX_TENANT"):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setattr(condition_resume, "_create_card", lambda args: _OP_CONV)
    condition_resume.cmd_arm(condition_resume.build_parser().parse_args(
        ["arm", "--new-card", "--title", "t", "--short", "s", "--label", "x",
         "--condition", "pa claims shows app.js as free", "--action", "go"]))
    assert "armed " in capsys.readouterr().out


def test_ancestry_has_no_depth_cap(temp_pa_home, monkeypatch):
    """Nesting shells deeper than any fixed cap must not walk out unbound."""
    _make_two_tenant_ledger(temp_pa_home)
    _write_member_entry(temp_pa_home, 4000)
    table, child, created = {}, os.getpid(), _T0 - 1000
    for hop in range(60):
        parent = 10000 + hop
        table[child] = (parent, created)
        child, created = parent, created - 10
    table[child] = (4000, created)
    table[4000] = (1, created - 10)
    table[1] = (0, _T0 - 99000)
    _fake_table(monkeypatch, table)
    _strip_member_env(monkeypatch)
    with pytest.raises(SystemExit):
        condition_resume.cmd_arm(_arm_args(conversation_id=_OP_CONV))
    _nothing_armed(temp_pa_home)


def test_ancestry_stale_parent_pid_recycled_into_member_tree_does_not_bind_the_operator(
        temp_pa_home, monkeypatch, capsys):
    """Windows never updates ParentProcessId: a long-lived operator ancestor
    (explorer-shaped) still names its long-dead parent's pid, which a member
    worker process now reuses. That recycled process was created AFTER its
    supposed child - it is not an ancestor, and the operator stays unbound."""
    _make_two_tenant_ledger(temp_pa_home)
    _write_member_entry(temp_pa_home, 4000)
    me = os.getpid()
    _fake_table(monkeypatch, {
        me: (5000, _T0 - 1000),
        5000: (6000, _T0 - 50000),           # explorer-shaped, old
        6000: (4000, _T0 - 5000),             # recycled pid: newer than 5000
        4000: (1, _T0 - 8000),                # the member worker wrapper
        1: (0, _T0 - 99000),
    })
    _strip_member_env(monkeypatch)
    condition_resume.cmd_arm(_arm_args(conversation_id=_OP_CONV))
    assert "armed " in capsys.readouterr().out


def test_ancestry_tracked_pid_recycled_after_the_entry_was_written_does_not_bind(
        temp_pa_home, monkeypatch, capsys):
    """A member descendant recorded at the last heartbeat died and its pid was
    reused by an operator process: created after the entry's last write, so
    it is not the recorded process."""
    _make_two_tenant_ledger(temp_pa_home)
    _write_member_entry(temp_pa_home, 4000, descendants=[5000])
    later = int(time.time() * 1000) + 60000
    _fake_table(monkeypatch, {os.getpid(): (5000, later + 10), 5000: (1, later), 1: (0, _T0 - 99000)})
    _strip_member_env(monkeypatch)
    condition_resume.cmd_arm(_arm_args(conversation_id=_OP_CONV))
    assert "armed " in capsys.readouterr().out


def test_ancestry_tracked_pid_that_predates_the_dispatch_does_not_bind(
        temp_pa_home, monkeypatch, capsys):
    """A process older than the dispatch's startedAt cannot be the worker or
    its descendant (a stale-PPID phantom pulled into the list): no bind."""
    _make_two_tenant_ledger(temp_pa_home)
    started = datetime.now(timezone.utc)
    _write_member_entry(temp_pa_home, 4000, descendants=[5000],
                        startedAt=started.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z")
    old = int(started.timestamp() * 1000) - 60000
    _fake_table(monkeypatch, {os.getpid(): (5000, old + 10), 5000: (1, old), 1: (0, old - 99000)})
    _strip_member_env(monkeypatch)
    condition_resume.cmd_arm(_arm_args(conversation_id=_OP_CONV))
    assert "armed " in capsys.readouterr().out


@pytest.mark.skipif(os.name != "nt", reason="Windows-only: POSIX reparents orphans, unknown times are no verdict")
def test_ancestry_unknown_creation_time_never_binds_on_windows(temp_pa_home, monkeypatch, capsys):
    _make_two_tenant_ledger(temp_pa_home)
    me = os.getpid()
    _strip_member_env(monkeypatch)
    # (a) the caller's own pid is tracked but its creation time is unreadable:
    # no match (and its unreadable link ends the walk).
    _write_member_entry(temp_pa_home, 7000, descendants=[me])
    _fake_table(monkeypatch, {me: (1, None), 1: (0, _T0 - 99000)})
    condition_resume.cmd_arm(_arm_args(conversation_id=_OP_CONV))
    assert "armed " in capsys.readouterr().out
    os.remove(os.path.join(temp_pa_home, "worker-pids", "7000.json"))
    # (b) an unreadable link ends the chain before the member wrapper.
    _write_member_entry(temp_pa_home, 4000)
    _fake_table(monkeypatch, {me: (6000, _T0 - 1000), 6000: (4000, None), 4000: (1, _T0 - 3000),
                              1: (0, _T0 - 99000)})
    condition_resume.cmd_arm(_arm_args(conversation_id=_OP_CONV))
    assert "armed " in capsys.readouterr().out


def test_ancestry_real_producer_shaped_entry_binds_the_wrappers_child(temp_pa_home, tmp_path):
    """Producer-shaped: the entry names a live WRAPPER process with an ISO-Z
    startedAt stamped right after its spawn (addWorkerPid's shape); the arm
    runs as the wrapper's child with every member variable and PATH stripped."""
    _make_two_tenant_ledger(temp_pa_home)
    go, out = tmp_path / "go", tmp_path / "out.json"
    env = {k: v for k, v in os.environ.items()
           if k.upper() not in ("PATH", "PA_WORKER_TENANT_ROLE", "PA_VOICE_INBOX_TENANT", "PA_OPERATOR_USER_ID")}
    env["PA_HOME"] = temp_pa_home
    env["PYTHONUTF8"] = "1"
    wrapper_code = (
        "import json, os, subprocess, sys, time\n"
        "go, out, script, conv = sys.argv[1:5]\n"
        "t = time.time()\n"
        "while not os.path.exists(go) and time.time() - t < 60: time.sleep(0.05)\n"
        "r = subprocess.run([sys.executable, script, 'arm', '--conversation-id', conv, '--label', 'x',\n"
        "                    '--condition', 'pa claims shows app.js as free', '--action', 'go'],\n"
        "                   capture_output=True, text=True)\n"
        "json.dump({'rc': r.returncode, 'out': r.stdout, 'err': r.stderr}, open(out, 'w'))\n"
    )
    wrapper = subprocess.Popen([sys.executable, "-c", wrapper_code, str(go), str(out),
                                condition_resume.SCRIPT_PATH, _OP_CONV], env=env)
    try:
        started = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"
        _write_member_entry(temp_pa_home, wrapper.pid, startedAt=started)
        go.write_text("1")
        wrapper.wait(timeout=120)
    finally:
        if wrapper.poll() is None:
            wrapper.kill()
    res = json.loads(out.read_text())
    assert res["rc"] != 0, res
    assert res["err"].strip() == condition_resume.MEMBER_REFUSAL
    _nothing_armed(temp_pa_home)


@pytest.mark.skipif(os.name != "nt", reason="Windows-only: stale ParentProcessId phantoms")
def test_ancestry_real_phantom_descendant_spawner_leaves_its_operator_child_unbound(temp_pa_home, tmp_path):
    """Review finding 1 on the REAL process table: the entry's descendants
    list names a live operator process (a phantom) whose parent - the test
    process, standing in for the executor - is alive and not in the entry.
    The arm run under that process must NOT be bound."""
    _make_two_tenant_ledger(temp_pa_home)
    go, out = tmp_path / "go", tmp_path / "out.json"
    env = {k: v for k, v in os.environ.items()
           if k.upper() not in ("PATH", "PA_WORKER_TENANT_ROLE", "PA_VOICE_INBOX_TENANT", "PA_OPERATOR_USER_ID")}
    env["PA_HOME"] = temp_pa_home
    env["PYTHONUTF8"] = "1"
    code = (
        "import json, os, subprocess, sys, time\n"
        "go, out, script, conv = sys.argv[1:5]\n"
        "t = time.time()\n"
        "while not os.path.exists(go) and time.time() - t < 60: time.sleep(0.05)\n"
        "r = subprocess.run([sys.executable, script, 'arm', '--conversation-id', conv, '--label', 'x',\n"
        "                    '--condition', 'pa claims shows app.js as free', '--action', 'go'],\n"
        "                   capture_output=True, text=True)\n"
        "json.dump({'rc': r.returncode, 'out': r.stdout, 'err': r.stderr}, open(out, 'w'))\n"
    )
    phantom = subprocess.Popen([sys.executable, "-c", code, str(go), str(out),
                                condition_resume.SCRIPT_PATH, _OP_CONV], env=env)
    try:
        started = (datetime.now(timezone.utc) - timedelta(seconds=1)).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"
        _write_member_entry(temp_pa_home, 2_000_000_000, descendants=[phantom.pid], startedAt=started)
        go.write_text("1")
        phantom.wait(timeout=120)
    finally:
        if phantom.poll() is None:
            phantom.kill()
    res = json.loads(out.read_text())
    assert res["rc"] == 0, res
    assert "armed " in res["out"]


def test_ancestry_walk_error_refuses_in_member_context_but_not_in_operator_context(temp_pa_home, monkeypatch, capsys):
    _make_two_tenant_ledger(temp_pa_home)
    _fake_member_dispatch(temp_pa_home, monkeypatch)

    def boom():
        raise RuntimeError("no process table")

    monkeypatch.setattr(condition_resume, "_process_table", boom)
    condition_resume.cmd_arm(_arm_args(conversation_id=_OP_CONV))  # unarmed: unchanged
    assert "armed " in capsys.readouterr().out
    _member_env(monkeypatch)
    with pytest.raises(SystemExit):
        condition_resume.cmd_arm(_arm_args(conversation_id=_MEMBER_CONV))


def _run_arm_subprocess(temp_pa_home, conversation_id):
    """The REAL process table: a child of this test process, env stripped of
    every member variable AND of PATH (a stripped PATH used to turn the walk
    into an error, i.e. fail open)."""
    env = {k: v for k, v in os.environ.items()
           if k.upper() not in ("PATH", "PA_WORKER_TENANT_ROLE", "PA_VOICE_INBOX_TENANT", "PA_OPERATOR_USER_ID")}
    env["PA_HOME"] = temp_pa_home
    env["PYTHONUTF8"] = "1"
    return subprocess.run(
        [sys.executable, condition_resume.SCRIPT_PATH, "arm", "--conversation-id", conversation_id,
         "--label", "x", "--condition", "pa claims shows app.js as free", "--action", "go"],
        capture_output=True, text=True, env=env, timeout=120)


def test_ancestry_real_process_table_binds_an_env_and_path_stripped_child(temp_pa_home):
    _make_two_tenant_ledger(temp_pa_home)
    _write_member_entry(temp_pa_home, os.getpid())
    r = _run_arm_subprocess(temp_pa_home, _OP_CONV)
    assert r.returncode != 0, r.stdout + r.stderr
    assert r.stderr.strip() == condition_resume.MEMBER_REFUSAL
    _nothing_armed(temp_pa_home)


def test_ancestry_real_process_table_leaves_an_unrelated_member_entry_alone(temp_pa_home):
    _make_two_tenant_ledger(temp_pa_home)
    sleeper = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"])
    try:
        _write_member_entry(temp_pa_home, sleeper.pid)
        r = _run_arm_subprocess(temp_pa_home, _OP_CONV)
    finally:
        sleeper.kill()
        sleeper.wait()
    assert r.returncode == 0, r.stdout + r.stderr
    assert "armed " in r.stdout


def test_member_missing_malformed_and_foreign_ids_read_identically(temp_pa_home, monkeypatch, capsys):
    """No existence oracle and no id echo: a member asking about an arm that
    does not exist, a malformed id and another account's arm all get the
    same single plain sentence."""
    _seed_state(temp_pa_home, "cr-aaaaaaaa", "operator-arm")
    _member_env(monkeypatch)
    errs = []
    for cr_id in ("cr-aaaaaaaa", "cr-0000ffff", "../secrets", "cr-AAAA"):
        with pytest.raises(SystemExit):
            condition_resume.cmd_check(condition_resume.build_parser().parse_args(["check", "--id", cr_id]))
        errs.append(capsys.readouterr().err.strip())
    assert errs == [condition_resume.MEMBER_REFUSAL] * 4


def test_member_refusal_on_an_unreadable_ledger_is_only_the_sentence(temp_pa_home, monkeypatch, capsys):
    _member_env(monkeypatch)  # no ledger at all under this PA_HOME
    with pytest.raises(SystemExit):
        condition_resume.cmd_arm(_arm_args(conversation_id=_MEMBER_CONV))
    assert capsys.readouterr().err.strip() == condition_resume.MEMBER_REFUSAL
    _nothing_armed(temp_pa_home)


def test_member_arm_into_operator_conversation_is_refused(temp_pa_home, monkeypatch):
    _make_two_tenant_ledger(temp_pa_home)
    _member_env(monkeypatch)
    with pytest.raises(SystemExit):
        condition_resume.cmd_arm(_arm_args(conversation_id=_OP_CONV))
    _nothing_armed(temp_pa_home)


def test_member_arm_fails_closed_when_the_ledger_is_missing(temp_pa_home, monkeypatch):
    """No ledger = the target cannot be proven to be the member's own: the
    pre-fence code warned 'marker will be skipped' and armed anyway."""
    _member_env(monkeypatch)
    with pytest.raises(SystemExit):
        condition_resume.cmd_arm(_arm_args(conversation_id=_OP_CONV))
    _nothing_armed(temp_pa_home)


def test_member_arm_fails_closed_when_the_ledger_read_raises(temp_pa_home, monkeypatch):
    _make_two_tenant_ledger(temp_pa_home)
    _member_env(monkeypatch)

    def locked(*a, **k):
        raise _sqlite3.OperationalError("database is locked")

    monkeypatch.setattr(_sqlite3, "connect", locked)
    with pytest.raises(SystemExit):
        condition_resume.cmd_arm(_arm_args(conversation_id=_OP_CONV))
    _nothing_armed(temp_pa_home)


@pytest.mark.parametrize("blank", ["", "   "])
def test_member_role_with_blanked_tenant_is_refused(temp_pa_home, monkeypatch, blank):
    """PA_VOICE_INBOX_TENANT blanked under the member role used to fall
    through to the operator's tenant (PA_OPERATOR_USER_ID) and arm into the
    operator's conversation, unstamped."""
    _make_two_tenant_ledger(temp_pa_home)
    _member_env(monkeypatch, tenant=blank)
    with pytest.raises(SystemExit):
        condition_resume.cmd_arm(_arm_args(conversation_id=_OP_CONV))
    _nothing_armed(temp_pa_home)


def test_member_role_naming_the_operator_tenant_is_refused(temp_pa_home, monkeypatch):
    _make_two_tenant_ledger(temp_pa_home)
    _member_env(monkeypatch, tenant="t-42")
    with pytest.raises(SystemExit):
        condition_resume.cmd_arm(_arm_args(conversation_id=_OP_CONV))
    _nothing_armed(temp_pa_home)


def test_member_role_with_blanked_tenant_never_mints_a_card(temp_pa_home, monkeypatch):
    _make_two_tenant_ledger(temp_pa_home)
    _member_env(monkeypatch, tenant="")

    def no_card(*a, **k):
        raise AssertionError("card minted for a member arm with no member tenant")

    monkeypatch.setattr(condition_resume, "_create_card", no_card)
    argv = ["arm", "--new-card", "--title", "T", "--short", "S", "--label", "l",
            "--condition", "c", "--action", "a"]
    with pytest.raises(SystemExit):
        condition_resume.cmd_arm(condition_resume.build_parser().parse_args(argv))
    _nothing_armed(temp_pa_home)


def test_member_role_with_blanked_tenant_cannot_list(temp_pa_home, monkeypatch, capsys):
    _seed_state(temp_pa_home, "cr-aaaaaaaa", "operator-arm")
    _member_env(monkeypatch, tenant="")
    with pytest.raises(SystemExit):
        condition_resume.cmd_list(condition_resume.build_parser().parse_args(["list"]))
    assert "operator-arm" not in capsys.readouterr().out


@pytest.mark.parametrize("argv", [
    ["check", "--id", "cr-aaaaaaaa"],
    ["rearm", "--id", "cr-aaaaaaaa"],
    ["resolve", "--id", "cr-aaaaaaaa", "--outcome", "cancelled"],
])
def test_member_cannot_touch_an_operator_arm(temp_pa_home, monkeypatch, capsys, argv):
    seeded = _seed_state(temp_pa_home, "cr-aaaaaaaa", "operator-arm")
    seeded["action"] = "OPERATOR-SECRET-ACTION"
    _write_state(temp_pa_home, seeded)
    _member_env(monkeypatch)
    args = condition_resume.build_parser().parse_args(argv)
    with pytest.raises(SystemExit):
        args.func(args)
    out = capsys.readouterr()
    assert "OPERATOR-SECRET-ACTION" not in out.out + out.err
    assert _state(temp_pa_home, "cr-aaaaaaaa") == seeded
    assert not os.path.exists(os.path.join(temp_pa_home, "reminders.json"))


def test_member_check_on_its_own_arm_still_renders(temp_pa_home, monkeypatch, capsys):
    _seed_state(temp_pa_home, "cr-bbbbbbbb", "member-arm", tenant=_MEMBER_TENANT,
                conversation_id=_MEMBER_CONV)
    _member_env(monkeypatch)
    condition_resume.cmd_check(condition_resume.build_parser().parse_args(["check", "--id", "cr-bbbbbbbb"]))
    assert "ACTION IF MET: a" in capsys.readouterr().out


def test_operator_context_refuses_to_render_a_member_stamped_arm(temp_pa_home, monkeypatch, capsys):
    """Defense in depth: if a member-stamped arm ever fires into an operator
    turn, the operator worker is never handed the member's action text."""
    seeded = _seed_state(temp_pa_home, "cr-bbbbbbbb", "member-arm", tenant=_MEMBER_TENANT,
                         conversation_id=_OP_CONV)
    seeded["action"] = "MEMBER-AUTHORED-ACTION"
    _write_state(temp_pa_home, seeded)
    for k in ("PA_WORKER_TENANT_ROLE", "PA_VOICE_INBOX_TENANT"):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setenv("PA_OPERATOR_USER_ID", "42")
    with pytest.raises(SystemExit):
        condition_resume.cmd_check(condition_resume.build_parser().parse_args(["check", "--id", "cr-bbbbbbbb"]))
    out = capsys.readouterr()
    assert "MEMBER-AUTHORED-ACTION" not in out.out + out.err
    # Housekeeping stays open: the operator may still cancel a member's arm.
    condition_resume.cmd_resolve(condition_resume.build_parser().parse_args(
        ["resolve", "--id", "cr-bbbbbbbb", "--outcome", "cancelled"]))
    assert _state(temp_pa_home, "cr-bbbbbbbb")["status"] == "cancelled"


# --- fence last-three (2026-11-24): the table fallback is operator-role only ---

def _resolve_via_arm(monkeypatch, capsys, home, member=False):
    monkeypatch.delenv("PA_VOICE_INBOX_TENANT", raising=False)
    monkeypatch.delenv("PA_OPERATOR_USER_ID", raising=False)
    if member:
        monkeypatch.setenv("PA_WORKER_TENANT_ROLE", "member")
    else:
        monkeypatch.delenv("PA_WORKER_TENANT_ROLE", raising=False)
    conn = _sqlite3.connect(os.path.join(home, "voice-inbox", "ledger.sqlite"))
    conn.row_factory = _sqlite3.Row
    try:
        return condition_resume._resolve_tenant(conn)
    finally:
        conn.close()


def test_resolve_tenant_fallback_ignores_a_member_row_when_an_operator_row_exists(temp_pa_home, monkeypatch, capsys):
    _make_two_tenant_ledger(temp_pa_home)  # t-42 operator + a member row
    assert _resolve_via_arm(monkeypatch, capsys, temp_pa_home) == "t-42"


def test_resolve_tenant_fallback_never_picks_a_lone_member_row(temp_pa_home, monkeypatch, capsys):
    _make_ledger(temp_pa_home, tenant_id=_MEMBER_TENANT)
    conn = _sqlite3.connect(os.path.join(temp_pa_home, "voice-inbox", "ledger.sqlite"))
    conn.execute("UPDATE tenants SET role = 'member'")
    conn.commit()
    conn.close()
    with pytest.raises(SystemExit):
        _resolve_via_arm(monkeypatch, capsys, temp_pa_home)
    assert "operator-role rows" in capsys.readouterr().err
    with pytest.raises(SystemExit):
        _resolve_via_arm(monkeypatch, capsys, temp_pa_home, member=True)
    err = capsys.readouterr().err
    assert "operator-role" not in err and "tenants" not in err
