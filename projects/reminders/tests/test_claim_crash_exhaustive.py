"""
Exhaustive crash test of the real reminder fire path.

What is covered: the real process_reminders() function from process_reminders.py
(not a model of it), run against eight scenarios (S1 one due plain reminder, S2 one
due executable reminder, S3 due plus not-yet-due, S4 dead-owner journal entry,
S5 dead-owner journal entry that is also still in the store, S6 dead-owner
executable entry with the action mark, S7 two due reminders with the same message
and due time in different chats, S8 S1 with a failing first send). For each
scenario every durable write of a tick (store, in-flight journal, DLQ, pending
resume file) is a kill point, killed both before and after the write takes effect.
One kill is tried at every write of the first tick; two kills are tried at every
write of the first tick combined with every write of the second tick. After the
kills, clean ticks run until quiet and eight properties (no loss, bounded
duplicates, at-most-once resume, no silent resume loss, not-yet-due untouched,
quiescence, no stamp leak, per-chat delivery) are asserted.

What is NOT covered: concurrent processes holding the store lock, three or more
kills, clock changes, corrupt or truncated files, a kill inside the heartbeat
write, and a kill in the middle of a single os.replace. A real kill leaves
the store lock file behind, so the next run skips and recovery waits until the lock
is older than 60 seconds (900 seconds when the kill lands before the lock's pid is
written). This harness removes the lock after each simulated kill and treats every
claimer pid as dead, so that delay is not modelled. Stale lock reclaim is covered
by test_claim_lock.py.

The module under test can be switched with the env var PR_UNDER_TEST (path to a
process_reminders.py) to prove the harness can fail against an older version.

Rerun (from the repo root): python -m pytest projects/reminders/tests/test_claim_crash_exhaustive.py -q
"""
import copy
import importlib.util
import json
import os
import shutil
import sys
import tempfile
from datetime import datetime, timezone

import pytest

PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, PROJECT_DIR)

MODULE_PATH = os.environ.get("PR_UNDER_TEST") or os.path.join(PROJECT_DIR, "process_reminders.py")
_spec = importlib.util.spec_from_file_location("process_reminders_under_test", MODULE_PATH)
pr = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(pr)

MAX_TICKS = 8
FILES = {
    "store": "reminders.json",
    "journal": "reminders-inflight.json",
    "dlq": "reminders-dlq.json",
    "pending": "pending-reminder-resume.json",
}
WRITE_TARGETS = set(FILES.values())
DUE = "2020-01-01T00:00:00+00:00"
FUTURE = "2999-01-01T00:00:00+00:00"
CHAT_A = "-1001234567890"
CHAT_B = "-1009876543210"


class SimulatedKill(BaseException):
    """Stands in for the process dying; BaseException so no `except Exception` eats it."""


def rem(msg, **extra):
    r = {"due_at": DUE, "message": msg, "chat_id": CHAT_A, "thread_id": 0}
    r.update(extra)
    return r


def resume(tag):
    return {"type": "voice_inbox_resume", "conversation_id": "vi-0123456789ab", "prompt": f"do {tag}"}


# scenario name -> (store rows, journal rows, plain msgs expected, resume msgs expected,
#                   fail_first_send, not-yet-due msgs)
SCENARIOS = {
    "S1": dict(store=[rem("s1-plain")], journal=[], plain=["s1-plain"]),
    "S2": dict(store=[rem("s2-exec", resume_action=resume("s2"))], journal=[], resume=["s2-exec"]),
    "S3": dict(store=[rem("s3-due"), rem("s3-later", due_at=FUTURE)], journal=[],
               plain=["s3-due"], future=["s3-later"]),
    "S4": dict(store=[], journal=[rem("s4-dead", _fire_attempts=1)], plain=["s4-dead"]),
    "S5": dict(store=[rem("s5-both")], journal=[rem("s5-both", _fire_attempts=1)], plain=["s5-both"]),
    "S6": dict(store=[],
               journal=[rem("s6-exec", resume_action=resume("s6"), _fire_attempts=1, _action_started=True)],
               resume=["s6-exec"]),
    "S7": dict(store=[rem("s7-same", chat_id=CHAT_A), rem("s7-same", chat_id=CHAT_B)], journal=[],
               plain=["s7-same"], chats=[CHAT_A, CHAT_B]),
    "S8": dict(store=[rem("s8-flaky")], journal=[], plain=["s8-flaky"], fail_first=True),
}
TWO_KILL_SCENARIOS = list(SCENARIOS)  # trimmed below if the measured time requires it


