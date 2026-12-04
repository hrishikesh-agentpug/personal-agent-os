"""Prose-pin suite for the push skill's Resume-mode block (pdur wave, 2026-11-23).

The Resume-mode block inserted into the live push skill
(`~/.pa/skills/push/skill.md`, OUT-OF-REPO) is PROTECTED PROSE (spec
`plans/2026-11-23-push-flow-durable-SPEC.md` §4.8): the deterministic runner's
judgment phase depends on the worker obeying it verbatim — the journal
trigger env name, the pinned-sha check, the Step-4B entry point and the
never-push-yourself rule are contract text shared with `push-flow-run.mjs`
and `push-cadence.mjs`. This suite pins the load-bearing strings so a later
shorten/rewrite pass cannot silently drop them.

The suite reads `PUSH_SKILL_MD_UNDER_TEST` when set (mutant/copy testing),
else the live skill path. When neither exists (CI has no operator home), the
module SKIPS every test — CI reports `Ran 0 tests ... OK`, never a failure.

Run: python -m unittest discover -s pa/scripts/tests -p "test_push_skill_resume_prose.py" -v
"""
import os
import unittest
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parents[3]
_LIVE_SKILL_MD = Path.home() / ".pa" / "skills" / "push" / "skill.md"

_SKILL_MD_PATH = Path(
    os.environ.get("PUSH_SKILL_MD_UNDER_TEST") or _LIVE_SKILL_MD
)

# The §4.8 pinned strings (spec WP-D step 3). Each is contract text the
# runner/wrapper suites rely on conceptually; a missing pin = prose drift.
_PINNED_STRINGS = [
    "Resume mode",
    "PA_PUSH_FLOW_JOURNAL",
    "pinned.targetSha",
    "Never run `git push` yourself in resume mode",
    "Skip Steps 1, 1B,",
    "Step 4B directly",
    "NOT pushed by this run",
]


@unittest.skipUnless(
    _SKILL_MD_PATH.exists(),
    f"push skill.md not present at {_SKILL_MD_PATH} (CI/none-operator home)",
)
class PushSkillResumeProseTestCase(unittest.TestCase):
    """Pins the §4.8 Resume-mode protected prose in the push skill."""

    @classmethod
    def setUpClass(cls):
        cls._text = _SKILL_MD_PATH.read_text(encoding="utf-8")

    def _assert_pinned(self, needle: str) -> None:
        self.assertIn(needle, self._text, f"protected prose pin missing: {needle!r}")

    def test_resume_mode_heading_present(self):
        self._assert_pinned("Resume mode")

    def test_journal_trigger_env_pinned(self):
        self._assert_pinned("PA_PUSH_FLOW_JOURNAL")

    def test_pinned_target_sha_check_pinned(self):
        self._assert_pinned("pinned.targetSha")

    def test_never_push_yourself_rule_pinned(self):
        self._assert_pinned("Never run `git push` yourself in resume mode")

    def test_skip_steps_pinned(self):
        self._assert_pinned("Skip Steps 1, 1B,")

    def test_step_4b_entry_pinned(self):
        self._assert_pinned("Step 4B directly")

    def test_head_moved_report_line_pinned(self):
        self._assert_pinned("NOT pushed by this run")

    def test_no_second_gate_guard_pinned(self):
        """Spec amendment (coordinator, 2026-11-23): the duplicate-gate guard —
        a live push run holding `skill-exclusive:git-workflow` (blackboard
        heartbeat check, not just existence) means exit + report, never queue."""
        self._assert_pinned("DO NOT queue a second gate")

    def test_resume_mode_block_precedes_execution_steps(self):
        """§4.8 sits BEFORE `## Execution steps` — the dispatch order the
        spec fixes (after the intro/safety-rules intro block)."""
        self._assert_pinned("### Resume mode (pdur wave, 2026-11-23)")
        self.assertLess(
            self._text.index("### Resume mode"),
            self._text.index("## Execution steps"),
            "Resume-mode block must precede ## Execution steps",
        )


if __name__ == "__main__":
    unittest.main()
