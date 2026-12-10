"""Unit tests for pa/scripts/git-hooks/pre-push-pii-guard (AI-094, AI-097).

Migrated 2026-07-22 along with the guard itself: the semantic layer moved from
Gemini to agy (Antigravity CLI), and the pre-push (interactive) mode's failure
policy moved from fail-open to fail-CLOSED when that layer cannot render a
verdict. `--full` (the scheduled weekly audit) deliberately KEEPS fail-open —
see TestFullAuditLlmGuards and the guard's own module docstring for why that
asymmetry is intentional, not an oversight.
"""
from __future__ import annotations

import ast
import contextlib
import glob
import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import patch, MagicMock

GUARD_PATH = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "git-hooks", "pre-push-pii-guard",
)
spec = importlib.util.spec_from_loader("pii_guard", loader=None)
guard = importlib.util.module_from_spec(spec)
guard.__file__ = GUARD_PATH  # brief 01: _piece_list resolves its tools root from __file__
with open(GUARD_PATH, encoding="utf-8") as f:
    code = f.read()
exec(compile(code.replace('if __name__ == "__main__":', 'if False:'), GUARD_PATH, "exec"), guard.__dict__)

# Module-level safety net: prevent ANY real zclaude API call during tests.
# Tests that exercise zclaude_check directly mock _run_agy or
# resolve_zclaude_argv themselves; this default ensures tests that reach
# main()/full_audit() via the agy-failure fallback path never invoke the
# real zclaude binary (which would hang on a 150s timeout against api.z.ai).
_original_resolve_zclaude = guard.resolve_zclaude_argv
guard.resolve_zclaude_argv = lambda *a, **kw: None


class TestResolveAgyArgv(unittest.TestCase):
    """Was TestResolveGeminiArgv — same cases, AGY_CMD/'agy' instead of
    GEMINI_CMD/'gemini'. Order is unchanged: $AGY_CMD env, then 'agy' on
    PATH, then AGY_CMD in ~/.pa/secrets.env (AI-097: git hooks inherit a
    minimal environment)."""

    def test_env_var_plain_binary(self):
        with patch.dict(os.environ, {"AGY_CMD": "/usr/bin/agy"}):
            self.assertEqual(guard.resolve_agy_argv(), ["/usr/bin/agy"])

    def test_env_var_cmd_shim_gets_cmd_interpreter(self):
        """The AI-094 bug: .cmd shims can't be exec'd directly by subprocess."""
        with patch.dict(os.environ, {"AGY_CMD": r"C:\example-shim\agy.cmd"}):
            self.assertEqual(guard.resolve_agy_argv(), ["cmd", "/c", r"C:\example-shim\agy.cmd"])

    def test_bat_shim_also_wrapped(self):
        with patch.dict(os.environ, {"AGY_CMD": "agy.BAT"}):
            self.assertEqual(guard.resolve_agy_argv(), ["cmd", "/c", "agy.BAT"])

    def test_falls_back_to_path_lookup(self):
        env = {k: v for k, v in os.environ.items() if k != "AGY_CMD"}
        with patch.dict(os.environ, env, clear=True):
            with patch.object(guard.shutil, "which", return_value=None):
                with patch.object(guard, "_load_secrets", return_value={}):
                    self.assertIsNone(guard.resolve_agy_argv())
            with patch.object(guard.shutil, "which", return_value="/opt/agy"):
                with patch.object(guard, "_load_secrets", return_value={}):
                    self.assertEqual(guard.resolve_agy_argv(), ["/opt/agy"])

    def test_falls_back_to_secrets_env_when_path_lookup_fails(self):
        """AI-097: git hooks run with a minimal env — AGY_CMD is set in
        ~/.pa/secrets.env but not exported into the hook's process env. The
        hook must consult secrets.env before giving up, same as
        projects/coding-dirs-updater/update_coding_dirs.py's reference pattern."""
        env = {k: v for k, v in os.environ.items() if k != "AGY_CMD"}
        with patch.dict(os.environ, env, clear=True):
            with patch.object(guard.shutil, "which", return_value=None):
                with patch.object(guard, "_load_secrets", return_value={"AGY_CMD": r"C:\example-shim\agy.cmd"}):
                    self.assertEqual(guard.resolve_agy_argv(), ["cmd", "/c", r"C:\example-shim\agy.cmd"])

    def test_env_var_still_wins_over_secrets_env(self):
        with patch.dict(os.environ, {"AGY_CMD": "/from/env"}):
            with patch.object(guard, "_load_secrets", return_value={"AGY_CMD": "/from/secrets/file"}):
                self.assertEqual(guard.resolve_agy_argv(), ["/from/env"])


class TestLoadSecrets(unittest.TestCase):
    def test_parses_key_value_pairs_and_ignores_comments(self):
        with tempfile.TemporaryDirectory() as tmp:
            with open(os.path.join(tmp, "secrets.env"), "w", encoding="utf-8") as f:
                f.write("# comment\nAGY_CMD=/path/to/agy\nEMPTY=\n\nQUOTED=\"value\"\n")
            with patch.object(guard, "PA_HOME", tmp):
                secrets = guard._load_secrets()
        self.assertEqual(secrets.get("AGY_CMD"), "/path/to/agy")
        self.assertEqual(secrets.get("QUOTED"), "value")

    def test_missing_file_returns_empty_dict(self):
        with tempfile.TemporaryDirectory() as tmp:
            with patch.object(guard, "PA_HOME", os.path.join(tmp, "does-not-exist")):
                self.assertEqual(guard._load_secrets(), {})


def _leaked_prompt_files():
    """Any pa-pii-guard-prompt-*.txt files currently sitting in the temp dir.
    Used to prove agy_check's temp prompt file is cleaned up on EVERY code
    path (success, timeout, unparseable-retry-exhausted) — not just the
    happy path."""
    return set(glob.glob(os.path.join(tempfile.gettempdir(), "pa-pii-guard-prompt-*.txt")))


class TestAgyCheckSturdiness(unittest.TestCase):
    """Was TestGeminiCheckSturdiness. AI-097: Windows subprocess.run() without
    an explicit encoding= defaults to the system codepage (cp1252), and a
    CLI's UTF-8 output (emoji, smart quotes) crashes a background reader
    thread with an exception that escapes agy_check()'s own try/except
    entirely (the reader thread isn't the calling thread) — a push would
    proceed, but by accident, not by the intended design. Also covers: no
    retry on a single transient failure would silently disable the layer for
    a whole push despite the module's stated 'sturdy, relied on' goal; and
    the prompt-file lifecycle introduced by the 2026-07-22 migration to
    argv-based (`-p @<file>`) prompting instead of stdin piping."""

    def test_popen_called_with_explicit_utf8_and_replace(self):
        """The encoding contract lives on _run_agy's Popen kwargs."""
        mock_proc = MagicMock()
        mock_proc.communicate.return_value = ("CLEAN", "")
        mock_proc.returncode = 0
        with patch.object(guard.subprocess, "Popen", return_value=mock_proc) as mock_popen:
            guard._run_agy(["agy", "--yolo"], 120)
        _, kwargs = mock_popen.call_args
        self.assertEqual(kwargs.get("encoding"), "utf-8")
        self.assertEqual(kwargs.get("errors"), "replace")

    def test_no_agy_binary_resolvable_fails_open_with_reason_naming_agy_cmd(self):
        with patch.object(guard, "resolve_agy_argv", return_value=None):
            is_clean, reason, ok = guard.agy_check("content", [])
        self.assertTrue(is_clean, "no binary resolvable is a layer failure, not a real CLEAN verdict")
        self.assertEqual(reason, "")
        self.assertFalse(ok, "callers must be able to tell 'no binary' from a real verdict")
        self.assertIn("AGY_CMD", guard.LLM_SKIP_REASON)

    def test_retries_once_on_timeout_then_succeeds(self):
        with patch.object(guard, "resolve_agy_argv", return_value=["agy"]):
            mock_result = MagicMock(stdout="CLEAN", returncode=0)
            with patch.object(
                guard, "_run_agy",
                side_effect=[subprocess.TimeoutExpired(cmd="agy", timeout=150), mock_result],
            ) as mock_run:
                is_clean, _, ok = guard.agy_check("content", [])
        self.assertTrue(is_clean)
        self.assertTrue(ok, "a successful retry is a REAL verdict, not fail-open")
        self.assertEqual(mock_run.call_count, 2)

    def test_fails_open_with_clear_warning_after_all_retries_exhausted(self):
        with patch.object(guard, "resolve_agy_argv", return_value=["agy"]):
            with patch.object(
                guard, "_run_agy",
                side_effect=subprocess.TimeoutExpired(cmd="agy", timeout=150),
            ) as mock_run:
                is_clean, reason, ok = guard.agy_check("content", [])
        self.assertTrue(is_clean, "the LAYER still fails open (a real verdict couldn't be produced)")
        self.assertEqual(reason, "")
        self.assertFalse(ok, "callers must be able to tell layer-failure from a real CLEAN — "
                             "main() is what turns this ok=False into a BLOCK on a push now")
        self.assertGreaterEqual(mock_run.call_count, 2, "must have actually retried, not given up on the first failure")

    def test_does_not_retry_on_a_parsed_violation(self):
        """A real VIOLATION verdict is not a transient failure — must not retry."""
        with patch.object(guard, "resolve_agy_argv", return_value=["agy"]):
            mock_result = MagicMock(stdout="VIOLATION: real name found", returncode=0)
            with patch.object(guard, "_run_agy", return_value=mock_result) as mock_run:
                is_clean, reason, ok = guard.agy_check("content", [])
        self.assertFalse(is_clean)
        self.assertTrue(ok)
        self.assertEqual(mock_run.call_count, 1)

    def test_unparseable_response_retries_once_then_gives_up(self):
        with patch.object(guard, "resolve_agy_argv", return_value=["agy"]):
            mock_result = MagicMock(stdout="uh, I'm not sure what you mean", returncode=0)
            with patch.object(guard, "_run_agy", return_value=mock_result) as mock_run:
                is_clean, reason, ok = guard.agy_check("content", [])
        self.assertTrue(is_clean, "unparseable must fail OPEN, not silently claim a clean verdict forever")
        self.assertFalse(ok)
        self.assertEqual(mock_run.call_count, 2, "an unparseable response gets exactly one retry before giving up")

    def test_prompt_file_written_and_cleaned_up_on_success(self):
        before = _leaked_prompt_files()
        with patch.object(guard, "resolve_agy_argv", return_value=["agy"]):
            mock_result = MagicMock(stdout="CLEAN", returncode=0)
            with patch.object(guard, "_run_agy", return_value=mock_result):
                guard.agy_check("content", [])
        self.assertEqual(_leaked_prompt_files() - before, set(),
                         "the temp prompt file must not survive a successful call")

    def test_prompt_file_cleaned_up_after_timeout_exhausted(self):
        before = _leaked_prompt_files()
        with patch.object(guard, "resolve_agy_argv", return_value=["agy"]):
            with patch.object(guard, "_run_agy",
                              side_effect=subprocess.TimeoutExpired(cmd="agy", timeout=150)):
                guard.agy_check("content", [])
        self.assertEqual(_leaked_prompt_files() - before, set(),
                         "the temp prompt file must not leak when every attempt times out")

    def test_prompt_file_cleaned_up_after_unparseable_retry_exhausted(self):
        before = _leaked_prompt_files()
        with patch.object(guard, "resolve_agy_argv", return_value=["agy"]):
            mock_result = MagicMock(stdout="garbage", returncode=0)
            with patch.object(guard, "_run_agy", return_value=mock_result):
                guard.agy_check("content", [])
        self.assertEqual(_leaked_prompt_files() - before, set(),
                         "the temp prompt file must not leak on the unparseable-exhausted path")

    def test_prompt_file_cleaned_up_when_no_binary_resolvable(self):
        """No _run_agy call happens at all on this path — _write_agy_prompt is
        never even reached — but assert the invariant holds regardless (no
        file should appear from this call)."""
        before = _leaked_prompt_files()
        with patch.object(guard, "resolve_agy_argv", return_value=None):
            guard.agy_check("content", [])
        self.assertEqual(_leaked_prompt_files() - before, set())


class TestWriteAgyPrompt(unittest.TestCase):
    """_write_agy_prompt is new in the 2026-07-22 migration: the prompt now
    rides in on argv (`-p @<file>`) instead of stdin, matching how
    ~/.pa/config.yaml's agy worker and worker-exec.ts already invoke agy."""

    def test_writes_prompt_content_and_returns_a_readable_path(self):
        path = guard._write_agy_prompt("scan this content for PII")
        try:
            self.assertTrue(os.path.exists(path))
            self.assertIn("pa-pii-guard-prompt-", os.path.basename(path))
            with open(path, encoding="utf-8") as f:
                self.assertEqual(f.read(), "scan this content for PII")
        finally:
            os.unlink(path)

    def test_each_call_gets_its_own_file(self):
        p1 = guard._write_agy_prompt("a")
        p2 = guard._write_agy_prompt("b")
        try:
            self.assertNotEqual(p1, p2)
        finally:
            os.unlink(p1)
            os.unlink(p2)


class TestRunAgyTreeKill(unittest.TestCase):
    """Was TestRunGeminiTreeKill. 2026-07-20 orphan leak: the resolved argv on
    Windows is `cmd /c shim.cmd`, so subprocess.run(timeout=...) killed only
    cmd.exe and orphaned the node grandchild, which busy-spun at 100% CPU
    forever (six orphans, six cores). _run_agy must kill the WHOLE tree on
    timeout — this is the single most important test in the file: a real
    spawned process tree, not a mock, must actually die."""

    def test_timeout_kills_grandchild_too(self):
        # Real-process test: wrapper (child) spawns a sleeper (grandchild) that
        # writes its own PID to a file first thing. After _run_agy times out,
        # that PID must be gone.
        with tempfile.TemporaryDirectory() as tmp:
            pid_file = os.path.join(tmp, "grandchild.pid")
            sleeper = (
                "import os,time;"
                f"f=open({pid_file!r},'w');f.write(str(os.getpid()));f.close();"
                "time.sleep(60)"
            )
            # Wrapper spawns the sleeper as a grandchild then blocks — the same
            # child->grandchild shape as `cmd /c shim.cmd` -> node, without
            # cmd.exe's argument-mangling of semicolons in the test script.
            wrapper = (
                "import subprocess,sys,time;"
                f"subprocess.Popen([sys.executable,'-c',{sleeper!r}]);"
                "time.sleep(60)"
            )
            argv = [sys.executable, "-c", wrapper]
            start = time.monotonic()
            with self.assertRaises(subprocess.TimeoutExpired):
                guard._run_agy(argv, timeout=8)
            self.assertLess(time.monotonic() - start, 30, "tree kill must not hang")
            self.assertTrue(os.path.exists(pid_file), "grandchild never started — test is vacuous")
            grandchild_pid = int(open(pid_file).read())
            time.sleep(1.0)  # let the kill settle
            self.assertFalse(
                _pid_alive(grandchild_pid),
                f"grandchild {grandchild_pid} survived the timeout — orphan leak regressed",
            )

    def test_normal_completion_returns_stdout(self):
        script = "import sys; sys.stdout.write('CLEAN'); sys.stdout.flush()"
        argv = [sys.executable, "-c", script]
        result = guard._run_agy(argv, timeout=30)
        self.assertEqual(result.stdout.strip(), "CLEAN")


def _pid_alive(pid: int) -> bool:
    if os.name == "nt":
        out = subprocess.run(
            ["tasklist", "/FI", f"PID eq {pid}", "/NH"],
            capture_output=True, text=True, timeout=15,
        ).stdout
        return str(pid) in out
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


