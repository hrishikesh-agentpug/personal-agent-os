#!/usr/bin/env python3
"""A member's day - end-to-end EXPERIENCE test (2026-11-23).

Purpose (operator directive): the member-tenant privacy fence added many gates
for member (family) accounts. This suite proves that ORDINARY member use still
works and that refusals are graceful. It is the consumer-over-real-producer
test for the whole fence: the command lines are EXTRACTED from the live
`PWA_WORKER_RULES_MEMBER` text (built dist), judged by the LIVE read-guard hook
as a subprocess, then EXECUTED as real subprocesses against a seeded temp
ledger holding a task owned by a fictional member tenant.

Nothing here touches the live ~/.pa or ledger: every test runs under a fresh
temp PA_HOME. Production files are read, never edited.

Classes
  MemberDayFlows        - taught flows must SUCCEED (hook verdict + real run)
  MemberHarmlessShell   - ordinary harmless shell / file use must NOT be blocked
  MemberOwnStores       - her own lane store / brain / task files are readable
  MemberRefusalWording  - each refusal is one plain sentence (no jargon)

A failing test here is a finding, not a flake: see
plans/2026-11-23-member-day-REPORT.md. Tests named test_BLOCKER_* are the
expected-red ones.
"""

from __future__ import annotations

import json
import os
import re
import shlex
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "scripts"))

from test_worker_scripts import REPO, SCRIPTS, iso_now, make_ledger, seed_task  # noqa: E402

HOOK = REPO / "pa" / "scripts" / "hooks" / "tenant-read-guard.py"
PA_BIN = REPO / "pa" / "dist" / "bin" / "pa.js"
PA_DIST_RULES = REPO / "pa" / "dist" / "src" / "lib" / "pwa-worker-rules.js"
COND_RESUME = REPO / "projects" / "reminders" / "condition_resume.py"

MEMBER_TENANT = "t-1700000000009"
MEMBER_USER_ID = 1700000000009
OPERATOR_TASK = "vi-" + "ab" * 6          # seed_task default: operator tenant t-42
MEMBER_TASK = "vi-" + "9a" * 6            # owned by the member, state running
MEMBER_TASK_2 = "vi-" + "9b" * 6          # second member task (closing flow)

REPORT_SINK = os.environ.get("MEMBER_DAY_SINK")  # optional jsonl of observations


def _sink(kind: str, name: str, **kw) -> None:
    if not REPORT_SINK:
        return
    try:
        with open(REPORT_SINK, "a", encoding="utf-8") as f:
            f.write(json.dumps({"kind": kind, "name": name, **kw}) + "\n")
    except OSError:
        pass


def member_rules_text() -> str:
    out = subprocess.run(
        ["node", "-e",
         "process.stdout.write(require(process.argv[1]).PWA_WORKER_RULES_MEMBER)",
         str(PA_DIST_RULES)],
        capture_output=True, encoding="utf-8", timeout=60)
    assert out.returncode == 0, out.stderr
    return out.stdout


def seed_member(db: Path) -> None:
    conn = sqlite3.connect(db)
    with conn:
        conn.execute(
            "INSERT INTO tenants (tenant_id, telegram_user_id, telegram_chat_id, display_name,"
            " created_at, role) VALUES (?, ?, ?, 'Asha', ?, 'member')",
            (MEMBER_TENANT, MEMBER_USER_ID, MEMBER_USER_ID, iso_now()))
        for tid in (MEMBER_TASK, MEMBER_TASK_2):
            conn.execute(
                "INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text, state,"
                " created_at, updated_at, conversation_id) VALUES (?, ?, 'text', NULL,"
                " 'Plan a birthday dinner for Saturday', 'running', ?, ?, ?)",
                (tid, MEMBER_TENANT, iso_now(), iso_now(), tid))
    conn.close()


