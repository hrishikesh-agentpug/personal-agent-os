"""WP-E2: Python identity-surface readers merge the cli-fleet manifests
(`<PA_HOME>/cli-fleet/*.json`) and the parity data targets
(`<PA_HOME>/cli-parity-targets.json`). Hermetic: temp dirs only, no real
PA_HOME. Missing / corrupt / wrong-shape data must fail open to the
pre-manifest behavior."""
import importlib.util
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    sys.path.insert(0, str(path.parent))
    try:
        spec.loader.exec_module(mod)
    finally:
        sys.path.pop(0)
    return mod


host_pid = _load('wp_e2_host_pid', HERE / 'hooks' / '_host_pid.py')
observations = _load('wp_e2_observations', HERE / 'hooks' / '_observations.py')
parity = _load('wp_e2_sync_cli_parity', HERE / 'sync_cli_parity.py')


def _manifest(name, **over):
    m = {
        'name': name, 'binary': name, 'version_probe': f'{name} --version',
        'input_mode': 'arg', 'output_format': 'plain-text', 'stream_dialect': None,
        'env_marker': '', 'host_images': [name, f'{name}.exe'],
        'hook_events': {'tool': 'PreToolUse', 'stop': 'Stop', 'payload_shape': 'claude'},
        'mcp': None, 'rate_limit_patterns': [], 'auth_patterns': [], 'reset_parser': None,
        'state_dir': f'~/.{name}', 'state_pattern': '*',
        'tunables': {'model': None, 'effort': None}, 'agents_md': f'~/.{name}/AGENTS.md',
        'router': False, 'priority': 1, 'manual_only': False, 'quota': None,
        'delivery': {'arm': 'drain-only', 'listener_flag': None, 'pipe_family': False},
    }
    m.update(over)
    return m


class Home(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.home = Path(self._td.name)
        (self.home / 'cli-fleet').mkdir()

    def tearDown(self):
        self._td.cleanup()

    def put(self, name, obj, raw=None):
        (self.home / 'cli-fleet' / f'{name}.json').write_text(
            raw if raw is not None else json.dumps(obj), encoding='utf-8')


class TestHostImages(Home):
    def test_manifest_images_merge(self):
        self.put('fixturecli', _manifest('fixturecli', host_images=['FixtureCLI', 'fixturecli.exe']))
        got = host_pid.manifest_host_images(self.home)
        self.assertEqual(got['fixturecli'], frozenset({'fixturecli', 'fixturecli.exe'}))

    def test_builtin_table_unchanged_and_wins_union(self):
        self.put('claude', _manifest('claude', host_images=['claude-extra']))
        merged = host_pid.host_images_for('claude', self.home)
        self.assertIn('claude.exe', merged)
        self.assertIn('claude-extra', merged)

    def test_missing_dir_corrupt_and_wrong_shape_skip(self):
        self.put('bad', None, raw='{nope')
        self.put('wrong', {'name': 'wrong', 'host_images': 'notalist'})
        self.put('list', None, raw='[1,2]')
        self.assertEqual(host_pid.manifest_host_images(self.home), {})
        self.assertEqual(host_pid.manifest_host_images(self.home / 'absent'), {})
        self.assertEqual(host_pid.host_images_for('codex', self.home / 'absent'),
                         host_pid.HOST_IMAGES['codex'])
        self.assertIsNone(host_pid.host_images_for('nobody', self.home))

    def test_resolve_host_pid_uses_manifest_image(self):
        self.put('fixturecli', _manifest('fixturecli'))
        os.environ['PA_HOME'] = str(self.home)
        try:
            table = {10: (5, 'fixturecli.exe'), 11: (10, 'bash.exe'), 12: (11, 'python.exe')}
            self.assertEqual(host_pid.resolve_host_pid('fixturecli', _start=12, _table=table), 10)
        finally:
            del os.environ['PA_HOME']


class TestEditTools(Home):
    def test_manifest_edit_tools_merge(self):
        self.put('fixturecli', _manifest('fixturecli', hook_events={
            'tool': 'T', 'stop': 'S', 'payload_shape': 'claude', 'edit_tools': ['fx_write']}))
        self.put('plain', _manifest('plain'))
        self.put('bad', None, raw='garbage')
        self.assertEqual(observations.manifest_edit_tools(self.home), frozenset({'fx_write'}))
        self.assertEqual(observations.manifest_edit_tools(self.home / 'absent'), frozenset())
        self.assertIn('Edit', observations.EDIT_TOOLS)


class TestParityDataTargets(Home):
    def test_registers_data_target(self):
        agents = self.home / 'fx' / 'AGENTS.md'
        (self.home / 'cli-parity-targets.json').write_text(json.dumps([
            {'name': 'fixturecli', 'agents_md': str(agents), 'notes_heading': '## Fixture Notes'},
            {'name': 'codex', 'agents_md': 'x', 'notes_heading': '## Clash'},
            {'name': 5},
        ]), encoding='utf-8')
        targets, headings = {'codex': ['orig']}, {'codex': '## Codex Harness'}
        added = parity.register_data_targets(self.home, targets, headings)
        self.assertEqual(added, ['fixturecli'])
        self.assertEqual(targets['fixturecli'], [str(agents)])
        self.assertEqual(headings['fixturecli'], '## Fixture Notes')
        self.assertEqual(targets['codex'], ['orig'], 'code targets are never overridden')

    def test_missing_or_corrupt_registers_nothing(self):
        self.assertEqual(parity.register_data_targets(self.home, {}, {}), [])
        (self.home / 'cli-parity-targets.json').write_text('{x', encoding='utf-8')
        self.assertEqual(parity.register_data_targets(self.home, {}, {}), [])
        (self.home / 'cli-parity-targets.json').write_text('{"a":1}', encoding='utf-8')
        self.assertEqual(parity.register_data_targets(self.home, {}, {}), [])

    def test_data_target_syncs_end_to_end(self):
        claude = self.home / 'CLAUDE.md'
        claude.write_text('## Working Principles\n\nBe good.\n\n## Machine Notes\n\nx\n\n'
                          '## Prompt Injection Awareness\n\nNo.\n', encoding='utf-8')
        agents = self.home / 'AGENTS.md'
        agents.write_text('# Fixture\n\n## Fixture Notes\n\nnative\n', encoding='utf-8')
        (self.home / 'cli-parity-targets.json').write_text(json.dumps(
            [{'name': 'fixturecli', 'agents_md': str(agents), 'notes_heading': '## Fixture Notes'}]),
            encoding='utf-8')
        targets, headings = {}, {}
        parity.register_data_targets(self.home, targets, headings)
        import io
        out = io.StringIO()
        code = parity.run('fixturecli', True, claude_md_path=str(claude), targets=targets, out=out)
        self.assertEqual(code, 0)
        text = agents.read_text(encoding='utf-8')
        self.assertIn('CLI-PARITY:BEGIN:principles', text)
        self.assertIn('native', text)


if __name__ == '__main__':
    unittest.main()