class TestFullAuditLlmGuards(unittest.TestCase):
    """The 34-hour retry storm (2026-07-19/20): worst-case LLM phase was
    30 chunks x 2 attempts x 120s = 7200s, double the skill's 3600s timeout,
    so a degraded Gemini made every run time out -> no success recorded ->
    catchup relaunched hourly forever. full_audit must ALWAYS complete: a
    consecutive-failure breaker and a global time budget both stop the LLM
    phase early (loudly) instead of blowing the skill timeout.

    2026-07-22: the underlying CLI changed to agy (agy_check instead of
    gemini_check) but this policy is UNCHANGED ON PURPOSE — full_audit is a
    scheduled REPORT that must always complete, unlike the push gate below,
    which now fails closed. Both must still hold with agy_check mocked in."""

    def _files(self, n_lines):
        # one fake tracked file with n_lines non-blank lines -> ceil(n/300) chunks
        return [("big.txt", "\n".join(f"line {i}" for i in range(n_lines)))]

    def _run_full_audit(self, files, agy_side_effect, env=None, monotonic=None):
        patches = [
            patch.object(guard, "collect_tree", return_value=files),
            patch.object(guard, "load_tripwires", return_value=["Secretname"]),
            patch.object(guard, "agy_check", side_effect=agy_side_effect),
            patch.dict(os.environ, env or {}, clear=False),
            # Path scanning added 2026-07-21: full_audit now enumerates every
            # tracked path (binaries included) separately from readable
            # contents. Stub it so these tests never touch a real repo.
            patch.object(guard, "list_tracked_paths",
                         return_value=[p for p, _ in files]),
            # Commit-message scanning added 2026-07-21 — stub it too.
            patch.object(guard, "list_commit_messages", return_value=[]),
        ]
        if monotonic is not None:
            patches.append(patch.object(guard.time, "monotonic", side_effect=monotonic))
        mocks = []
        for p in patches:
            mocks.append(p.start())
        try:
            rc = guard.full_audit(use_llm=True)
        finally:
            for p in patches:
                p.stop()
        return rc, mocks[2]  # (exit code, agy_check mock)

    def test_breaker_stops_after_consecutive_failures(self):
        # 6 chunks available; agy always infra-fails -> exactly 3 calls (breaker), rc 0
        rc, gc = self._run_full_audit(
            self._files(1800), agy_side_effect=lambda *a: (True, "", False))
        self.assertEqual(rc, 0, "a degraded LLM layer must NOT fail the scan — that is the retry storm; "
                               "full_audit keeps fail-open policy after the agy migration, deliberately")
        self.assertEqual(gc.call_count, guard.LLM_FAILURE_BREAKER)

    def test_success_resets_breaker(self):
        # fail, fail, success, fail, fail, success -> all 6 chunks attempted
        verdicts = [(True, "", False), (True, "", False), (True, "", True)] * 2
        rc, gc = self._run_full_audit(self._files(1800), agy_side_effect=verdicts)
        self.assertEqual(rc, 0)
        self.assertEqual(gc.call_count, 6)

    def test_budget_exhaustion_stops_llm_phase(self):
        # monotonic: deadline calc at t=0, chunk1 check t=0, chunk2 check t=2401
        rc, gc = self._run_full_audit(
            self._files(1800),
            agy_side_effect=lambda *a: (True, "", True),
            env={"PA_PII_AUDIT_LLM_BUDGET": "2400"},
            monotonic=[0.0, 0.0, 2401.0],
        )
        self.assertEqual(rc, 0)
        self.assertEqual(gc.call_count, 1, "chunk 2 must not start past the deadline")

    def test_llm_violations_still_reported_when_all_calls_succeed(self):
        verdicts = [(False, "real name found", True)] + [(True, "", True)] * 5
        rc, gc = self._run_full_audit(self._files(1800), agy_side_effect=verdicts)
        self.assertEqual(rc, 0, "violations are OUTPUT, not an error (exit-code contract)")
        self.assertEqual(gc.call_count, 6)


class TestScanText(unittest.TestCase):
    def test_clean_content_no_violations(self):
        self.assertEqual(guard.scan_text("a.py", "print('hello')\n", ["Secretname"]), [])

    def test_credential_pattern_with_line_number(self):
        content = "x = 1\ntoken = '1234567890:" + "A" * 35 + "'\n"
        violations = guard.scan_text("bot.py", content, [])
        self.assertEqual(len(violations), 1)
        self.assertTrue(violations[0].startswith("bot.py:2 credential"), violations[0])

    def test_tripwire_case_insensitive(self):
        violations = guard.scan_text("doc.md", "written by SECRETNAME yesterday", [r"Secretname"])
        self.assertEqual(len(violations), 1)
        self.assertIn("tripwire", violations[0])

    def test_malformed_tripwire_skipped(self):
        self.assertEqual(guard.scan_text("a.py", "text", ["([bad"]), [])

    def test_multiple_hits_all_reported(self):
        content = "Secretname line one\nnothing\nSecretname again\n"
        violations = guard.scan_text("f.txt", content, ["Secretname"])
        self.assertEqual(len(violations), 2)
        self.assertIn("f.txt:1", violations[0])
        self.assertIn("f.txt:3", violations[1])

    def test_ignore_block_suppresses_tripwire_and_credential_hits_inside_it(self):
        # 2026-08-06: pii_ci_scan.py's own detection dictionaries deliberately
        # contain many real institution names (e.g. _FINANCIAL_INSTITUTIONS) —
        # that's the whole point of a detection dictionary — and already wraps
        # them in pii-scan:ignore-start/-end for the CI backstop. This guard had
        # no suppression mechanism at all, so any operator tripwire matching one
        # of those names (their real bank, plausibly) blocked every push that so
        # much as touched the file, forever, with no way to mark it known-safe.
        content = (
            "before\n"
            "# pii-scan:ignore-start\n"
            "Secretname lives here, token = '1234567890:" + "A" * 35 + "'\n"
            "# pii-scan:ignore-end\n"
            "after Secretname\n"
        )
        violations = guard.scan_text("f.txt", content, ["Secretname"])
        # Only the occurrence OUTSIDE the ignore block is reported.
        self.assertEqual(len(violations), 1)
        self.assertIn("f.txt:5", violations[0])

    def test_ignore_line_suppresses_just_that_one_line(self):
        # ignore-line is a TRAILING marker on the same line as the content it
        # protects (matches pii_ci_scan.py's own usage, e.g. a fixture literal
        # commented `# pii-scan:ignore-line`) — not a standalone directive that
        # protects the line after it.
        content = (
            "Secretname line one\n"
            "Secretname line two  # pii-scan:ignore-line\n"
            "Secretname line three\n"
        )
        violations = guard.scan_text("f.txt", content, ["Secretname"])
        self.assertEqual(len(violations), 2)
        self.assertIn("f.txt:1", violations[0])
        self.assertIn("f.txt:3", violations[1])

    def test_ignore_markers_never_suppress_a_path_tripwire(self):
        # Matches pii_ci_scan.py's own invariant: "paths are never suppressible" —
        # a content marker inside a file can't retroactively make its FILENAME safe.
        violations = guard.scan_path("Secretname-report.py", ["Secretname"])
        self.assertEqual(len(violations), 1)


class TestCollectDiffEncoding(unittest.TestCase):
    """The per-push diff scan must read `git diff` output as UTF-8. Same AI-097
    class as the LLM subprocess: without explicit encoding=, Windows
    subprocess.run(text=True) decodes with cp1252 — em-dashes silently mojibake
    and the variation selector in ⚠️ (byte 0x8f, undefined in cp1252) raises
    UnicodeDecodeError, which collect_diff's blanket `except` swallows → ADDED
    empties → the whole scan silently vets nothing and the push proceeds
    unchecked (observed 2026-07-12)."""

    def setUp(self):
        guard.ADDED.clear()

    def _run(self, diff_stdout):
        stdin_line = "refs/heads/main " + "a" * 40 + " refs/heads/main " + "b" * 40 + "\n"
        mock_result = MagicMock(stdout=diff_stdout, returncode=0)
        with patch.object(guard.subprocess, "run", return_value=mock_result) as mock_run:
            with patch.object(guard.sys, "stdin", [stdin_line]):
                guard.collect_diff()
        return mock_run

    def test_git_diff_called_with_explicit_utf8_and_replace(self):
        mock_run = self._run("+added line\n")
        _, kwargs = mock_run.call_args
        self.assertEqual(kwargs.get("encoding"), "utf-8")
        self.assertEqual(kwargs.get("errors"), "replace")

    def test_utf8_added_lines_captured_not_dropped(self):
        # A real diff that would crash cp1252 (⚠️ has byte 0x8f) must still be
        # parsed into ADDED so the regex/tripwire/agy layers actually see it.
        self._run("+warn ⚠️ here\n+em — dash\n-removed old\n")
        self.assertIn("warn ⚠️ here", guard.ADDED)
        self.assertIn("em — dash", guard.ADDED)
        self.assertNotIn("removed old", " ".join(guard.ADDED))

    def test_utf8_pii_in_added_lines_survives_to_scan(self):
        # End-to-end: a tripwire-matching name buried next to an emoji must NOT
        # be lost to a decode failure — it must reach ADDED where scan_text sees it.
        self._run("+report by Secretname ⚠️\n")
        joined = "\n".join(guard.ADDED)
        self.assertEqual(guard.scan_text("f.md", joined, ["Secretname"]) != [], True)


class TestResolveNewRefBase(unittest.TestCase):
    """Real-repo regression guard for the 2026-07-23 fix: pushing a brand-new
    branch must not fall back to EMPTY_TREE (scan the whole tree/history) when
    the branch actually shares history with an already-known remote branch --
    real git repos + real subprocess calls (clone/branch/commit/merge-base),
    not mocks, since this is git-plumbing behavior a mock can't meaningfully
    stand in for. Like the rest of this hook, _resolve_new_ref_base relies on
    running with cwd == the repo root (the standard git-hook contract); the
    tests chdir into the temp repo for the call and always restore in
    tearDown."""

    def setUp(self):
        self._orig_cwd = os.getcwd()
        self.tmp = tempfile.mkdtemp(prefix="pa-resolve-base-")
        remote_dir = os.path.join(self.tmp, "remote")
        self.local_dir = os.path.join(self.tmp, "local")
        os.makedirs(remote_dir)
        self._git(remote_dir, "init", "-q", "-b", "main")
        self._git(remote_dir, "config", "user.email", "t@t.invalid")
        self._git(remote_dir, "config", "user.name", "t")
        self._commit(remote_dir, "README.md", "hello\n", "initial")
        self._git(self.tmp, "clone", "-q", remote_dir, self.local_dir)
        self._git(self.local_dir, "config", "user.email", "t@t.invalid")
        self._git(self.local_dir, "config", "user.name", "t")

    def tearDown(self):
        os.chdir(self._orig_cwd)
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _git(self, cwd, *args):
        result = subprocess.run(["git", *args], cwd=cwd, capture_output=True,
                                 text=True, encoding="utf-8", errors="replace", timeout=15)
        if result.returncode != 0:
            raise RuntimeError(f"git {args} failed: {result.stderr}")
        return result

    def _commit(self, repo_dir, filename, content, message):
        with open(os.path.join(repo_dir, filename), "w", encoding="utf-8") as f:
            f.write(content)
        self._git(repo_dir, "add", filename)
        self._git(repo_dir, "commit", "-q", "-m", message)
        return self._git(repo_dir, "rev-parse", "HEAD").stdout.strip()

    def test_finds_merge_base_for_a_feature_branch_off_main(self):
        main_head = self._git(self.local_dir, "rev-parse", "HEAD").stdout.strip()
        self._git(self.local_dir, "checkout", "-q", "-b", "feature")
        new_sha = self._commit(self.local_dir, "feature.txt", "x\n", "feature work")
        os.chdir(self.local_dir)
        base = guard._resolve_new_ref_base(new_sha)
        self.assertEqual(base, main_head,
                         "must resolve to main's HEAD, the true common ancestor -- "
                         "not None (which would fall back to a full EMPTY_TREE scan)")

    def test_returns_none_when_no_remote_exists(self):
        # A repo with no 'origin' at all -- the caller's own EMPTY_TREE
        # fallback must still apply, e.g. a genuine first-ever push to a
        # brand-new repository with nothing to compare against.
        orphan_dir = os.path.join(self.tmp, "orphan")
        os.makedirs(orphan_dir)
        self._git(orphan_dir, "init", "-q", "-b", "main")
        self._git(orphan_dir, "config", "user.email", "t@t.invalid")
        self._git(orphan_dir, "config", "user.name", "t")
        sha = self._commit(orphan_dir, "a.txt", "x\n", "only commit")
        os.chdir(orphan_dir)
        self.assertIsNone(guard._resolve_new_ref_base(sha))


class TestScanPath(unittest.TestCase):
    """2026-07-21 leak 3: projects/daily-mail-brief/scripts/download_exbank_statement.py
    shipped to the public mirror for months. The file's CONTENTS were entirely
    generic — the user's bank was named by the PATH, and every layer of this
    guard (and the manual audit scans) read contents only. A filename is data."""

    def test_tripwire_in_filename_is_caught(self):
        violations = guard.scan_path(
            "projects/daily-mail-brief/scripts/download_exbank_statement.py", [r"\bEXBANK\b"])
        self.assertEqual(len(violations), 1, "the leak-3 regression test")
        self.assertIn("download_exbank_statement.py", violations[0])

    def test_path_hit_is_marked_distinctly_from_a_content_hit(self):
        path_hit = guard.scan_path("docs/secretname_notes.md", ["Secretname"])[0]
        content_hit = guard.scan_text("docs/notes.md", "Secretname\n", ["Secretname"])[0]
        self.assertIn("[PATH]", path_hit)
        self.assertNotIn("[PATH]", content_hit,
                         "content hits must stay distinguishable from path hits")

    def test_binary_extension_paths_are_still_checked(self):
        """collect_tree skips .pdf CONTENT — which is exactly why the NAME of a
        pdf is the one thing that must never be skipped."""
        self.assertEqual(len(guard.scan_path("exports/2026_exbank_statement.pdf", [r"\bEXBANK\b"])), 1)

    def test_clean_path_no_violations(self):
        self.assertEqual(guard.scan_path("pa/src/workers.ts", [r"\bEXBANK\b", "Secretname"]), [])

    def test_malformed_tripwire_skipped(self):
        self.assertEqual(guard.scan_path("a/b.py", ["([bad"]), [])

    def test_case_insensitive(self):
        self.assertEqual(len(guard.scan_path("scripts/EXBANK_dl.py", [r"\bexbank\b"])), 1)

    def test_word_anchored_tripwire_matches_inside_snake_kebab_and_camel_paths(self):
        """A filename is not prose: `_` is a \\w char, so `\\bEXBANK\\b` has NO
        boundary in `download_exbank_statement.py`. Anchored tripwires are the
        RIGHT style for content (they keep the pattern off ordinary English) —
        so the path layer normalises separators instead of asking the human to
        write a second, looser copy of every pattern."""
        for path in ("a/download_exbank_statement.py",
                     "a/download-exbank-statement.py",
                     "a/downloadExbankStatement.py",
                     "a/exbank.statement.py",
                     "exbank/statement.py"):
            with self.subTest(path=path):
                self.assertEqual(len(guard.scan_path(path, [r"\bEXBANK\b"])), 1, path)

    def test_normalisation_does_not_invent_matches(self):
        # 'EXBANK' must not be conjured out of adjacent unrelated fragments.
        self.assertEqual(guard.scan_path("src/hd/fc_helper.py", [r"\bEXBANK\b"]), [])
        self.assertEqual(guard.scan_path("src/sexbankx.py", [r"\bEXBANK\b"]), [])

    def test_one_violation_per_pattern_not_per_variant(self):
        hits = guard.scan_path("a/exbank_thing.py", [r"\bEXBANK\b"])
        self.assertEqual(len(hits), 1, "raw + normalised variants must not double-report")