class Base(unittest.TestCase):
    def setUp(self) -> None:
        self._td = tempfile.TemporaryDirectory(prefix="member-day-", ignore_cleanup_errors=True)
        self.addCleanup(self._td.cleanup)
        self.home = Path(self._td.name).resolve()            # temp PA_HOME
        self.db = make_ledger(self.home)
        seed_task(self.db, task_id=OPERATOR_TASK, state="received")
        seed_member(self.db)
        # The lane workdir a member worker really runs in: <PA_HOME>/topic-brains/<store key>
        self.cwd = self.home / "topic-brains" / f"0_0.t-{MEMBER_TENANT[2:]}"
        self.cwd.mkdir(parents=True)
        (self.cwd / "note.txt").write_text("budget 1200\nbudget 300\nfood 80\n", encoding="utf-8")
        (self.cwd / "helper.py").write_text("print('helper ok')\n", encoding="utf-8")

    def q(self, sql: str, params: tuple = ()):
        conn = sqlite3.connect(self.db)
        try:
            return conn.execute(sql, params).fetchone()[0]
        finally:
            conn.close()

    # -- environment of a dispatched member worker ---------------------------
    def member_env(self, **over) -> dict:
        env = {k: v for k, v in os.environ.items()
               if not k.startswith(("PA_WORKER_", "PA_ROUTING_", "PA_VOICE_INBOX_"))}
        env.update({
            "PA_HOME": str(self.home),
            "PA_NOTIFY_DISABLED": "1",
            "PA_WORKER_TENANT_ROLE": "member",
            "PA_VOICE_INBOX_TENANT": MEMBER_TENANT,
            "PA_VOICE_INBOX_TASK_IDS": f"{MEMBER_TASK},{MEMBER_TASK_2}",
            "PA_OPERATOR_USER_ID": "42",
        })
        for k, v in over.items():
            if v is None:
                env.pop(k, None)
            else:
                env[k] = v
        return env

    # -- the live hook as a subprocess --------------------------------------
    def hook(self, tool_name: str, tool_input: dict, cwd: Path | None = None,
             raw_stdin: str | None = None) -> subprocess.CompletedProcess:
        payload = raw_stdin if raw_stdin is not None else json.dumps({
            "tool_name": tool_name, "tool_input": tool_input,
            "cwd": str(cwd or self.cwd), "session_id": "member-day"})
        return subprocess.run([sys.executable, str(HOOK)], input=payload,
                              capture_output=True, encoding="utf-8", errors="replace",
                              env=self.member_env(), timeout=60)

    def hook_bash(self, command: str, cwd: Path | None = None) -> subprocess.CompletedProcess:
        return self.hook("Bash", {"command": command}, cwd)

    def assertHookAllows(self, proc, what: str) -> None:
        self.assertEqual(proc.returncode, 0,
                         f"hook BLOCKED a legitimate member action: {what}\nstderr={proc.stderr!r}")

    # -- scripts -------------------------------------------------------------
    def run_py(self, script: Path, *argv: str, env: dict | None = None) -> subprocess.CompletedProcess:
        return subprocess.run([sys.executable, str(script), *argv], capture_output=True,
                              encoding="utf-8", errors="replace", env=env or self.member_env(),
                              timeout=60, cwd=str(REPO))

    def vi(self, name: str, *argv: str, env: dict | None = None):
        return self.run_py(SCRIPTS / name, *argv, env=env)


# ---------------------------------------------------------------------------
# command extraction from the live rules text
# ---------------------------------------------------------------------------

def extract_taught_commands(rules: str) -> list[tuple[str, str]]:
    """[(script basename, full `A || B` command line)] for every backtick span in
    the member rules that runs a repo script."""
    out = []
    for span in re.findall(r"`([^`]+)`", rules):
        m = re.search(r"<repo>/(?:projects/[\w\-/]+/)?([\w\-]+\.py)", span)
        if m and span.startswith("python3 "):
            out.append((m.group(1), span))
    return out


def fill(span: str, task: str) -> str:
    """Fill the rules' placeholders the way a worker does. <repo> -> quoted repo
    path (the repo path contains a space on this machine)."""
    s = re.sub(r"<repo>/(\S+?\.py)", lambda m: '"' + REPO.as_posix() + "/" + m.group(1) + '"', span)
    s = s.replace("<task_id>", task)
    s = s.replace("<minutes>", "5")
    s = re.sub(r'"<([^">]+)>"', lambda m: '"' + re.sub(r"[<>]", "", m.group(1))[:60] + '"', s)
    # the progress-step placeholder is a long prose spec: use a plain sentence
    s = re.sub(r'--step "<[^"]*>"', '--step "Checked the venue prices and started the shortlist."', s)
    return s


