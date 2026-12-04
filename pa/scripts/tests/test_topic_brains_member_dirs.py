#!/usr/bin/env python3
"""WP-10 witnesses (account-isolation W2, SPEC §3.9.7 last paragraph):
finalize's shared tail never rewrites a member brain dir's BRAIN.md bytes —
including its `# ` title line — while operator dirs keep the title refresh.

The INDEX exclusion and the member CLAUDE.md shim already landed on this
trunk (`is_operator_brain_key`, fail-closed, c3d83ff): those two subtests are
regression witnesses (green before WP-10, green after — they pin the landed
behavior the title gate must not disturb). The title subtest is the
red-first witness: before WP-10 the title refresh rewrites the member dir's
first heading; after it, member BRAIN.md bytes are never touched.

unittest only (CI collects with `unittest discover`; no pytest import).
"""

import json
import os
import shutil
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import topic_brains as tb  # noqa: E402

OP_DIR = '0_4'
MEMBER_DIR = '0_9.t-200'


class FinalizeMemberDirs(unittest.TestCase):
    """Real finalize() over a mixed topic-brains dir (operator + member)."""

    def setUp(self):
        self.test_dir = tempfile.mkdtemp(prefix='tb-member-')
        self.pa_home = os.path.join(self.test_dir, '.pa')
        os.makedirs(os.path.join(self.pa_home, 'topic-brains'), exist_ok=True)
        os.environ['PA_HOME'] = self.pa_home
        self._saved_kb = os.environ.get('PA_KB_SOURCES_PATH')
        os.environ['PA_KB_SOURCES_PATH'] = 'X:/operator-kb/Ecosystem KB/Sources.md'
        # finalize's title refresh names topics from the registry.
        with open(os.path.join(self.pa_home, 'telegram-topic-names.json'),
                  'w', encoding='utf-8') as f:
            f.write(json.dumps({'0': {'4': {'name': 'Ops Hub'}}}))

    def tearDown(self):
        os.environ.pop('PA_HOME', None)
        if self._saved_kb is None:
            os.environ.pop('PA_KB_SOURCES_PATH', None)
        else:
            os.environ['PA_KB_SOURCES_PATH'] = self._saved_kb
        shutil.rmtree(self.test_dir, ignore_errors=True)

    def _brain_path(self, key: str) -> str:
        return os.path.join(self.pa_home, 'topic-brains', key, 'BRAIN.md')

    def _read(self, *parts: str) -> str:
        with open(os.path.join(self.pa_home, 'topic-brains', *parts),
                  'r', encoding='utf-8') as f:
            return f.read()

    def _write_brain(self, key: str, content: str) -> None:
        os.makedirs(os.path.join(self.pa_home, 'topic-brains', key),
                    exist_ok=True)
        with open(self._brain_path(key), 'w', encoding='utf-8') as f:
            f.write(content)

    def test_finalize_never_rewrites_member_brain_title(self):
        """RED-FIRST (X25): the member dir's BRAIN.md bytes — including its
        `# ` title line — are unchanged by finalize; the operator dir's title
        IS refreshed (the gate is operator-only, never a blanket freeze)."""
        self._write_brain(OP_DIR, '# Ops Hub Old Title\n> Summary: op lane\n')
        self._write_brain(MEMBER_DIR,
                          '# Circle Nightly (t-200)\n'
                          '> Summary: SECRET MEMBER SUMMARY\n')
        member_before = open(self._brain_path(MEMBER_DIR), 'rb').read()

        self.assertEqual(0, tb.finalize(self.pa_home))

        # The member brain is byte-identical — no title rewrite, no stamp,
        # no parent link (pre-WP-10 the title line becomes '# topic-t-200').
        self.assertEqual(member_before,
                         open(self._brain_path(MEMBER_DIR), 'rb').read())
        self.assertIn('SECRET MEMBER SUMMARY', self._read(MEMBER_DIR, 'BRAIN.md'))
        # The operator brain keeps its refresh: the title became the current
        # registry name, and the operator pointers landed as before.
        self.assertTrue(
            self._read(OP_DIR, 'BRAIN.md').startswith('# Ops Hub\n'),
            'operator title refresh must keep working')
        self.assertIn('Central brain:', self._read(OP_DIR, 'BRAIN.md'))

    def test_index_lists_operator_never_member(self):
        """Regression witness (already green on this trunk): the operator's
        INDEX lists the operator dir, never the member dir; the member dir's
        CLAUDE.md is the member shim (no operator pointers)."""
        self._write_brain(OP_DIR, '# Ops Hub\n> Summary: op lane\n')
        self._write_brain(MEMBER_DIR, '# Circle Nightly (t-200)\n')

        self.assertEqual(0, tb.finalize(self.pa_home))

        index = self._read('INDEX.md')
        self.assertIn('(0_4)', index)
        for banned in (MEMBER_DIR, 't-200', 'Circle Nightly',
                       'SECRET MEMBER SUMMARY'):
            self.assertNotIn(banned, index)

        shim = self._read(MEMBER_DIR, 'CLAUDE.md')
        self.assertIn('Topic brain:', shim)
        self.assertIn(MEMBER_DIR, shim)
        for banned in ('Central brain', 'KB router', 'operator-kb', 'INDEX'):
            self.assertNotIn(banned, shim)


if __name__ == '__main__':
    unittest.main()