class TestCollectTouched(unittest.TestCase):
    """The push diff shows ADDED LINES only. A rename into a PII-bearing path
    adds zero lines, so the entire scan saw an empty string. _collect_touched
    is what makes the push's file set visible at all."""

    def setUp(self):
        for lst in (guard.ADDED, guard.TOUCHED_PATHS, guard.TOUCHED_FILES,
                    guard.UNREADABLE_PATHS, guard.MESSAGES):
            lst.clear()

    def _run(self, name_status_stdout, blobs=None):
        mock_result = MagicMock(stdout=name_status_stdout, returncode=0)
        with patch.object(guard.subprocess, "run", return_value=mock_result) as mock_run:
            with patch.object(guard, "_read_blobs", return_value=blobs or []):
                guard._collect_touched("base", "tip")
        return mock_run

    def test_rename_records_the_new_path_not_the_old(self):
        self._run("R100\tscripts/generic_name.py\tscripts/download_exbank_statement.py\n")
        self.assertIn("scripts/download_exbank_statement.py", guard.TOUCHED_PATHS)
        self.assertNotIn("scripts/generic_name.py", guard.TOUCHED_PATHS)

    def test_modified_and_added_paths_recorded(self):
        self._run("M\ta.py\nA\tb/c.md\n")
        self.assertEqual(guard.TOUCHED_PATHS, ["a.py", "b/c.md"])

    def test_deletions_excluded_by_git_and_renames_detected(self):
        mock_run = self._run("M\ta.py\n")
        argv = mock_run.call_args[0][0]
        self.assertIn("--find-renames", argv)
        self.assertIn("--diff-filter=ACMRT", argv, "a deleted path is not shipped")
        self.assertIn("--name-status", argv)

    def test_name_status_call_uses_explicit_utf8(self):
        mock_run = self._run("M\ta.py\n")
        _, kwargs = mock_run.call_args
        self.assertEqual(kwargs.get("encoding"), "utf-8")
        self.assertEqual(kwargs.get("errors"), "replace")

    def test_unreadable_blob_recorded_not_silently_dropped(self):
        self._run("M\ta.bin\n", blobs=[("a.bin", None)])
        self.assertIn("a.bin", guard.UNREADABLE_PATHS)
        self.assertEqual(guard.TOUCHED_FILES, [])

    def test_full_content_stored_for_readable_blob(self):
        self._run("M\ta.py\n", blobs=[("a.py", "line1\nline2\n")])
        self.assertEqual(guard.TOUCHED_FILES, [("a.py", "line1\nline2\n")])

    def test_name_status_failure_warns_loudly(self):
        buf = io.StringIO()
        with patch.object(guard.subprocess, "run", side_effect=OSError("boom")):
            with contextlib.redirect_stderr(buf):
                guard._collect_touched("base", "tip")
        self.assertIn("FAIL-OPEN", buf.getvalue())
        self.assertEqual(guard.TOUCHED_PATHS, [])


class TestPushScanCoverage(unittest.TestCase):
    """End-to-end main() in pre-push mode. Every case here is a leak that
    actually reached github.com/example-owner/personal-agent-os."""

    def setUp(self):
        for lst in (guard.ADDED, guard.TOUCHED_PATHS, guard.TOUCHED_FILES,
                    guard.UNREADABLE_PATHS, guard.MESSAGES):
            lst.clear()

    def _main(self, added=(), touched_paths=(), touched_files=(), tripwires=(),
              messages=(), agy=(True, "", True)):
        def fake_collect():
            guard.ADDED.extend(added)
            guard.TOUCHED_PATHS.extend(touched_paths)
            guard.TOUCHED_FILES.extend(touched_files)
            guard.MESSAGES.extend(messages)

        env = {k: v for k, v in os.environ.items() if k != "PA_SKIP_PII_GUARD"}
        buf = io.StringIO()
        with patch.dict(os.environ, env, clear=True), \
             patch.object(guard.sys, "argv", ["pre-push-pii-guard", "origin", "git@x:y.git"]), \
             patch.object(guard, "collect_diff", side_effect=fake_collect), \
             patch.object(guard, "load_tripwires", return_value=list(tripwires)), \
             patch.object(guard, "run_separation_checks", return_value=None), \
             patch.object(guard, "agy_check", return_value=agy) as gc, \
             patch.object(guard, "zclaude_check", return_value=(True, "", False)), \
             contextlib.redirect_stderr(buf):
            rc = guard.main()
        return rc, buf.getvalue(), gc

    def test_tripwire_in_a_shipped_filename_blocks_the_push(self):
        """Leak 3 regression: contents generic, PATH names the bank, zero added lines."""
        rc, err, _ = self._main(
            touched_paths=["projects/daily-mail-brief/scripts/download_exbank_statement.py"],
            tripwires=[r"\bEXBANK\b"])
        self.assertEqual(rc, 1)
        self.assertIn("[PATH]", err)

    def test_rename_into_a_bad_path_blocks_even_with_no_added_lines(self):
        rc, err, _ = self._main(added=[], touched_paths=["scripts/acmebank_statement_dl.py"],
                                tripwires=[r"\bAcmeBank\b"])
        self.assertEqual(rc, 1)
        self.assertIn("acmebank_statement_dl.py", err)

    def test_preexisting_unchanged_content_in_a_touched_file_blocks(self):
        """Leak 2 regression: the provider names were committed long before this
        push; the diff's '+' lines are clean, the file is not."""
        rc, err, _ = self._main(
            added=["# unrelated new comment"],
            touched_paths=["scripts/run_brief.py"],
            touched_files=[("scripts/run_brief.py",
                            "import os\nPROVIDER = 'Secretname Wealth'\n")],
            tripwires=["Secretname"])
        self.assertEqual(rc, 1)
        self.assertIn("scripts/run_brief.py:2", err,
                      "must point at the pre-existing line, not just say 'somewhere'")

    def test_added_line_scan_still_runs(self):
        rc, err, _ = self._main(added=["contact Secretname today"],
                                touched_paths=["a.py"], tripwires=["Secretname"])
        self.assertEqual(rc, 1)
        self.assertIn("(added lines)", err)

    def test_commit_message_alone_blocks_the_push(self):
        """Tree, diff and paths all clean; only the message names the provider."""
        rc, err, _ = self._main(
            added=["# generic"], touched_paths=["scripts/generic.py"],
            touched_files=[("scripts/generic.py", "# generic\n")],
            messages=[("f" * 40, "rename download_exbank_statement.py -> generic.py")],
            tripwires=[r"\bEXBANK\b"])
        self.assertEqual(rc, 1)
        self.assertIn("[COMMIT MSG]", err)

    def test_clean_push_passes_and_discloses_layer_scope(self):
        rc, err, gc = self._main(added=["x = 1"], touched_paths=["a.py"],
                                 touched_files=[("a.py", "x = 1\n")],
                                 tripwires=["Secretname"])
        self.assertEqual(rc, 0)
        self.assertIn("ADDED LINES ONLY", err,
                      "the LLM layer's true (narrower) scope must be stated, not implied")
        self.assertEqual(gc.call_count, 1)

    def test_agy_infra_failure_now_blocks_the_push(self):
        """CORRECTED 2026-07-22 (was `test_gemini_infra_failure_warns_loudly_and_
        still_exits_zero`, asserting rc == 0): that assertion encoded the OLD
        fail-open push policy. The policy changed today — a push is an
        interactive gate, and a layer-3 verdict failure (unreachable, timed
        out twice, unparseable) now BLOCKS instead of waving the push through.
        Kept in place rather than deleted, per this repo's own convention for
        a test whose ASSERTION encoded now-superseded behavior. The layer
        itself still prints its own FAIL-OPEN banner (it genuinely could not
        render a verdict) — what changed is main()'s RESPONSE to that, not
        whether the banner fires."""
        rc, err, _ = self._main(added=["x = 1"], touched_paths=["a.py"],
                                tripwires=[r"NEVER_MATCH_SENTINEL_\d{9}"],
                                agy=(True, "", False))
        self.assertEqual(rc, 1, "fail-CLOSED since 2026-07-22 — an infra failure must not wave a push through")
        self.assertIn("FAIL-OPEN", err, "the layer-skip banner still fires; main()'s reaction to it is what changed")
        self.assertIn("agy semantic scan", err)
        self.assertIn("PA_SKIP_PII_GUARD", err, "the only sanctioned escape hatch must be named in the block message")

    def test_agy_violation_still_blocks(self):
        rc, err, _ = self._main(added=["x = 1"], touched_paths=["a.py"],
                                agy=(False, "real name found", True))
        self.assertEqual(rc, 1)
        self.assertIn("real name found", err)

    def test_missing_tripwire_file_warns_loudly(self):
        rc, err, _ = self._main(added=["x = 1"], touched_paths=["a.py"], tripwires=[])
        self.assertEqual(rc, 0)
        self.assertIn("FAIL-OPEN", err)
        self.assertIn("pii-tripwires.txt", err)

    def test_credential_pattern_in_touched_file_content_blocks(self):
        rc, err, _ = self._main(
            touched_paths=["bot.py"],
            touched_files=[("bot.py", "TOKEN = '1234567890:" + "A" * 35 + "'\n")])
        self.assertEqual(rc, 1)
        self.assertIn("credential", err)

    def test_empty_push_is_a_no_op(self):
        rc, _, gc = self._main()
        self.assertEqual(rc, 0)
        self.assertEqual(gc.call_count, 0)


class TestPushModeFailClosed(unittest.TestCase):
    """NEW 2026-07-22: proves the actual policy change end-to-end via main().
    agy_check's (is_clean, reason, ok) contract is unchanged; what changed is
    what the PUSH-mode caller does with ok=False. `--full` (full_audit,
    covered separately in TestFullAuditLlmGuards) keeps the OLD fail-open
    behavior on purpose — a scheduled report must always complete, a push
    gate must not wave through content nobody actually verified. Complements
    (does not replace) the in-place-corrected regression test in
    TestPushScanCoverage."""

    def setUp(self):
        for lst in (guard.ADDED, guard.TOUCHED_PATHS, guard.TOUCHED_FILES,
                    guard.UNREADABLE_PATHS, guard.MESSAGES):
            lst.clear()

    def _main(self, agy):
        def fake_collect():
            guard.ADDED.extend(["x = 1"])
            guard.TOUCHED_PATHS.extend(["a.py"])

        env = {k: v for k, v in os.environ.items() if k != "PA_SKIP_PII_GUARD"}
        buf = io.StringIO()
        with patch.dict(os.environ, env, clear=True), \
             patch.object(guard.sys, "argv", ["pre-push-pii-guard", "origin", "git@x:y.git"]), \
             patch.object(guard, "collect_diff", side_effect=fake_collect), \
             patch.object(guard, "load_tripwires", return_value=["Secretname"]), \
             patch.object(guard, "run_separation_checks", return_value=None), \
             patch.object(guard, "agy_check", return_value=agy), \
             patch.object(guard, "zclaude_check", return_value=(True, "", False)), \
             contextlib.redirect_stderr(buf):
            rc = guard.main()
        return rc, buf.getvalue()

    def test_layer_could_not_render_a_verdict_blocks_the_push(self):
        rc, err = self._main(agy=(True, "", False))
        self.assertEqual(rc, 1, "ok=False must block a push, not pass it")
        self.assertIn("PA_SKIP_PII_GUARD", err, "the sanctioned escape hatch must be named")
        self.assertIn("pii-guard-bypass.jsonl", err, "the bypass-is-never-silent property must be advertised here too")

    def test_genuinely_clean_verdict_passes(self):
        rc, _ = self._main(agy=(True, "", True))
        self.assertEqual(rc, 0)

    def test_genuine_violation_blocks_with_reason(self):
        rc, err = self._main(agy=(False, "some reason", True))
        self.assertEqual(rc, 1)
        self.assertIn("some reason", err)


class TestBypassRecord(unittest.TestCase):
    """PA_SKIP_PII_GUARD stays a working escape hatch (it is how a verified-clean
    history rewrite gets pushed, and — as of 2026-07-22 — the ONLY sanctioned
    way past a layer-3 verdict failure on a push), but it used to vanish
    without trace, so 'was anything ever pushed unscanned?' was unanswerable
    after the fact."""

    def _bypass(self, pa_home, stdin_lines):
        buf = io.StringIO()
        with patch.dict(os.environ, {"PA_SKIP_PII_GUARD": "1"}), \
             patch.object(guard, "PA_HOME", pa_home), \
             patch.object(guard.sys, "argv", ["pre-push-pii-guard", "origin", "git@github.com:x/y.git"]), \
             patch.object(guard.sys, "stdin", list(stdin_lines)), \
             contextlib.redirect_stderr(buf):
            rc = guard.main()
        return rc, buf.getvalue()

    def test_bypass_writes_a_durable_record(self):
        with tempfile.TemporaryDirectory() as tmp:
            stdin = ["refs/heads/main " + "a" * 40 + " refs/heads/main " + "b" * 40 + "\n"]
            rc, err = self._bypass(tmp, stdin)
            self.assertEqual(rc, 0, "the bypass must still bypass")
            log = os.path.join(tmp, "pii-guard-bypass.jsonl")
            self.assertTrue(os.path.exists(log), "no durable record written")
            with open(log, encoding="utf-8") as f:
                entry = json.loads(f.read().strip())
        self.assertEqual(entry["event"], "pii-guard-bypass")
        self.assertTrue(entry["ts"], "a record with no timestamp is not an audit trail")
        self.assertEqual(entry["remote"], "origin")
        self.assertEqual(len(entry["refs"]), 1)
        self.assertIn("refs/heads/main", entry["refs"][0])

    def test_bypass_prints_an_unmissable_warning(self):
        with tempfile.TemporaryDirectory() as tmp:
            _, err = self._bypass(tmp, [])
        self.assertIn("BYPASSED", err)
        self.assertIn("PA_SKIP_PII_GUARD", err)

    def test_bypass_appends_rather_than_overwrites(self):
        with tempfile.TemporaryDirectory() as tmp:
            self._bypass(tmp, [])
            self._bypass(tmp, [])
            with open(os.path.join(tmp, "pii-guard-bypass.jsonl"), encoding="utf-8") as f:
                lines = [ln for ln in f.read().splitlines() if ln.strip()]
        self.assertEqual(len(lines), 2)

    def test_unwritable_log_does_not_break_the_bypass(self):
        with tempfile.TemporaryDirectory() as tmp:
            with patch.object(guard.os, "makedirs", side_effect=OSError("read-only")):
                rc, err = self._bypass(tmp, [])
        self.assertEqual(rc, 0, "bookkeeping failure must never wedge the push")


