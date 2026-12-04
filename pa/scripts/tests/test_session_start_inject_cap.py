"""WP-C (bus-delivery wave, 2026-09-26): the `inject` registry capability in
pa/scripts/hooks/bus-session-start.py.

Only opencode sessions register `inject` (alongside `hooks`) — they are the
only daemon-injectable family (bus-deliver POSTs /session/{id}/prompt_async).
Every other provider's registration is unchanged, and a pre-wave same-pid
opencode row upgrades to `inject` on the next fire without losing fields.

Run: python -m unittest discover -s pa/scripts/tests -p "test_session_start_inject_cap.py" -v

Extended by the bus claude-pipe wave (WP-A, 2026-09-28): claude-family rows
register `inject-claude-pipe` alongside `hooks` plus the `claudePipe` path read
from the sessions dir; the same-pid fire backfills/refreshes both.
"""
import importlib.util
import io
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

_HOOKS_DIR = Path(__file__).resolve().parents[1] / 'hooks'
_MODULE_PATH = _HOOKS_DIR / 'bus-session-start.py'


def _load_hook():
    spec = importlib.util.spec_from_file_location('bus_session_start_under_test', _MODULE_PATH)
    module = importlib.util.module_from_spec(spec)
    sys.modules['bus_session_start_under_test'] = module
    spec.loader.exec_module(module)
    return module


hook = _load_hook()

_FIXED_PID = 31337
# Synthetic pipe path (never a live IPC path): passes the hook's _is_pipe_path gate.
_TEST_PIPE = '\\\\.\\pipe\\LOCAL\\cc-msg-testpipe'
_TEST_PIPE_STALE = '\\\\.\\pipe\\LOCAL\\cc-msg-stale'
# Env markers every provider detection branch reads — cleared so the pin
# under test (PA_WORKER / CLAUDECODE) is the only signal in the room.
_PROVIDER_ENV = (
    'PA_WORKER', 'OPENCODE', 'KGCLAUDE_SESSION', 'KGCLAUDE_FAMILY', 'CLAUDECODE',
    'ANTIGRAVITY_AGENT', 'CHISEL_SESSION_DB', 'CODEX_CLI_PATH',
    'GEMINI_SESSION_ID', 'GEMINI_CLI_PATH',
)
_ADDRESS_ENV = ('PA_BUS_ADDRESS', 'PA_BUS_SESSION')
_PA_WORKER_ENV = ('PA_WORKER_DISPATCH_ID', 'PA_WORKER_RESOURCE')
# The hook's termKey sources (TERM_KEY_VARS) — a real WT_SESSION from the
# test runner's own terminal would legitimately rewrite a seeded termKey.
_TERM_KEY_ENV = ('WT_SESSION', 'WEZTERM_PANE', 'TERM_SESSION_ID',
                 'KONSOLE_DBUS_SESSION', 'TMUX')


