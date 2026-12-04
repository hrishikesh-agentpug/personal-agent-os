"""Unit tests for the awareness step added to reservation-guard.py (WP-H,
phase-1 automatic work publication, R3, 2026-09-25).

Loaded via importlib.util.spec_from_file_location, same pattern as
test_reservation_guard.py.

Run: python -m unittest discover -s pa/scripts/tests -p "test_reservation_guard_awareness.py" -v
"""
import importlib.util
import io
import json
import os
import shutil
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

_HOOKS_DIR = Path(__file__).resolve().parents[1] / 'hooks'
_MODULE_PATH = _HOOKS_DIR / 'reservation-guard.py'


def _load_reservation_guard():
    spec = importlib.util.spec_from_file_location('reservation_guard_awareness', _MODULE_PATH)
    module = importlib.util.module_from_spec(spec)
    sys.modules['reservation_guard_awareness'] = module
    spec.loader.exec_module(module)
    return module


reservation_guard = _load_reservation_guard()


def _iso(dt: datetime) -> str:
    return dt.strftime('%Y-%m-%dT%H:%M:%S.') + f'{dt.microsecond // 1000:03d}Z'


class ReservationGuardAwarenessTestCase(unittest.TestCase):
    def setUp(self):
        self.tmp_root = Path(tempfile.mkdtemp(prefix='rg-aware-test-')).resolve()
        self.repo_root = self.tmp_root / 'repo'
        self.repo_root.mkdir()
        self.pa_home = self.tmp_root / 'pa-home'
        self.pa_home.mkdir()

        self._orig_repo_root = reservation_guard.REPO_ROOT
        self._orig_pa_home_env = os.environ.get('PA_HOME')
        reservation_guard.REPO_ROOT = self.repo_root
        os.environ['PA_HOME'] = str(self.pa_home)

        # Pop identity envs so self_address derives purely from the payload
        # (host-pid fallback), matching a real headed session with no bus
        # session key stamped yet.
        self._popped = {}
        for var in ('PA_BUS_ADDRESS', 'PA_BUS_SESSION', 'PA_WORKER_DISPATCH_ID'):
            self._popped[var] = os.environ.pop(var, None)

        # Determine this test process's own self-address deterministically —
        # same payload shape the guard itself will receive, so "own" test
        # lines can be written under the SAME bus value the guard computes.
        self.my_payload = {'session_id': 'my-claude-session', 'cwd': str(self.repo_root)}
        self.self_addr = reservation_guard._observations.self_address(self.my_payload)

    def tearDown(self):
        reservation_guard.REPO_ROOT = self._orig_repo_root
        if self._orig_pa_home_env is None:
            os.environ.pop('PA_HOME', None)
        else:
            os.environ['PA_HOME'] = self._orig_pa_home_env
        for var, val in self._popped.items():
            if val is None:
                os.environ.pop(var, None)
            else:
                os.environ[var] = val
        shutil.rmtree(self.tmp_root, ignore_errors=True)

    # ---- helpers ----

    def _make_file(self, rel_path):
        p = self.repo_root / rel_path
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text('// x', encoding='utf-8')
        return p

    def _run_hook(self, payload):
        stdin = io.StringIO(json.dumps(payload) if not isinstance(payload, str) else payload)
        old_stdin, old_stdout = sys.stdin, sys.stdout
        sys.stdin = stdin
        captured = io.StringIO()
        sys.stdout = captured
        try:
            exit_code = reservation_guard.main()
        finally:
            sys.stdin, sys.stdout = old_stdin, old_stdout
        return exit_code, captured.getvalue()

    def _write_reservations(self, reservations):
        with open(self.pa_home / 'reservations.json', 'w', encoding='utf-8', newline='\n') as f:
            json.dump({'reservations': reservations}, f)

    def _obs_dir(self):
        d = self.pa_home / 'observations'
        d.mkdir(parents=True, exist_ok=True)
        return d

    def _write_observation_line(self, writer: str, rec: dict, repo: bool = False):
        """Writes one observation JSONL line for `writer` (bus/session id
        after ':'→'+' sanitization). `repo` controls whether a `repo` field
        is included — most tests leave it off (matches spec's default no-
        repo-filter test posture) unless the test is specifically about
        repo filtering."""
        f = self._obs_dir() / f"{writer.replace(':', '+')}.jsonl"
        if repo:
            rec = {**rec}
            rec.setdefault('repo', reservation_guard._observations.repo_slug(self.repo_root))
        with open(f, 'a', encoding='utf-8', newline='\n') as fh:
            fh.write(json.dumps(rec) + '\n')

    def _base_payload(self, file_path, session_id='my-claude-session'):
        return {
            'session_id': session_id,
            'tool_name': 'Edit',
            'cwd': str(self.repo_root),
            'tool_input': {'file_path': str(file_path)},
        }

    # ---- 1. a foreign observation on the same path emits the exact template ----

    def test_foreign_observation_emits_awareness_line(self):
        file_path = self._make_file('pa/src/lib/x.ts')
        now = datetime.now(timezone.utc)
        self._write_observation_line('claude@other#42', {
            'ts': _iso(now - timedelta(minutes=5)),
            'kind': 'observed', 'source': 'hook', 'provider': 'claude',
            'session': 'claude@other#42', 'bus': 'claude@other#42', 'pid': 999,
            'paths': ['pa/src/lib/x.ts'],
        })

        exit_code, out = self._run_hook(self._base_payload(file_path))
        self.assertEqual(exit_code, 0)
        self.assertTrue(out.strip())
        ctx = json.loads(out.strip())['hookSpecificOutput']['additionalContext']
        self.assertIn('[pa awareness]', ctx)
        self.assertIn('pa/src/lib/x.ts', ctx)
        self.assertIn('5 min ago', ctx)
        self.assertIn('"claude@other#42"', ctx)
        self.assertIn('via `pa bus send claude@other#42`', ctx)
        self.assertIn('Awareness only — never blocks.', ctx)

    # ---- 2. an observation from this SAME session is silent ----

    def test_own_observation_is_silent(self):
        file_path = self._make_file('pa/src/lib/own.ts')
        now = datetime.now(timezone.utc)
        self._write_observation_line(self.self_addr, {
            'ts': _iso(now - timedelta(minutes=2)),
            'kind': 'observed', 'source': 'hook', 'provider': 'claude',
            'session': self.self_addr, 'bus': self.self_addr, 'pid': 111,
            'paths': ['pa/src/lib/own.ts'],
        })

        exit_code, out = self._run_hook(self._base_payload(file_path))
        self.assertEqual(exit_code, 0)
        self.assertEqual(out.strip(), '')

    # ---- 3. stale (3h old) observation is silent; a fresh foreign one on the
    #         same path from a DIFFERENT owner still names them ----

    def test_stale_observation_is_silent(self):
        file_path = self._make_file('pa/src/lib/stale.ts')
        now = datetime.now(timezone.utc)
        self._write_observation_line('claude@old#1', {
            'ts': _iso(now - timedelta(hours=3)),
            'kind': 'observed', 'source': 'hook', 'provider': 'claude',
            'session': 'claude@old#1', 'bus': 'claude@old#1', 'pid': 1,
            'paths': ['pa/src/lib/stale.ts'],
        })
        self._write_observation_line('claude@fresh#2', {
            'ts': _iso(now - timedelta(minutes=1)),
            'kind': 'observed', 'source': 'hook', 'provider': 'claude',
            'session': 'claude@fresh#2', 'bus': 'claude@fresh#2', 'pid': 2,
            'paths': ['pa/src/lib/stale.ts'],
        })

        exit_code, out = self._run_hook(self._base_payload(file_path))
        self.assertEqual(exit_code, 0)
        self.assertTrue(out.strip())
        ctx = json.loads(out.strip())['hookSpecificOutput']['additionalContext']
        self.assertIn('claude@fresh#2', ctx, 'a fresh foreign owner must still be named')
        self.assertNotIn('claude@old#1', ctx, 'a 3h-old owner must be excluded')

    # ---- 4. warn-once per (writer, owner, path) ----

    def test_awareness_warns_once_per_owner_and_path(self):
        file_path = self._make_file('pa/src/lib/once.ts')
        now = datetime.now(timezone.utc)
        self._write_observation_line('claude@other#3', {
            'ts': _iso(now - timedelta(minutes=1)),
            'kind': 'observed', 'source': 'hook', 'provider': 'claude',
            'session': 'claude@other#3', 'bus': 'claude@other#3', 'pid': 3,
            'paths': ['pa/src/lib/once.ts'],
        })

        exit1, out1 = self._run_hook(self._base_payload(file_path))
        self.assertTrue(out1.strip())
        exit2, out2 = self._run_hook(self._base_payload(file_path))
        self.assertEqual(out2.strip(), '', 'a repeat on the same (writer, owner, path) must be suppressed')

    # ---- 5. reservation warning and awareness combine, reservation first ----

    def test_reservation_and_awareness_combine_reservation_first(self):
        file_path = self._make_file('pa/src/lib/combo.ts')
        now = datetime.now(timezone.utc)
        future = _iso(now + timedelta(minutes=30))
        self._write_reservations([{
            'id': 'r-combo', 'paths': ['pa/src/lib/combo.ts'], 'session': 'someone-else',
            'note': 'combo test', 'claimedAt': _iso(now - timedelta(minutes=10)), 'expiresAt': future,
        }])
        self._write_observation_line('claude@other#4', {
            'ts': _iso(now - timedelta(minutes=1)),
            'kind': 'observed', 'source': 'hook', 'provider': 'claude',
            'session': 'claude@other#4', 'bus': 'claude@other#4', 'pid': 4,
            'paths': ['pa/src/lib/combo.ts'],
        })

        exit_code, out = self._run_hook(self._base_payload(file_path))
        self.assertEqual(exit_code, 0)
        ctx = json.loads(out.strip())['hookSpecificOutput']['additionalContext']
        self.assertIn('[pa reservation-guard]', ctx)
        self.assertIn('[pa awareness]', ctx)
        self.assertLess(ctx.index('[pa reservation-guard]'), ctx.index('[pa awareness]'),
                         'reservation text must come first')

    # ---- 6. an own EXPLICIT reservation (bus == self_addr) is silent ----

    def test_own_explicit_reservation_is_silent(self):
        file_path = self._make_file('pa/src/lib/ownres.ts')
        now = datetime.now(timezone.utc)
        self._write_reservations([{
            'id': 'r-own', 'paths': ['pa/src/lib/ownres.ts'], 'session': 'me', 'bus': self.self_addr,
            'note': 'my own claim', 'claimedAt': _iso(now - timedelta(minutes=5)),
            'expiresAt': _iso(now + timedelta(minutes=30)),
        }])

        exit_code, out = self._run_hook(self._base_payload(file_path))
        self.assertEqual(exit_code, 0)
        self.assertEqual(out.strip(), '')

    # ---- 7. worker's own dispatch reservation is silent; a foreign dispatch
    #         reservation still hints via `pa claims` (no bus) ----

    def test_worker_own_dispatch_silent_foreign_dispatch_hinted(self):
        file_path = self._make_file('pa/src/lib/dispatch.ts')
        now = datetime.now(timezone.utc)
        os.environ['PA_WORKER_DISPATCH_ID'] = 'd-mine'
        try:
            self._write_reservations([
                {'id': 'r-own-d', 'paths': ['pa/src/lib/dispatch.ts'], 'session': 'me',
                 'dispatchId': 'd-mine', 'note': 'mine', 'claimedAt': _iso(now - timedelta(minutes=5)),
                 'expiresAt': _iso(now + timedelta(minutes=30))},
            ])
            exit_code, out = self._run_hook(self._base_payload(file_path))
            self.assertEqual(exit_code, 0)
            self.assertEqual(out.strip(), '', 'own dispatch reservation must be silent')

            self._write_reservations([
                {'id': 'r-foreign-d', 'paths': ['pa/src/lib/dispatch.ts'], 'session': 'other-worker',
                 'dispatchId': 'd-theirs', 'note': 'theirs', 'claimedAt': _iso(now - timedelta(minutes=5)),
                 'expiresAt': _iso(now + timedelta(minutes=30))},
            ])
            exit_code2, out2 = self._run_hook(self._base_payload(file_path, session_id='other-session'))
            self.assertEqual(exit_code2, 0)
            ctx = json.loads(out2.strip())['hookSpecificOutput']['additionalContext']
            self.assertIn('r-foreign-d', ctx, 'a foreign dispatch reservation must still surface')
        finally:
            os.environ.pop('PA_WORKER_DISPATCH_ID', None)

    # ---- 8. a malformed observation FILE never crashes the hook ----

    def test_malformed_observation_file_never_crashes(self):
        file_path = self._make_file('pa/src/lib/malformed.ts')
        f = self._obs_dir() / 'claude+bad#1.jsonl'
        f.write_text('not json {{{\n', encoding='utf-8')

        exit_code, out = self._run_hook(self._base_payload(file_path))
        self.assertEqual(exit_code, 0)
        self.assertEqual(out.strip(), '')

    # ---- 9. no observations dir at all keeps legacy byte-identical output ----

    def test_no_observations_dir_keeps_legacy_output(self):
        file_path = self._make_file('docs/multi-session-protocol.md')
        exit_code, out = self._run_hook(self._base_payload(file_path))
        self.assertEqual(exit_code, 0)
        self.assertTrue(out.strip())
        parsed = json.loads(out.strip())
        expected = reservation_guard.UNCLAIMED_TEMPLATE.format(rel='docs/multi-session-protocol.md')[:reservation_guard.MAX_CONTEXT_CHARS]
        self.assertEqual(parsed['hookSpecificOutput']['additionalContext'], expected)

    # ---- 10. an unclaimed shared surface PLUS a foreign observation combine ----

    def test_unclaimed_shared_surface_plus_awareness(self):
        file_path = self._make_file('BACKLOG.md')
        now = datetime.now(timezone.utc)
        self._write_observation_line('claude@other#5', {
            'ts': _iso(now - timedelta(minutes=1)),
            'kind': 'observed', 'source': 'hook', 'provider': 'claude',
            'session': 'claude@other#5', 'bus': 'claude@other#5', 'pid': 5,
            'paths': ['BACKLOG.md'],
        })

        exit_code, out = self._run_hook(self._base_payload(file_path))
        self.assertEqual(exit_code, 0)
        ctx = json.loads(out.strip())['hookSpecificOutput']['additionalContext']
        self.assertIn('shared surface', ctx)
        self.assertIn('[pa awareness]', ctx)

    # ---- 11. repo filter: a line for a different repo never matches ----

    def test_repo_filter(self):
        file_path = self._make_file('pa/src/lib/repofilter.ts')
        now = datetime.now(timezone.utc)
        self._write_observation_line('claude@other#6', {
            'ts': _iso(now - timedelta(minutes=1)),
            'kind': 'observed', 'source': 'hook', 'provider': 'claude',
            'session': 'claude@other#6', 'bus': 'claude@other#6', 'pid': 6, 'repo': 'some-other-repo',
            'paths': ['pa/src/lib/repofilter.ts'],
        })

        exit_code, out = self._run_hook(self._base_payload(file_path))
        self.assertEqual(exit_code, 0)
        self.assertEqual(out.strip(), '', 'an observation line for a different repo must never match')

    # ---- 12. an own active claim on a shared surface emits nothing (KNOWN-BAD
    #          witness: fails if own rows are dropped before the unclaimed check) ----

    def test_own_claim_on_shared_surface_emits_nothing(self):
        file_path = self._make_file('docs/x.md')
        now = datetime.now(timezone.utc)
        self._write_reservations([{
            'id': 'r-own-shared', 'paths': ['docs/x.md'], 'session': 'me', 'bus': self.self_addr,
            'note': 'my own claim', 'claimedAt': _iso(now - timedelta(minutes=5)),
            'expiresAt': _iso(now + timedelta(minutes=30)),
        }])

        exit_code, out = self._run_hook(self._base_payload(file_path))
        self.assertEqual(exit_code, 0)
        self.assertEqual(out.strip(), '', 'own coverage must suppress the unclaimed-shared-surface warning')

    # ---- 13. missing reservations.json still emits awareness ----

    def test_missing_reservations_file_still_emits_awareness(self):
        file_path = self._make_file('pa/src/lib/noresfile.ts')
        now = datetime.now(timezone.utc)
        self._write_observation_line('claude@other#7', {
            'ts': _iso(now - timedelta(minutes=1)),
            'kind': 'observed', 'source': 'hook', 'provider': 'claude',
            'session': 'claude@other#7', 'bus': 'claude@other#7', 'pid': 7,
            'paths': ['pa/src/lib/noresfile.ts'],
        })
        self.assertFalse((self.pa_home / 'reservations.json').exists())

        exit_code, out = self._run_hook(self._base_payload(file_path))
        self.assertEqual(exit_code, 0)
        ctx = json.loads(out.strip())['hookSpecificOutput']['additionalContext']
        self.assertIn('[pa awareness]', ctx)
        self.assertNotIn('[pa reservation-guard]', ctx)

    # ---- 14. an awareness failure (injected raise) never suppresses the
    #          reservation warning — KNOWN-BAD witness for the isolation try ----

    def test_awareness_failure_keeps_reservation_warning(self):
        file_path = self._make_file('pa/src/lib/isolated.ts')
        now = datetime.now(timezone.utc)
        self._write_reservations([{
            'id': 'r-isolated', 'paths': ['pa/src/lib/isolated.ts'], 'session': 'someone-else',
            'note': 'isolation test', 'claimedAt': _iso(now - timedelta(minutes=5)),
            'expiresAt': _iso(now + timedelta(minutes=30)),
        }])

        def _raise(*a, **kw):
            raise RuntimeError('boom')

        orig = reservation_guard._observations.read_observations
        reservation_guard._observations.read_observations = _raise
        try:
            exit_code, out = self._run_hook(self._base_payload(file_path))
        finally:
            reservation_guard._observations.read_observations = orig

        self.assertEqual(exit_code, 0)
        self.assertTrue(out.strip(), 'the reservation warning must survive an awareness failure')
        ctx = json.loads(out.strip())['hookSpecificOutput']['additionalContext']
        self.assertIn('r-isolated', ctx)


if __name__ == '__main__':
    unittest.main()