class TestReviewRecordHandoff(unittest.TestCase):
    """AI-117 consolidation (2026-08-13): a completed semantic review of the
    exact added-lines content can satisfy layer 3 via a hash-pinned record,
    so the same diff is LLM-reviewed once instead of twice and an agy outage
    no longer blocks a reviewed manual sync. Scope rules under test: TTL,
    hash-pinning, layers 0-2 unconditional, --full never consults records."""

    def setUp(self):
        for lst in (guard.ADDED, guard.TOUCHED_PATHS, guard.TOUCHED_FILES,
                    guard.UNREADABLE_PATHS, guard.MESSAGES):
            lst.clear()

    def _write_record(self, pa_home, content, age_s=0, reviewer="tester"):
        os.makedirs(pa_home, exist_ok=True)
        ts = (datetime.now(timezone.utc)
              - timedelta(seconds=age_s)).isoformat(timespec="seconds")
        rec = {"content_sha256": guard.added_content_hash(content),
               "reviewed_at": ts, "reviewer": reviewer, "source": "push-public"}
        with open(os.path.join(pa_home, "pii-guard-reviews.jsonl"), "a",
                  encoding="utf-8") as f:
            f.write(json.dumps(rec) + "\n")

    def _main(self, pa_home, added=(), tripwires=(), agy=(True, "", True)):
        def fake_collect():
            guard.ADDED.extend(added)
        env = {k: v for k, v in os.environ.items() if k != "PA_SKIP_PII_GUARD"}
        buf = io.StringIO()
        with patch.dict(os.environ, env, clear=True), \
             patch.object(guard, "PA_HOME", pa_home), \
             patch.object(guard.sys, "argv", ["pre-push-pii-guard", "origin", "git@x:y.git"]), \
             patch.object(guard, "collect_diff", side_effect=fake_collect), \
             patch.object(guard, "load_tripwires", return_value=list(tripwires)), \
             patch.object(guard, "run_separation_checks", return_value=None), \
             patch.object(guard, "agy_check", return_value=agy) as gc, \
             patch.object(guard, "zclaude_check", return_value=(True, "", False)), \
             contextlib.redirect_stderr(buf):
            rc = guard.main()
        return rc, buf.getvalue(), gc

    def test_fresh_matching_record_satisfies_layer3_without_invoking_agy(self):
        with tempfile.TemporaryDirectory() as tmp:
            self._write_record(tmp, "some added line\nother line")
            rc, err, gc = self._main(tmp, added=["some added line", "other line"],
                                     agy=(True, "", False))  # agy BROKEN
            self.assertEqual(rc, 0, "a fresh matching record must satisfy layer 3")
            self.assertEqual(gc.call_count, 0, "agy must not be invoked at all")
            self.assertIn("review record", err)
            self.assertIn("tester", err)

    def test_stale_record_falls_through_to_agy_and_blocks_when_agy_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            self._write_record(tmp, "some added line", age_s=3600)  # 1h old
            rc, err, gc = self._main(tmp, added=["some added line"],
                                     agy=(True, "", False))
            self.assertEqual(rc, 1, "TTL expired: ordinary fail-closed path")
            self.assertEqual(gc.call_count, 1)

    def test_mismatched_hash_falls_through_to_agy_and_blocks_when_agy_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            self._write_record(tmp, "DIFFERENT content entirely")
            rc, err, gc = self._main(tmp, added=["some added line"],
                                     agy=(True, "", False))
            self.assertEqual(rc, 1, "hash mismatch: record covers other content")

    def test_regex_layers_still_block_despite_a_valid_record(self):
        with tempfile.TemporaryDirectory() as tmp:
            content = "leaky AcmeBank line"
            self._write_record(tmp, content)
            rc, err, gc = self._main(tmp, added=[content],
                                     tripwires=[r"\bAcmeBank\b"],
                                     agy=(True, "", False))
            self.assertEqual(rc, 1, "a record waives NOTHING that layers 0-2 catch")
            self.assertIn("(added lines)", err)

    def test_corrupt_reviews_file_degrades_to_no_record_not_crash(self):
        with tempfile.TemporaryDirectory() as tmp:
            with open(os.path.join(tmp, "pii-guard-reviews.jsonl"), "w",
                      encoding="utf-8") as f:
                f.write("not json at all\n")
            rc, err, gc = self._main(tmp, added=["x"], agy=(True, "", True))
            self.assertEqual(rc, 0)
            self.assertEqual(gc.call_count, 1, "clean agy verdict still the path")

    def test_record_review_mode_round_trip_with_push_path(self):
        """The golden property: a record emitted by --record-review for the
        diff HEAD will push is accepted by main() for that same diff."""
        added_lines = ["alpha line", "beta line"]

        def fake_collect_added(base, local_sha):
            guard.ADDED.extend(added_lines)

        with tempfile.TemporaryDirectory() as tmp, \
             tempfile.TemporaryDirectory() as tmp2:
            argv = ["pre-push-pii-guard", "--record-review",
                    "--reviewer", "round-trip-test"]
            with patch.object(guard, "PA_HOME", tmp), \
                 patch.object(guard.sys, "argv", argv), \
                 patch.object(guard, "_head_sha", return_value="b" * 40), \
                 patch.object(guard, "_current_branch", return_value="sync/x"), \
                 patch.object(guard, "_remote_branch_sha", return_value=None), \
                 patch.object(guard, "_resolve_new_ref_base", return_value="a" * 40), \
                 patch.object(guard, "_collect_added",
                              side_effect=fake_collect_added):
                rc = guard.record_review_mode(argv)
            self.assertEqual(rc, 0)
            record_file = os.path.join(tmp, "pii-guard-reviews.jsonl")
            self.assertTrue(os.path.exists(record_file))

            # Now the push: same content, agy hard-down — must pass on the
            # record. Copy it into this run's PA_HOME (records are
            # PA_HOME-scoped).
            shutil.copyfile(record_file, os.path.join(tmp2, "pii-guard-reviews.jsonl"))
            guard.ADDED.clear()
            rc, err, gc = self._main(tmp2, added=added_lines, agy=(True, "", False))
            self.assertEqual(rc, 0, "round trip: emitted record must satisfy the hook")
            self.assertEqual(gc.call_count, 0)

    def test_record_review_mode_requires_a_reviewer(self):
        buf = io.StringIO()
        with patch.object(guard, "PA_HOME", "/nonexistent"), \
             patch.object(guard.sys, "argv", ["pre-push-pii-guard", "--record-review"]), \
             contextlib.redirect_stderr(buf):
            rc = guard.record_review_mode(["pre-push-pii-guard", "--record-review"])
        self.assertEqual(rc, 2)
        self.assertIn("--reviewer", buf.getvalue())

    def test_record_review_mode_with_no_added_lines_is_a_clean_noop(self):
        buf = io.StringIO()
        with tempfile.TemporaryDirectory() as tmp:
            with patch.object(guard, "PA_HOME", tmp), \
                 patch.object(guard.sys, "argv", ["x", "--record-review", "--reviewer", "t"]), \
                 patch.object(guard, "_head_sha", return_value="b" * 40), \
                 patch.object(guard, "_current_branch", return_value="sync/x"), \
                 patch.object(guard, "_remote_branch_sha", return_value="a" * 40), \
                 patch.object(guard, "_collect_added", lambda base, sha: None), \
                 contextlib.redirect_stderr(buf):
                rc = guard.record_review_mode(
                    ["x", "--record-review", "--reviewer", "t"])
            self.assertEqual(rc, 0)
            self.assertFalse(os.path.exists(os.path.join(tmp, "pii-guard-reviews.jsonl")))

    def test_record_review_write_failure_fails_loud(self):
        buf = io.StringIO()
        with tempfile.TemporaryDirectory() as tmp:
            def fill(base, sha):
                guard.ADDED.extend(["line"])
            with patch.object(guard, "PA_HOME", tmp), \
                 patch.object(guard.sys, "argv", ["x", "--record-review", "--reviewer", "t"]), \
                 patch.object(guard, "_head_sha", return_value="b" * 40), \
                 patch.object(guard, "_current_branch", return_value="sync/x"), \
                 patch.object(guard, "_remote_branch_sha", return_value=None), \
                 patch.object(guard, "_resolve_new_ref_base", return_value="a" * 40), \
                 patch.object(guard, "_collect_added", side_effect=fill), \
                 patch.object(guard.os, "makedirs", side_effect=OSError("read-only")), \
                 contextlib.redirect_stderr(buf):
                rc = guard.record_review_mode(
                    ["x", "--record-review", "--reviewer", "t"])
            self.assertEqual(rc, 1, "an unrecordable review must not silently pass")
            self.assertIn("agy", buf.getvalue())


class TestZclaudeFallback(unittest.TestCase):
    """When agy is unavailable (quota outage, missing binary, timeout), the
    guard falls back to zclaude (Zhipu GLM via api.z.ai) before hitting the
    fail-closed block — same prompt, same CLEAN/VIOLATION verdict."""

    def setUp(self):
        for lst in (guard.ADDED, guard.TOUCHED_PATHS, guard.TOUCHED_FILES,
                    guard.UNREADABLE_PATHS, guard.MESSAGES):
            lst.clear()

    def _main(self, pa_home, added=(), tripwires=(),
              agy=(True, "", False), zclaude=None):
        """Pre-push main() with agy failing and optional zclaude fallback.
        agy defaults to failing (the scenario the fallback exists for)."""
        def fake_collect():
            guard.ADDED.extend(added)
        env = {k: v for k, v in os.environ.items() if k != "PA_SKIP_PII_GUARD"}
        buf = io.StringIO()
        mocks = [
            patch.dict(os.environ, env, clear=True),
            patch.object(guard, "PA_HOME", pa_home),
            patch.object(guard.sys, "argv", ["pre-push-pii-guard", "origin", "git@x:y.git"]),
            patch.object(guard, "collect_diff", side_effect=fake_collect),
            patch.object(guard, "load_tripwires", return_value=list(tripwires)),
            patch.object(guard, "run_separation_checks", return_value=None),
            patch.object(guard, "agy_check", return_value=agy),
        ]
        if zclaude is not None:
            mocks.append(patch.object(guard, "zclaude_check", return_value=zclaude))
        with contextlib.ExitStack() as stack:
            for m in mocks:
                stack.enter_context(m)
            with contextlib.redirect_stderr(buf):
                rc = guard.main()
        return rc, buf.getvalue()

    def test_agy_down_zclaude_clean_pushes(self):
        with tempfile.TemporaryDirectory() as tmp:
            rc, err = self._main(tmp, added=["some code line"],
                                 agy=(True, "", False),
                                 zclaude=(True, "", True))
            self.assertEqual(rc, 0, "zclaude CLEAN verdict must let the push through")
            self.assertIn("zclaude", err.lower())

    def test_agy_down_zclaude_violation_blocks(self):
        with tempfile.TemporaryDirectory() as tmp:
            rc, err = self._main(tmp, added=["leaky content"],
                                 agy=(True, "", False),
                                 zclaude=(False, "real name found", True))
            self.assertEqual(rc, 1, "zclaude VIOLATION must block the push")
            self.assertIn("zclaude", err.lower())

    def test_agy_down_zclaude_also_down_fail_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            rc, err = self._main(tmp, added=["some code line"],
                                 agy=(True, "", False),
                                 zclaude=(True, "", False))
            self.assertEqual(rc, 1, "both agy and zclaude down: fail-closed")

    def test_zclaude_check_parses_clean_response(self):
        mock_result = MagicMock(stdout="CLEAN", returncode=0)
        with patch.object(guard, "resolve_zclaude_argv",
                          return_value=["cmd", "/c", "zclaude.bat"]), \
             patch.object(guard, "_run_agy", return_value=mock_result):
            is_clean, reason, ok = guard.zclaude_check("content", [])
        self.assertTrue(ok)
        self.assertTrue(is_clean)

    def test_zclaude_check_parses_violation_response(self):
        mock_result = MagicMock(stdout="VIOLATION: phone number", returncode=0)
        with patch.object(guard, "resolve_zclaude_argv",
                          return_value=["cmd", "/c", "zclaude.bat"]), \
             patch.object(guard, "_run_agy", return_value=mock_result):
            is_clean, reason, ok = guard.zclaude_check("content", [])
        self.assertTrue(ok)
        self.assertFalse(is_clean)
        self.assertIn("phone", reason)

    def test_zclaude_check_returns_not_ok_when_binary_missing(self):
        with patch.object(guard, "resolve_zclaude_argv", return_value=None):
            is_clean, reason, ok = guard.zclaude_check("content", [])
        self.assertFalse(ok)

    def test_parse_llm_verdict_shared_helper(self):
        self.assertEqual(guard._parse_llm_verdict("CLEAN"), (True, "", True))
        self.assertEqual(guard._parse_llm_verdict("VIOLATION: test"), (False, "test", True))
        self.assertEqual(guard._parse_llm_verdict("garbage"), (True, "", False))
        self.assertEqual(guard._parse_llm_verdict("preamble\nCLEAN\ntail"), (True, "", True))


class TestFullAuditPathScan(unittest.TestCase):
    def _audit(self, paths, files, tripwires, messages=()):
        buf = io.StringIO()
        with patch.object(guard, "list_tracked_paths", return_value=list(paths)), \
             patch.object(guard, "collect_tree", return_value=list(files)), \
             patch.object(guard, "load_tripwires", return_value=list(tripwires)), \
             patch.object(guard, "list_commit_messages", return_value=list(messages)), \
             contextlib.redirect_stdout(buf):
            rc = guard.full_audit(use_llm=False)
        return rc, buf.getvalue()

    def test_full_audit_scans_paths_including_unreadable_binaries(self):
        rc, out = self._audit(
            paths=["docs/notes.md", "exports/2026_exbank_statement.pdf"],
            files=[("docs/notes.md", "clean\n")],
            tripwires=[r"\bEXBANK\b"])
        self.assertEqual(rc, 0, "violations are OUTPUT, not an error (exit-code contract)")
        self.assertIn("[PATH]", out)
        self.assertIn("2026_exbank_statement.pdf", out)
        self.assertIn("in file NAMES", out)

    def test_full_audit_scans_commit_messages(self):
        rc, out = self._audit(
            paths=["a.md"], files=[("a.md", "clean\n")], tripwires=[r"\bEXBANK\b"],
            messages=[("a" * 40, "rename download_exbank_statement.py -> generic.py\n")])
        self.assertIn("[COMMIT MSG]", out)
        self.assertIn("in COMMIT MESSAGES", out)

    def test_no_llm_flag_announces_the_skipped_layer(self):
        rc, out = self._audit(paths=["a.md"], files=[("a.md", "clean\n")],
                              tripwires=["Secretname"])
        self.assertIn("FAIL-OPEN", out)
        self.assertIn("--no-llm", out)


class TestCommitMessageScan(unittest.TestCase):
    """2026-07-21, found while hardening this guard: the commit that renamed
    download_<bank>_statement.py away put that exact filename in its own SUBJECT
    line, and that commit is public on origin/main. Diff clean, tree clean, path
    clean — and `git log` publishes the term anyway. Nothing had ever scanned a
    commit message."""

    def setUp(self):
        guard.MESSAGES.clear()

    def test_message_tripwire_is_marked_as_a_commit_hit(self):
        hits = guard.scan_messages(
            [("deadbeefcafe0000", "rename download_exbank_statement.py -> generic.py")],
            [r"\bEXBANK\b"])
        self.assertEqual(len(hits), 1)
        self.assertIn("[COMMIT MSG]", hits[0])
        self.assertIn("deadbeefcafe", hits[0], "must name the commit to rewrite")

    def test_clean_message_no_hits(self):
        self.assertEqual(guard.scan_messages([("a" * 40, "fix a typo")], [r"\bEXBANK\b"]), [])

    def test_credential_in_a_commit_message_is_caught(self):
        hits = guard.scan_messages([("a" * 40, "oops token 1234567890:" + "A" * 35)], [])
        self.assertEqual(len(hits), 1)
        self.assertIn("credential", hits[0])

    def test_new_branch_push_uses_the_bare_sha_range(self):
        # new_ref_base=None simulates collect_diff() finding no merge-base
        # (a genuine first-ever push / orphan branch) -- the bare-sha
        # fallback this test is named for.
        mock_result = MagicMock(stdout="", returncode=0)
        with patch.object(guard.subprocess, "run", return_value=mock_result) as mock_run:
            guard._collect_messages("0" * 40, "b" * 40, None)
        self.assertIn("b" * 40, mock_run.call_args[0][0])
        self.assertNotIn("0" * 40 + ".." + "b" * 40, mock_run.call_args[0][0])

    def test_new_branch_push_with_a_resolved_merge_base_uses_a_two_dot_range(self):
        # 2026-07-23 regression guard: when collect_diff() DOES find a
        # merge-base for a new branch, _collect_messages must range from
        # THAT, not fall back to the bare-sha (whole-history) scan.
        mock_result = MagicMock(stdout="", returncode=0)
        with patch.object(guard.subprocess, "run", return_value=mock_result) as mock_run:
            guard._collect_messages("0" * 40, "b" * 40, "m" * 40)
        self.assertIn("m" * 40 + ".." + "b" * 40, mock_run.call_args[0][0])

    def test_incremental_push_uses_a_two_dot_range(self):
        mock_result = MagicMock(stdout="", returncode=0)
        with patch.object(guard.subprocess, "run", return_value=mock_result) as mock_run:
            guard._collect_messages("a" * 40, "b" * 40, None)
        self.assertIn("a" * 40 + ".." + "b" * 40, mock_run.call_args[0][0])

    def test_log_call_uses_explicit_utf8(self):
        mock_result = MagicMock(stdout="", returncode=0)
        with patch.object(guard.subprocess, "run", return_value=mock_result) as mock_run:
            guard._collect_messages("a" * 40, "b" * 40, None)
        _, kwargs = mock_run.call_args
        self.assertEqual(kwargs.get("encoding"), "utf-8")
        self.assertEqual(kwargs.get("errors"), "replace")

    def test_multiline_messages_parse_into_separate_records(self):
        stdout = (f"sha1{guard._FLD}subject one\n\nbody line\n{guard._REC}"
                  f"sha2{guard._FLD}subject two\n{guard._REC}")
        mock_result = MagicMock(stdout=stdout, returncode=0)
        with patch.object(guard.subprocess, "run", return_value=mock_result):
            guard._collect_messages("a" * 40, "b" * 40, None)
        self.assertEqual([s for s, _ in guard.MESSAGES], ["sha1", "sha2"])
        self.assertIn("body line", guard.MESSAGES[0][1])

    def test_git_log_failure_warns_loudly(self):
        buf = io.StringIO()
        mock_result = MagicMock(stdout="", stderr="fatal: bad revision", returncode=128)
        with patch.object(guard.subprocess, "run", return_value=mock_result):
            with contextlib.redirect_stderr(buf):
                guard._collect_messages("a" * 40, "b" * 40, None)
        self.assertIn("FAIL-OPEN", buf.getvalue())
        self.assertEqual(guard.MESSAGES, [])


