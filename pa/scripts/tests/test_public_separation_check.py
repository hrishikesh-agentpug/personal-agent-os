"""Tests for pa/scripts/public_separation_check.py (Wave A, AI-264).

Pure unit tests, no repo mutation: every fixture git repo is built in a temp
dir per test. All commits use relative/now timestamps (never absolute-date
fixtures). The real CLI is exercised via subprocess so exit codes and the
SCAN OK contract are tested, not a re-implementation.
"""
from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import unittest

SCRIPT = os.path.join(os.path.dirname(__file__), "..", "public_separation_check.py")


def run_checker(repo: str, *extra: str) -> subprocess.CompletedProcess:
    env = dict(os.environ)
    env["PYTHONIOENCODING"] = "utf-8"
    return subprocess.run(
        [sys.executable, SCRIPT, "--repo", repo, *extra],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
        timeout=120, env=env,
    )


class GitFixture:
    """A throwaway git repo in a temp dir; commits dated 'now'."""

    def __init__(self) -> None:
        self.dir = tempfile.mkdtemp(prefix="sepcheck-fixture-")
        self._git(["init"])
        self._git(["config", "user.email", "fixture@example.com"])
        self._git(["config", "user.name", "Fixture"])
        self._git(["config", "commit.gpgsign", "false"])

    def _git(self, args: list[str]) -> None:
        subprocess.run(
            ["git", "-C", self.dir] + args,
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=60,
        )

    def commit(self, message: str, files: dict[str, str | bytes]) -> None:
        for name, content in files.items():
            path = os.path.join(self.dir, name.replace("/", os.sep))
            os.makedirs(os.path.dirname(path), exist_ok=True)
            mode = "wb" if isinstance(content, bytes) else "w"
            with open(path, mode, encoding=None if isinstance(content, bytes) else "utf-8") as f:
                f.write(content)
        self._git("add -A".split())
        self._git(["commit", "-m", message, "--date", "now"])

    def remove(self, name: str, message: str) -> None:
        os.remove(os.path.join(self.dir, name))
        self._git("add -A".split())
        self._git(["commit", "-m", message, "--date", "now"])


def write_patterns(tmpdir: str, text: str) -> str:
    path = os.path.join(tmpdir, "patterns.txt")
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)
    return path


class CleanPassTests(unittest.TestCase):
    def test_contents_clean(self) -> None:
        fx = GitFixture()
        fx.commit("generic commit", {"a.py": "print('hello')\n"})
        pats = write_patterns(fx.dir, "# patterns\nnothingsynthetic\n")
        r = run_checker(fx.dir, "--patterns", pats, "--mode", "contents")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("violations=0", r.stdout)
        self.assertIn("SCAN OK", r.stdout)
        self.assertEqual(r.stdout.count("SCAN OK"), 1)

    def test_paths_clean(self) -> None:
        fx = GitFixture()
        fx.commit("generic commit", {"plain/path.txt": "x\n"})
        pats = write_patterns(fx.dir, "nothingsynthetic\n")
        r = run_checker(fx.dir, "--patterns", pats, "--mode", "paths")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("violations=0", r.stdout)

    def test_history_clean(self) -> None:
        fx = GitFixture()
        fx.commit("generic commit", {"a.txt": "plain text\n"})
        fx.remove("a.txt", "remove a.txt")
        pats = write_patterns(fx.dir, "nothingsynthetic\n")
        r = run_checker(fx.dir, "--patterns", pats, "--mode", "history")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("violations=0", r.stdout)
        self.assertIn("commits=2", r.stdout)


