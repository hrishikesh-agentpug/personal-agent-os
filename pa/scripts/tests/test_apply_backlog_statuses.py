"""Tests for pa/scripts/apply_backlog_statuses.py (AI-435).

Uses unittest (CI contract - NOT pytest): the CI leg discovers this
directory with `python -m unittest discover`, which collects TestCase
classes only — the original pytest-style bare functions silently
contributed ZERO tests to the gate, and the bare `import pytest` errored
the leg outright on CI (pytest not in pa/scripts/requirements.txt; run
41343196105, all three OS legs).
"""
import contextlib
import io
import os
import sys
import tempfile
import unittest

SCRIPTS_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, SCRIPTS_DIR)

import apply_backlog_statuses as abs_  # noqa: E402


class TempDirTestCase(unittest.TestCase):
    """Per-test scratch dir (the pytest tmp_path fixture equivalent)."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="abs-test-")
        self.tmp = self.tmp_path = self._tmp.name
        self.addCleanup(self._tmp.cleanup)


class ParseStatusLinesTest(unittest.TestCase):
    def test_parse_valid_line(self):
        r = abs_.parse_status_lines("x\nbacklog-status: AI-12 | FIXED | did it (sha abc)\n")
        self.assertEqual(r, {"AI-12": ("FIXED", "did it (sha abc)")})

    def test_unknown_status_word_ignored(self):
        self.assertEqual(abs_.parse_status_lines("backlog-status: AI-1 | DONEISH | e\n"), {})

    def test_missing_evidence_ignored(self):
        self.assertEqual(
            abs_.parse_status_lines("backlog-status: AI-1 | FIXED |\nbacklog-status: AI-2 | FIXED\n"), {}
        )

    def test_noise_ignored_and_indented_not_matched(self):
        self.assertEqual(
            abs_.parse_status_lines("  backlog-status: AI-1 | FIXED | e\nprose backlog-status: AI-1 | FIXED | e\n"), {}
        )

    def test_last_wins_and_duplicates_noted(self):
        dups = []
        r = abs_.parse_status_lines(
            "backlog-status: AI-5 | BUILT | first\nbacklog-status: AI-5 | FIXED | second\n", dups)
        self.assertEqual(r, {"AI-5": ("FIXED", "second")})
        self.assertEqual(dups, ["AI-5"])


BACKLOG = (
    "# Open Items\n\n## x\n\n"
    "#### [AI-7] em dash item\nBug / P1 / OPEN — 2026 details here\n<!-- frag:a -->\n\n"
    "#### [AI-8] double dash item\nTask / P3 / OPEN -- details\n\n"
    "#### [AI-9] garbled\nno status line at all\n"
)


class BacklogDirTest(TempDirTestCase):
    """The pytest `bdir` fixture: a temp dir holding one seeded backlog file."""

    def setUp(self):
        super().setUp()
        d = os.path.join(self.tmp, "backlog")
        os.mkdir(d)
        with open(os.path.join(d, "open-x.md"), "w", encoding="utf-8") as f:
            f.write(BACKLOG)
        self.bdir = d


class ComposeStatusLineTest(BacklogDirTest):
    def test_compose_em_dash(self):
        self.assertEqual(abs_.compose_status_line("AI-7", "FIXED", "ev", self.bdir), "Bug / P1 / FIXED — ev")

    def test_compose_double_dash(self):
        self.assertEqual(abs_.compose_status_line("AI-8", "BUILT", "ev", self.bdir), "Task / P3 / BUILT — ev")

    def test_compose_errors(self):
        with self.assertRaisesRegex(abs_.ApplyError, "not found"):
            abs_.compose_status_line("AI-99", "FIXED", "ev", self.bdir)
        with self.assertRaisesRegex(abs_.ApplyError, "unparseable"):
            abs_.compose_status_line("AI-9", "FIXED", "ev", self.bdir)


def _stub(tmp, code=0):
    log = os.path.join(tmp, "calls.log")
    stub = os.path.join(tmp, "stub.py")
    with open(stub, "w", encoding="utf-8") as f:
        f.write(
            "import sys" + chr(10)
            + "open(%r, 'a', encoding='utf-8').write(repr(sys.argv[1:]) + chr(10))" % log + chr(10)
            + "print('ok line')" + chr(10)
            + "sys.exit(%d)" % code + chr(10))
    return [sys.executable, stub], log


class EndToEndTest(BacklogDirTest):
    def test_end_to_end_dry_run_and_apply(self):
        rep = os.path.join(self.tmp, "WP1-REPORT.md")
        with open(rep, "w", encoding="utf-8") as f:
            f.write("blah\nbacklog-status: AI-7 | FIXED | ev7\nbacklog-status: AI-99 | FIXED | gone\n")
        sd = os.path.join(self.tmp, "dir")
        os.mkdir(sd)
        with open(os.path.join(sd, "r.md"), "w", encoding="utf-8") as f:
            f.write("backlog-status: AI-8 | BUILT | ev8\n")
        with open(os.path.join(sd, "skip.txt"), "w", encoding="utf-8") as f:
            f.write("backlog-status: AI-9 | BUILT | no\n")
        cmd, log = _stub(self.tmp)
        args = ["--reports", rep, sd, "--session", "s", "--backlog-dir", self.bdir, "--pa-bin", " ".join(cmd)]
        # dry run: no invocations, AI-99 row fails -> exit 1
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = abs_.main(args + ["--dry-run"])
        out = buf.getvalue()
        self.assertEqual(rc, 1)
        self.assertFalse(os.path.exists(log))
        self.assertIn("AI-7", out)
        self.assertIn("AI-8", out)
        self.assertIn("AI-99", out)
        self.assertIn("not found", out)
        self.assertNotIn("AI-9 ", out)
        # real apply with only found ids
        with open(rep, "w", encoding="utf-8") as f:
            f.write("backlog-status: AI-7 | FIXED | ev7\n")
        rc = abs_.main(args)
        self.assertEqual(rc, 0)
        with open(log, encoding="utf-8") as f:
            calls = f.read().splitlines()
        self.assertEqual(len(calls), 2)
        self.assertIn("'--target', 'AI-7'", calls[0])
        self.assertIn("Bug / P1 / FIXED", calls[0])
        self.assertIn("'--session', 's'", calls[0])

    def test_cli_nonzero_fails_row(self):
        rep = os.path.join(self.tmp, "r.md")
        with open(rep, "w", encoding="utf-8") as f:
            f.write("backlog-status: AI-7 | FIXED | ev\n")
        cmd, _ = _stub(self.tmp, code=2)
        rc = abs_.main(["--reports", rep, "--session", "s", "--backlog-dir", self.bdir, "--pa-bin", " ".join(cmd)])
        self.assertEqual(rc, 1)


if __name__ == "__main__":
    unittest.main()