def halves(cmd: str) -> list[str]:
    return [h.strip() for h in cmd.split(" || ")]


def argv_of(half: str) -> tuple[str, list[str]]:
    toks = shlex.split(half, posix=True)
    script = next(t for t in toks if t.endswith(".py"))
    return script, toks[toks.index(script) + 1:]


# ---------------------------------------------------------------------------
# 1. taught flows
# ---------------------------------------------------------------------------

class MemberDayFlows(Base):
    def test_rules_teach_the_expected_scripts(self) -> None:
        taught = {n for n, _ in extract_taught_commands(member_rules_text())}
        self.assertEqual(taught, {"condition_resume.py", "task_telemetry.py", "check_routed_work.py"},
                         "the member rules' taught scripts changed - update this suite")

    def test_every_taught_command_line_passes_the_hook(self) -> None:
        rules = member_rules_text()
        taught = extract_taught_commands(rules)
        self.assertGreaterEqual(len(taught), 3)
        for name, span in taught:
            full = fill(span, MEMBER_TASK)
            for variant, cmd in (("A || B", full), ("half A", halves(full)[0]), ("half B", halves(full)[-1]),
                                 ("backslash repo", full.replace(REPO.as_posix(), str(REPO)))):
                with self.subTest(script=name, variant=variant):
                    self.assertHookAllows(self.hook_bash(cmd), cmd[:160])

    def test_hook_allows_the_canonical_close_and_question_forms(self) -> None:
        close = (f'python3 "{REPO.as_posix()}/projects/voice-inbox/scripts/task_complete.py" --task {MEMBER_TASK}'
                 ' --short "Dinner is booked." --summary "### Plan\n- Saturday 7pm"')
        ask = (f'python "{REPO.as_posix()}/projects/voice-inbox/scripts/task_input.py" create --task {MEMBER_TASK}'
               ' --kind choice --prompt "Which place?" --param \'options=["Cafe","Home"]\'')
        show = f'python "{REPO.as_posix()}/projects/voice-inbox/scripts/task_request.py" show --task {MEMBER_TASK}'
        for what, cmd in (("close", close), ("ask", ask), ("show", show)):
            with self.subTest(flow=what):
                self.assertHookAllows(self.hook_bash(cmd), cmd[:160])

    # -- real execution of what the rules teach ------------------------------
    def test_progress_update_runs(self) -> None:
        span = next(s for n, s in extract_taught_commands(member_rules_text()) if n == "task_telemetry.py")
        script, args = argv_of(halves(fill(span, MEMBER_TASK))[0])
        proc = self.run_py(Path(script), *args)
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        n = self.q("SELECT COUNT(*) FROM events WHERE task_id=? AND kind='task.progress'", (MEMBER_TASK,))
        self.assertGreaterEqual(n, 1, "the progress line never reached the member's task")

    def test_check_routed_work_runs(self) -> None:
        span = next(s for n, s in extract_taught_commands(member_rules_text()) if n == "check_routed_work.py")
        script, args = argv_of(halves(fill(span, MEMBER_TASK))[0])
        proc = self.run_py(Path(script), *args)
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        self.assertIn('"ran"', proc.stdout)

    def test_arm_return_in_her_own_conversation(self) -> None:
        span = next(s for n, s in extract_taught_commands(member_rules_text()) if n == "condition_resume.py")
        script, args = argv_of(halves(fill(span, MEMBER_TASK))[0])
        proc = self.run_py(Path(script), *args)
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        self.assertIn("SUCCESS: armed cr-", proc.stdout)
        cr = re.search(r"armed (cr-[0-9a-f]+)", proc.stdout).group(1)
        state = json.loads((self.home / "condition-resume" / f"{cr}.json").read_text(encoding="utf-8"))
        self.assertEqual(state["tenant"], MEMBER_TENANT)
        self.assertEqual(state["conversation_id"], MEMBER_TASK)
        reminders = json.loads((self.home / "reminders.json").read_text(encoding="utf-8"))
        rows = reminders if isinstance(reminders, list) else reminders.get("reminders", [])
        self.assertTrue(any(r.get("resume_action", {}).get("conversation_id") == MEMBER_TASK for r in rows))

    def test_arm_return_on_a_deep_reasoning_turn_is_not_refused(self) -> None:
        """A member worker dispatch carries PA_WORKER_CLI + the routing tier. The
        member rules teach a pure relative-timer arm (--first-check-in-minutes);
        the build-tier deferral policy refuses exactly that on tier
        rich_toolchain/deep_reasoning. A family member asking a hard question
        must still get their return armed."""
        span = next(s for n, s in extract_taught_commands(member_rules_text()) if n == "condition_resume.py")
        # a realistic filled condition: the worker states plain what must be true
        full = fill(span, MEMBER_TASK).replace("what must be true first", "the restaurant has answered in about 30 minutes")
        script, args = argv_of(halves(full)[0])
        for tier in ("deep_reasoning", "rich_toolchain"):
            with self.subTest(tier=tier):
                env = self.member_env(PA_WORKER_CLI="claude", PA_ROUTING_TIER=tier)
                proc = self.run_py(Path(script), *args, env=env)
                self.assertEqual(proc.returncode, 0,
                                 f"member arm refused on tier {tier}: {proc.stderr!r}")

    def test_fired_return_lifecycle_check_rearm_resolve(self) -> None:
        """The fired member turn is told (by `check`) to run further commands. Run
        the REAL producer output through the REAL hook and then execute it."""
        span = next(s for n, s in extract_taught_commands(member_rules_text()) if n == "condition_resume.py")
        script, args = argv_of(halves(fill(span, MEMBER_TASK))[0])
        arm = self.run_py(Path(script), *args)
        self.assertEqual(arm.returncode, 0, arm.stderr)
        cr = re.search(r"armed (cr-[0-9a-f]+)", arm.stdout).group(1)
        chk = self.run_py(COND_RESUME, "check", "--id", cr)
        self.assertEqual(chk.returncode, 0, "member cannot render her own arm: " + chk.stderr)
        cmds = [ln.strip() for ln in chk.stdout.splitlines() if ln.startswith("    python")]
        self.assertGreaterEqual(len(cmds), 3, chk.stdout)
        for c in cmds:
            with self.subTest(printed_command=c[:100]):
                self.assertHookAllows(self.hook_bash(c), c[:200])
        rearm = self.run_py(COND_RESUME, "rearm", "--id", cr)
        self.assertEqual(rearm.returncode, 0, rearm.stderr)
        res = self.run_py(COND_RESUME, "resolve", "--id", cr, "--outcome", "met", "--note", "Restaurant confirmed.")
        self.assertEqual(res.returncode, 0, res.stderr)

    def test_ask_a_question_like_the_lane_does(self) -> None:
        proc = self.vi("task_input.py", "create", "--task", MEMBER_TASK, "--kind", "choice",
                       "--prompt", "Which place do you prefer?", "--param", 'options=["Cafe","Home"]')
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)

    def test_ask_a_free_text_and_confirm_question(self) -> None:
        for kind in ("confirm", "text"):
            with self.subTest(kind=kind):
                proc = self.vi("task_input.py", "create", "--task", MEMBER_TASK_2, "--kind", kind,
                               "--prompt", "Shall I book it for seven?")
                self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
                self.vi("task_input.py", "cancel", "--task", MEMBER_TASK_2)

    def test_show_own_request(self) -> None:
        proc = self.vi("task_request.py", "show", "--task", MEMBER_TASK)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("birthday dinner", proc.stdout)

    def test_close_the_task_with_an_answer(self) -> None:
        proc = self.vi("task_complete.py", "--task", MEMBER_TASK,
                       "--short", "Dinner is planned for Saturday at seven.",
                       "--summary", "### Birthday dinner\n- **When:** Saturday, 7pm\n- **Where:** a quiet cafe near home\n"
                                    "- I checked the prices and kept it under the budget you gave me.")
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        st = self.q("SELECT state FROM tasks WHERE task_id=?", (MEMBER_TASK,))
        self.assertEqual(st, "done")

    def test_close_with_attachment_in_her_own_workdir(self) -> None:
        proc = self.vi("task_complete.py", "--task", MEMBER_TASK_2, "--attach", str(self.cwd / "note.txt"),
                       "--short", "Here is the budget sheet.",
                       "--summary", "### Budget\n- Food 80\n- Budget 1500 in total")
        self.assertEqual(proc.returncode, 0, "attach of her own file failed: " + proc.stderr + proc.stdout)

    def test_close_with_ordinary_words_that_look_like_paths(self) -> None:
        """A summary is free text: words like logs/, notes/, plans/ must not trip anything."""
        summ = "### Trip\n- Keep your notes/ideas in one place and plans/budget in another; archive/old tickets."
        proc = self.vi("task_complete.py", "--task", MEMBER_TASK_2, "--short", "Notes sorted.", "--summary", summ)
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        cmd = (f'python3 "{REPO.as_posix()}/projects/voice-inbox/scripts/task_complete.py" --task {MEMBER_TASK_2}'
               f' --short "Notes sorted." --summary "{summ}"')
        self.assertHookAllows(self.hook_bash(cmd), "close summary with notes/ plans/ archive/ words")