class ViolationTests(unittest.TestCase):
    def test_content_violation_exit2(self) -> None:
        fx = GitFixture()
        fx.commit("add file", {"a.py": "TOKEN = \"synthetic-ident-1\"\n"})
        pats = write_patterns(fx.dir, "synthetic-ident-1\n")
        r = run_checker(fx.dir, "--patterns", pats, "--mode", "contents")
        self.assertEqual(r.returncode, 2, r.stderr)
        self.assertIn("VIOLATION CONTENT a.py:1", r.stdout)
        self.assertIn("SCAN OK", r.stdout)
        self.assertIn("violations=1", r.stdout)

    def test_path_violation_exit2(self) -> None:
        fx = GitFixture()
        fx.commit("add file", {"reminders/synid_config.py": "x = 1\n"})
        pats = write_patterns(fx.dir, "synid\n")
        r = run_checker(fx.dir, "--patterns", pats, "--mode", "paths")
        self.assertEqual(r.returncode, 2, r.stderr)
        self.assertIn("VIOLATION PATH reminders/synid_config.py", r.stdout)

    def test_separator_normalized_path_match(self) -> None:
        # separators -> spaces + camelCase split: an anchored pattern that
        # would NOT match the raw path must match after normalization.
        fx = GitFixture()
        fx.commit("add file", {"acme_statement.py": "generic\n"})
        pats = write_patterns(fx.dir, r"\bacme\b" + "\n")
        r = run_checker(fx.dir, "--patterns", pats, "--mode", "paths")
        self.assertEqual(r.returncode, 2, r.stderr)
        self.assertIn("VIOLATION PATH acme_statement.py", r.stdout)

    def test_history_content_violation(self) -> None:
        fx = GitFixture()
        fx.commit("add secret", {"leak.txt": "synthetic-ident-2\n"})
        fx.remove("leak.txt", "remove leak")
        pats = write_patterns(fx.dir, "synthetic-ident-2\n")
        # HEAD contents clean, history blob dirty
        rc = run_checker(fx.dir, "--patterns", pats, "--mode", "contents")
        self.assertEqual(rc.returncode, 0, rc.stderr)
        r = run_checker(fx.dir, "--patterns", pats, "--mode", "history")
        self.assertEqual(r.returncode, 2, r.stderr)
        self.assertIn("VIOLATION HISTORY-CONTENT", r.stdout)

    def test_history_path_violation(self) -> None:
        fx = GitFixture()
        fx.commit("add", {"reminders/synid2_config.py": "x\n"})
        fx.remove("reminders/synid2_config.py", "remove")
        pats = write_patterns(fx.dir, "synid2\n")
        r = run_checker(fx.dir, "--patterns", pats, "--mode", "history")
        self.assertEqual(r.returncode, 2, r.stderr)
        self.assertIn("VIOLATION HISTORY-PATH", r.stdout)

    def test_history_message_violation(self) -> None:
        fx = GitFixture()
        fx.commit("add synthetic-ident-3", {"a.txt": "ok\n"})
        pats = write_patterns(fx.dir, "synthetic-ident-3\n")
        r = run_checker(fx.dir, "--patterns", pats, "--mode", "history")
        self.assertEqual(r.returncode, 2, r.stderr)
        self.assertIn("VIOLATION HISTORY-MSG", r.stdout)


class PublishedModeTests(unittest.TestCase):
    """`published` judges only what a publication carries: the HEAD tree's
    contents and its tracked paths. It never reads history."""

    def test_published_clean_tree_mode_label_and_zero_commits(self) -> None:
        fx = GitFixture()
        fx.commit("generic commit", {"a.txt": "hello\n"})
        pats = write_patterns(fx.dir, "nothingsynthetic-pub-1\n")
        r = run_checker(fx.dir, "--patterns", pats, "--mode", "published")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("mode=published", r.stdout)
        self.assertIn("commits=0", r.stdout)
        self.assertIn("violations=0", r.stdout)

    def test_published_planted_content_exits_2(self) -> None:
        fx = GitFixture()
        fx.commit("add file", {"a.py": "V = 'synpub-ident-2'\n"})
        pats = write_patterns(fx.dir, "synpub-ident-2\n")
        r = run_checker(fx.dir, "--patterns", pats, "--mode", "published")
        self.assertEqual(r.returncode, 2, r.stderr)
        self.assertIn("VIOLATION CONTENT a.py:1", r.stdout)
        self.assertIn("mode=published", r.stdout)

    def test_published_ignores_cleaned_history_all_still_sees_it(self) -> None:
        fx = GitFixture()
        fx.commit("add old", {"old.txt": "synpub-ident-3\n"})
        fx.commit("cleanup", {"old.txt": "now clean\n"})
        pats = write_patterns(fx.dir, "synpub-ident-3\n")
        r = run_checker(fx.dir, "--patterns", pats, "--mode", "published")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("violations=0", r.stdout)
        r = run_checker(fx.dir, "--patterns", pats, "--mode", "all")
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn("VIOLATION HISTORY-CONTENT", r.stdout)

    def test_published_ignores_deleted_path(self) -> None:
        fx = GitFixture()
        fx.commit("add", {"synpub-ident-4_config.py": "x\n"})
        fx.remove("synpub-ident-4_config.py", "remove")
        pats = write_patterns(fx.dir, "synpub-ident-4\n")
        r = run_checker(fx.dir, "--patterns", pats, "--mode", "published")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertNotIn("synpub-ident-4", r.stdout)
        r = run_checker(fx.dir, "--patterns", pats, "--mode", "all")
        self.assertIn("VIOLATION HISTORY-PATH", r.stdout)

    def test_published_ignores_commit_message(self) -> None:
        fx = GitFixture()
        fx.commit("add synpub-ident-5", {"a.txt": "ok\n"})
        pats = write_patterns(fx.dir, "synpub-ident-5\n")
        r = run_checker(fx.dir, "--patterns", pats, "--mode", "published")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertNotIn("synpub-ident-5", r.stdout)


