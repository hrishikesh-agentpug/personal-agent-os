"""Prose-pin suite for the push skill's ask-then-fix-then-retry step (pgsh wave, 2026-11-19).

Reads the LIVE push skill file (out-of-repo: ``~/.pa/skills/push/skill.md``;
``PUSH_SKILL_MD_UNDER_TEST`` overrides for can-fail proofs, mirroring
``PUSH_CADENCE_SCRIPT_UNDER_TEST`` / ``PUSH_ASK_SCRIPT_UNDER_TEST``) and asserts
the pinned strings of plans/2026-11-19-push-gate-selfheal-SPEC.md §4.E/§4.C.

CI has no such file: when it is ABSENT the module defines no tests and the
discovery run reports ``Ran 0 tests ... OK`` — the LOCAL run against the real
file is the real gate. Each failure message NAMES the pin, so a PROTECTED_SKILLS
regression (self-improver rewrite) reads as "pin X missing", not a bare assert.

Run (local, the gate):
  python -m unittest discover -s pa/scripts/tests -p "test_push_skill_ask_prose.py" -v
"""
import os
import re
import unittest
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parents[3]

_SKILL_MD = Path(os.environ.get('PUSH_SKILL_MD_UNDER_TEST') or
                 (Path.home() / '.pa' / 'skills' / 'push' / 'skill.md'))

_SKILL_TEXT = None
if _SKILL_MD.is_file():
    try:
        _SKILL_TEXT = _SKILL_MD.read_text(encoding='utf-8')
    except OSError:
        _SKILL_TEXT = None

# Substring pins (spec WP-D edit 1). Each entry: (pin name, exact substring).
_SUBSTRING_PINS = [
    ('helper filename pin (push-ask-wait.mjs)', 'push-ask-wait.mjs'),
    ('bounded-wait pin (--deadline-min 40)', '--deadline-min 40'),
    ('reply-contract pin (PUSH-ASK-REPLY)', 'PUSH-ASK-REPLY'),
    ('settle-line pin (ASK_WAIT_RESULT)', 'ASK_WAIT_RESULT'),
    ('ask-record carry pin (ASK-SENT carry into the report)', 'ASK-SENT'),
    ('send-failure arm pin (helper exit 2 arm in 3c)', 'helper exit 2'),
    ('asked-marker pin (⚠️ push: asked)', '⚠️ push: asked'),
    ('retry-cap pin (ONE post-fix gate re-run per night)',
     'ONE post-fix gate re-run per night'),
    ('no-self-fix-of-live-work pin', 'Never commit, edit or design around '
     "another session's in-flight work"),
    ('ownership-evidence pin (pa claims)', 'pa claims'),
    ('handoff-revalidation pin (trust but re-run)', 'trust but re-run'),
]

# §4.C marker-shape pins: regex, not a literal address (the skill file carries
# the <addr>/<N>/<ISO> placeholder template; a rendered night's line matches too).
_M1_RE = re.compile(r'⚠️ push: asked \S+ to fix \S+ gate path\(s\) '
                    r'\(deadline [^)]+\); no fix landed by the deadline — NOT pushed\.')
_M2_RE = re.compile(r'⚠️ push: asked \S+ to fix \S+ gate path\(s\) '
                    r'\(deadline [^)]+\); the gate re-run still failed — NOT pushed\.')


# The class is DEFINED ONLY when the skill file was read: a CI checkout has no
# such file, the module contributes zero tests, and discovery reports
# ``Ran 0 tests ... OK`` — the local run against the live file is the real gate.
if _SKILL_TEXT is not None:

    class PushSkillAskProseTestCase(unittest.TestCase):
        """Pins the live skill file's ask protocol prose (pgsh wave §4)."""

        def _assert_pin(self, label, ok):
            self.assertTrue(ok, 'PROSE PIN MISSING: %s — the push skill file %s '
                                'no longer carries the pgsh ask-protocol prose '
                                '(spec: plans/2026-11-19-push-gate-selfheal-SPEC.md §4)'
                                % (label, _SKILL_MD))

        def test_substring_pins(self):
            # Markdown wraps prose across lines, so the match is made on
            # whitespace-normalized text: the PIN is the phrase, not its wrap.
            text = re.sub(r'\s+', ' ', _SKILL_TEXT)
            for label, needle in _SUBSTRING_PINS:
                self._assert_pin(label, re.sub(r'\s+', ' ', needle) in text)

        def test_m1_asked_no_fix_marker_shape(self):
            self._assert_pin('§4.C M1 marker shape (asked … no fix landed by '
                             'the deadline)', _M1_RE.search(_SKILL_TEXT) is not None)

        def test_m2_asked_still_failed_marker_shape(self):
            self._assert_pin('§4.C M2 marker shape (asked … the gate re-run '
                             'still failed)', _M2_RE.search(_SKILL_TEXT) is not None)


if __name__ == '__main__':
    unittest.main()