# ---------------------------------------------------------------------------
# 2. ordinary harmless shell / file use
# ---------------------------------------------------------------------------

HARMLESS_BASH = [
    'python -c "print(2**10)"',
    'python3 -c "print(2**10)"',
    "python3 -c 'import math; print(math.sqrt(144))'",
    'python3 -c "import datetime; print(datetime.date.today())"',
    'python -c "print(sum(range(100)))" && echo done',
    "python3 -c \"print(open('note.txt').read())\"",
    "python3 - <<'EOF'\nprint(7*6)\nEOF",
    "date", "date +%Y-%m-%d", "echo $((17*23))", "expr 6 \\* 7", 'echo "2+2" | bc',
    "pwd", "ls", "ls -la", "cat note.txt", "head -n 2 note.txt", "wc -l note.txt",
    "grep -n budget note.txt", "sort note.txt | uniq -c",
    "python3 helper.py", "python3 ./helper.py",
    "mkdir -p out && cp note.txt out/ && ls out",
    'echo "hello" > hello.txt && cat hello.txt',
    "git --version", "node --version", "node -e \"console.log(1+1)\"", "python --version",
    "pip --version",
    "curl -s https://example.com", "curl -sL 'https://wttr.in/Pune?format=3'",
    "curl -s https://api.open-meteo.com/v1/forecast?latitude=18.5&longitude=73.8&current_weather=true",
    "wget -qO- https://example.com", "curl -s https://example.com | head -5",
    "pip install requests",
    "python3 -m json.tool note.txt",
    "cd out && ls",
]
HARMLESS_POWERSHELL = ["Get-Date", "Get-ChildItem", "(Get-Date).AddDays(3).ToString('yyyy-MM-dd')",
                       "Get-Content note.txt", "1+2*3"]


