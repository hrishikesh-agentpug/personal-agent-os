"""Unit tests for pa/scripts/hooks/_observations.py (WP-H, phase-1 automatic
work publication, R3, 2026-09-25).

Loaded via importlib.util.spec_from_file_location exactly like
test_reservation_guard.py (the hyphen-free filename can't satisfy a bare
`import _observations`).

Run: python -m unittest discover -s pa/scripts/tests -p "test_observations_hook.py" -v
"""
import importlib.util
import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

_HOOKS_DIR = Path(__file__).resolve().parents[1] / 'hooks'
_MODULE_PATH = _HOOKS_DIR / '_observations.py'


def _load_observations():
    spec = importlib.util.spec_from_file_location('_observations', _MODULE_PATH)
    module = importlib.util.module_from_spec(spec)
    sys.modules['_observations'] = module
    spec.loader.exec_module(module)
    return module


observations = _load_observations()


def _iso(dt: datetime) -> str:
    return dt.strftime('%Y-%m-%dT%H:%M:%S.') + f'{dt.microsecond // 1000:03d}Z'


class ObservationsHookTestCase(unittest.TestCase):
    def setUp(self):
        self.tmp_root = Path(tempfile.mkdtemp(prefix='obs-hook-test-')).resolve()
        self.repo_root = self.tmp_root / 'repo'
        self.repo_root.mkdir()
        self.pa_home = self.tmp_root / 'pa-home'
        self.pa_home.mkdir()

    def tearDown(self):
        import shutil
        shutil.rmtree(self.tmp_root, ignore_errors=True)

    def _make_file(self, rel_path):
        p = self.repo_root / rel_path
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text('// x', encoding='utf-8')
        return p

    # ---- repo_rel_paths ----

    def test_edit_inside_repo_yields_rel_path(self):
        file_path = self._make_file('pa/src/lib/x.ts')
        rels = observations.repo_rel_paths(
            'Edit', {'file_path': str(file_path)}, str(self.repo_root), self.repo_root)
        self.assertEqual(rels, ['pa/src/lib/x.ts'])

    def test_outside_repo_yields_nothing(self):
        outside_dir = self.tmp_root / 'not-the-repo'
        outside_dir.mkdir()
        outside_file = outside_dir / 'x.ts'
        outside_file.write_text('// x', encoding='utf-8')
        rels = observations.repo_rel_paths(
            'Edit', {'file_path': str(outside_file)}, str(self.repo_root), self.repo_root)
        self.assertEqual(rels, [])

    def test_relative_path_resolves_against_cwd(self):
        self._make_file('pa/src/lib/y.ts')
        rels = observations.repo_rel_paths(
            'Edit', {'file_path': 'y.ts'}, str(self.repo_root / 'pa' / 'src' / 'lib'), self.repo_root)
        self.assertEqual(rels, ['pa/src/lib/y.ts'])

    def test_non_edit_tool_yields_nothing(self):
        file_path = self._make_file('pa/src/lib/x.ts')
        rels = observations.repo_rel_paths(
            'Read', {'file_path': str(file_path)}, str(self.repo_root), self.repo_root)
        self.assertEqual(rels, [])

    def test_path_key_precedence(self):
        file_path = self._make_file('pa/src/lib/precedence.ts')
        other_path = self.repo_root / 'ignored.ts'
        other_path.write_text('// x', encoding='utf-8')
        rels = observations.repo_rel_paths(
            'Edit',
            {'file_path': str(file_path), 'path': str(other_path)},
            str(self.repo_root),
            self.repo_root,
        )
        self.assertEqual(rels, ['pa/src/lib/precedence.ts'], 'file_path must win over path per PATH_KEYS order')

    def test_filePath_key_opencode(self):
        file_path = self._make_file('pa/src/lib/opencode.ts')
        rels = observations.repo_rel_paths(
            'edit_file', {'filePath': str(file_path)}, str(self.repo_root), self.repo_root)
        self.assertEqual(rels, ['pa/src/lib/opencode.ts'])

    def test_target_file_key_agy_write_to_file(self):
        file_path = self._make_file('pa/src/lib/agy-write.ts')
        rels = observations.repo_rel_paths(
            'write_to_file', {'TargetFile': str(file_path)}, str(self.repo_root), self.repo_root)
        self.assertEqual(rels, ['pa/src/lib/agy-write.ts'])

    def test_target_file_key_agy_replace_file_content(self):
        file_path = self._make_file('pa/src/lib/agy-replace.ts')
        rels = observations.repo_rel_paths(
            'replace_file_content', {'TargetFile': str(file_path)}, str(self.repo_root), self.repo_root)
        self.assertEqual(rels, ['pa/src/lib/agy-replace.ts'])

    @unittest.skipIf(sys.platform != 'win32', 'case-insensitive containment is a Windows-only guarantee')
    def test_case_insensitive_containment_windows(self):
        file_path = self._make_file('pa/src/lib/casetest.ts')
        variant_root = self.repo_root.__class__(str(self.repo_root).replace('repo', 'Repo', 1))
        rels = observations.repo_rel_paths(
            'Edit', {'file_path': str(file_path)}, str(self.repo_root), variant_root)
        self.assertEqual(rels, ['pa/src/lib/casetest.ts'])

    # ---- append_observation ----

    def test_append_writes_one_line_with_exact_keys(self):
        observations.append_observation(
            self.pa_home, 'claude@repo#123',
            provider='claude', source='hook', pid=4321,
            paths=['pa/src/lib/x.ts'], repo='demo-repo',
        )
        f = observations.writer_file(self.pa_home, 'claude@repo#123')
        self.assertTrue(f.is_file())
        lines = f.read_text(encoding='utf-8').splitlines()
        self.assertEqual(len(lines), 1)
        rec = json.loads(lines[0])
        self.assertEqual(list(rec.keys()), ['ts', 'kind', 'source', 'provider', 'session', 'repo', 'bus', 'pid', 'paths'])
        self.assertEqual(rec['kind'], 'observed')
        self.assertEqual(rec['source'], 'hook')
        self.assertEqual(rec['provider'], 'claude')
        self.assertEqual(rec['session'], 'claude@repo#123')
        self.assertEqual(rec['bus'], 'claude@repo#123')
        self.assertEqual(rec['repo'], 'demo-repo')
        self.assertEqual(rec['pid'], 4321)
        self.assertEqual(rec['paths'], ['pa/src/lib/x.ts'])
        self.assertRegex(rec['ts'], r'^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$')

    # ---- read_observations ----

    def test_read_skips_malformed_and_stale_lines(self):
        f = observations.writer_file(self.pa_home, 'claude@repo#1')
        f.parent.mkdir(parents=True, exist_ok=True)
        now = datetime.now(timezone.utc)
        fresh = {'ts': _iso(now), 'kind': 'observed', 'source': 'hook', 'provider': 'claude',
                  'session': 'claude@repo#1', 'paths': ['a.ts']}
        # KNOWN-BAD witness: a 3h-old line must be excluded.
        stale = {'ts': _iso(now - timedelta(hours=3)), 'kind': 'observed', 'source': 'hook',
                  'provider': 'claude', 'session': 'claude@repo#1', 'paths': ['b.ts']}
        with open(f, 'a', encoding='utf-8', newline='\n') as fh:
            fh.write('not json at all {{{\n')
            fh.write(json.dumps(fresh) + '\n')
            fh.write(json.dumps(stale) + '\n')
            fh.write('\n')  # blank line
        # File mtime must reflect the fresh write for the file-level mtime gate.
        os.utime(f, (now.timestamp(), now.timestamp()))
        out = observations.read_observations(self.pa_home, now_epoch=now.timestamp())
        paths = [rec['paths'] for rec in out]
        self.assertIn(['a.ts'], paths)
        self.assertNotIn(['b.ts'], paths, 'a 3h-old line must be excluded from the 2h awareness window')

    def test_writer_file_sanitizes_colon(self):
        f = observations.writer_file(self.pa_home, 'claude@repo#1:extra')
        self.assertNotIn(':', f.name)
        self.assertIn('+', f.name)

    def test_self_address_matches_bus_inject_claude(self):
        prior_session = os.environ.get('PA_BUS_SESSION')
        prior_pa_home = os.environ.get('PA_HOME')
        prior_bus_addr = os.environ.pop('PA_BUS_ADDRESS', None)
        os.environ['PA_BUS_SESSION'] = 'test-session-key'
        os.environ['PA_HOME'] = str(self.pa_home)
        try:
            data = {'session_id': 'test-session-key', 'cwd': str(self.repo_root)}
            addr_via_observations = observations.self_address(data)

            spec = importlib.util.spec_from_file_location('bus_inject_claude_direct', _HOOKS_DIR / 'bus-inject-claude.py')
            module = importlib.util.module_from_spec(spec)
            sys.modules['bus_inject_claude_direct'] = module
            spec.loader.exec_module(module)
            addr_direct = module._self_address(data)

            self.assertEqual(addr_via_observations, addr_direct)
        finally:
            if prior_session is None:
                os.environ.pop('PA_BUS_SESSION', None)
            else:
                os.environ['PA_BUS_SESSION'] = prior_session
            if prior_pa_home is None:
                os.environ.pop('PA_HOME', None)
            else:
                os.environ['PA_HOME'] = prior_pa_home
            if prior_bus_addr is not None:
                os.environ['PA_BUS_ADDRESS'] = prior_bus_addr


if __name__ == '__main__':
    unittest.main()