class SessionStartInjectCapTestCase(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='bus-ss-inject-'))
        self.pa_home = self.tmp / 'pa-home'
        (self.pa_home / 'queues').mkdir(parents=True)
        self.saved = {}
        for k in _PROVIDER_ENV + _ADDRESS_ENV + _PA_WORKER_ENV + _TERM_KEY_ENV + ('PA_HOME',):
            self.saved[k] = os.environ.get(k)
            os.environ.pop(k, None)
        os.environ['PA_HOME'] = str(self.pa_home)
        # Deterministic host pid — _ensure_registered resolves through the
        # module global, so patching the name is the seam.
        hook.resolve_host_pid = lambda provider='': _FIXED_PID
        # Sessions-dir seam — the hook reads <pid>.json here, never the real home.
        self.sessions_dir = self.tmp / 'sessions'
        self.sessions_dir.mkdir(parents=True)
        hook._sessions_dir = lambda: self.sessions_dir
        self.saved_stdin = sys.stdin
        self.saved_stdout = sys.stdout

    def tearDown(self):
        sys.stdin = self.saved_stdin
        sys.stdout = self.saved_stdout
        for k, v in self.saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _registry(self) -> dict:
        f = self.pa_home / 'queues' / 'registry.json'
        if not f.is_file():
            return {}
        return json.loads(f.read_text(encoding='utf-8'))

    def _seed_row(self, addr: str, row: dict) -> None:
        f = self.pa_home / 'queues' / 'registry.json'
        f.write_text(json.dumps({addr: row}, indent=2), encoding='utf-8')

    def _seed_session_pipe(self, path: str) -> None:
        (self.sessions_dir / f'{_FIXED_PID}.json').write_text(
            json.dumps({'messagingSocketPath': path}), encoding='utf-8')

    def _fire(self, payload: dict) -> dict:
        """Drive the hook's real main() with a monkeypatched stdin/stdout."""
        sys.stdin = io.StringIO(json.dumps(payload))
        sys.stdout = captured = io.StringIO()
        hook.main()
        self.assertIn('hookSpecificOutput', captured.getvalue(), 'hook still emits additionalContext')
        return self._registry()

    def _fire_registered(self, addr: str, provider_env: dict, session_id: str, endpoint: str = None) -> dict:
        os.environ['PA_BUS_ADDRESS'] = addr
        for k, v in provider_env.items():
            os.environ[k] = v
        payload = {'session_id': session_id, 'cwd': str(self.tmp)}
        if endpoint is not None:
            payload['endpoint'] = endpoint
        return self._fire(payload)

    # ---- fresh registration ----

    def test_opencode_registers_hooks_and_inject(self):
        reg = self._fire_registered('opencode@t#1', {'PA_WORKER': 'opencode'}, 'sess-1')
        row = reg.get('opencode@t#1')
        self.assertIsInstance(row, dict, 'opencode session registers itself')
        self.assertEqual(row['capabilities'], ['hooks', 'inject'])
        self.assertEqual(row['worker'], 'opencode')
        self.assertEqual(row['nativeSessionId'], 'sess-1')
        self.assertEqual(row['pid'], _FIXED_PID)

    def test_opencode_registers_endpoint(self):
        reg = self._fire_registered(
            'opencode@t#1b', {'PA_WORKER': 'opencode'}, 'sess-1b',
            endpoint='http://127.0.0.1:4096',
        )
        row = reg.get('opencode@t#1b')
        self.assertEqual(row['endpoint'], 'http://127.0.0.1:4096')

    def test_opencode_registers_without_endpoint_field_when_absent(self):
        reg = self._fire_registered('opencode@t#1c', {'PA_WORKER': 'opencode'}, 'sess-1c')
        row = reg.get('opencode@t#1c')
        self.assertNotIn('endpoint', row, 'no endpoint key when the plugin reports none/empty')

    def test_claude_registers_hooks_and_claude_pipe(self):
        self._seed_session_pipe(_TEST_PIPE)
        reg = self._fire_registered('claude@t#2', {'CLAUDECODE': '1'}, 'sess-2')
        row = reg.get('claude@t#2')
        self.assertIsInstance(row, dict)
        # KNOWN-BAD witness pre-hook-edit: caps were bare ['hooks'], no pipe field.
        # Claude-family rows outside worker mode also advertise `watch` (FileChanged wake hook).
        self.assertEqual(row['capabilities'], ['hooks', 'inject-claude-pipe', 'watch'])
        self.assertEqual(row['worker'], 'claude')
        self.assertEqual(row['claudePipe'], _TEST_PIPE)

    def test_kgclaude_registers_claude_pipe(self):
        self._seed_session_pipe(_TEST_PIPE)
        reg = self._fire_registered('kgclaude@t#2b', {'KGCLAUDE_SESSION': '1'}, 'sess-2b')
        row = reg.get('kgclaude@t#2b')
        self.assertEqual(row['capabilities'], ['hooks', 'inject-claude-pipe', 'watch'])
        self.assertEqual(row['worker'], 'kgclaude')
        self.assertEqual(row['claudePipe'], _TEST_PIPE)

    def test_kgzclaude_registers_claude_pipe(self):
        # 2026-09-30 kgclaude family split: the family wrapper registers as
        # kgzclaude (its own bus base), still claude-pipe capable.
        self._seed_session_pipe(_TEST_PIPE)
        reg = self._fire_registered(
            'kgzclaude@t#2e', {'KGCLAUDE_SESSION': '1', 'KGCLAUDE_FAMILY': 'glm', 'CLAUDECODE': '1'}, 'sess-2e')
        row = reg.get('kgzclaude@t#2e')
        self.assertIsInstance(row, dict)
        self.assertEqual(row['worker'], 'kgzclaude')
        self.assertEqual(row['capabilities'], ['hooks', 'inject-claude-pipe', 'watch'])
        self.assertEqual(row['claudePipe'], _TEST_PIPE)

    def test_kgqclaude_registers_claude_pipe(self):
        self._seed_session_pipe(_TEST_PIPE)
        reg = self._fire_registered(
            'kgqclaude@t#2f', {'KGCLAUDE_SESSION': '1', 'KGCLAUDE_FAMILY': 'qwen', 'CLAUDECODE': '1'}, 'sess-2f')
        row = reg.get('kgqclaude@t#2f')
        self.assertIsInstance(row, dict)
        self.assertEqual(row['worker'], 'kgqclaude')
        self.assertEqual(row['capabilities'], ['hooks', 'inject-claude-pipe', 'watch'])
        self.assertEqual(row['claudePipe'], _TEST_PIPE)

    def test_zclaude_registers_claude_pipe(self):
        self._seed_session_pipe(_TEST_PIPE)
        reg = self._fire_registered('zclaude@t#2c', {'PA_WORKER': 'zclaude'}, 'sess-2c')
        row = reg.get('zclaude@t#2c')
        self.assertEqual(row['capabilities'], ['hooks', 'inject-claude-pipe', 'watch'])
        self.assertEqual(row['claudePipe'], _TEST_PIPE)

    def test_opencode_row_never_gains_claude_pipe(self):
        # A sessions file exists for this pid — an unconditional read would
        # attach it; opencode rows must never carry the field.
        self._seed_session_pipe(_TEST_PIPE)
        reg = self._fire_registered('opencode@t#2d', {'PA_WORKER': 'opencode'}, 'sess-2d')
        row = reg.get('opencode@t#2d')
        self.assertEqual(row['capabilities'], ['hooks', 'inject'])
        self.assertNotIn('claudePipe', row)

    def test_claude_without_sessions_file_registers_pipeless(self):
        reg = self._fire_registered('claude@t#2e', {'CLAUDECODE': '1'}, 'sess-2e')
        row = reg.get('claude@t#2e')
        # The cap is still gained (the daemon's fallback scan covers the miss).
        self.assertEqual(row['capabilities'], ['hooks', 'inject-claude-pipe', 'watch'])
        self.assertNotIn('claudePipe', row)

    # ---- same-pid upgrade path ----

    def test_existing_opencode_row_upgrades_to_inject(self):
        seeded = {
            'capabilities': ['hooks'],
            'worker': 'opencode',
            'pid': _FIXED_PID,
            'createdAt': '2026-01-01T00:00:00.000Z',
            'termKey': 'WT_SESSION=abc',
        }
        self._seed_row('opencode@t#3', seeded)
        reg = self._fire_registered('opencode@t#3', {'PA_WORKER': 'opencode'}, 'sess-3')
        row = reg.get('opencode@t#3')
        self.assertEqual(row['capabilities'], ['hooks', 'inject'], 'inject appended on the same-pid fire')
        self.assertEqual(row['createdAt'], '2026-01-01T00:00:00.000Z', 'createdAt preserved')
        self.assertEqual(row['termKey'], 'WT_SESSION=abc', 'termKey preserved')
        self.assertEqual(row['pid'], _FIXED_PID)

    def test_existing_opencode_row_backfills_endpoint(self):
        seeded = {
            'capabilities': ['hooks', 'inject'],
            'worker': 'opencode',
            'pid': _FIXED_PID,
            'createdAt': '2026-01-01T00:00:00.000Z',
            'nativeSessionId': 'sess-3b',
        }
        self._seed_row('opencode@t#3b', seeded)
        reg = self._fire_registered(
            'opencode@t#3b', {'PA_WORKER': 'opencode'}, 'sess-3b',
            endpoint='http://127.0.0.1:5555',
        )
        row = reg.get('opencode@t#3b')
        self.assertEqual(row['endpoint'], 'http://127.0.0.1:5555', 'endpoint backfilled on the same-pid fire')
        self.assertEqual(row['createdAt'], '2026-01-01T00:00:00.000Z', 'createdAt preserved')

    def test_existing_claude_row_gains_claude_pipe_cap_never_inject(self):
        seeded = {
            'capabilities': ['hooks'],
            'worker': 'claude',
            'pid': _FIXED_PID,
            'createdAt': '2026-01-01T00:00:00.000Z',
        }
        self._seed_row('claude@t#4', seeded)
        reg = self._fire_registered('claude@t#4', {'CLAUDECODE': '1'}, 'sess-4')
        row = reg['claude@t#4']
        # KNOWN-BAD witness: the opencode `inject` cap must never land on a claude row.
        self.assertEqual(row['capabilities'], ['hooks', 'inject-claude-pipe', 'watch'])
        self.assertNotIn('inject', row['capabilities'])
        self.assertEqual(row['createdAt'], '2026-01-01T00:00:00.000Z', 'createdAt preserved')

    def test_existing_claude_row_backfills_cap_and_pipe(self):
        seeded = {
            'capabilities': ['hooks'],
            'worker': 'claude',
            'pid': _FIXED_PID,
            'createdAt': '2026-01-01T00:00:00.000Z',
            'termKey': 'WT_SESSION=abc',
        }
        self._seed_row('claude@t#4b', seeded)
        self._seed_session_pipe(_TEST_PIPE)
        reg = self._fire_registered('claude@t#4b', {'CLAUDECODE': '1'}, 'sess-4b')
        row = reg.get('claude@t#4b')
        self.assertEqual(row['capabilities'], ['hooks', 'inject-claude-pipe', 'watch'], 'cap appended on the same-pid fire')
        self.assertEqual(row['claudePipe'], _TEST_PIPE, 'pipe backfilled on the same-pid fire')
        self.assertEqual(row['createdAt'], '2026-01-01T00:00:00.000Z', 'createdAt preserved')
        self.assertEqual(row['termKey'], 'WT_SESSION=abc', 'termKey preserved')

    def test_existing_claude_row_refreshes_changed_pipe(self):
        seeded = {
            'capabilities': ['hooks', 'inject-claude-pipe'],
            'worker': 'claude',
            'pid': _FIXED_PID,
            'createdAt': '2026-01-01T00:00:00.000Z',
            'claudePipe': _TEST_PIPE_STALE,
        }
        self._seed_row('claude@t#4c', seeded)
        self._seed_session_pipe(_TEST_PIPE)
        reg = self._fire_registered('claude@t#4c', {'CLAUDECODE': '1'}, 'sess-4c')
        row = reg.get('claude@t#4c')
        self.assertEqual(row['claudePipe'], _TEST_PIPE, 'fresh sessions-file value wins')
        self.assertEqual(row['createdAt'], '2026-01-01T00:00:00.000Z', 'createdAt preserved')

    def test_non_opencode_worker_env_unchanged(self):
        seeded = {
            'capabilities': ['hooks'],
            'worker': 'devin',
            'pid': _FIXED_PID,
            'createdAt': '2026-01-01T00:00:00.000Z',
        }
        self._seed_row('devin@t#5', seeded)
        reg = self._fire_registered('devin@t#5', {'PA_WORKER': 'devin'}, 'sess-5')
        row = reg['devin@t#5']
        self.assertEqual(row['capabilities'], ['hooks'], 'a devin row neither gains nor needs inject')
        self.assertEqual(row['createdAt'], '2026-01-01T00:00:00.000Z')

    # ---- WP-G (cli-fleet wave): manifest-fed delivery arms ----

    def _write_manifest(self, name: str, delivery: dict) -> None:
        d = self.pa_home / 'cli-fleet'
        d.mkdir(parents=True, exist_ok=True)
        (d / f'{name}.json').write_text(json.dumps({'name': name, 'delivery': delivery}), encoding='utf-8')

    def test_manifest_pipe_family_provider_registers_claude_pipe(self):
        self._write_manifest('fakecli', {'arm': 'claude-pipe', 'listener_flag': None, 'pipe_family': True})
        self._seed_session_pipe(_TEST_PIPE)
        reg = self._fire_registered('fakecli@t#g1', {'PA_WORKER': 'fakecli'}, 'sess-g1')
        row = reg['fakecli@t#g1']
        self.assertEqual(row['capabilities'], ['hooks', 'inject-claude-pipe'])
        self.assertEqual(row['claudePipe'], _TEST_PIPE)

    def test_manifest_http_post_provider_registers_inject(self):
        self._write_manifest('kilo', {'arm': 'http-post', 'listener_flag': '--port 0', 'pipe_family': False})
        reg = self._fire_registered('kilo@t#g2', {'PA_WORKER': 'kilo'}, 'sess-g2')
        self.assertEqual(reg['kilo@t#g2']['capabilities'], ['hooks', 'inject'])

    def test_manifest_drain_only_overrides_builtin_opencode_inject(self):
        self._write_manifest('opencode', {'arm': 'drain-only', 'listener_flag': None, 'pipe_family': False})
        reg = self._fire_registered('opencode@t#g3', {'PA_WORKER': 'opencode'}, 'sess-g3')
        self.assertEqual(reg['opencode@t#g3']['capabilities'], ['hooks'], 'drain-only: no inject capability')

    def test_manifest_same_pid_row_gains_pipe_cap(self):
        self._write_manifest('fakecli', {'arm': 'claude-pipe', 'listener_flag': None, 'pipe_family': True})
        self._seed_row('fakecli@t#g4', {
            'capabilities': ['hooks'], 'worker': 'fakecli', 'pid': _FIXED_PID,
            'createdAt': '2026-01-01T00:00:00.000Z',
        })
        self._seed_session_pipe(_TEST_PIPE)
        reg = self._fire_registered('fakecli@t#g4', {'PA_WORKER': 'fakecli'}, 'sess-g4')
        row = reg['fakecli@t#g4']
        self.assertEqual(row['capabilities'], ['hooks', 'inject-claude-pipe'])
        self.assertEqual(row['claudePipe'], _TEST_PIPE)
        self.assertEqual(row['createdAt'], '2026-01-01T00:00:00.000Z')

    def test_corrupt_or_offschema_manifest_falls_back_to_builtins(self):
        d = self.pa_home / 'cli-fleet'
        d.mkdir(parents=True)
        (d / 'broken.json').write_text('{ nope', encoding='utf-8')
        (d / 'badarm.json').write_text(json.dumps(
            {'name': 'opencode', 'delivery': {'arm': 'teleport', 'pipe_family': False}}), encoding='utf-8')
        reg = self._fire_registered('opencode@t#g5', {'PA_WORKER': 'opencode'}, 'sess-g5')
        self.assertEqual(reg['opencode@t#g5']['capabilities'], ['hooks', 'inject'])
        self._seed_session_pipe(_TEST_PIPE)
        os.environ.pop('PA_WORKER', None)  # the first fire's pin must not leak into the claude fire
        reg = self._fire_registered('claude@t#g5', {'CLAUDECODE': '1'}, 'sess-g5c')
        self.assertEqual(reg['claude@t#g5']['capabilities'], ['hooks', 'inject-claude-pipe', 'watch'])


