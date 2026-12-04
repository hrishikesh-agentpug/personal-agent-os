"""WP1 feedback-inherit gates (2026-11-24).

Brief: plans/2026-11-24-feedback-inherit-briefs/wp1-feedback-inherit-build.md
Rule under test: the feedback framing, the diagnose-only work contract and the
target-conversation briefing apply ONLY to the turn that carried
`feedback_about` (task_id == conversation_id); an inherited follow-up routes
as a normal turn.

Run: python3 -I test_feedback_inherit.py
(-I keeps the cwd off sys.path, so the scripts dir is inserted explicitly.)
"""
import sqlite3
import sys
import unittest
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPTS_DIR))

import route_task  # noqa: E402

ROUTE_TASK_PATH = SCRIPTS_DIR / "route_task.py"
ROUTES_TS_PATH = SCRIPTS_DIR.parent / "src" / "routes.ts"
RAW_EXPR = '(task["feedback_about"] or "").strip()'
TS_GUARD = "task.task_id === task.conversation_id"


def _helper_span_lines(text: str):
    """(start, end, lines) covering `def effective_feedback_about(...)` through
    its body — up to the next line that starts at column 0."""
    lines = text.splitlines()
    start = next(
        i for i, ln in enumerate(lines)
        if ln.startswith("def effective_feedback_about(")
    )
    end = start + 1
    while end < len(lines) and (lines[end][:1] in (" ", "\t") or not lines[end].strip()):
        end += 1
    return start, end, lines


class EffectiveFeedbackAbout(unittest.TestCase):
    def test_root_row_returns_marker(self):
        # (a) the turn that carried the marker: task_id == conversation_id.
        task = {"task_id": "vi-aaaaaaaaaaaa",
                "conversation_id": "vi-aaaaaaaaaaaa",
                "feedback_about": "vi-bbbbbbbbbbbb"}
        self.assertEqual(route_task.effective_feedback_about(task), "vi-bbbbbbbbbbbb")

    def test_follow_up_inherit_returns_empty(self):
        # (b) a follow-up inherits the root's marker in the stored data but
        # must route as a normal turn.
        task = {"task_id": "vi-cccccccccccc",
                "conversation_id": "vi-aaaaaaaaaaaa",
                "feedback_about": "vi-bbbbbbbbbbbb"}
        self.assertEqual(route_task.effective_feedback_about(task), "")

    def test_none_marker_returns_empty(self):
        # (c) no marker at all -> "" (never None, never a crash).
        task = {"task_id": "vi-aaaaaaaaaaaa",
                "conversation_id": "vi-aaaaaaaaaaaa",
                "feedback_about": None}
        self.assertEqual(route_task.effective_feedback_about(task), "")

    def test_sqlite_row_shape(self):
        # The helper's documented contract covers sqlite3.Row, not just dict.
        conn = sqlite3.connect(":memory:")
        try:
            conn.row_factory = sqlite3.Row
            conn.execute(
                "CREATE TABLE t (task_id TEXT, conversation_id TEXT, feedback_about TEXT)")
            conn.execute(
                "INSERT INTO t VALUES ('vi-dddddddddddd', 'vi-aaaaaaaaaaaa', 'vi-bbbbbbbbbbbb')")
            row = conn.execute(
                "SELECT task_id, conversation_id, feedback_about FROM t").fetchone()
            self.assertEqual(route_task.effective_feedback_about(row), "")
        finally:
            conn.close()

    def test_marker_whitespace_stripped(self):
        # The carried marker is stripped exactly as the raw expression did.
        task = {"task_id": "vi-aaaaaaaaaaaa",
                "conversation_id": "vi-aaaaaaaaaaaa",
                "feedback_about": "  vi-bbbbbbbbbbbb \n"}
        self.assertEqual(route_task.effective_feedback_about(task), "vi-bbbbbbbbbbbb")


class SourceGates(unittest.TestCase):
    def test_raw_expr_lives_only_in_helper_body(self):
        # (d1) both former call sites now go through the helper; the raw
        # expression may appear ONLY inside effective_feedback_about.
        start, end, lines = _helper_span_lines(
            ROUTE_TASK_PATH.read_text(encoding="utf-8"))
        body = "\n".join(lines[start:end])
        outside = [
            (i + 1, ln) for i, ln in enumerate(lines)
            if not (start <= i < end) and RAW_EXPR in ln
        ]
        self.assertIn(RAW_EXPR, body, "helper body lost the strip expression")
        self.assertEqual(outside, [],
                         f"raw expression outside the helper at lines {outside}")

    def test_routes_ts_guards_feedback_by_root_turn(self):
        # (d2) the reroute buildTargetInjectionTextWithBriefing call passes
        # `feedback` only for the carrying turn: the root-turn guard must
        # appear within 15 lines after that call's `feedback:` key.
        lines = ROUTES_TS_PATH.read_text(encoding="utf-8").splitlines()
        call_idx = next(
            i for i, ln in enumerate(lines)
            if "buildTargetInjectionTextWithBriefing(deps.db" in ln
        )
        fb_idx = next(
            i for i in range(call_idx, min(call_idx + 40, len(lines)))
            if lines[i].lstrip().startswith("feedback:")
        )
        window = lines[fb_idx + 1: fb_idx + 16]
        self.assertTrue(
            any(TS_GUARD in ln for ln in window),
            f"no {TS_GUARD!r} within 15 lines after the reroute feedback: key "
            f"(routes.ts line {fb_idx + 1})",
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