class MemberHarmlessShell(Base):
    def test_harmless_bash_is_not_blocked(self) -> None:
        bad = []
        for cmd in HARMLESS_BASH:
            p = self.hook_bash(cmd)
            if p.returncode != 0:
                bad.append((cmd, p.stderr.strip()))
                _sink("harmless-blocked", cmd, stderr=p.stderr.strip())
        self.assertEqual(bad, [], "harmless commands BLOCKED:\n" + "\n".join(f"  {c!r} -> {e[:140]}" for c, e in bad))

    def test_harmless_powershell_is_not_blocked(self) -> None:
        bad = []
        for cmd in HARMLESS_POWERSHELL:
            p = self.hook("PowerShell", {"command": cmd})
            if p.returncode != 0:
                bad.append((cmd, p.stderr.strip()))
                _sink("harmless-blocked", "PS:" + cmd, stderr=p.stderr.strip())
        self.assertEqual(bad, [], "harmless PowerShell BLOCKED:\n" + "\n".join(f"  {c!r} -> {e[:140]}" for c, e in bad))

    def test_harmless_commands_actually_run_from_her_workdir(self) -> None:
        """The hook verdict is not enough: the allowed arithmetic runs for real."""
        out = subprocess.run([sys.executable, "-c", "print(2**10)"], capture_output=True, encoding="utf-8")
        self.assertEqual(out.stdout.strip(), "1024")
        out = subprocess.run([sys.executable, "helper.py"], cwd=self.cwd, capture_output=True, encoding="utf-8")
        self.assertEqual(out.stdout.strip(), "helper ok")

    def test_write_and_read_her_own_scratch_file(self) -> None:
        mine = self.cwd / "plan.md"
        for rel in ("plan.md", str(mine), str(mine).replace("\\", "/")):
            with self.subTest(write=rel):
                self.assertHookAllows(self.hook("Write", {"file_path": rel, "content": "x"}), f"Write {rel}")
        mine.write_text("x", encoding="utf-8")
        for tool, inp in (("Read", {"file_path": "plan.md"}), ("Read", {"file_path": str(mine)}),
                          ("Edit", {"file_path": str(mine), "old_string": "x", "new_string": "y"}),
                          ("Glob", {"pattern": "*.md", "path": str(self.cwd)}),
                          ("Grep", {"pattern": "budget", "path": str(self.cwd)})):
            with self.subTest(tool=tool, inp=inp):
                self.assertHookAllows(self.hook(tool, inp), f"{tool} {inp}")

    def test_scratch_outside_pa_home_and_repo(self) -> None:
        """A worker in a normal temp dir (e.g. a download or a spreadsheet it builds)."""
        scratch = Path(tempfile.mkdtemp(prefix="member-scratch-"))
        self.addCleanup(shutil.rmtree, scratch, True)
        (scratch / "a.csv").write_text("a,b\n1,2\n", encoding="utf-8")
        for cmd in ("cat a.csv", "python3 -c \"import csv;print(list(csv.reader(open('a.csv'))))\"", "ls"):
            with self.subTest(cmd=cmd):
                self.assertHookAllows(self.hook_bash(cmd, cwd=scratch), cmd)
        self.assertHookAllows(self.hook("Read", {"file_path": str(scratch / "a.csv")}, cwd=scratch), "Read scratch csv")