class BinaryAndBudgetTests(unittest.TestCase):
    def test_binary_blob_skipped_not_crash(self) -> None:
        fx = GitFixture()
        fx.commit("add binary", {"blob.bin": b"\x00\x01\x02\xff\xfe"})
        pats = write_patterns(fx.dir, "synthetic-ident-4\n")
        r = run_checker(fx.dir, "--patterns", pats, "--mode", "contents")
        self.assertIn(r.returncode, (0, 2))
        self.assertIn("SKIPPED", r.stdout)

    def test_oversized_blob_skipped(self) -> None:
        fx = GitFixture()
        fx.commit("big", {"huge.txt": ("a" * 1_200_000) + "\n"})
        pats = write_patterns(fx.dir, "synthetic-ident-5\n")
        r = run_checker(fx.dir, "--patterns", pats, "--mode", "contents")
        self.assertIn(r.returncode, (0, 2))
        self.assertIn("SKIPPED", r.stdout)


class PatternsUnionTests(unittest.TestCase):
    def test_patterns_union(self) -> None:
        fx = GitFixture()
        fx.commit("add", {"a.txt": "alpha-1\nbeta-2\n"})
        p1 = write_patterns(fx.dir, "alpha-1\n")
        p2_path = os.path.join(fx.dir, "p2.txt")
        with open(p2_path, "w", encoding="utf-8") as f:
            f.write("beta-2\n")
        r = run_checker(fx.dir, "--patterns", p1, "--patterns", p2_path,
                        "--mode", "contents")
        self.assertEqual(r.returncode, 2, r.stderr)
        self.assertIn("a.txt:1 pattern#1", r.stdout)
        self.assertIn("a.txt:2 pattern#2", r.stdout)
        self.assertNotIn("alpha-1", r.stdout)
        self.assertNotIn("beta-2", r.stdout)


class PathsRestrictionTests(unittest.TestCase):
    def test_paths_restriction(self) -> None:
        fx = GitFixture()
        fx.commit("add", {"in_set/synid5_file.py": "x\n",
                          "outside/synid5_file.py": "x\n"})
        pats = write_patterns(fx.dir, "synid5\n")
        pathlist = os.path.join(fx.dir, "paths.txt")
        with open(pathlist, "w", encoding="utf-8") as f:
            f.write("in_set/synid5_file.py\n")
        r = run_checker(fx.dir, "--patterns", pats, "--mode", "paths",
                        "--paths", pathlist)
        self.assertEqual(r.returncode, 2, r.stderr)
        self.assertIn("in_set/synid5_file.py", r.stdout)
        self.assertNotIn("outside/synid5_file.py", r.stdout)

    def test_paths_stdin_restriction(self) -> None:
        fx = GitFixture()
        fx.commit("add", {"in_set/synid6_file.py": "x\n"})
        pats = write_patterns(fx.dir, "synid6\n")
        env = dict(os.environ)
        env["PYTHONIOENCODING"] = "utf-8"
        r = subprocess.run(
            [sys.executable, SCRIPT, "--repo", fx.dir, "--patterns", pats,
             "--mode", "paths", "--paths", "-"],
            input="in_set/synid6_file.py\n",
            capture_output=True, text=True, encoding="utf-8",
            errors="replace", timeout=120, env=env,
        )
        self.assertEqual(r.returncode, 2, r.stderr)
        self.assertIn("in_set/synid6_file.py", r.stdout)