class TestSubprocessEncodingInvariant(unittest.TestCase):
    """Do-not-regress (2026-07-08, re-broken and re-fixed 2026-07-12): ANY
    subprocess call in the guard that decodes output (text=True) must pass
    encoding='utf-8', errors='replace'. Without it Windows decodes with cp1252,
    where byte 0x8f (in the ⚠️ variation selector) is undefined — the call
    raises, a blanket `except` swallows it, and the scan silently vets nothing.
    A source-level assertion is what makes this hold for call sites that do not
    exist yet. Calls WITHOUT text=True (e.g. taskkill) return bytes and are
    exempt — there is no decode to get wrong. Unchanged by the 2026-07-22 agy
    migration — run it and confirm rather than assume, since a failure here
    would be a real defect in the core file worth escalating immediately."""

    def test_every_decoding_subprocess_call_pins_utf8(self):
        with open(GUARD_PATH, encoding="utf-8") as f:
            tree = ast.parse(f.read())
        offenders = []
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call):
                continue
            fn = node.func
            if not (isinstance(fn, ast.Attribute) and fn.attr in ("run", "Popen")):
                continue
            if not (isinstance(fn.value, ast.Name) and fn.value.id == "subprocess"):
                continue
            kw = {k.arg: k.value for k in node.keywords if k.arg}
            decodes = "text" in kw or "encoding" in kw or "universal_newlines" in kw
            if not decodes:
                continue  # bytes mode — nothing to decode wrongly
            enc = kw.get("encoding")
            errs = kw.get("errors")
            ok = (isinstance(enc, ast.Constant) and enc.value == "utf-8"
                  and isinstance(errs, ast.Constant) and errs.value == "replace")
            if not ok:
                offenders.append(f"line {node.lineno}: subprocess.{fn.attr}")
        self.assertEqual(offenders, [], f"missing encoding='utf-8', errors='replace': {offenders}")

    def test_kwargs_dict_call_sites_are_covered_by_the_popen_test(self):
        """_run_agy builds its kwargs in a dict and unpacks with **kwargs, so
        the AST check above cannot see them (the keyword node's .arg is None
        for a ** unpack) — the live assertion in
        TestAgyCheckSturdiness.test_popen_called_with_explicit_utf8_and_replace
        is what covers it. This test exists so that pairing is not accidental."""
        with open(GUARD_PATH, encoding="utf-8") as f:
            src = f.read()
        self.assertIn('encoding="utf-8", errors="replace"', src)


class TestHelpAndBareInvocation(unittest.TestCase):
    """Live incident 2026-08-17: push-public ran 'pre-push-pii-guard --help',
    which had no --help path and fell into the stdin protocol, blocking forever.
    Fixed: --help/-h print usage and exit 0 WITHOUT reading stdin."""

    def test_help_flag_exits_zero_with_usage(self):
        """Invoking with --help should print usage and exit 0, not hang on stdin."""
        with tempfile.TemporaryDirectory() as tmp:
            guard_path = os.path.join(tmp, "guard")
            shutil.copy(GUARD_PATH, guard_path)
            # Run with --help, with stdin explicitly closed to prove we don't read it.
            result = subprocess.run(
                [sys.executable, guard_path, "--help"],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=30,  # Should exit quickly; generous timeout avoids CI startup spikes.
                encoding="utf-8",
                errors="replace",
            )
        self.assertEqual(result.returncode, 0, f"exit 0, got {result.returncode}")
        self.assertIn("PII scanner", result.stderr)
        self.assertIn("--full", result.stderr)
        self.assertIn("--record-review", result.stderr)

    def test_short_help_flag_also_works(self):
        """-h should behave the same as --help."""
        with tempfile.TemporaryDirectory() as tmp:
            guard_path = os.path.join(tmp, "guard")
            shutil.copy(GUARD_PATH, guard_path)
            result = subprocess.run(
                [sys.executable, guard_path, "-h"],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=30,
                encoding="utf-8",
                errors="replace",
            )
        self.assertEqual(result.returncode, 0)
        self.assertIn("PII scanner", result.stderr)

    def test_bare_invocation_with_closed_stdin_exits_zero(self):
        """Bare invocation (no args) with closed stdin should print usage and exit,
        not block forever reading from a pipe that will never close."""
        with tempfile.TemporaryDirectory() as tmp:
            guard_path = os.path.join(tmp, "guard")
            shutil.copy(GUARD_PATH, guard_path)
            result = subprocess.run(
                [sys.executable, guard_path],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=30,  # Generous timeout avoids CI cold-start flakes.
                encoding="utf-8",
                errors="replace",
            )
        self.assertEqual(result.returncode, 0)
        self.assertIn("PII scanner", result.stderr)


# ---------------------------------------------------------------------------
# WP-SCAN-B (2026-12): PA_HOME, tripwire#N redaction, classified LLM failures,
# structural layer, commit mode, private remotes, strict release mode.
# Every subprocess test runs the guard as a real child process against a throw-
# away git repo and a throw-away PA_HOME, with a stub agy (AGY_CMD).
# ---------------------------------------------------------------------------

SCRIPTS_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# Literals are composed at run time so this file itself stays clean under CI's
# structural scan.
_USERS = "/" + "Users" + "/"
HOME_PATH = _USERS + "realperson" + "/work/notes.txt"
MACHINE_PATH = "D:" + "\\pa-framework" + "\\run.ps1"
FAKE_KEY = "sk-" + "ant-" + "A" * 30


def _write(path, text, mode=None):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)
    if mode:
        os.chmod(path, mode)
    return path


def _clean_env(extra=None):
    env = {k: v for k, v in os.environ.items()
           if not k.startswith(("PA_", "GIT_", "AGY_", "ZCLAUDE_"))}
    env.update({"GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_SYSTEM": os.devnull,
                "GIT_CONFIG_NOSYSTEM": "1",
                "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.com",
                "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.com"})
    env.update(extra or {})
    return env


def _git(repo, *args, env=None, check=True, input=None):
    r = subprocess.run(["git", "-C", repo, *args], capture_output=True, text=True, encoding="utf-8", errors="replace",
                       env=env or _clean_env(), input=input)
    if check and r.returncode != 0:
        raise AssertionError(f"git {args} failed: {r.stderr}")
    return r


def _find_sh():
    """A POSIX sh for the Windows stub wrapper: PATH first, then the one Git for
    Windows bundles next to git.exe. None when neither exists."""
    found = shutil.which("sh")
    if found:
        return found
    git = shutil.which("git")
    if git:
        root = os.path.dirname(os.path.dirname(os.path.abspath(git)))
        for rel in (("usr", "bin", "sh.exe"), ("bin", "sh.exe")):
            cand = os.path.join(root, *rel)
            if os.path.isfile(cand):
                return cand
    return None


def _stub(dirpath, name, body):
    """A fake agy: a /bin/sh script. $PF is the prompt file path (the -p @file arg).
    Windows cannot exec a #!/bin/sh file (WinError 193), so there the script gets a
    .cmd wrapper that runs it with Git for Windows' sh; the guard already runs
    .cmd shims through cmd /c, exactly like the real agy shim."""
    # On Windows the .cmd wrapper hands the last argument over in $STUB_LAST: msys sh
    # expands a command-line "@file" argument as a response file, which would eat the
    # "-p @<prompt file>" value before the stub could read it.
    last = 'last=$STUB_LAST\n' if os.name == "nt" else 'for a in "$@"; do last=$a; done\n'
    script = ("#!/bin/sh\n"
              + last
              + 'PF=$(printf %s "$last" | sed "s/^@//")\n'
              + body)
    path = _write(os.path.join(dirpath, name), script, 0o755)
    if os.name != "nt":
        return path
    sh = _find_sh()
    if sh is None:
        raise unittest.SkipTest("no POSIX sh available to run the stub engine")
    # the stub body uses sed/grep/wc/tr: put Git for Windows' coreutils dir on PATH
    shdir = os.path.dirname(sh)
    tools = [c for c in (shdir, os.path.join(shdir, "..", "usr", "bin"),
                         os.path.join(shdir, "..", "..", "usr", "bin"))
             if os.path.isfile(os.path.join(c, "sed.exe"))]
    wrapper = path + ".cmd"
    with open(wrapper, "w", encoding="utf-8", newline="\r\n") as f:
        f.write('@echo off\nset "PATH=%s;%%PATH%%"\nfor %%%%a in (%%*) do set "STUB_LAST=%%%%~a"\n"%s" "%%~dp0%s"\n'
                % (os.path.normpath(tools[0]) if tools else shdir, sh, name))
    return wrapper


class StubMixin:
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="pii-guard-t-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.home = os.path.join(self.tmp, "pahome")
        os.makedirs(self.home)
        self.count = os.path.join(self.tmp, "count")
        _write(self.count, "")

    def stub(self, name, body):
        # one appended line per call (atomic under --jobs N); $n = calls so far
        count = self.count.replace("\\", "/")  # forward slashes: safe inside sh double quotes on Windows
        return _stub(self.tmp, name, 'echo x >> "' + count + '"; n=$(wc -l < "' + count
                     + '" | tr -d " ")\n' + body)

    def calls(self):
        with open(self.count) as f:
            return len(f.read().splitlines())


class TestPaHomeResolution(unittest.TestCase):
    def test_env_wins_then_git_config_then_default(self):
        tmp = tempfile.mkdtemp(prefix="pii-guard-home-")
        self.addCleanup(shutil.rmtree, tmp, True)
        subprocess.run(["git", "init", "-q", tmp], check=True, env=_clean_env())
        _git(tmp, "config", "pa.home", os.path.join(tmp, "cfg-home"))
        cwd = os.getcwd()
        self.addCleanup(os.chdir, cwd)
        os.chdir(tmp)
        env = _clean_env()
        with patch.dict(os.environ, env, clear=True):
            self.assertEqual(guard._resolve_pa_home(), os.path.join(tmp, "cfg-home"))
        with patch.dict(os.environ, dict(env, PA_HOME="/explicit/home"), clear=True):
            self.assertEqual(guard._resolve_pa_home(), "/explicit/home")
        _git(tmp, "config", "--unset", "pa.home")
        with patch.dict(os.environ, dict(env, HOME=tmp), clear=True):
            self.assertEqual(guard._resolve_pa_home(), os.path.join(os.path.expanduser("~"), ".pa"))


class TestTripwireNumbering(unittest.TestCase):
    def test_scan_text_and_path_cite_the_number_not_the_pattern(self):
        pat = "Secretname" + ".?Corp"
        out = guard.scan_text("a.py", "x = 1\nSecretnameCorp here\n", ["NEVER_X_\\d{9}", pat])
        self.assertEqual(out, ["a.py:2 tripwire#2"])
        out = guard.scan_path("dir/SecretnameCorp_x.py", [pat])
        self.assertEqual(out, ["dir/SecretnameCorp_x.py [PATH] tripwire#1"])
        self.assertNotIn(pat, " ".join(out))

    def test_redact_replaces_every_match_with_its_number(self):
        red = guard.redact_tripwires("alpha Foo-Bar beta zed", [r"foo.bar", r"\bzed\b"])
        self.assertEqual(red, "alpha [tripwire#1] beta [tripwire#2]")

    def test_redact_cannot_rematch_its_own_marker(self):
        self.assertEqual(guard.redact_tripwires("secret 7", [r"\d", "secret"]),
                         "[tripwire#2] [tripwire#1]")


class TestFailureClasses(StubMixin, unittest.TestCase):
    def _run(self, body, timeout=None, tripwires=()):
        s = self.stub("agy", body)
        env = {"AGY_CMD": s}
        if timeout:
            env["PA_PII_AGY_TIMEOUT"] = str(timeout)
        with patch.dict(os.environ, env), contextlib.redirect_stderr(io.StringIO()):
            res = guard.agy_check("x = 1", list(tripwires))
        return res, guard.LLM_SKIP_REASON

    def test_sign_in(self):
        (clean, _, ok), reason = self._run('echo "Error: please sign in to continue" >&2; exit 1\n')
        self.assertFalse(ok)
        self.assertIn("agy exit 1; class=sign-in", reason)
        self.assertEqual(self.calls(), 1, "sign-in must never be retried")

    def test_quota(self):
        (_, _, ok), reason = self._run('echo "429 RESOURCE_EXHAUSTED" >&2; exit 1\n')
        self.assertFalse(ok)
        self.assertIn("agy exit 1; class=quota", reason)
        self.assertEqual(self.calls(), 1, "quota must never be retried")

    def test_timeout(self):
        (_, _, ok), reason = self._run("sleep 30\n", timeout=1)
        self.assertFalse(ok)
        self.assertIn("class=timeout", reason)
        self.assertEqual(self.calls(), 2, "a timeout gets exactly one retry")

    def test_empty(self):
        (_, _, ok), reason = self._run("exit 0\n")
        self.assertFalse(ok)
        self.assertIn("agy exit 0; class=empty", reason)

    def test_unparseable_and_exit_n(self):
        (_, _, ok), reason = self._run('echo "hmm not sure"\n')
        self.assertIn("agy exit 0; class=unparseable", reason)
        (_, _, ok), reason = self._run('echo boom >&2; exit 3\n')
        self.assertIn("agy exit 3; class=exit-3", reason)

    def test_excerpt_is_short_and_tripwire_redacted(self):
        (_, _, ok), reason = self._run('echo "oops Secretname ' + "z" * 400 + '" >&2; exit 2\n',
                                       tripwires=["Secretname"])
        self.assertIn("[tripwire#1]", reason)
        self.assertNotIn("Secretname", reason)
        self.assertLessEqual(len(reason.split(": ", 1)[1]), 160)

    def test_violation_reason_is_redacted(self):
        (clean, reason, ok), _ = self._run('echo "VIOLATION: found Secretname in file"\n',
                                           tripwires=["Secretname"])
        self.assertTrue(ok)
        self.assertFalse(clean)
        self.assertEqual(reason, "found [tripwire#1] in file")


class RepoMixin(StubMixin):
    """A throwaway repo that carries the structural scanner + separation checker
    exactly where the guard looks for them (<toplevel>/pa/scripts/)."""

    def make_repo(self, with_scanner=True):
        self.repo = os.path.join(self.tmp, "repo")
        os.makedirs(self.repo)
        subprocess.run(["git", "init", "-q", "-b", "main", self.repo], check=True, env=_clean_env())
        if with_scanner:
            dest = os.path.join(self.repo, "pa", "scripts")
            os.makedirs(dest)
            for name in ("pii_ci_scan.py", "public_separation_check.py"):
                shutil.copy(os.path.join(SCRIPTS_DIR, name), os.path.join(dest, name))
        hook = os.path.join(self.repo, ".git", "hooks", "commit-msg")
        shutil.copy(GUARD_PATH, hook)
        os.chmod(hook, 0o755)
        _write(os.path.join(self.repo, "README.txt"), "base\n")
        _git(self.repo, "add", "-A")
        _git(self.repo, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "base")
        self.env = _clean_env({"PA_HOME": self.home})

    def commit(self, msg="work", *paths, env=None):
        args = ["commit", "-q", "-m", msg]
        if paths:
            args += ["--", *paths]
        r = _git(self.repo, *args, env=env or self.env, check=False)
        return r.returncode, r.stdout + r.stderr