class Harness:
    def __init__(self, tmpdir):
        self.dir = tmpdir
        self.paths = {k: os.path.join(tmpdir, v) for k, v in FILES.items()}
        self.sent = []
        self.send_calls = 0
        self.fail_first = False
        self.writes = 0
        self.kill_at = None  # (n, mode) or None
        self.kills_injected = 0

    # ---- isolation ----
    def install(self):
        os.environ["PA_HOME"] = self.dir
        os.environ["PA_TZ_OFFSET_MINUTES"] = "0"
        os.environ["TELEGRAM_BOT_TOKEN"] = "1:test-token"
        pr.pa_home = self.dir
        pr.REMINDERS_FILE = self.paths["store"]
        pr.INFLIGHT_FILE = self.paths["journal"]
        pr.DLQ_FILE = self.paths["dlq"]
        pr.PENDING_RESUME_FILE = self.paths["pending"]
        pr.LIVENESS_FILE = os.path.join(self.dir, "reminders-liveness.json")
        # Every claimer in this harness is a finished or killed process: its pid is dead.
        pr._pid_is_alive = lambda pid, *a, **k: False

        def fake_send_text(*args, **kwargs):
            self.send_calls += 1
            if self.fail_first and self.send_calls == 1:
                raise SystemExit(1)
            self.sent.append((args[0] if args else None, kwargs.get("chat_id")))
            return "s-test"

        pr.send_reminder_card = fake_send_text

        real_replace = self._real_replace

        def replace(src, dst, *a, **kw):
            if os.path.basename(str(dst)) in WRITE_TARGETS:
                self.writes += 1
                if self.kill_at and self.kill_at[0] == self.writes:
                    if self.kill_at[1] == "before":
                        self.kills_injected += 1
                        raise SimulatedKill(f"before write #{self.writes} to {os.path.basename(str(dst))}")
                    real_replace(src, dst, *a, **kw)
                    self.kills_injected += 1
                    raise SimulatedKill(f"after write #{self.writes} to {os.path.basename(str(dst))}")
            return real_replace(src, dst, *a, **kw)

        os.replace = replace

    _real_replace = staticmethod(os.replace)

    def uninstall(self):
        os.replace = self._real_replace

    # ---- state ----
    def reset(self, scenario):
        for name in os.listdir(self.dir):
            if name == "secrets.env":
                continue
            os.remove(os.path.join(self.dir, name))
        with open(os.path.join(self.dir, "secrets.env"), "w", encoding="utf-8") as f:
            f.write("TELEGRAM_BOT_TOKEN=1:test-token\n")
        self.sent = []
        self.send_calls = 0
        self.fail_first = bool(scenario.get("fail_first"))
        self.kill_at = None
        self.kills_injected = 0
        self.seed("store", copy.deepcopy(scenario["store"]))
        if scenario["journal"]:
            self.seed("journal", copy.deepcopy(scenario["journal"]))

    def seed(self, key, rows):
        with open(self.paths[key], "w", encoding="utf-8") as f:
            json.dump(rows, f, indent=2)

    def read(self, key):
        p = self.paths[key]
        if not os.path.exists(p):
            return []
        with open(p, "r", encoding="utf-8") as f:
            return json.load(f)

    def dump(self):
        return "\n".join(f"  {k}: {json.dumps(self.read(k), sort_keys=True)}" for k in FILES) + \
            f"\n  sent: {self.sent}"

    # ---- ticks ----
    def tick(self, kill_at=None):
        self.writes = 0
        self.kill_at = kill_at
        try:
            pr.process_reminders()
            return True
        except SimulatedKill:
            return False
        finally:
            self.kill_at = None
            tmp = [n for n in os.listdir(self.dir) if n.endswith(".lock")]
            for n in tmp:  # a killed process's lock is released by the harness (see docstring)
                try:
                    os.remove(os.path.join(self.dir, n))
                except OSError:
                    pass

    def due_in_store(self):
        now = datetime.now(timezone.utc)
        out = []
        for r in self.read("store"):
            d = datetime.fromisoformat(r["due_at"].replace("Z", "+00:00"))
            if d <= now:
                out.append(r)
        return out

    def settle(self):
        """Clean ticks until quiet. Returns the number of ticks used (MAX_TICKS+1 = never quiet)."""
        for i in range(1, MAX_TICKS + 1):
            self.tick()
            if not self.due_in_store() and not self.read("journal"):
                return i
        return MAX_TICKS + 1