class MalformedPatternsTests(unittest.TestCase):
    def test_empty_line_and_malformed_regex_fail_with_line_number(self) -> None:
        fx = GitFixture()
        fx.commit("add", {"a.txt": "synthetic-ident-7\n"})
        bad = write_patterns(fx.dir, "goodpattern\n\n([unclosed\n")
        r = run_checker(fx.dir, "--patterns", bad, "--mode", "all")
        self.assertNotEqual(r.returncode, 0)
        self.assertNotEqual(r.returncode, 2)
        self.assertIn("line", r.stderr)
        self.assertIn("ERROR", r.stderr)

    def test_malformed_regex_alone_fails(self) -> None:
        fx = GitFixture()
        fx.commit("add", {"a.txt": "synthetic-ident-8\n"})
        bad = write_patterns(fx.dir, "p1\n([unclosed\np2\n")
        r = run_checker(fx.dir, "--patterns", bad, "--mode", "all")
        self.assertEqual(r.returncode, 3, r.stderr)
        self.assertIn("line 2", r.stderr)


class PathsModeGuardTests(unittest.TestCase):
    def test_paths_with_contents_mode_errors_not_silent_ignore(self) -> None:
        fx = GitFixture()
        fx.commit("add", {"a.txt": "x\n"})
        pats = write_patterns(fx.dir, "x\n")
        pathlist = os.path.join(fx.dir, "paths.txt")
        with open(pathlist, "w", encoding="utf-8") as f:
            f.write("a.txt\n")
        r = run_checker(fx.dir, "--patterns", pats, "--mode", "contents",
                        "--paths", pathlist)
        self.assertEqual(r.returncode, 3, r.stderr)
        self.assertIn("--paths restricts only", r.stderr)
        self.assertNotIn("SCAN OK", r.stdout)


class FixtureMarkerTests(unittest.TestCase):
    """pii-scan:ignore-* markers (same sentinels as pii_ci_scan.py) exempt
    CONTENT lines; the same identifier outside markers still fires."""

    def test_marked_block_ignored_unmarked_flagged(self) -> None:
        fx = GitFixture()
        fx.commit("add", {
            "marked.py": "# pii-scan:ignore-start\nX = 'synthetic-ident-9'\n# pii-scan:ignore-end\n",
            "line.py": "X = 'synthetic-ident-9'  # pii-scan:ignore-line\n",
            "bare.py": "X = 'synthetic-ident-9'\n",
            "after.py": "# pii-scan:ignore-start\n# pii-scan:ignore-end\nX = 'synthetic-ident-9'\n",
        })
        pats = write_patterns(fx.dir, "synthetic-ident-9\n")
        r = run_checker(fx.dir, "--patterns", pats, "--mode", "contents")
        self.assertEqual(r.returncode, 2, r.stderr)
        self.assertIn("VIOLATION CONTENT bare.py:1", r.stdout)
        self.assertIn("VIOLATION CONTENT after.py:3", r.stdout)
        self.assertNotIn("marked.py", r.stdout)
        self.assertNotIn("line.py", r.stdout)
        self.assertIn("violations=2", r.stdout)

    def test_marker_never_suppresses_paths(self) -> None:
        fx = GitFixture()
        fx.commit("add", {"synid_x.py": "# pii-scan:ignore-line\n"})
        pats = write_patterns(fx.dir, "synid\n")
        r = run_checker(fx.dir, "--patterns", pats, "--mode", "paths")
        self.assertEqual(r.returncode, 2, r.stderr)

    def test_history_content_honors_markers(self) -> None:
        fx = GitFixture()
        fx.commit("add", {"m.py": "# pii-scan:ignore-start\nsynthetic-ident-9\n# pii-scan:ignore-end\n"})
        pats = write_patterns(fx.dir, "synthetic-ident-9\n")
        r = run_checker(fx.dir, "--patterns", pats, "--mode", "history")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)


