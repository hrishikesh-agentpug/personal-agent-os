"""E2E tests for the rate-limit retrospective's automatic investigate + fix.

Run: python3 -m unittest discover -s projects/pa-maintenance/tests -p 'test_rate_limit*.py'

The replay runs the REAL compiled classifier (pa/dist) against copies of the
real 2026-12-08 zclaude 1310 session evidence; the fixer launch is stubbed
except in T10. A "mutant" dist mirror (the relocated-session lookup disabled)
stands in for a classifier that still has the gap.
"""
from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
import time
import unittest
from datetime import datetime, timedelta, timezone
from io import StringIO
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "scripts"))
import rate_limit_digest as rld  # noqa: E402
import rate_limit_parser_heal as heal  # noqa: E402

REPO_ROOT = Path(__file__).resolve().parents[3]
NOW = datetime(2026, 12, 9, 4, 0, tzinfo=timezone.utc)
SIG = "ef7bf244fc30"
FIXTURE_ROW_TS = "2026-12-08T11:37:35.152Z"
MUTANT_LINE = "target = await findRelocatedSessionFile(stateDir, sessionId, statePattern);"
LEDGER_FIXTURE = HERE / "fixtures" / "rate-limit-unparseable-20261209.jsonl"
SESSION_FIXTURE = REPO_ROOT / "pa" / "tests" / "fixtures" / "zclaude-1310-session.jsonl"
CONFIG_YAML = """workers:
  - name: zclaude
    command: zclaude
    args: []
    check: "true"
    state_dir: ~/.claude/projects
    state_pattern: '*.jsonl'
"""
NOTICE = ("Automatic fix failed twice in a row: pa still cannot read one kind of zclaude "
          "rate-limit message (ref ef7bf244fc30). It will keep retrying daily.")


def _ms(ts: str) -> datetime:
    return datetime.fromisoformat(ts.replace("Z", "+00:00"))