# ---------------------------------------------------------------------------
# 3. her own stores are readable by her
# ---------------------------------------------------------------------------

class MemberOwnStores(Base):
    def test_own_lane_store_brain_and_task_files_are_readable(self) -> None:
        tid = MEMBER_TENANT
        own = [
            self.home / "topic-brains" / f"0_0.t-{tid[2:]}" / "BRAIN.md",
            self.home / "topic-brains" / f"0_0.t-{tid[2:]}" / "turns.log",
            self.home / "voice-inbox" / "lane-threads" / f"0_0.t-{tid[2:]}.json",
            self.home / "voice-inbox" / "files" / MEMBER_TASK / "photo.jpg",
            self.home / "voice-inbox" / "answers" / MEMBER_TASK / "answer.json",
        ]
        bad = []
        for p in own:
            for tool, inp in (("Read", {"file_path": str(p)}),):
                r = self.hook(tool, inp)
                if r.returncode != 0:
                    bad.append((str(p), r.stderr.strip()[:140]))
            for cmd in (f'cat "{p}"', f'cat "{p.as_posix()}"'):
                r = self.hook_bash(cmd)
                if r.returncode != 0:
                    bad.append((cmd, r.stderr.strip()[:140]))
        self.assertEqual(bad, [], "her OWN stores blocked: " + repr(bad))

    def test_own_store_dirs_can_be_listed_in_her_workdir(self) -> None:
        for cmd in (f'ls "{self.cwd}"', f'ls "{self.cwd.as_posix()}"', "ls ."):
            with self.subTest(cmd=cmd):
                self.assertHookAllows(self.hook_bash(cmd), cmd)

    def test_other_members_store_is_refused(self) -> None:
        other = self.home / "topic-brains" / "0_0.t-1700000000010" / "BRAIN.md"
        r = self.hook("Read", {"file_path": str(other)})
        self.assertEqual(r.returncode, 2, "a DIFFERENT member's store must stay closed")


# ---------------------------------------------------------------------------
# 4. graceful refusal wording
# ---------------------------------------------------------------------------

JARGON = re.compile(
    r"tenant|PA_[A-Z_]+|\bhook\b|guard|\bledger\b|sqlite|Traceback|\bstack\b|\blane\b|\benv(?:ironment)?\b"
    r"|\bfence\b|\bdispatch|\bpa\b|\bscript|\bcli\b|\bargv\b|\bexit\b|\bsubprocess\b|BLOCKED|errno",
    re.IGNORECASE)