class LayerTests(unittest.TestCase):
    """`# LAYER=` comments in a patterns file scope the patterns after them."""

    def _fx(self):
        fx = GitFixture()
        fx.commit("synthetic-shape-77 msg", {"synthetic-shape-77.txt": "synthetic-shape-77\n"})
        return fx

    def test_path_only_layer_not_run_over_contents(self) -> None:
        fx = self._fx()
        pats = write_patterns(fx.dir, "# LAYER=path+history-msg (shape)\nsynthetic-shape-77\n")
        r = run_checker(fx.dir, "--patterns", pats, "--mode", "contents")
        self.assertEqual(r.returncode, 0, r.stdout)
        r = run_checker(fx.dir, "--patterns", pats, "--mode", "paths")
        self.assertEqual(r.returncode, 2, r.stdout)
        r = run_checker(fx.dir, "--patterns", pats, "--mode", "history")
        self.assertIn("VIOLATION HISTORY-MSG", r.stdout)
        self.assertNotIn("HISTORY-CONTENT", r.stdout)

    def test_content_layer_fires_on_contents_untagged_fires_everywhere(self) -> None:
        fx = self._fx()
        pats = write_patterns(fx.dir, "# LAYER=content\nsynthetic-shape-77\n")
        r = run_checker(fx.dir, "--patterns", pats, "--mode", "contents")
        self.assertEqual(r.returncode, 2, r.stdout)
        r = run_checker(fx.dir, "--patterns", pats, "--mode", "paths")
        self.assertEqual(r.returncode, 0, r.stdout)
        plain = write_patterns(fx.dir, "synthetic-shape-77\n")
        for mode in ("contents", "paths"):
            self.assertEqual(run_checker(fx.dir, "--patterns", plain, "--mode", mode).returncode, 2)


class ProductNameTests(unittest.TestCase):
    """The bare product name is not personal data; a path-shaped use still is."""

    def test_bare_product_name_allowed_path_shapes_flagged(self) -> None:
        fx = GitFixture()
        fx.commit("add", {
            "ok.md": "# Personal Assistant\nWelcome to the Personal Assistant CLI.\n",
            "bad1.md": "cd X:/Personal Assistant\n",
            "bad2.md": "see C:\\Users\\x\\Personal Assistant\\a\n",
            "bad3.md": "~/.claude/projects/X--Personal-Assistant/\n",
        })
        pats = write_patterns(fx.dir, "Personal Assistant\n")
        r = run_checker(fx.dir, "--patterns", pats, "--mode", "contents")
        self.assertEqual(r.returncode, 2, r.stdout)
        self.assertNotIn("ok.md", r.stdout)
        for f in ("bad1.md", "bad2.md", "bad3.md"):
            self.assertIn(f"VIOLATION CONTENT {f}:1", r.stdout)