class TestCommitMode(RepoMixin, unittest.TestCase):
    def setUp(self):
        super().setUp()
        self.make_repo()
        _write(os.path.join(self.home, "pii-tripwires.txt"), "Secretname\n")

    def stage(self, rel, text):
        _write(os.path.join(self.repo, rel), text)
        _git(self.repo, "add", "--", rel)

    def test_clean_commit_passes_silently(self):
        self.stage("src/a.py", "x = 1\n")
        _write(os.path.join(self.home, "operator-identifiers.txt"), "# none\nneverhere_zz\n")
        rc, out = self.commit()
        self.assertEqual(rc, 0, out)
        self.assertEqual(out.strip(), "", "a clean commit prints nothing")

    def test_staged_plan_record_is_refused_by_path(self):
        self.stage("plans/x/y.md", "hello\n")
        rc, out = self.commit()
        self.assertNotEqual(rc, 0)
        self.assertIn("pii-guard commit: REFUSED 1 finding(s)", out)
        self.assertIn("  private-plan-record PATH plans/x/y.md", out)

    def test_plans_readme_is_allowed(self):
        self.stage("plans/README.md", "about plans\n")
        rc, out = self.commit()
        self.assertEqual(rc, 0, out)

    def test_staged_machine_path_is_refused_with_line(self):
        self.stage("run.ps1", "# a\n& '" + MACHINE_PATH + "'\n")
        rc, out = self.commit()
        self.assertNotEqual(rc, 0)
        self.assertIn("  machine-path run.ps1:2", out)

    def test_composed_secret_is_refused_and_not_echoed(self):
        self.stage("cfg.py", "KEY = '" + FAKE_KEY + "'\n")
        rc, out = self.commit()
        self.assertNotEqual(rc, 0)
        self.assertIn("  anthropic-api-key cfg.py:1", out)
        self.assertIn("  credential cfg.py:1", out)
        self.assertNotIn(FAKE_KEY, out)

    def test_message_with_home_path_is_refused(self):
        self.stage("src/a.py", "x = 1\n")
        rc, out = self.commit("fix " + HOME_PATH)
        self.assertNotEqual(rc, 0)
        self.assertIn("  private-absolute-path MSG:1", out)
        self.assertNotIn("realperson", out)

    def test_staged_line_inside_ignore_sentinels_passes(self):
        self.stage("fixture.py", "# pii-scan:ignore-start\nP = '" + MACHINE_PATH + "'\n# pii-scan:ignore-end\n")
        rc, out = self.commit()
        self.assertEqual(rc, 0, out)

    def test_sentinel_block_does_not_hide_a_later_line(self):
        self.stage("fixture.py", "# pii-scan:ignore-start\nok = 1\n# pii-scan:ignore-end\nP = '" + MACHINE_PATH + "'\n")
        rc, out = self.commit()
        self.assertNotEqual(rc, 0)
        self.assertIn("  machine-path fixture.py:4", out)

    def test_tripwire_hit_cites_number_only(self):
        self.stage("notes.txt", "contact Secretname today\n")
        rc, out = self.commit()
        self.assertNotEqual(rc, 0)
        self.assertIn("  tripwire#1 notes.txt:1", out)
        self.assertNotIn("Secretname", out)

    def test_tripwire_in_path_and_message(self):
        self.stage("secretname_report.txt", "fine\n")
        rc, out = self.commit("about Secretname")
        self.assertIn("  tripwire#1 PATH secretname_report.txt", out)
        self.assertIn("  tripwire#1 MSG:1", out)

    def test_comment_lines_in_message_are_ignored(self):
        self.stage("src/a.py", "x = 1\n")
        msg = os.path.join(self.tmp, "msg")
        _write(msg, "subject\n# " + HOME_PATH + "\n")
        r = subprocess.run([sys.executable, GUARD_PATH, "--commit-msg", msg], cwd=self.repo,
                           env=self.env, capture_output=True, text=True, encoding="utf-8", errors="replace")
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_pathspec_commit_checks_the_temporary_index_only(self):
        _write(os.path.join(self.repo, "B.txt"), "b0\n")
        _git(self.repo, "add", "B.txt")
        _git(self.repo, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "b")
        self.stage("bad.ps1", "& '" + MACHINE_PATH + "'\n")
        _write(os.path.join(self.repo, "B.txt"), "b1\n")
        rc, out = self.commit("only b", "B.txt")
        self.assertEqual(rc, 0, "the staged-but-excluded bad file must not block a pathspec commit: " + out)
        rc, out = self.commit("now all")
        self.assertNotEqual(rc, 0)
        self.assertIn("machine-path bad.ps1:1", out)

    def test_missing_lists_notice_once_each_and_do_not_refuse(self):
        os.remove(os.path.join(self.home, "pii-tripwires.txt"))
        self.stage("src/a.py", "x = 1\n")
        rc, out = self.commit()
        self.assertEqual(rc, 0, out)
        self.assertEqual(out.count("no tripwire list"), 1)

    def test_missing_structural_scanner_refuses(self):
        shutil.rmtree(os.path.join(self.repo, "pa"))
        self.stage("src/a.py", "x = 1\n")
        rc, out = self.commit()
        self.assertNotEqual(rc, 0)
        self.assertIn("pii-guard: structural scanner missing at ", out)
        self.assertIn("pa/scripts/pii_ci_scan.py — refusing", out)

    def test_identifier_path_and_history_msg_layers(self):
        _write(os.path.join(self.home, "operator-identifiers.txt"),
               "# LAYER=path\nzzperson\n# LAYER=history-msg\nyyperson\n")
        self.stage("zzperson_notes.txt", "fine\n")
        rc, out = self.commit("thanks yyperson")
        self.assertNotEqual(rc, 0)
        self.assertIn("  identifier#1 PATH zzperson_notes.txt", out)
        self.assertIn("  identifier#2 MSG:1", out)
        self.assertNotIn("yyperson", out)

    def test_unreadable_index_refuses_instead_of_passing(self):  # commit mode
        self.stage("run.ps1", "& '" + MACHINE_PATH + "'\n")
        bad = os.path.join(self.tmp, "bad-index")
        _write(bad, "not an index\n")
        msg = os.path.join(self.tmp, "msg")
        _write(msg, "subject\n")
        r = subprocess.run([sys.executable, GUARD_PATH, "--commit-msg", msg], cwd=self.repo,
                           env=dict(self.env, GIT_INDEX_FILE=bad), capture_output=True, text=True, encoding="utf-8", errors="replace")
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("cannot read the staged", r.stderr)
        self.assertIn("refusing", r.stderr)

    def test_diff_prefix_config_does_not_break_sentinel_lookup(self):
        _git(self.repo, "config", "diff.mnemonicPrefix", "true")
        self.stage("fixture.py", "# pii-scan:ignore-start\nP = '" + MACHINE_PATH + "'\n# pii-scan:ignore-end\n")
        rc, out = self.commit()
        self.assertEqual(rc, 0, out)
        self.stage("bad.py", "P = '" + MACHINE_PATH + "'\n")
        rc, out = self.commit()
        self.assertNotEqual(rc, 0)
        self.assertIn("  machine-path bad.py:1", out)

    def test_bypass_is_recorded(self):
        self.stage("plans/x/y.md", "hello\n")
        env = dict(self.env, PA_SKIP_PII_GUARD="1")
        rc, out = self.commit(env=env)
        self.assertEqual(rc, 0, out)
        self.assertTrue(os.path.isfile(os.path.join(self.home, "pii-guard-bypass.jsonl")))


class TestPrivateRemote(RepoMixin, unittest.TestCase):
    def _push(self, remote):
        sha = _git(self.repo, "rev-parse", "HEAD").stdout.strip()
        stdin = f"refs/heads/main {sha} refs/heads/main {'0' * 40}\n"
        return subprocess.run([sys.executable, GUARD_PATH, remote, "git@example.com:x/y.git"],
                              cwd=self.repo, env=self.env, input=stdin, capture_output=True, text=True, encoding="utf-8", errors="replace")

    def setUp(self):
        super().setUp()
        self.make_repo()
        _write(os.path.join(self.repo, "plans", "a", "b.md"), "private\n")
        _git(self.repo, "add", "-A")
        _git(self.repo, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "plans")
        _git(self.repo, "config", "pa.privateRemotes", "personal")

    def test_listed_remote_is_skipped(self):
        r = self._push("personal")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("pii-guard: remote 'personal' is in pa.privateRemotes — not a publish target; skipped",
                      r.stderr)

    def test_unlisted_remote_is_still_gated(self):
        r = self._push("origin")
        self.assertEqual(r.returncode, 1, r.stderr)
        self.assertIn("private-plan-record", r.stderr)


class TestPushStructuralLayer(RepoMixin, unittest.TestCase):
    def test_pre_push_refuses_when_structural_scanner_is_missing(self):
        self.make_repo(with_scanner=False)
        _write(os.path.join(self.repo, "a.py"), "x = 1\n")
        _git(self.repo, "add", "-A")
        _git(self.repo, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "a")
        sha = _git(self.repo, "rev-parse", "HEAD").stdout.strip()
        r = subprocess.run([sys.executable, GUARD_PATH, "origin", "u"], cwd=self.repo, env=self.env,
                           input=f"refs/heads/main {sha} refs/heads/main {'0' * 40}\n",
                           capture_output=True, text=True, encoding="utf-8", errors="replace")
        self.assertEqual(r.returncode, 1)
        self.assertIn("structural scanner missing at", r.stderr)
        self.assertIn("— refusing", r.stderr)

    def test_full_mode_warns_and_continues_without_scanner(self):
        self.make_repo(with_scanner=False)
        r = subprocess.run([sys.executable, GUARD_PATH, "--full", "--no-llm"], cwd=self.repo,
                           env=dict(self.env, GIT_DIR=os.path.join(self.repo, ".git")),
                           capture_output=True, text=True, encoding="utf-8", errors="replace")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("structural regex layer", r.stdout)

    def test_full_mode_reports_structural_classes(self):
        self.make_repo()
        _write(os.path.join(self.repo, "plans", "q", "r.md"), "x\n")
        _git(self.repo, "add", "-A")
        _git(self.repo, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "p")
        r = subprocess.run([sys.executable, GUARD_PATH, "--full", "--no-llm"], cwd=self.repo,
                           env=dict(self.env, GIT_DIR=os.path.join(self.repo, ".git")),
                           capture_output=True, text=True, encoding="utf-8", errors="replace")
        self.assertIn("plans/q/r.md [PATH] structural: private-plan-record", r.stdout)


class StrictBase(RepoMixin):
    def setUp(self):
        super().setUp()
        self.make_repo(with_scanner=False)  # strict mode needs no scanner; keeps chunk counts exact
        self.state = os.path.join(self.tmp, "state.jsonl")
        _write(os.path.join(self.home, "pii-tripwires.txt"), "Secretname\n")

    def commit_tree(self, files):
        for rel, text in files.items():
            _write(os.path.join(self.repo, rel), text)
        _git(self.repo, "add", "-A")
        _git(self.repo, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "tree")

    def strict(self, stub, *extra, env=None):
        e = dict(self.env, AGY_CMD=stub, PA_PII_STRICT_BACKOFF="0,0,0", **(env or {}))
        return subprocess.run([sys.executable, GUARD_PATH, "--full", "--strict", "--repo", self.repo,
                               "--commit", "HEAD", "--state", self.state, *extra],
                              env=e, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=300)

    def rows(self):
        out = []
        with open(self.state, encoding="utf-8") as f:
            for line in f:
                obj = json.loads(line)
                if "chunk" in obj:
                    out.append(obj)
        return out


FOUR_DIRS = {f"d{i}/f.py": "\n".join(f"v{i}_{j} = {j}" for j in range(5)) + "\n" for i in range(6)}
# 6 directories + the README.txt of the base commit = 7 chunks