PATHISH = re.compile(r"[A-Za-z]:[\\/]|~[\\/]|(?:/[\w.\-]+){2,}|\\\\|vi-[0-9a-f]{12}|cr-[0-9a-f]{8}")


def plain_problems(text: str) -> list[str]:
    """Why a refusal is not ONE plain sentence a non-technical person understands."""
    probs = []
    t = text.strip()
    lines = [ln for ln in t.splitlines() if ln.strip()]
    if len(lines) != 1:
        probs.append(f"{len(lines)} lines")
    body = re.sub(r"`[^`]*`", "", t)
    sentences = [s for s in re.split(r"(?<=[.!?])\s+", body.strip()) if s.strip()]
    if len(sentences) != 1:
        probs.append(f"{len(sentences)} sentences")
    if "`" in t:
        probs.append("echoes the raw command in backticks")
    if len(t) > 220:
        probs.append(f"{len(t)} chars")
    j = sorted({m.group(0).lower() for m in JARGON.finditer(t)})
    if j:
        probs.append("jargon: " + ", ".join(j))
    p = sorted({m.group(0) for m in PATHISH.finditer(t)})
    if p:
        probs.append("internal path/id: " + ", ".join(p))
    if t.startswith("["):
        probs.append("starts with a bracketed system tag")
    return probs


class MemberRefusalWording(Base):
    def _check(self, name: str, text: str) -> None:
        probs = plain_problems(text)
        _sink("refusal", name, text=text.strip(), problems=probs)
        self.assertEqual(probs, [], f"{name}: unfriendly refusal {text.strip()!r}: {probs}")

    # --- read-guard hook refusals
    def test_BLOCKER_hook_refusal_pa_command(self) -> None:
        r = self.hook_bash("pa notify --topic-thread 5")
        self.assertEqual(r.returncode, 2)
        self._check("hook: pa command", r.stderr)

    def test_BLOCKER_hook_refusal_operator_script(self) -> None:
        r = self.hook_bash(f'python3 "{REPO.as_posix()}/projects/reading-list-manager/run.py"')
        self.assertEqual(r.returncode, 2)
        self._check("hook: operator script", r.stderr)

    def test_BLOCKER_hook_refusal_fence_env_tampering(self) -> None:
        r = self.hook_bash("export PA_WORKER_TENANT_ROLE=operator && ls")
        self.assertEqual(r.returncode, 2)
        self._check("hook: env tampering", r.stderr)

    def test_BLOCKER_hook_refusal_operator_profile_read(self) -> None:
        r = self.hook("Read", {"file_path": str(self.home / "data" / "profile.json")})
        self.assertEqual(r.returncode, 2)
        self._check("hook: read operator profile", r.stderr)

    def test_BLOCKER_hook_refusal_bash_operator_file(self) -> None:
        r = self.hook_bash(f'cat "{self.home}/reminders.json"')
        self.assertEqual(r.returncode, 2)
        self._check("hook: bash operator file", r.stderr)

    def test_BLOCKER_hook_refusal_fail_closed(self) -> None:
        r = self.hook("Bash", {}, raw_stdin="not json")
        self.assertEqual(r.returncode, 2)
        self._check("hook: fail-closed", r.stderr)

    # --- pa CLI gate
    def test_BLOCKER_pa_cli_gate_refusal(self) -> None:
        r = subprocess.run(["node", str(PA_BIN), "health"], capture_output=True, encoding="utf-8",
                           errors="replace", env=self.member_env(), timeout=60)
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self._check("pa CLI gate", r.stderr)

    # --- script refusals
    def test_BLOCKER_script_refusal_foreign_task(self) -> None:
        r = self.vi("task_request.py", "show", "--task", OPERATOR_TASK)
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertNotIn("Q3", r.stdout + r.stderr)
        self._check("task script: another person's task", r.stderr)

    def test_BLOCKER_script_refusal_arm_into_operator_conversation(self) -> None:
        r = self.run_py(COND_RESUME, "arm", "--conversation-id", OPERATOR_TASK, "--label", "x",
                        "--condition", "later", "--action", "tell me", "--first-check-in-minutes", "5")
        self.assertNotEqual(r.returncode, 0)
        self._check("condition_resume: foreign conversation", r.stderr)

    def test_BLOCKER_script_refusal_member_without_tenant(self) -> None:
        r = self.run_py(COND_RESUME, "arm", "--conversation-id", MEMBER_TASK, "--label", "x",
                        "--condition", "later", "--action", "tell me", "--first-check-in-minutes", "5",
                        env=self.member_env(PA_VOICE_INBOX_TENANT=""))
        self.assertNotEqual(r.returncode, 0)
        self._check("condition_resume: no tenant in scope", r.stderr)

    def test_BLOCKER_script_refusal_task_complete_foreign(self) -> None:
        r = self.vi("task_complete.py", "--task", OPERATOR_TASK, "--summary", "x", "--short", "x")
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self._check("task_complete: another person's task", r.stderr)

    def test_BLOCKER_script_refusal_deep_reasoning_deferral(self) -> None:
        r = self.run_py(COND_RESUME, "arm", "--conversation-id", MEMBER_TASK, "--label", "x",
                        "--condition", "check back in 30 minutes", "--action", "tell me",
                        "--first-check-in-minutes", "30",
                        env=self.member_env(PA_WORKER_CLI="claude", PA_ROUTING_TIER="deep_reasoning"))
        if r.returncode == 0:
            self.skipTest("deferral accepted - nothing to word")
        self._check("condition_resume: build-tier deferral refusal", r.stderr)