class HostPidKaggleTestCase(unittest.TestCase):
    """_host_pid.py's Kaggle family table (2026-09-30 kgclaude family split).

    The module is loaded in setUp, NEVER at module top level: a top-level
    attribute read would raise AttributeError pre-E12 and turn every
    unrelated test in this file RED instead of just these three.
    """

    def setUp(self):
        spec = importlib.util.spec_from_file_location('host_pid_under_test', _HOOKS_DIR / '_host_pid.py')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        self.host_pid = module

    def test_kaggle_provider_matrix(self):
        kaggle_provider = self.host_pid.kaggle_provider
        cases = [
            ({}, None),
            ({'KGCLAUDE_SESSION': '1'}, 'kgclaude'),
            ({'KGCLAUDE_SESSION': '1', 'KGCLAUDE_FAMILY': 'glm'}, 'kgzclaude'),
            ({'KGCLAUDE_SESSION': '1', 'KGCLAUDE_FAMILY': 'qwen'}, 'kgqclaude'),
            ({'KGCLAUDE_SESSION': '1', 'KGCLAUDE_FAMILY': 'GLM'}, 'kgclaude'),
            ({'KGCLAUDE_SESSION': '1', 'KGCLAUDE_FAMILY': ' glm'}, 'kgclaude'),
            ({'KGCLAUDE_SESSION': '1', 'KGCLAUDE_FAMILY': 'mistral'}, 'kgclaude'),
            ({'KGCLAUDE_SESSION': '1', 'KGCLAUDE_FAMILY': 'toString'}, 'kgclaude'),
            ({'KGCLAUDE_FAMILY': 'glm'}, None),
            ({'KGCLAUDE_SESSION': '', 'KGCLAUDE_FAMILY': 'glm'}, None),
        ]
        for env, want in cases:
            self.assertEqual(kaggle_provider(env), want, f'env {env} must resolve to {want!r}')

    def test_every_kaggle_provider_resolves_the_claude_exe_host(self):
        # Without a HOST_IMAGES entry the walk returns the start pid (100)
        # instead of the claude.exe ancestor (300) — every Kaggle wrapper is
        # the same claude.exe.
        table = {100: (200, 'python.exe'), 200: (300, 'cmd.exe'), 300: (4, 'claude.exe'), 4: (0, '')}
        for provider in self.host_pid.KAGGLE_BUS_PROVIDERS:
            self.assertEqual(
                self.host_pid.resolve_host_pid(provider, _start=100, _table=table), 300,
                f'{provider} must resolve the shared claude.exe host pid')

    def test_pipe_family_includes_every_kaggle_provider(self):
        self.assertLessEqual(
            set(self.host_pid.KAGGLE_BUS_PROVIDERS), set(hook._CLAUDE_PIPE_FAMILY),
            'every Kaggle wrapper registers inject-claude-pipe (same claude.exe pipe protocol)')


if __name__ == '__main__':
    unittest.main()