class TestStrictMode(StrictBase, unittest.TestCase):
    def test_all_clean_stub_gives_clean_and_a_verdict_file(self):
        self.commit_tree(FOUR_DIRS)
        r = self.strict(self.stub("agy", "echo CLEAN\n"), "--jobs", "2")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("STRICT RESULT judged=7/7 violations=0 unjudged=0 binary=0 verdict=CLEAN",
                      r.stdout)
        with open(self.state + ".verdict.json") as f:
            v = json.load(f)
        import hashlib
        ls = _git(self.repo, "ls-tree", "-r", "HEAD").stdout.splitlines()
        lines = sorted(f"{ln.split(chr(9), 1)[1]}\t{ln.split(chr(9), 1)[0].split()[2]}" for ln in ls)
        want = hashlib.sha256(("\n".join(lines) + "\n").encode()).hexdigest()
        self.assertEqual(v["blobs_sha256"], want)
        self.assertEqual(v["tree"], _git(self.repo, "rev-parse", "HEAD^{tree}").stdout.strip())
        self.assertEqual((v["judged"], v["total"], v["engine"]), (7, 7, "agy"))
        with open(self.state + ".progress.json") as f:
            hb = json.load(f)
        self.assertEqual((hb["judged"], hb["total"], hb["violations"]), (7, 7, 0))
        self.assertTrue(all(row["engine"] == "agy" for row in self.rows()))
        self.assertTrue(all(row["votes"] == "C" for row in self.rows()))

    def test_strict_without_full_fails_loudly_and_never_passes(self):
        # a forgotten --full once fell into the push path and exited 0, silently
        self.commit_tree(FOUR_DIRS)
        e = dict(self.env, AGY_CMD=self.stub("agy", "echo CLEAN\n"))
        r = subprocess.run([sys.executable, GUARD_PATH, "--strict", "--repo", self.repo,
                            "--commit", "HEAD", "--state", self.state],
                           env=e, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60, input="")
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertIn("strict: --strict requires --full", r.stderr)
        self.assertFalse(os.path.exists(self.state + ".verdict.json"))

    def test_garbled_chunk_is_unjudged_and_incomplete(self):
        self.commit_tree(dict(FOUR_DIRS, **{"d3/f.py": "GARBLEMARK = 1\n"}))
        stub = self.stub("agy", 'if grep -q GARBLEMARK "$PF"; then echo "hmm unsure"; else echo CLEAN; fi\n')
        r = self.strict(stub, "--jobs", "1")
        self.assertEqual(r.returncode, 4, r.stdout + r.stderr)
        self.assertIn("unjudged=1 binary=0 verdict=INCOMPLETE", r.stdout)
        self.assertFalse(os.path.exists(self.state + ".verdict.json"))
        self.assertEqual(self.calls(), 6 + 4, "6 good chunks once, the garbled one 1+3 retries")

    def test_violation_is_located_and_reason_stays_in_state(self):
        self.commit_tree(dict(FOUR_DIRS, **{"d2/f.py": "a = 1\nVIOLMARK = 2\nb = 3\n"}))
        stub = self.stub("agy", 'if grep -q VIOLMARK "$PF"; then echo "VIOLATION: reason-xyz"; else echo CLEAN; fi\n')
        r = self.strict(stub, "--jobs", "1")
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertRegex(r.stdout, r"STRICT VIOLATION d2/f\.py:1-3 chunk=[0-9a-f]{8}")
        self.assertIn("verdict=VIOLATIONS", r.stdout)
        self.assertNotIn("reason-xyz", r.stdout + r.stderr)
        self.assertTrue(any(row["reason"] == "reason-xyz" for row in self.rows()))

    def _row_for(self, path):
        return next(row for row in self.rows()
                    if any(rng[0] == path for rng in row["ranges"]))

    def test_one_flag_is_cleared_by_two_clean_rereads(self):
        self.commit_tree(dict(FOUR_DIRS, **{"d2/f.py": "FLUKEMARK = 1\n"}))
        marker = os.path.join(self.tmp, "fluke-seen").replace("\\", "/")
        stub = self.stub("agy",
                         'if grep -q FLUKEMARK "$PF"; then\n'
                         '  if [ -f "' + marker + '" ]; then echo CLEAN; '
                         'else echo seen > "' + marker + '"; echo "VIOLATION: fluke-reason"; fi\n'
                         'else echo CLEAN; fi\n')
        r = self.strict(stub, "--jobs", "1")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("STRICT RESULT judged=7/7 violations=0 unjudged=0 binary=0 verdict=CLEAN",
                      r.stdout)
        self.assertRegex(r.stdout, r"STRICT CONFIRM chunk=[0-9a-f]{8} votes=V-C-C verdict=CLEAN")
        self.assertNotIn("fluke-reason", r.stdout + r.stderr)
        row = self._row_for("d2/f.py")
        self.assertEqual(row["verdict"], "CLEAN")
        self.assertEqual(row["votes"], "V-C-C")
        self.assertEqual(row["flagged_reason"], "fluke-reason")
        self.assertEqual(self.calls(), 7 + 2)

    def test_two_flags_confirm_a_finding(self):
        self.commit_tree(dict(FOUR_DIRS, **{"d2/f.py": "a = 1\nVIOLMARK = 2\nb = 3\n"}))
        stub = self.stub("agy", 'if grep -q VIOLMARK "$PF"; then echo "VIOLATION: reason-xyz"; else echo CLEAN; fi\n')
        r = self.strict(stub, "--jobs", "1")
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertEqual(len([ln for ln in r.stdout.splitlines()
                              if ln.startswith("STRICT VIOLATION ")]), 1)
        self.assertRegex(r.stdout, r"STRICT CONFIRM chunk=[0-9a-f]{8} votes=V-V verdict=VIOLATION")
        row = self._row_for("d2/f.py")
        self.assertEqual(row["verdict"], "VIOLATION")
        self.assertEqual(row["votes"], "V-V")
        self.assertEqual(row["reason"], "reason-xyz")
        self.assertNotIn("reason-xyz", r.stdout + r.stderr)
        self.assertEqual(self.calls(), 6 + 2)

    def test_tie_with_failed_third_read_keeps_the_flag(self):
        self.commit_tree(dict(FOUR_DIRS, **{"d2/f.py": "TIE = 1\n"}))
        tie = os.path.join(self.tmp, "tie-count").replace("\\", "/")
        stub = self.stub("agy",
                         'if grep -q TIE "$PF"; then echo x >> "' + tie + '"; '
                         'tn=$(wc -l < "' + tie + '" | tr -d " ")\n'
                         '  if [ "$tn" -eq 1 ]; then echo "VIOLATION: tie-reason"; '
                         'elif [ "$tn" -eq 2 ]; then echo CLEAN; else echo garbled; fi\n'
                         'else echo CLEAN; fi\n')
        r = self.strict(stub, "--jobs", "1")
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertRegex(r.stdout, r"STRICT CONFIRM chunk=[0-9a-f]{8} votes=V-C-x verdict=VIOLATION")
        row = self._row_for("d2/f.py")
        self.assertEqual(row["verdict"], "VIOLATION")
        self.assertEqual(row["votes"], "V-C-x")
        self.assertEqual(row["reason"], "tie-reason")
        self.assertEqual(self.calls(), 6 + 6)

    def _seed_old_finding_state(self):
        """--limit 6 seeds a real header + six CLEAN rows; the rewrite adds an
        old-format finding (verdict VIOLATION, a reason, no votes key) as the
        row of the never-judged seventh piece."""
        self.commit_tree(FOUR_DIRS)
        r = self.strict(self.stub("agy", "echo CLEAN\n"), "--limit", "6", "--jobs", "1")
        self.assertEqual(r.returncode, 4, r.stdout + r.stderr)
        with open(self.state, encoding="utf-8") as f:
            objs = [json.loads(ln) for ln in f if ln.strip()]
        header = next(o for o in objs if o.get("header"))
        seed_rows = [o for o in objs if "chunk" in o]
        self.assertEqual(len(seed_rows), 6)
        names = ["README.txt"] + [f"d{i}/f.py" for i in range(6)]
        files = []
        for n in names:
            with open(os.path.join(self.repo, n), encoding="utf-8") as f:
                files.append((n, f.read()))
        chunks = guard.strict_build_chunks(files)
        seeded = {row["chunk"] for row in seed_rows}
        missing = next(c for c in chunks if c["id"] not in seeded)
        old_row = {"chunk": missing["id"], "ranges": missing["ranges"], "verdict": "VIOLATION",
                   "engine": "agy", "ts": header["started"], "reason": "old-reason",
                   "latency_s": 1.0}
        with open(self.state, "w", encoding="utf-8", newline="\n") as f:
            f.write(json.dumps(header, ensure_ascii=False) + "\n")
            for row in seed_rows + [old_row]:
                f.write(json.dumps(row, ensure_ascii=False) + "\n")
        return missing["id"]

    def test_old_finding_without_votes_is_read_again(self):
        missing = self._seed_old_finding_state()
        _write(self.count, "")
        r = self.strict(self.stub("agy", "echo CLEAN\n"), "--jobs", "1")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("STRICT RESULT judged=7/7 violations=0 unjudged=0 binary=0 verdict=CLEAN",
                      r.stdout)
        self.assertEqual(self.calls(), 1)
        rows = [row for row in self.rows() if row["chunk"] == missing]
        self.assertEqual(rows[-1]["verdict"], "CLEAN")
        self.assertEqual(rows[-1]["votes"], "C")

    def test_same_seeded_state_is_estimated_as_work_still_to_do(self):
        self._seed_old_finding_state()
        before = self.calls()
        r = self.strict(self.stub("agy", "echo CLEAN\n"), "--estimate")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("STRICT ESTIMATE chunks=7 remaining=1", r.stdout)
        self.assertEqual(self.calls(), before)

    def test_kill_then_resume_calls_only_the_remainder(self):
        self.commit_tree(FOUR_DIRS)
        if os.name == "nt":
            # No SIGKILL/$PPID on Windows: the stub walks up from its own process to the
            # nearest python.exe (the guard) and force-terminates it.
            ps1 = _write(os.path.join(self.tmp, "killguard.ps1"),
                         "param([int]$p)\n"
                         "while ($p) {\n"
                         "  $i = Get-CimInstance Win32_Process -Filter \"ProcessId=$p\"\n"
                         "  if (-not $i) { break }\n"
                         "  if ($i.Name -like 'python*') { Stop-Process -Id $p -Force; break }\n"
                         "  $p = $i.ParentProcessId\n"
                         "}\n")
            kill = ('powershell -NoProfile -ExecutionPolicy Bypass -File "%s" "$(ps -W -p $$ | awk \'NR==2{print $4}\')"'
                    % ps1.replace("\\", "/"))
        else:
            kill = "kill -9 $PPID"
        killer = self.stub("kill", 'if [ "$n" -eq 4 ]; then ' + kill + '; sleep 5; fi\necho CLEAN\n')
        r = self.strict(killer, "--jobs", "1")
        self.assertNotIn("STRICT RESULT", r.stdout, "the guard must have been killed mid-run: " + r.stdout)
        if os.name == "nt":
            self.assertNotEqual(r.returncode, 0)  # TerminateProcess exit status is positive
        else:
            self.assertLess(r.returncode, 0, "the guard must have been SIGKILLed: " + r.stdout)
        self.assertEqual(len(self.rows()), 3)
        _write(self.count, "")
        r = self.strict(self.stub("agy2", "echo CLEAN\n"), "--jobs", "1")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(self.calls(), 7 - 3)
        self.assertIn("judged=7/7", r.stdout)

    def test_more_than_9000_lines_are_all_judged_not_sampled(self):
        self.commit_tree({"big/data.txt": "\n".join(f"row {i}" for i in range(9500)) + "\n"})
        r = self.strict(self.stub("agy", "echo CLEAN\n"), "--jobs", "4")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("judged=29/29", r.stdout)  # 28 pieces of big/data.txt + the root README piece
        self.assertNotIn("sampled", r.stdout + r.stderr)
        self.assertEqual(self.calls(), 29)

    def test_chunks_respect_line_and_char_caps_and_split_long_lines(self):
        files = [("a/x.txt", "\n".join("l%d" % i for i in range(1000)) + "\n"),
                 ("a/y.txt", "q" * 9000 + "\n\n   \nz\n")]
        chunks = guard.strict_build_chunks(files)
        for c in chunks:
            self.assertLessEqual(len(c["text"].splitlines()), 400)
            self.assertLessEqual(len(c["text"]), 48000 + 4000)
        self.assertTrue(all(len(ln) <= 4000 + len("a/y.txt: ") for c in chunks for ln in c["text"].splitlines()))
        self.assertEqual(sum(len(c["text"].splitlines()) for c in chunks), 1000 + 3 + 1)

    def test_binary_blob_is_counted_not_judged(self):
        self.commit_tree(FOUR_DIRS)
        with open(os.path.join(self.repo, "img.bin"), "wb") as f:
            f.write(b"\x00\x01\x02binary")
        _git(self.repo, "add", "-A")
        _git(self.repo, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "bin")
        r = self.strict(self.stub("agy", "echo CLEAN\n"))
        self.assertIn("STRICT BINARY img.bin", r.stdout)
        self.assertIn("binary=1 verdict=CLEAN", r.stdout)

    def test_invalid_utf8_file_is_still_judged(self):
        self.commit_tree(FOUR_DIRS)
        with open(os.path.join(self.repo, "latin.txt"), "wb") as f:
            f.write(b"caf\xe9 au lait\n")
        _git(self.repo, "add", "-A")
        _git(self.repo, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "latin")
        r = self.strict(self.stub("agy", "echo CLEAN\n"))
        self.assertIn("judged=7/7", r.stdout)  # latin.txt shares the root dir chunk with README.txt

    def test_jobs_out_of_range_exits_3(self):
        self.commit_tree(FOUR_DIRS)
        r = self.strict(self.stub("agy", "echo CLEAN\n"), "--jobs", "9")
        self.assertEqual(r.returncode, 3)
        self.assertIn("strict: --jobs must be 1..8", r.stderr)
        self.assertEqual(self.calls(), 0)

    def test_resume_after_tripwire_list_changed_exits_3(self):
        self.commit_tree(FOUR_DIRS)
        r = self.strict(self.stub("agy", "echo CLEAN\n"), "--limit", "2", "--jobs", "1")
        self.assertEqual(r.returncode, 4)
        _write(os.path.join(self.home, "pii-tripwires.txt"), "Secretname\nOtherTerm\n")
        r = self.strict(self.stub("agy", "echo CLEAN\n"), "--jobs", "1")
        self.assertEqual(r.returncode, 3)
        self.assertIn("strict: tripwire list changed since this state began", r.stderr)

    def test_sign_in_stops_at_once_with_exit_4(self):
        self.commit_tree(FOUR_DIRS)
        stub = self.stub("agy", 'echo "Please sign in" >&2; exit 1\n')
        r = self.strict(stub, "--jobs", "1")
        self.assertEqual(r.returncode, 4)
        self.assertIn("STRICT STOP class=sign-in", r.stdout)
        self.assertEqual(self.calls(), 1)

    def test_ten_consecutive_failures_stop(self):
        self.commit_tree(FOUR_DIRS)
        r = self.strict(self.stub("agy", 'echo "garbled"\n'), "--jobs", "1")
        self.assertEqual(r.returncode, 4)
        self.assertIn("STRICT STOP class=unparseable", r.stdout)
        self.assertEqual(self.calls(), 10)

    def test_estimate_makes_no_calls(self):
        self.commit_tree(FOUR_DIRS)
        r = self.strict(self.stub("agy", "echo CLEAN\n"), "--estimate")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("STRICT ESTIMATE chunks=7 remaining=7 jobs=4 latency_s=45 est_hours=", r.stdout)
        self.assertEqual(self.calls(), 0)

    def test_limit_runs_a_pilot(self):
        self.commit_tree(FOUR_DIRS)
        r = self.strict(self.stub("agy", "echo CLEAN\n"), "--limit", "2", "--jobs", "1")
        self.assertEqual(self.calls(), 2)
        self.assertEqual(r.returncode, 4)
        self.assertIn("judged=2/7", r.stdout)

    def test_zclaude_engine_is_explicit_and_recorded(self):
        self.commit_tree(FOUR_DIRS)
        z = self.stub("zc", "echo CLEAN\n")
        r = self.strict(os.path.join(self.tmp, "does-not-exist"), "--engine", "zclaude", "--jobs", "1",
                        env={"ZCLAUDE_CMD": z})
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertTrue(all(row["engine"] == "zclaude" for row in self.rows()))

    def test_self_test_pass_fail_and_stop(self):
        p = self.stub("agy", 'if grep -q "+91" "$PF"; then echo "VIOLATION: private record"; else echo CLEAN; fi\n')
        e = dict(self.env, AGY_CMD=p)
        cmd = [sys.executable, GUARD_PATH, "--full", "--strict", "--self-test"]
        r = subprocess.run(cmd, env=e, capture_output=True, text=True, encoding="utf-8", errors="replace")
        self.assertEqual((r.returncode, r.stdout.strip()), (0, "STRICT SELF-TEST PASS"))
        r = subprocess.run(cmd, env=dict(e, AGY_CMD=self.stub("agy2", "echo CLEAN\n")),
                           capture_output=True, text=True, encoding="utf-8", errors="replace")
        self.assertEqual(r.returncode, 3)
        self.assertIn("STRICT SELF-TEST FAIL private-record", r.stdout)
        r = subprocess.run(cmd, env=dict(e, AGY_CMD=self.stub("agy3", 'echo "uh"\n')),
                           capture_output=True, text=True, encoding="utf-8", errors="replace")
        self.assertEqual(r.returncode, 4)
        self.assertIn("STRICT STOP class=unparseable", r.stdout)

    def test_self_test_stop_message_never_echoes_a_list_term(self):
        # Tripwire list is "Secretname"; an engine that prints it back on a sign-in failure
        stub = self.stub("agy", 'echo "not logged in, sign in please: Secretname" >&2\nexit 1\n')
        r = subprocess.run([sys.executable, GUARD_PATH, "--full", "--strict", "--self-test"],
                           env=dict(self.env, AGY_CMD=stub), capture_output=True, text=True, encoding="utf-8", errors="replace")
        self.assertEqual(r.returncode, 4, r.stdout + r.stderr)
        self.assertIn("STRICT STOP class=sign-in", r.stdout)
        self.assertNotIn("Secretname", r.stdout + r.stderr)
        self.assertIn("[tripwire#1]", r.stderr)

    def test_plain_full_still_samples_and_fails_open(self):
        """The weekly --full keeps its sampling: strict did not change it."""
        self.commit_tree({"big/data.txt": "\n".join(f"row {i}" for i in range(9500)) + "\n"})
        r = subprocess.run([sys.executable, GUARD_PATH, "--full"], cwd=self.repo,
                           env=dict(self.env, AGY_CMD=self.stub("agy", "echo CLEAN\n"),
                                    GIT_DIR=os.path.join(self.repo, ".git")),
                           capture_output=True, text=True, encoding="utf-8", errors="replace")
        self.assertEqual(r.returncode, 0)
        self.assertIn("sampled", r.stdout)

    def test_strict_start_line_counts(self):
        # brief 01 (2026-12-08): one reuse line at run start — printed after the
        # --limit slice, before any judging, on every non-estimate/self-test run.
        self.commit_tree(FOUR_DIRS)
        r = self.strict(self.stub("agy", "echo CLEAN\n"), "--limit", "2", "--jobs", "1")
        self.assertEqual(r.returncode, 4, r.stdout + r.stderr)
        starts = [ln for ln in r.stdout.splitlines() if ln.startswith("STRICT START ")]
        self.assertEqual(starts, ["STRICT START chunks=7 reused=0 to_read=2"])
        self.assertLess(r.stdout.index("STRICT START"), r.stdout.index("STRICT RESULT"))
        judged_lines = [ln for ln in r.stdout.splitlines()
                        if ln.startswith(("STRICT CONFIRM", "STRICT VIOLATION"))]
        self.assertEqual(judged_lines, [], "an all-clean pilot prints no confirm/violation line")
        r2 = self.strict(self.stub("agy2", "echo CLEAN\n"), "--jobs", "1")
        self.assertEqual(r2.returncode, 0, r2.stdout + r2.stderr)
        starts2 = [ln for ln in r2.stdout.splitlines() if ln.startswith("STRICT START ")]
        self.assertEqual(starts2, ["STRICT START chunks=7 reused=2 to_read=5"])

    def test_row_records_list_shown(self):
        # brief 01 (2026-12-08): every stored strict row carries list_shown.
        self.commit_tree(FOUR_DIRS)
        r = self.strict(self.stub("agy", "echo CLEAN\n"), "--jobs", "2")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        stored = self.rows()
        self.assertEqual(len(stored), 7)
        for row in stored:
            self.assertIsInstance(row.get("list_shown"), int)
            self.assertGreaterEqual(row["list_shown"], 0)


# --- R8 prefilter: shared synthetic fixture (invented words only) -----------

R8_PATTERNS = [
    r"zqpayment",                 # 1 plain word
    r"\bzqclub fee\b",            # 2 word boundary
    r"(?:zqfoo|zqbar)baz",        # 3 alternation then literal
    r"zqcolou?r",                 # 4 optional char
    r"\d{3}-\d{4}",               # 5 no 3-char literal at all
    r"zqkelvin",                  # 6 text uses the Kelvin sign
    r"zqsplit",                   # 7 text uses the long s
    r"zqindigo",                  # 8 text uses dotted capital I
    r"\bzq snake token\b",        # 9 only matches via the separator view
    r"\bzq camel word\b",         # 10 only matches via the camelCase view
]
R8_LINES = [
    "ordinary harmless text",          # 1
    "pay zqPAYMENT now",               # 2 -> 1
    "the zqclub fee applies",          # 3 -> 2
    "zqbarbaz here",                   # 4 -> 3
    "zqcolor",                         # 5 -> 4
    "zqcolour",                        # 6 -> 4
    "call 555-1234",                   # 7 -> 5
    "zq\u212aelvin",                   # 8 -> 6 (Kelvin sign)
    "zq\u017fplit",                    # 9 -> 7 (long s)
    "zq\u0130ndigo",                   # 10 -> 8 (dotted capital I)
    "zq_snake_token",                  # 11 -> 9
    "zqCamelWord",                     # 12 -> 10
    "zqpaymen zqclub fees",            # 13 -> none (near misses)
]
R8_EXPECTED = [(2, 1), (3, 2), (4, 3), (5, 4), (6, 4), (7, 5), (8, 6),
               (9, 7), (10, 8), (11, 9), (12, 10)]
R8_TEXT = "\n".join(R8_LINES) + "\n"


def r8_speed_patterns() -> list:
    return ["qz%dxw\\w*" % n for n in range(1, 1317)]


def r8_speed_lines(n: int = 20000) -> list:
    words = ("alpha beta gamma delta epsilon zeta theta iota kappa lambda "
             "report summary config value build deploy review ticket").split()
    out = []
    for i in range(n):
        out.append(" ".join(words[(i + j * 7) % len(words)] for j in range(8)))
    return out