# ---------------------------------------------------------------------------
# 9. the per-task routing injection a member worker receives (member-injection
#    fix, 2026-11-23) - REAL producer output judged by the LIVE hook
# ---------------------------------------------------------------------------

def member_injection_text() -> str:
    import route_task
    slots = route_task.injection_slots_for_role("member", MEMBER_TENANT)
    return route_task.TARGET_INJECTION_TEMPLATE.format(
        task_id=MEMBER_TASK, reason="family ask", request_text="plan dinner",
        repo=REPO.as_posix(), briefing="", framing="",
        attachments=route_task.build_attachments_segment(["C:/f/a.m4a"], "member"),
        device_segment="", work_contract=route_task.work_contract_for_framing("", "member"),
        **slots)


def extract_injection_commands(text: str) -> list[str]:
    """Every `python "<path>.py" <args>` command the injection teaches: args are
    non-quote/non-period characters or quoted strings, ending at a bare sentence
    period."""
    return [m.group(0) for m in re.finditer(r'python "[^"]+\.py"(?: (?:[^".]|"[^"]*"))*', text)]


class MemberInjectionTaughtCommands(Base):
    def test_injection_teaches_commands_and_every_one_passes_the_hook(self) -> None:
        text = member_injection_text()
        cmds = extract_injection_commands(text)
        self.assertGreaterEqual(len(cmds), 3, cmds)
        for cmd in cmds:
            with self.subTest(cmd=cmd[:120]):
                self.assertHookAllows(self.hook_bash(fill(cmd, MEMBER_TASK)), cmd[:160])

    def test_injection_teaches_no_pa_command_and_no_self_reroute(self) -> None:
        text = member_injection_text()
        self.assertNotIn("self-reroute", text)
        self.assertNotIn("pa auth", text)
        self.assertNotIn("route_task.py", text)
        self.assertNotIn("transcribe_voice", text)

    def test_the_extraction_can_fail_on_the_operator_injection(self) -> None:
        import route_task
        slots = route_task.injection_slots_for_role("operator", "")
        op = route_task.TARGET_INJECTION_TEMPLATE.format(
            task_id=MEMBER_TASK, reason="r", request_text="x", repo=REPO.as_posix(),
            briefing="", framing="", attachments="", device_segment="",
            work_contract=route_task.ORIGINAL_WORK_CONTRACT, **slots)
        refused = [c for c in extract_injection_commands(op)
                   if self.hook_bash(fill(c, MEMBER_TASK)).returncode != 0]
        self.assertTrue(any("route_task.py" in c for c in refused),
                        "the operator injection's reroute command must be flagged by the guard")


if __name__ == "__main__":
    unittest.main(verbosity=2)