def check(h, name, scenario, plan, ticks):
    """Assert P1..P8; message carries scenario, plan and file contents."""
    kills = h.kills_injected
    ctx = lambda why: f"{name} kills={plan}: {why}\n{h.dump()}"  # noqa: E731
    sent = h.sent
    dlq_msgs = [e.get("message") for e in h.read("dlq")]
    records = h.read("pending")
    for msg in scenario.get("plain", []):
        chats = scenario.get("chats") or [None]
        for chat in chats:
            n = sum(1 for text, c in sent if msg in (text or "") and (chat is None or str(c) == chat))
            if chat is None:
                assert n >= 1 or msg in dlq_msgs, ctx(f"P1 lost plain reminder {msg!r}")
            else:
                assert n >= 1 or msg in dlq_msgs, ctx(f"P8 chat {chat} never delivered {msg!r}")
            if chat is None:
                assert n <= 1 + kills, ctx(f"P2 {msg!r} delivered {n} times with {kills} kills")
    for msg in scenario.get("resume", []):
        assert len(records) <= 1, ctx(f"P3 {len(records)} resume records queued for {msg!r}")
        assert len(records) == 1 or msg in dlq_msgs, ctx(f"P4 executable {msg!r} neither queued nor in DLQ")
    store = h.read("store")
    for msg in scenario.get("future", []):
        original = [r for r in scenario["store"] if r["message"] == msg]
        got = [r for r in store if r.get("message") == msg]
        assert got == original, ctx(f"P5 not-yet-due {msg!r} changed or duplicated")
    assert ticks <= MAX_TICKS, ctx("P6 not quiet within 8 clean ticks")
    assert not h.due_in_store() and not h.read("journal"), ctx("P6 residue")
    for r in store:
        leaked = [k for k in ("_claim_pid", "_claimed_at", "_action_started") if k in r]
        assert not leaked, ctx(f"P7 stamp leak {leaked} on {r.get('message')!r}")


@pytest.fixture(scope="module")
def harness():
    with tempfile.TemporaryDirectory() as d:
        h = Harness(d)
        saved = (pr.pa_home, pr.REMINDERS_FILE, pr.INFLIGHT_FILE, pr.DLQ_FILE,
                 pr.PENDING_RESUME_FILE, pr.LIVENESS_FILE, pr._pid_is_alive, pr.send_reminder_card)
        env = {k: os.environ.get(k) for k in ("PA_HOME", "PA_TZ_OFFSET_MINUTES", "TELEGRAM_BOT_TOKEN")}
        h.install()
        try:
            yield h
        finally:
            h.uninstall()
            (pr.pa_home, pr.REMINDERS_FILE, pr.INFLIGHT_FILE, pr.DLQ_FILE,
             pr.PENDING_RESUME_FILE, pr.LIVENESS_FILE, pr._pid_is_alive, pr.send_reminder_card) = saved
            for k, v in env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v


def run_plan(h, name, plan):
    """Execute one kill plan from a fresh scenario copy and assert the properties."""
    sc = SCENARIOS[name]
    h.reset(sc)
    for kill in plan:
        h.tick(kill_at=kill)
    ticks = h.settle()
    check(h, name, sc, plan, ticks)


def _count_writes(h, scenario):
    h.reset(scenario)
    h.tick()
    return h.writes


def _sweep(h, name, plans):
    failures = []
    for plan in plans:
        try:
            run_plan(h, name, plan)
        except AssertionError as e:
            failures.append(str(e))
    assert not failures, f"{len(failures)} failing plans; first: {failures[0]}"


def single_plans(h, name):
    n = _count_writes(h, SCENARIOS[name])
    assert n >= 1
    return [[(k, m)] for k in range(1, n + 1) for m in ("before", "after")]


def double_plans(h, name):
    sc = SCENARIOS[name]
    plans = []
    for first in single_plans(h, name):
        h.reset(sc)
        killed = h.tick(kill_at=first[0])
        assert killed is False, f"{name} kill {first} did not fire"
        h.tick()
        for j in range(1, h.writes + 1):
            for m in ("before", "after"):
                plans.append([first[0], (j, m)])
    return plans


@pytest.mark.parametrize("name", list(SCENARIOS))
def test_single_kill_every_write(harness, name):
    _sweep(harness, name, single_plans(harness, name))


@pytest.mark.parametrize("name", TWO_KILL_SCENARIOS)
def test_two_kills_every_write_pair(harness, name):
    _sweep(harness, name, double_plans(harness, name))


@pytest.mark.skipif(not os.environ.get("PR_LIST_FAILURES"), reason="diagnostic only")
def test_list_all_failures(harness):
    out = []
    for name in SCENARIOS:
        for plan in single_plans(harness, name) + double_plans(harness, name):
            try:
                run_plan(harness, name, plan)
            except AssertionError as e:
                out.append((name, plan, str(e).splitlines()[0]))
    with open(os.environ["PR_LIST_FAILURES"], "w", encoding="utf-8") as f:
        for o in out:
            f.write(repr(o) + chr(10))
