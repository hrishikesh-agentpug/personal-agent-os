"""Caps arithmetic of the nightly release flow (branch-merge-flow WP-16, 2026-12-05).

Spec 2.8 / 10.1: the base path must fit the 410-minute wall cap, and a fix attempt is
admitted only when the sum of its step caps ends before the deadline minus 10 minutes.
Since 2026-12-10 the one privacy read before main has a 120-minute cap and also runs on a
repaired commit, so a worst-case night (base 333 + fix 177 + read 120 = 630 min) no longer
guarantees room for a repair: the runner admits one only when the time actually left covers
the fix caps plus the read (push-flow-run fixLoop). The old "base + one fix fits" invariant
was retired with that decision; the admission tests below are the contract now. The numbers come from
`node pa/scripts/push-flow-run.mjs --print-caps` (JSON, minutes); the admission rule is
the runner's exported `admitFixAttempt`, called through node so the real function runs.

Run: python -m unittest discover -s pa/scripts/tests -p "test_release_caps.py" -v
"""
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parents[3]
_SCRIPT = _REPO_ROOT / 'pa' / 'scripts' / 'push-flow-run.mjs'
_NODE = shutil.which('node') or 'node'

BASE_STEPS = ['precheck', 'env', 'power', 'disk', 'lock', 'status', 'worktree', 'install',
              'gate', 'privacy', 'ci', 'promote', 'pullback', 'report']
FIX_STEPS = ['fixwt', 'fix', 'fixcheck', 'verify', 'fixcommit', 'fixgate', 'fixpublish', 'fixci']


class ReleaseCapsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='release-caps-test-'))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _env(self):
        # A temp PA_HOME and an empty "repo" keep a base-code run (which would not know
        # --print-caps) away from the real trunk and the real PA_HOME.
        env = {k: v for k, v in os.environ.items() if not k.startswith('PA_')}
        env['PA_HOME'] = str(self.tmp / 'home')
        env['PA_PUSH_FLOW_REPO'] = str(self.tmp)
        return env

    def caps(self):
        res = subprocess.run([_NODE, str(_SCRIPT), '--print-caps'], cwd=str(self.tmp),
                             env=self._env(), capture_output=True, text=True, timeout=60)
        self.assertEqual(res.returncode, 0, res.stderr)
        lines = [l for l in res.stdout.splitlines() if l.strip()]
        self.assertEqual(len(lines), 1, f'--print-caps must print exactly one JSON line: {res.stdout!r}')
        return json.loads(lines[0])

    def test_caps_json_lists_every_step_in_minutes(self):
        c = self.caps()
        self.assertEqual(c['unit'], 'minutes')
        self.assertEqual(sorted(c['base']), sorted(BASE_STEPS))
        self.assertEqual(sorted(c['fix']), sorted(FIX_STEPS))
        for v in list(c['base'].values()) + list(c['fix'].values()):
            self.assertIsInstance(v, (int, float))
            self.assertGreater(v, 0)
        self.assertEqual(c['wallCapMin'], 410)
        self.assertEqual(c['deadlineMarginMin'], 10)
        self.assertEqual(c['maxFixAttempts'], 2)

    def test_base_path_fits_the_wall_cap(self):
        c = self.caps()
        self.assertLessEqual(sum(c['base'].values()), c['wallCapMin'])

    def test_the_old_gate_cap_that_equalled_the_wall_cap_is_gone(self):
        c = self.caps()
        self.assertLess(c['base']['gate'], c['wallCapMin'])

    def _admit(self, now_iso, deadline_iso):
        code = (
            "import { admitFixAttempt } from %s;"
            "const c = JSON.parse(process.argv[1]);"
            "const r = admitFixAttempt(Date.parse(process.argv[2]), Date.parse(process.argv[3]),"
            " Object.values(c.fix).reduce((a, b) => a + b, 0) * 60000);"
            "process.stdout.write(JSON.stringify(r));"
        ) % json.dumps(_SCRIPT.as_uri())
        res = subprocess.run([_NODE, '--input-type=module', '-e', code, json.dumps(self.caps()),
                              now_iso, deadline_iso], cwd=str(self.tmp), env=self._env(),
                             capture_output=True, text=True, timeout=60)
        self.assertEqual(res.returncode, 0, res.stderr)
        return json.loads(res.stdout)

    def test_admission_accepts_an_attempt_that_ends_exactly_at_deadline_minus_10(self):
        fix = sum(self.caps()['fix'].values())
        # now + fix minutes == deadline - 10 minutes
        total = fix + 10
        self.assertTrue(self._admit('2026-12-05T23:00:00Z', _plus('2026-12-05T23:00:00Z', total)))

    def test_admission_refuses_an_attempt_that_would_end_after_deadline_minus_10(self):
        fix = sum(self.caps()['fix'].values())
        total = fix + 10 - 1  # one minute short
        self.assertFalse(self._admit('2026-12-05T23:00:00Z', _plus('2026-12-05T23:00:00Z', total)))

    def test_admission_refuses_when_the_deadline_has_passed(self):
        self.assertFalse(self._admit('2026-12-06T06:30:00Z', '2026-12-06T06:00:00Z'))


def _plus(iso, minutes):
    from datetime import datetime, timedelta, timezone
    d = datetime.strptime(iso, '%Y-%m-%dT%H:%M:%SZ').replace(tzinfo=timezone.utc)
    return (d + timedelta(minutes=minutes)).strftime('%Y-%m-%dT%H:%M:%SZ')


if __name__ == '__main__':
    unittest.main()