REPO_CI_SCAN = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "pii_ci_scan.py")


class TestOldSeparationCheckerFallback(RepoMixin, unittest.TestCase):
    """The hook is a copy; the checker it loads may predate Scanner.hits()."""

    def stage(self, rel, text):
        _write(os.path.join(self.repo, rel), text)
        _git(self.repo, "add", "--", rel)

    def _old_checker(self):
        p = os.path.join(self.repo, "pa", "scripts", "public_separation_check.py")
        with open(p, encoding="utf-8") as f:
            text = f.read()
        self.assertIn("    def hits(self, layer: str, views: list[str]):", text)
        text = text.replace("    def hits(self, layer: str, views: list[str]):",
                            "    def _hits_removed(self, layer: str, views: list[str]):")
        with open(p, "w", encoding="utf-8") as f:
            f.write(text)

    def _findings(self, old):
        self.make_repo()
        if old:
            self._old_checker()
        _write(os.path.join(self.home, "operator-identifiers.txt"),
               "# LAYER=path\nzzperson\n# LAYER=history-msg\nyyperson\n")
        self.stage("zzperson_notes.txt", "fine\n")
        rc, out = self.commit("thanks yyperson")
        return rc, sorted(l for l in out.splitlines() if l.startswith("  identifier#"))

    def test_checker_without_hits_reports_the_same_findings(self):
        rc_new, new = self._findings(old=False)
        # git marks object files read-only; Windows refuses to delete those
        # without clearing the flag first.
        shutil.rmtree(self.repo, onerror=lambda fn, p, _e: (os.chmod(p, 0o700), fn(p)))
        rc_old, old = self._findings(old=True)
        self.assertEqual(new, ["  identifier#1 PATH zzperson_notes.txt", "  identifier#2 MSG:1"])
        self.assertEqual(old, new)
        self.assertEqual((rc_old, rc_new), (1, 1))

    def test_no_traceback(self):
        self.make_repo()
        self._old_checker()
        _write(os.path.join(self.home, "operator-identifiers.txt"), "zzperson\n")
        self.stage("zzperson_notes.txt", "fine\n")
        rc, out = self.commit("x")
        self.assertNotIn("Traceback", out)
        self.assertNotIn("AttributeError", out)


class PrefilterBase(unittest.TestCase):
    """Point the guard at this repo's pii_ci_scan.py regardless of the cwd the
    tests run from, and start each test with an empty bank cache."""

    def setUp(self):
        p = patch.object(guard, "structural_scanner_path", lambda: REPO_CI_SCAN)
        p.start()
        self.addCleanup(p.stop)
        guard._STRUCTURAL_CACHE.pop(REPO_CI_SCAN, None)
        guard._TRIPWIRE_BANKS.clear()
        self.addCleanup(guard._TRIPWIRE_BANKS.clear)


class TestPrefilterEquivalence(PrefilterBase):
    def _check_all(self):
        want_text = [f"a.txt:{ln} tripwire#{n}" for ln, n in R8_EXPECTED]
        self.assertEqual(guard.scan_text("a.txt", R8_TEXT, R8_PATTERNS), want_text)
        self.assertEqual(
            guard.scan_messages([("abcdef1234567890", R8_TEXT)], R8_PATTERNS),
            [f"[COMMIT MSG] abcdef123456:{ln} tripwire#{n}" for ln, n in R8_EXPECTED])
        paths = {
            "zq_snake_token.py": 9,
            "src/zqCamelWord.py": 10,
            "zq\u212aelvin.py": 6,
            "dir/555-1234.txt": 5,
            "zqpayment.md": 1,
            "ordinary/file.py": None,
        }
        for path, n in paths.items():
            want = [] if n is None else [f"{path} [PATH] tripwire#{n}"]
            self.assertEqual(guard.scan_path(path, R8_PATTERNS), want, path)
        self.assertEqual(guard._tripwire_variants_hit(R8_PATTERNS, "zqCamelWord 555-1234"), [5, 10])
        self.assertEqual(guard.redact_tripwires("pay zqPAYMENT zq\u212aelvin", R8_PATTERNS),
                         "pay [tripwire#1] [tripwire#6]")

    def test_exact_findings_with_prefilter(self):
        self._check_all()
        self.assertEqual(type(guard._tripwire_bank(R8_PATTERNS)).__name__, "PatternBank")

    def test_exact_findings_when_shared_module_missing(self):
        # same answers from the compile-once fallback (no prefilter)
        with patch.object(guard, "load_structural", lambda path=None: None):
            self._check_all()
            self.assertEqual(type(guard._tripwire_bank(R8_PATTERNS)).__name__, "_PlainBank")

    def test_bad_pattern_still_skipped_and_numbering_kept(self):
        pats = ["([bad", "zqpayment"]
        self.assertEqual(guard.scan_text("a.txt", "zqpayment\n", pats), ["a.txt:1 tripwire#2"])
        guard._TRIPWIRE_BANKS.clear()
        with patch.object(guard, "load_structural", lambda path=None: None):
            self.assertEqual(guard.scan_text("a.txt", "zqpayment\n", pats), ["a.txt:1 tripwire#2"])


class TestRedactNeverLoadsScanner(PrefilterBase):
    def test_redact_does_not_load_pii_ci_scan_or_print(self):
        tw = [r"zqsecret\w*", r"\d{3}-\d{4}"]
        err = io.StringIO()
        with patch.object(guard, "load_structural", side_effect=AssertionError("loaded")), \
                patch.object(guard, "_git_toplevel", side_effect=AssertionError("git")), \
                contextlib.redirect_stderr(err):
            out = guard.redact_tripwires("see Zqsecretx and 555-1234 ok", tw)
        self.assertEqual(out, "see [tripwire#1] and [tripwire#2] ok")
        self.assertEqual(err.getvalue(), "")


class TestPrefilterSpeed(PrefilterBase):
    def test_1316_patterns_20k_lines_fast_and_catches_plant(self):
        import time
        pats = r8_speed_patterns()
        lines = r8_speed_lines()
        lines[12345] = "planted qz777xwabc line"
        t0 = time.time()
        got = []
        for i in range(20):
            name = f"f{i}.txt"
            got += guard.scan_path(name, pats)
            got += guard.scan_text(name, "\n".join(lines[i * 1000:(i + 1) * 1000]) + "\n", pats)
        self.assertEqual(got, ["f12.txt:346 tripwire#777"])
        # commit mode tests every added line on its own (the per-call path)
        for line in lines[:3000]:
            self.assertEqual(guard._tripwire_variants_hit(pats, line), [])
        self.assertEqual(guard._tripwire_variants_hit(pats, lines[12345]), [777])
        self.assertLess(time.time() - t0, 10)  # old code: minutes
# --- brief 01 (2026-12-08): content-cut pieces + the per-piece word list ----

def _brief01_entries(tree: dict) -> list[str]:
    """The exact entry multiset the cutter must reproduce: per path in sorted
    order, non-blank lines only, 4000-char splitting, path-prefixed form."""
    out = []
    for path in sorted(tree):
        shown = guard._LINE_BREAKS_RE.sub("?", path)
        for line in tree[path].splitlines():
            if not line.strip():
                continue
            for i in range(0, len(line), guard.STRICT_MAX_LINE):
                out.append(f"{shown}: {line[i:i + guard.STRICT_MAX_LINE]}")
    return out


def _brief01_tree() -> dict:
    """4 folders, 250-700 lines each; deterministic; over-long lines, blank
    and whitespace-only lines included."""
    tree = {}
    for d, n in (("dA", 250), ("dB", 420), ("dC", 560), ("dD", 700)):
        lines = []
        for i in range(n):
            if i % 23 == 7:
                lines.append("")
            elif i % 23 == 11:
                lines.append("   \t ")
            elif i % 23 == 3:
                lines.append("x" * 4500)
            else:
                lines.append(f"line {i} of {d}")
        tree[f"{d}/a.txt"] = "\n".join(lines) + "\n"
        tree[f"{d}/b.txt"] = "\n".join(f"line {i} of {d}/b" for i in range(60)) + "\n"
    # a nested pair sharing the first path component: grouping by first
    # component (can-fail proof 5) would merge these two directories
    tree["dN/deep/x.txt"] = "\n".join(f"line {i} of dN/deep" for i in range(300)) + "\n"
    tree["dN/y.txt"] = "\n".join(f"line {i} of dN" for i in range(300)) + "\n"
    return tree


def _brief01_window(old_ids, new_ids):
    """(common-prefix, common-suffix, window sizes) of two id lists."""
    n = 0
    while n < min(len(old_ids), len(new_ids)) and old_ids[n] == new_ids[n]:
        n += 1
    prefix = n
    n = 0
    while (n < min(len(old_ids), len(new_ids)) - prefix
           and old_ids[-1 - n] == new_ids[-1 - n]):
        n += 1
    suffix = n
    return prefix, suffix, len(old_ids) - prefix - suffix, len(new_ids) - prefix - suffix


class TestStrictChunkBoundaries(unittest.TestCase):
    """The strict cutter: pieces end on content, not on position (brief 01)."""

    T = _brief01_tree()

    def test_piece_lines_equal_tree_entries(self):
        chunks = guard.strict_build_chunks(list(self.T.items()))
        got = sorted(ln for c in chunks for ln in c["text"].splitlines())
        want = sorted(_brief01_entries(self.T))
        self.assertEqual(got, want)
        for c in chunks:
            self.assertLessEqual(len(c["text"].splitlines()), guard.STRICT_MAX_LINES)
            self.assertLessEqual(len(c["text"]), guard.STRICT_MAX_CHARS + guard.STRICT_MAX_LINE)
        self.assertEqual(sum(len(c["text"].splitlines()) for c in chunks), len(want))

    def test_no_piece_crosses_a_folder(self):
        chunks = guard.strict_build_chunks(list(self.T.items()))
        for c in chunks:
            dirs = {os.path.dirname(p) for p, _a, _b in c["ranges"]}
            self.assertEqual(len(dirs), 1, c["ranges"])

    def test_changed_line_recuts_only_its_piece(self):
        text = "\n".join(f"line {i} of big" for i in range(600)) + "\n"
        old = guard.strict_build_chunks([("big/one.txt", text)])
        lines = text.splitlines()
        changed = 150
        lines[changed - 1] = "line 150 of BIG"  # same length: no char-cap shift
        new = guard.strict_build_chunks([("big/one.txt", "\n".join(lines) + "\n")])
        old_ids = [c["id"] for c in old]
        new_ids = [c["id"] for c in new]
        self.assertEqual(len(old), len(new))
        idx = next(i for i, c in enumerate(old)
                   if any(p == "big/one.txt" and a <= changed <= b for p, a, b in c["ranges"]))
        self.assertEqual([i for i in range(len(old)) if old_ids[i] != new_ids[i]], [idx],
                         "in-place change inside the first m lines re-cuts exactly its piece")
        self.assertEqual(old[idx]["ranges"], new[idx]["ranges"])

    def test_inserted_line_recuts_at_most_two_pieces(self):
        # 1,200 lines (not 600): the discriminator needs a folder with 3+
        # positional pieces, or a positional cutter re-cuts only 2 and passes.
        text = "\n".join(f"line {i} of big" for i in range(1200)) + "\n"
        old = guard.strict_build_chunks([("big/one.txt", text)])
        lines = text.splitlines()
        lines.insert(149, "inserted zzline here")
        new = guard.strict_build_chunks([("big/one.txt", "\n".join(lines) + "\n")])
        old_ids = [c["id"] for c in old]
        new_ids = [c["id"] for c in new]
        prefix, suffix, w_old, w_new = _brief01_window(old_ids, new_ids)
        self.assertLessEqual(max(w_old, w_new), 2, "at most two pieces re-cut")
        self.assertGreaterEqual(max(w_old, w_new), 1, "an insert must change at least one piece")

    def test_boundary_depends_on_path_prefix(self):
        t = "\n".join(f"line {i} of x" for i in range(600)) + "\n"
        a = guard.strict_build_chunks([("a/one.txt", t)])
        b = guard.strict_build_chunks([("a/two.txt", t)])
        self.assertNotEqual([len(c["text"].splitlines()) for c in a],
                            [len(c["text"].splitlines()) for c in b])

    def test_purity_shuffled_input_same_ids(self):
        import random
        files = list(self.T.items())
        base = guard.strict_build_chunks(files)
        shuffled = list(files)
        random.Random(7).shuffle(shuffled)
        self.assertEqual([c["id"] for c in base], [c["id"] for c in guard.strict_build_chunks(shuffled)])
        self.assertEqual([c["ranges"] for c in base],
                         [c["ranges"] for c in guard.strict_build_chunks(shuffled)])
        code = (
            "import importlib.util, importlib.machinery, sys, json\n"
            f"loader = importlib.machinery.SourceFileLoader('g', {GUARD_PATH!r})\n"
            "spec = importlib.util.spec_from_loader('g', loader)\n"
            "g = importlib.util.module_from_spec(spec); sys.modules['g'] = g\n"
            "spec.loader.exec_module(g)\n"
            "files = json.load(sys.stdin)\n"
            "print(json.dumps([c['id'] for c in g.strict_build_chunks([tuple(f) for f in files])]))\n"
        )
        r = subprocess.run([sys.executable, "-c", code], input=json.dumps(files),
                           capture_output=True, text=True, timeout=120)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout), [c["id"] for c in base])


class TestPieceList(PrefilterBase, unittest.TestCase):
    """_piece_list: candidates ∪ own-word hits ∪ wordless entries (brief 01)."""

    def test_piece_list_shows_candidates_own_words_and_wordless(self):
        pats = R8_PATTERNS + [r"\bzqpaymen zqhidden\b", r"\bzqabsent zqword\b",
                              r"\x7a\x7a\x7aquery"]
        text = "\n".join(R8_LINES + ["zzzquery here"]) + "\n"
        views = guard._token_variants(text)
        cand = {n for n, _rx in guard._tripwire_bank(pats).candidates(views)}
        shown = {n for n, t in enumerate(pats, 1) if t in guard._piece_list(text, pats)}
        self.assertEqual(cand, set(range(1, 11)) | {13})
        self.assertEqual(shown, set(range(1, 11)) | {11, 13})
        self.assertEqual(guard._piece_list(text, pats),
                         [t for n, t in enumerate(pats, 1) if n != 12])

    def test_piece_list_alternation_word_shown(self):
        p_a = r"(?:zzalpha|zzbeta)gamma"
        p_b = r"\bzzdelta words\b here"
        text = "the zzbeta is nearby\n"
        self.assertEqual(guard._piece_list(text, [p_a, p_b]), [p_a])

    def test_piece_list_never_raises_on_broken_list(self):
        pats = ["([bad", r"\bzqpayment\b"]
        out = guard._piece_list("x zqpayment y\n", pats)
        self.assertEqual(out, [r"\bzqpayment\b"])
        self.assertEqual(guard._piece_list("x\n", []), [])

    def test_own_word_minimum_length(self):
        mod = guard.load_structural()
        self.assertIsNotNone(mod)
        self.assertEqual(mod.own_words(r"\bab\d{2}\b"), [])
        pats = [r"\bab\d{2}\b", r"\bzqabsent zqword\b"]
        out = guard._piece_list("nothing relevant\n", pats)
        self.assertIn(r"\bab\d{2}\b", out)
        self.assertNotIn(r"\bzqabsent zqword\b", out)


class TestPerPushPromptScoping(PrefilterBase, unittest.TestCase):
    """_build_pii_prompt scopes the list first (brief 01 §4)."""

    def test_per_push_prompt_scopes_the_list(self):
        full_list = [r"\bzzqueryword\b"] \
            + [r"\bzqabsent%02d zqterm%02d\b" % (i, i) for i in range(28)] \
            + [r"\d{3}-\d{4}"]
        text = "x = 1\nzzqueryword here\n"
        prompt = guard._build_pii_prompt(text, full_list)
        flag = prompt.split("Also specifically flag:\n", 1)[1].split("\n\n", 1)[0]
        self.assertEqual(flag.splitlines(), ["- " + r"\bzzqueryword\b", "- " + r"\d{3}-\d{4}"])
        self.assertNotIn("zqabsent00", prompt)
        self.assertNotIn("zqterm27", prompt)
        empty = guard._build_pii_prompt(text, [])
        self.assertNotIn("Also specifically flag", empty)
        with patch.object(guard, "_piece_list", side_effect=AssertionError("scoped")):
            self.assertEqual(empty, guard._build_pii_prompt(text, []))


if __name__ == "__main__":
    unittest.main()