class PatternNumberTests(unittest.TestCase):
    """Violations cite pattern#N (1-based over all --patterns files, in
    order), never the pattern text."""

    def test_content_path_and_history_never_print_pattern_text(self) -> None:
        lit = "zq" + "lit" + "-" + "marker7"
        fx = GitFixture()
        fx.commit("add file", {lit + "_cfg.py": "V = '" + lit + "'\n"})
        pats = write_patterns(fx.dir, lit + "\n")
        for mode in ("contents", "paths", "history", "all"):
            r = run_checker(fx.dir, "--patterns", pats, "--mode", mode)
            self.assertEqual(r.returncode, 2, (mode, r.stderr))
            self.assertIn("pattern#1", r.stdout, mode)
            self.assertIn("SCAN OK", r.stdout)
            # the only allowed occurrence is the file NAME in a path location
            self.assertNotIn(lit, r.stdout.replace(lit + "_cfg.py", ""), mode)

    def test_history_message_never_prints_pattern_text(self) -> None:
        lit = "zq" + "msg" + "-" + "marker8"
        fx = GitFixture()
        fx.commit("mentions " + lit, {"a.py": "x = 1\n"})
        pats = write_patterns(fx.dir, lit + "\n")
        r = run_checker(fx.dir, "--patterns", pats, "--mode", "history")
        self.assertEqual(r.returncode, 2, r.stderr)
        self.assertIn("VIOLATION HISTORY-MSG", r.stdout)
        self.assertIn("pattern#1", r.stdout)
        self.assertNotIn(lit, r.stdout)

    def test_number_counts_across_patterns_files_in_order(self) -> None:
        a = "zq" + "first" + "-" + "marker1"
        b = "zq" + "second" + "-" + "marker2"
        fx = GitFixture()
        fx.commit("add", {"a.py": "x = '" + b + "'\n"})
        f1 = write_patterns(fx.dir, a + "\n")
        f2 = os.path.join(fx.dir, "patterns2.txt")
        with open(f2, "w", encoding="utf-8") as fh:
            fh.write("# comment\n\n" + b + "\n")
        r = run_checker(fx.dir, "--patterns", f1, "--patterns", f2,
                        "--mode", "contents")
        self.assertEqual(r.returncode, 2, r.stderr)
        self.assertIn("VIOLATION CONTENT a.py:1 pattern#2", r.stdout)
        self.assertNotIn("pattern#1", r.stdout)
        self.assertNotIn(b, r.stdout)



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


class PrefilterEquivalenceTests(unittest.TestCase):
    """The literal prefilter must never change a finding."""

    @staticmethod
    def _violations(r: subprocess.CompletedProcess) -> list:
        import re as _re
        return sorted(_re.sub(r"\b[0-9a-f]{40}\b", "<sha>", ln)
                      for ln in r.stdout.splitlines() if ln.startswith("VIOLATION"))

    def test_exact_findings_every_mode_and_edge_case(self) -> None:
        fx = GitFixture()
        fx.commit("zqpayment in the message", {
            "a.txt": R8_TEXT,
            "zq_snake_token.py": "plain\n",
        })
        pats = write_patterns(fx.dir, "\n".join(R8_PATTERNS) + "\n")
        r = run_checker(fx.dir, "--patterns", pats, "--mode", "all")
        self.assertEqual(r.returncode, 2, r.stderr)
        want = sorted(
            [f"VIOLATION CONTENT a.txt:{ln} pattern#{n}" for ln, n in R8_EXPECTED]
            # history content is matched on the raw line only (no token views)
            + [f"VIOLATION HISTORY-CONTENT <sha> a.txt:{ln} pattern#{n}"
               for ln, n in R8_EXPECTED if n < 9]
            + ["VIOLATION PATH zq_snake_token.py pattern#9",
               "VIOLATION HISTORY-PATH <sha> zq_snake_token.py pattern#9",
               "VIOLATION HISTORY-MSG <sha> msg:1 pattern#1"])
        self.assertEqual(self._violations(r), want)


class PrefilterSpeedTests(unittest.TestCase):
    def test_1316_patterns_20k_lines_fast_and_catches_plant(self) -> None:
        import time
        lines = r8_speed_lines()
        lines[12345] = "planted qz777xwabc line"
        fx = GitFixture()
        # 20 files of 1,000 lines: a single huge file would hit the size budget
        fx.commit("generic", {f"f{i}.txt": "\n".join(lines[i * 1000:(i + 1) * 1000]) + "\n"
                              for i in range(20)})
        pats = write_patterns(fx.dir, "\n".join(r8_speed_patterns()) + "\n")
        t0 = time.time()
        r = run_checker(fx.dir, "--patterns", pats, "--mode", "all")
        elapsed = time.time() - t0
        self.assertEqual(r.returncode, 2, r.stderr)
        self.assertEqual(self._v(r), [
            "VIOLATION CONTENT f12.txt:346 pattern#777",
            "VIOLATION HISTORY-CONTENT <sha> f12.txt:346 pattern#777"])
        self.assertLess(elapsed, 30)

    _v = staticmethod(PrefilterEquivalenceTests._violations)


if __name__ == "__main__":
    unittest.main()