def _fmt(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") + f"{dt.microsecond // 1000:03d}Z"


class RetroBase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.cls_tmp = tempfile.TemporaryDirectory()
        mirror = Path(cls.cls_tmp.name) / "pa"
        shutil.copytree(REPO_ROOT / "pa" / "dist" / "src", mirror / "dist" / "src")
        os.symlink(REPO_ROOT / "pa" / "node_modules", mirror / "node_modules")
        shutil.copy(REPO_ROOT / "pa" / "package.json", mirror / "package.json")
        target = mirror / "dist" / "src" / "rate-limits-claude.js"
        text = target.read_text(encoding="utf-8")
        assert text.count(MUTANT_LINE) == 1, "compiled line for the mutant not found"
        target.write_text(text.replace(MUTANT_LINE, "target = null;"), encoding="utf-8")
        cls.mutant_dist = mirror / "dist"

    @classmethod
    def tearDownClass(cls):
        cls.cls_tmp.cleanup()

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.home = root / "pa-home"
        self.home.mkdir()
        (self.home / "config.yaml").write_text(CONFIG_YAML, encoding="utf-8")
        self.ledger = self.home / "rate-limit-unparseable.jsonl"
        shutil.copy(LEDGER_FIXTURE, self.ledger)
        self.cursor = self.home / "rate-limit-retrospective-cursor.json"
        self.cursor.write_text(json.dumps({"processedLines": 23, "updatedAt": "2026-12-08T11:34:03+00:00"}),
                               encoding="utf-8")
        fake_home = root / "home"
        (fake_home / ".claude" / "projects").mkdir(parents=True)
        slug = root / "cli-config" / "claude" / "projects" / "-home-example"
        slug.mkdir(parents=True)
        base = _ms(FIXTURE_ROW_TS)
        rows = [json.loads(l) for l in LEDGER_FIXTURE.read_text(encoding="utf-8").splitlines() if l.strip()]
        for row in rows[23:31]:
            delta = _ms(row["timestamp"]) - base
            out = []
            for line in SESSION_FIXTURE.read_text(encoding="utf-8").splitlines():
                d = json.loads(line)
                if "timestamp" in d:
                    d["timestamp"] = _fmt(_ms(d["timestamp"]) + delta)
                out.append(json.dumps(d, ensure_ascii=False))
            (slug / f"{row['session_id']}.jsonl").write_text("\n".join(out) + "\n", encoding="utf-8")
        env = {"PA_HOME": str(self.home), "HOME": str(fake_home), "USERPROFILE": str(fake_home),
               "CLAUDE_CONFIG_DIR": str(root / "cli-config" / "claude")}
        patcher = mock.patch.dict(os.environ, env)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.calls = []

        def stub(paths):
            self.calls.append([Path(p).name for p in paths])
            return 4242

        p2 = mock.patch.object(heal, "launch_fixer", stub, create=True)
        p2.start()
        self.addCleanup(p2.stop)
        self.work_dir = self.home / "logs" / "rate-limit-retrospective"

    def tearDown(self):
        self.tmp.cleanup()

    def _run(self, now, extra=()):
        buf, real = StringIO(), sys.stdout
        sys.stdout = buf
        try:
            rld.main(["--file", str(self.ledger), "--cursor", str(self.cursor),
                      "--now", now.isoformat(), *extra])
        finally:
            sys.stdout = real
        return buf.getvalue().strip()

    def _retro(self):
        return json.loads(self.cursor.read_text(encoding="utf-8")).get("retrospective", {})

    def _fail_outcome(self):
        self.work_dir.mkdir(parents=True, exist_ok=True)
        (self.work_dir / f"autofix-{SIG}.outcome.json").write_text(json.dumps(
            {"outcome": "code-fix-reverted", "reason": "stub", "commitHash": None, "at": "x"}), encoding="utf-8")

    def _mutant(self):
        return mock.patch.object(rld, "PA_DIST", self.mutant_dist, create=True)


class TestRetroAutofix(RetroBase):
    def test_real_misses_replay_as_handled_and_print_nothing(self):
        """FM1/FM5/FM6: the 8 real 1310 misses are handled by the current classifier; nothing prints."""
        out = self._run(NOW)
        self.assertEqual(out, "NO_OUTPUT")
        self.assertEqual(json.loads(self.cursor.read_text())["processedLines"], 31)
        retro = self._retro()
        self.assertEqual(retro["lastRun"], {"at": "2026-12-09T04:00:00+00:00", "consumed": 8, "handled": 8,
                                            "noise": 0, "gap": 0, "malformed": 0, "dispatched": 0})
        self.assertEqual(retro["pending"], {})
        self.assertEqual(self.calls, [])
        self.assertEqual(len(self.ledger.read_text().splitlines()), 31)

    def test_noise_rows_are_consumed_without_a_dispatch(self):
        """FM9: banner / busy / plain-exit rows are noise or handled, never dispatched."""
        self.cursor.write_text(json.dumps({"processedLines": 5, "updatedAt": "x"}), encoding="utf-8")
        out = self._run(NOW)
        self.assertEqual(out, "NO_OUTPUT")
        last = self._retro()["lastRun"]
        self.assertEqual((last["consumed"], last["handled"], last["noise"], last["gap"], last["dispatched"]),
                         (26, 8, 18, 0, 0))
        self.assertEqual(self.calls, [])

    def test_mutant_without_relocation_dispatches_once_per_signature(self):
        """FM8: a classifier with the 1310 gap yields ONE request for the 8 occurrences."""
        with self._mutant():
            out = self._run(NOW)
        self.assertEqual(out, "NO_OUTPUT")
        self.assertEqual(self.calls, [[f"autofix-{SIG}.json"]])
        req = json.loads((self.work_dir / f"autofix-{SIG}.json").read_text(encoding="utf-8"))
        self.assertEqual(req["signature"], SIG)
        self.assertEqual(req["worker"], "zclaude")
        self.assertEqual(req["missReason"], "no-session-evidence")
        self.assertEqual(req["count"], 8)
        self.assertEqual(len(req["entries"]), 5)
        self.assertIs(req["evidenceFound"], True)
        self.assertIn("[1310]", req["excerpt"])
        self.assertNotIn("AgentPug", req["excerpt"])
        retro = self._retro()
        self.assertEqual((retro["lastRun"]["gap"], retro["lastRun"]["dispatched"]), (8, 1))
        self.assertEqual(retro["pending"][SIG]["dispatches"], 1)
        self.assertEqual(len(self.ledger.read_text().splitlines()), 31)

    def test_two_consecutive_failed_fixes_print_exactly_one_line(self):
        """FM10: silent until the second consecutive failed fix, then exactly one line, once."""
        outs = []
        with self._mutant():
            outs.append(self._run(NOW))
            self._fail_outcome()
            outs.append(self._run(NOW + timedelta(days=1)))
            self._fail_outcome()
            outs.append(self._run(NOW + timedelta(days=2)))
            self._fail_outcome()
            outs.append(self._run(NOW + timedelta(days=3)))
        self.assertEqual(outs, ["NO_OUTPUT", "NO_OUTPUT", NOTICE, "NO_OUTPUT"])
        self.assertEqual(len(self.calls), 4)
        p = self._retro()["pending"][SIG]
        self.assertEqual(p["consecutiveFailedRuns"], 3)
        self.assertIs(p["reported"], True)

    def test_in_flight_fix_is_neither_counted_nor_redispatched(self):
        """FM11: no outcome file within the stale window = still running."""
        with self._mutant():
            self._run(NOW)
            out = self._run(NOW + timedelta(hours=1))
        self.assertEqual(out, "NO_OUTPUT")
        self.assertEqual(len(self.calls), 1)
        p = self._retro()["pending"][SIG]
        self.assertEqual((p["consecutiveFailedRuns"], p["dispatches"]), (0, 1))

    def test_fixed_signature_leaves_pending_silently(self):
        """FM12: once the classifier handles the specimen, the signature is dropped without a word."""
        with self._mutant():
            self._run(NOW)
        self._fail_outcome()
        out = self._run(NOW + timedelta(days=1))
        self.assertEqual(out, "NO_OUTPUT")
        self.assertEqual(self._retro()["pending"], {})
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self._retro()["lastRun"]["consumed"], 0)

    def test_replay_failure_keeps_the_cursor_and_speaks_on_the_second_failure(self):
        """FM13: a broken replay never advances the cursor and is announced once, on the second failure."""
        empty = Path(self.tmp.name) / "empty-dist"
        empty.mkdir()
        outs = []
        with mock.patch.object(rld, "PA_DIST", empty, create=True):
            for days in (0, 1, 2):
                outs.append(self._run(NOW + timedelta(days=days)))
                self.assertEqual(json.loads(self.cursor.read_text())["processedLines"], 23)
        self.assertEqual(outs, [
            "NO_OUTPUT",
            "Automatic rate-limit check failed twice in a row; 8 new rate-limit entries are waiting and it will keep retrying daily.",
            "NO_OUTPUT",
        ])
        out = self._run(NOW + timedelta(days=3))
        self.assertEqual(out, "NO_OUTPUT")
        self.assertEqual(json.loads(self.cursor.read_text())["processedLines"], 31)
        self.assertEqual(self._retro()["replayFailures"], 0)

    def test_first_run_replay_failure_stays_a_first_run(self):
        """FM13b (verify 2026-12-09): a FIRST run whose replay fails must not write
        processedLines=0, or the next run replays the whole ledger history instead of
        adopting it through the first-run window."""
        self.cursor.unlink()
        empty = Path(self.tmp.name) / "empty-dist"
        empty.mkdir()
        with mock.patch.object(rld, "PA_DIST", empty, create=True):
            self.assertEqual(self._run(NOW), "NO_OUTPUT")
        stored = json.loads(self.cursor.read_text())
        self.assertNotIn("processedLines", stored)
        self.assertEqual(stored["retrospective"]["replayFailures"], 1)
        # Next day, real dist: first-run adoption (24 h window holds no row) - nothing replayed.
        self.assertEqual(self._run(NOW + timedelta(days=1)), "NO_OUTPUT")
        self.assertEqual(json.loads(self.cursor.read_text())["processedLines"], 31)
        self.assertEqual(self._retro()["lastRun"]["consumed"], 0)
        self.assertEqual(self.calls, [])

    def test_no_advance_is_a_dry_run(self):
        """FM14: --no-advance writes nothing and dispatches nothing."""
        before = self.cursor.read_bytes()
        out = self._run(NOW, ("--no-advance",))
        self.assertEqual(out, "NO_OUTPUT")
        self.assertEqual(self.cursor.read_bytes(), before)
        self.assertEqual(self.calls, [])
        self.assertFalse(self.work_dir.exists())

    def test_fix_cli_routes_templates_to_heal_cluster_and_the_rest_to_the_code_fixer(self):
        """FM15: a templated time-hint shape goes to heal_cluster; anything else to the code-fixer CLI."""
        d = Path(self.tmp.name) / "reqs"
        d.mkdir()
        path_a = d / "autofix-aaaaaaaaaaaa.json"
        path_a.write_text(json.dumps({"signature": "aaaaaaaaaaaa", "worker": "claude",
                                      "missReason": "time-hint-unparsed",
                                      "specimen": "Rate limited. Please try again in 35 minutes."}), encoding="utf-8")
        with mock.patch.object(heal, "heal_cluster", return_value={"status": "healed", "commit": "abc1234"}) as hc:
            heal.run_fix_request(path_a)
        hc.assert_called_once()
        self.assertEqual(hc.call_args[0][0], "relative-duration-<n> <unit>s")
        out_a = json.loads(heal.outcome_path_for(path_a).read_text(encoding="utf-8"))
        self.assertEqual((out_a["outcome"], out_a["commitHash"]), ("healed", "abc1234"))

        path_b = d / "autofix-bbbbbbbbbbbb.json"
        path_b.write_text(json.dumps({"signature": "bbbbbbbbbbbb", "worker": "zclaude",
                                      "missReason": "no-session-evidence",
                                      "specimen": "API Error: Request rejected (429)"}), encoding="utf-8")
        fake = mock.MagicMock(return_value=SimpleNamespace(returncode=0, stdout="", stderr=""))
        with mock.patch.object(heal.subprocess, "run", fake):
            heal.run_fix_request(path_b)
        fake.assert_called_once()
        self.assertEqual(fake.call_args[0][0],
                         [shutil.which("node") or "node", "-e", heal.AUTOFIX_JS, str(heal.AUTOFIX_DIST), str(path_b)])
        out_b = json.loads(heal.outcome_path_for(path_b).read_text(encoding="utf-8"))
        self.assertEqual(out_b["outcome"], "error")

    def test_launch_fixer_runs_detached_and_records_an_outcome(self):
        """FM16: the real launcher returns at once and the child records an outcome."""
        d = Path(self.tmp.name) / "launch"
        d.mkdir()
        req = d / "autofix-x.json"
        req.write_text("not json", encoding="utf-8")
        if _REAL_LAUNCH is None:
            raise AttributeError("rate_limit_parser_heal.launch_fixer is missing")
        pid = _REAL_LAUNCH([req])  # setUp stubs heal.launch_fixer; this is the real one
        self.assertIsInstance(pid, int)
        out = d / "autofix-x.outcome.json"
        deadline = time.time() + 30
        while time.time() < deadline and not out.exists():
            time.sleep(0.2)
        self.assertTrue(out.exists(), "no outcome file within 30 s")
        data = json.loads(out.read_text(encoding="utf-8"))
        self.assertEqual(data["outcome"], "error")
        self.assertTrue(data["reason"].startswith("unreadable request"))


_REAL_LAUNCH = getattr(heal, "launch_fixer", None)


if __name__ == "__main__":
    unittest.main()
