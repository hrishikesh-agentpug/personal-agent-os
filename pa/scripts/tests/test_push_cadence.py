"""Unit tests for pa/scripts/push-cadence.mjs (pushcad wave, 2026-11-18).

The nightly end-of-day-commit job's push arm spawns this wrapper detached.
It pre-checks `git ls-remote origin refs/heads/main` vs local HEAD, spawns
`pa run push` ONLY when they differ (R7 — no LLM run on quiet nights), then
classifies the outcome from the LANDING (authoritative) or the push skill's
Step-5 report markers in the run log, updates the failure ladder and pages
once via `pa notify` on the failure classes.

These tests are HERMETIC: the repo is a throwaway temp working repo with a
local BARE origin (no network), the push child is faked via the
PA_PUSH_CADENCE_PUSH_CMD seam (a marker-writing python shim — it can push
against the local bare origin only), the notify page is faked via
PA_PUSH_CADENCE_NOTIFY_CMD (records argv + body to a marker file), and the
state/log paths are redirected into the temp dir. The real PA_HOME, the real
`pa run push` and the real `pa notify` are NEVER touched.

Run: python -m unittest discover -s pa/scripts/tests -p "test_push_cadence.py" -v
"""
import datetime
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parents[3]
# PUSH_CADENCE_SCRIPT_UNDER_TEST redirects the suite at a mutated SCRATCH copy
# of the wrapper (red-first / can-fail proofs); never set it in real runs.
_SCRIPT = Path(os.environ.get('PUSH_CADENCE_SCRIPT_UNDER_TEST') or
               (_REPO_ROOT / 'pa' / 'scripts' / 'push-cadence.mjs'))

GATE_MARKER = '⚠️ push: local pa tests failed — NOT pushed.'
LOCK_MARKER = 'Skipped: another skill holding exclusive_resource "git-workflow" — waited 5400s.'
CI_MARKER = '⚠️ push: pushed abc123456789, but CI failed — pa-test: 1 red.'


class PushCadenceTestCase(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='push-cadence-test-'))
        self.repo = self.tmp / 'repo'       # working repo (wrapper's repoRoot)
        self.origin = self.tmp / 'origin'   # bare origin
        self.pa_home = self.tmp / 'pa-home'
        self.state = self.pa_home / 'push-cadence-state.json'
        self.log = self.pa_home / 'push-cadence-last-run.log'
        self.push_marker = self.tmp / 'push-marker.txt'
        self.notify_marker = self.tmp / 'notify-marker.txt'
        self.status_marker = self.tmp / 'status-marker.txt'
        self.config_file = self.tmp / 'flow-config.json'
        self.sha0 = None   # pushed to origin
        self.sha1 = None   # local HEAD (ahead) unless synced
        self._init_repos()
        self.notify_shim = self._write_notify_shim()
        self.pa_shim = self._write_pa_shim()
        self._set_config()

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    # ---- fixture -----------------------------------------------------

    def _git(self, *args, cwd=None):
        res = subprocess.run(['git', '-C', str(cwd or self.repo), *args],
                             capture_output=True, text=True)
        if res.returncode != 0:
            self.fail(f'git {" ".join(args)} failed: {res.stderr}')
        return res.stdout.strip()

    @staticmethod
    def _rm_tree(path: Path):
        """Windows: git objects are read-only — clear the bit and retry."""
        def _chmod_retry(func, p, _exc):
            os.chmod(p, 0o200)
            func(p)
        if path.exists():
            shutil.rmtree(path, onerror=_chmod_retry)

    def _init_repos(self, synced=False):
        """origin = bare fed sha0; repo = working clone one commit ahead
        (sha1) unless `synced` (then origin also carries sha1)."""
        self._rm_tree(self.origin)
        self._rm_tree(self.repo)
        self.origin.mkdir()
        self._git('init', '-b', 'main', '--bare', cwd=self.origin)
        self.repo.mkdir()
        self._git('init', '-b', 'main')
        self._git('config', 'user.email', 'cadence-test@example.invalid')
        self._git('config', 'user.name', 'cadence-test')
        (self.repo / 'f.txt').write_text('one\n', encoding='utf-8')
        self._git('add', '-A')
        self._git('commit', '-m', 'one', '--no-gpg-sign')
        self._git('remote', 'add', 'origin', str(self.origin))
        self._git('push', 'origin', 'main')
        self.sha0 = self._git('rev-parse', 'HEAD')
        (self.repo / 'f.txt').write_text('two\n', encoding='utf-8')
        self._git('add', '-A')
        self._git('commit', '-m', 'two', '--no-gpg-sign')
        self.sha1 = self._git('rev-parse', 'HEAD')
        if synced:
            self._git('push', 'origin', 'main')

    def _write_notify_shim(self) -> str:
        shim = self.tmp / 'notify_shim.py'
        shim.write_text(
            "import json, os, pathlib, sys\n"
            "rec = {'argv': sys.argv[1:]}\n"
            "if '--body-file' in sys.argv:\n"
            "    p = sys.argv[sys.argv.index('--body-file') + 1]\n"
            "    try:\n"
            "        rec['body'] = pathlib.Path(p).read_text(encoding='utf-8')\n"
            "    except Exception as e:\n"
            "        rec['body_error'] = str(e)\n"
            "pathlib.Path(os.environ['NOTIFY_MARKER']).open('a', encoding='utf-8')"
            ".write(json.dumps(rec) + '\\n')\n",
            encoding='utf-8')
        return f'"{sys.executable}" -X utf8 "{shim}"'

    def _write_pa_shim(self) -> str:
        """Stand-in for `pa` behind PA_PUSH_FLOW_PA_CMD: answers `flow config --json` from
        $PA_SHIM_CONFIG and records `flow status set ...` lines in $STATUS_MARKER."""
        shim = self.tmp / 'pa_shim.py'
        shim.write_text(
            "import os, pathlib, sys\n"
            "a = sys.argv[1:]\n"
            "if a[:3] == ['flow', 'config', '--json']:\n"
            "    print(pathlib.Path(os.environ['PA_SHIM_CONFIG']).read_text(encoding='utf-8'))\n"
            "    sys.exit(0)\n"
            "if a[:3] == ['flow', 'status', 'set']:\n"
            "    pathlib.Path(os.environ['STATUS_MARKER']).open('a', encoding='utf-8').write(' '.join(a) + chr(10))\n"
            "    print('FLOW STATUS SET machine=mac phase=' + a[a.index('--phase') + 1])\n"
            "    sys.exit(0)\n"
            "sys.exit(1)\n", encoding='utf-8')
        return f'"{sys.executable}" -X utf8 "{shim}"'

    def _write_shim_file(self, body: str) -> Path:
        """A fake push child script: marks started, runs `body`, marks
        finished."""
        shim = self.tmp / 'push_shim.py'
        shim.write_text(
            "import os, pathlib\n"
            "pathlib.Path(os.environ['PUSH_MARKER']).open('a').write('started\\n')\n"
            f"{body}\n"
            "pathlib.Path(os.environ['PUSH_MARKER']).open('a').write('finished\\n')\n",
            encoding='utf-8')
        return shim

    def _write_push_shim(self, body: str) -> str:
        """The same fake as a shell STRING command (the original seam form)."""
        shim = self._write_shim_file(body)
        return f'"{sys.executable}" -X utf8 "{shim}"'

    def _push_marker_only(self) -> str:
        return self._write_push_shim('pass')

    def _push_git_push(self) -> str:
        return self._write_push_shim(
            "import os, subprocess\n"
            "subprocess.run(['git', 'push', 'origin', 'main'],\n"
            "               cwd=os.environ['PA_PUSH_CADENCE_REPO'], check=True)")

    def _push_prints(self, text: str) -> str:
        return self._write_push_shim(f"print({text!r})")

    def _push_ci_failed(self) -> str:
        # "Moves" the bare origin (back to sha0 — anything but the local HEAD
        # keeps the landing check disagreeing) and prints the ci-failed marker.
        return self._write_push_shim(
            "import os, subprocess\n"
            f"subprocess.run(['git', 'update-ref', 'refs/heads/main', '{self.sha0}'],\n"
            "               cwd=os.environ['BARE_PATH'], check=True)\n"
            f"print({CI_MARKER!r})")

    def _push_sleeper(self, seconds: int) -> str:
        return self._write_push_shim(f"import time; time.sleep({seconds})")

    # ---- runner ------------------------------------------------------

    def _seed_state(self, **over):
        doc = {
            'version': 1, 'lastDispatchDay': None, 'lastDispatchAtMs': 0,
            'inFlight': False, 'lastOutcome': None, 'consecutiveFailures': 0,
            'lastPushedSha': None, 'refId': None, 'detail': '',
        }
        doc.update(over)
        self.pa_home.mkdir(parents=True, exist_ok=True)
        self.state.write_text(json.dumps(doc), encoding='utf-8')
        return doc

    def _set_config(self, **over):
        """The `pa flow config --json` answer of the injected pa shim (default: a degenerate map)."""
        refs = {'machine': 'main', 'private_remote': 'origin', 'machine_branch': 'main',
                'public_remote': 'origin', 'merge_branch': 'main', 'release_branch': 'main'}
        flow = {'disk_floor_gb': 8}
        degenerate = True
        for k, v in over.items():
            if k == 'degenerate':
                degenerate = v
            elif k == 'flow':
                flow.update(v)
            else:
                refs[k] = v
        doc = {'refs': refs, 'flow': flow, 'degenerate': degenerate, 'paHome': str(self.pa_home),
               'trunk': str(self.repo)}
        self.config_file.write_text(json.dumps(doc), encoding='utf-8')

    def _run(self, push_cmd=None, extra_env=None, extra_args=None, script=None, pair_files=False):
        env = os.environ.copy()
        for k in list(env):
            if k.startswith('PA_PUSH_CADENCE_') or k.startswith('PA_PUSH_FLOW_'):
                env.pop(k)  # never leak outer injection seams into the child
        env.update({
            'PA_PUSH_CADENCE_REPO': str(self.repo),
            'PA_PUSH_CADENCE_NOTIFY_CMD': self.notify_shim,
            'PA_PUSH_FLOW_PA_CMD': self.pa_shim,
            'PA_SHIM_CONFIG': str(self.config_file),
            'STATUS_MARKER': str(self.status_marker),
            'NOTIFY_MARKER': str(self.notify_marker),
            'PUSH_MARKER': str(self.push_marker),
            'BARE_PATH': str(self.origin),
            'PA_HOME': str(self.pa_home),
            'PYTHONUTF8': '1',
        })
        if not pair_files:
            env['PA_PUSH_CADENCE_STATE'] = str(self.state)
            env['PA_PUSH_CADENCE_LOG'] = str(self.log)
        if push_cmd:
            env['PA_PUSH_CADENCE_PUSH_CMD'] = push_cmd
        env.update(extra_env or {})
        cmd = ['node', str(script or _SCRIPT), *(extra_args or [])]
        return subprocess.run(cmd, capture_output=True, text=True, env=env, timeout=240)

    def _read_state(self):
        return json.loads(self.state.read_text(encoding='utf-8'))

    def _notifies(self):
        if not self.notify_marker.exists():
            return []
        out = []
        for line in self.notify_marker.read_text(encoding='utf-8').splitlines():
            if line.strip():
                out.append(json.loads(line))
        return out

    def _push_marks(self):
        if not self.push_marker.exists():
            return []
        return [l for l in self.push_marker.read_text(encoding='utf-8').splitlines() if l]

    def _today(self):
        return datetime.date.today().strftime('%Y-%m-%d')

    def _yesterday(self):
        return (datetime.date.today() - datetime.timedelta(days=1)).strftime('%Y-%m-%d')

    # ---- P1: nothing-to-push ------------------------------------------

    def test_p1_nothing_to_push_never_spawns_child_and_resets_ladder(self):
        self._init_repos(synced=True)  # tips equal
        self._seed_state(consecutiveFailures=5)
        res = self._run(push_cmd=self._push_marker_only())
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(self._push_marks(), [])  # the push child NEVER ran (R7)
        st = self._read_state()
        self.assertEqual(st['lastOutcome'], 'nothing-to-push')
        self.assertEqual(st['consecutiveFailures'], 0)  # reset
        self.assertEqual(st['lastDispatchDay'], self._today())
        self.assertFalse(st['inFlight'])
        self.assertEqual(self._notifies(), [])

    # ---- P2: pushed ----------------------------------------------------

    def test_p2_pushed_records_sha_and_resets_ladder(self):
        self._seed_state(consecutiveFailures=2)
        res = self._run(push_cmd=self._push_git_push())
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        st = self._read_state()
        self.assertEqual(st['lastOutcome'], 'pushed')
        self.assertEqual(st['lastPushedSha'], self.sha1[:12])
        self.assertEqual(st['consecutiveFailures'], 0)  # reset
        self.assertFalse(st['inFlight'])
        self.assertEqual(self._notifies(), [])

    def test_p2b_billing_blocked_info_line_with_landing_is_pushed(self):
        # The runner's billing-blocked line (no CI failed marker) must classify pushed.
        self._seed_state(consecutiveFailures=1)
        line = ('ℹ️ push: landed abc123def456; CI did not run — GitHub Actions is blocked by '
                'account billing (payments failed or spending limit). actions run 1')
        shim = self._write_push_shim(
            "import os, subprocess\n"
            "subprocess.run(['git', 'push', 'origin', 'main'],\n"
            "               cwd=os.environ['PA_PUSH_CADENCE_REPO'], check=True)\n"
            f"print({line!r})")
        res = self._run(push_cmd=shim)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        st = self._read_state()
        self.assertEqual(st['lastOutcome'], 'pushed')
        self.assertEqual(st['consecutiveFailures'], 0)
        self.assertEqual(self._notifies(), [])

    # ---- P3: gate-failed -----------------------------------------------

    def test_p3_gate_failed_increments_ladder_and_pages_warn(self):
        self._seed_state()
        res = self._run(push_cmd=self._push_prints(GATE_MARKER))
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        st = self._read_state()
        self.assertEqual(st['lastOutcome'], 'gate-failed')
        self.assertEqual(st['consecutiveFailures'], 1)
        self.assertIsNone(st['lastPushedSha'])
        pages = self._notifies()
        self.assertEqual(len(pages), 1)  # ONE page
        argv = pages[0]['argv']
        self.assertEqual(argv[argv.index('--subject') + 1], 'Daily push failed')
        self.assertEqual(argv[argv.index('--dedup-key') + 1], 'push-cadence-failed:framework:release')
        self.assertEqual(argv[argv.index('--severity') + 1], 'warn')
        self.assertIn('_Ref: s-', pages[0]['body'])
        self.assertEqual(st['refId'], pages[0]['body'].split('_Ref: ')[1][:14])

    # ---- P4: escalation at >= 2 consecutive failures -------------------

    def test_p4_second_consecutive_failure_escalates_to_error(self):
        self._seed_state(consecutiveFailures=1)
        res = self._run(push_cmd=self._push_prints(GATE_MARKER))
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        st = self._read_state()
        self.assertEqual(st['consecutiveFailures'], 2)
        pages = self._notifies()
        self.assertEqual(len(pages), 1)
        argv = pages[0]['argv']
        self.assertEqual(argv[argv.index('--subject') + 1],
                         'Daily push failed 2 nights in a row')
        self.assertEqual(argv[argv.index('--severity') + 1], 'error')

    # ---- P5: a push resets the ladder, no page -------------------------

    def test_p5_push_after_failures_resets_ladder_without_page(self):
        self._seed_state(consecutiveFailures=2)
        res = self._run(push_cmd=self._push_git_push())
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        st = self._read_state()
        self.assertEqual(st['lastOutcome'], 'pushed')
        self.assertEqual(st['consecutiveFailures'], 0)
        self.assertEqual(self._notifies(), [])

    # ---- P6: lock-skipped is ladder-neutral ----------------------------

    def test_p6_lock_skipped_neither_increments_nor_resets_nor_pages(self):
        self._seed_state(consecutiveFailures=3)
        res = self._run(push_cmd=self._push_prints(LOCK_MARKER))
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        st = self._read_state()
        self.assertEqual(st['lastOutcome'], 'lock-skipped')
        self.assertEqual(st['consecutiveFailures'], 3)  # unchanged
        self.assertEqual(self._notifies(), [])

    # ---- P7: ci-failed ---------------------------------------------------

    def test_p7_ci_failed_records_marker_sha_and_pages(self):
        self._seed_state()
        res = self._run(push_cmd=self._push_ci_failed())
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        st = self._read_state()
        self.assertEqual(st['lastOutcome'], 'ci-failed')
        self.assertEqual(st['lastPushedSha'], 'abc123456789')
        self.assertEqual(st['consecutiveFailures'], 1)
        pages = self._notifies()
        self.assertEqual(len(pages), 1)
        argv = pages[0]['argv']
        self.assertEqual(argv[argv.index('--subject') + 1], 'Daily push failed')
        self.assertEqual(argv[argv.index('--severity') + 1], 'warn')

    # ---- P8: idempotence -------------------------------------------------

    def test_p8_same_day_redispatch_is_a_noop(self):
        seed = self._seed_state(lastDispatchDay=self._today())
        raw_before = self.state.read_text(encoding='utf-8')
        res = self._run(push_cmd=self._push_marker_only())
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(self.state.read_text(encoding='utf-8'), raw_before)
        self.assertEqual(self._read_state(), seed)
        self.assertEqual(self._notifies(), [])
        self.assertEqual(self._push_marks(), [])
        self.assertFalse(self.log.exists())  # not even the run log is opened

    # ---- P9: stale-inFlight accounting, then tonight proceeds ------------

    def test_p9_stale_inflight_pages_prior_failure_then_proceeds(self):
        self._init_repos(synced=True)  # tonight ends nothing-to-push
        self._seed_state(inFlight=True, lastDispatchDay=self._yesterday(),
                         lastDispatchAtMs=int(datetime.datetime.now().timestamp() * 1000) - 7 * 3600 * 1000)
        res = self._run()
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        st = self._read_state()
        pages = self._notifies()
        self.assertEqual(len(pages), 1)  # the prior run's failure page
        argv = pages[0]['argv']
        self.assertEqual(argv[argv.index('--subject') + 1], 'Daily push failed')
        self.assertIn('previous run never completed', pages[0]['body'])
        self.assertEqual(st['lastOutcome'], 'nothing-to-push')  # tonight proceeded
        self.assertFalse(st['inFlight'])
        self.assertEqual(st['consecutiveFailures'], 0)  # accounted (1) then reset

    # ---- P10: corrupt state fails open ------------------------------------

    def test_p10_corrupt_state_fails_open_and_proceeds(self):
        self._init_repos(synced=True)
        self.pa_home.mkdir(parents=True, exist_ok=True)
        self.state.write_text('not json {{{', encoding='utf-8')
        res = self._run()
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        st = self._read_state()
        self.assertEqual(st['version'], 2)  # pgsh schema-v2 default (was 1
        # pre-pgsh); the pin is "corrupt ⇒ fail open on the CURRENT default",
        # not a specific number.
        self.assertEqual(st['lastOutcome'], 'nothing-to-push')
        self.assertFalse(st['inFlight'])

    # ---- P11: wall-clock cap tree-kills the child --------------------------

    def test_p11_cap_breach_kills_child_tree_and_records_stale_timeout(self):
        self._seed_state()
        res = self._run(push_cmd=self._push_sleeper(12),
                        extra_env={'PA_PUSH_CADENCE_CAP_MS': '2000'})
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        st = self._read_state()
        self.assertEqual(st['lastOutcome'], 'stale-timeout')
        self.assertEqual(st['consecutiveFailures'], 1)  # failure class: pages
        self.assertEqual(len(self._notifies()), 1)
        marks = self._push_marks()
        self.assertEqual(marks, ['started'])  # the sleeper was killed, never finished
        self.assertFalse(st['inFlight'])

    # ---- pgsh helpers ---------------------------------------------------

    # ---- P12: the REAL array command shape (first-real-run crash, 2026-11-19)

    def test_p12_production_array_command_shape_runs_the_child(self):
        """Production builds an argv ARRAY ([node, pa.js, 'run', 'push']); the
        first real run crashed on it (ERR_INVALID_ARG_TYPE: spawn's `file` got
        the array — P1–P11 only ever exercised the string seam). The seam's
        JSON-array form drives the EXACT array code path with a fake child."""
        self._seed_state()  # ahead fixture: the child path actually runs
        shim = self._write_shim_file('pass')
        array_cmd = json.dumps([sys.executable, '-X', 'utf8', str(shim)])
        res = self._run(push_cmd=array_cmd)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        # The array branch really launched the child (the crash shape never
        # got this far — the marker would be missing).
        self.assertEqual(self._push_marks(), ['started', 'finished'])
        st = self._read_state()
        # The fake writes no marker text and moves nothing → crashed + ladder,
        # and the run still resolved (inFlight cleared, rc 0).
        self.assertEqual(st['lastOutcome'], 'crashed')
        self.assertEqual(st['consecutiveFailures'], 1)
        self.assertFalse(st['inFlight'])
        self.assertEqual(len(self._notifies()), 1)

    # ==================== pdur wave (2026-11-23): resume mode ====================
    # Spec: plans/2026-11-23-push-flow-durable-SPEC.md §4.6 + §5 WP-B. The
    # wrapper's default child becomes the deterministic runner
    # (push-flow-run.mjs) and `--resume <journalPath>` adds a RESUME MODE:
    # guards skipped, journal-pinned landing baseline, log APPENDED,
    # PA_PUSH_FLOW_RESUME passed to the runner child.

    # ---- pdur helpers ---------------------------------------------------

    def _seed_journal(self, target_sha, origin_tip=None) -> Path:
        """A minimal §4.1 journal doc (the wrapper only reads
        pinned.targetSha); placed under the PA_HOME journal dir."""
        jdir = self.pa_home / 'push-flow-journal'
        jdir.mkdir(parents=True, exist_ok=True)
        path = jdir / 'pf-20261123-220000-dead.json'
        doc = {
            'schemaVersion': 1, 'runId': 'pf-20261123-220000-dead',
            'status': 'running', 'pid': 12345, 'startedAtMs': 0,
            'heartbeatAtMs': 0,
            'pinned': {'targetSha': target_sha, 'originTipAtStart': origin_tip},
            'rerunUsed': False, 'attempts': {}, 'steps': {},
            'ask': None, 'artifacts': {'gateLog': None, 'judgeLog': None},
            'lastError': None,
        }
        path.write_text(json.dumps(doc), encoding='utf-8')
        return path

    def _push_dump_env_push(self) -> str:
        """Dumps PA_PUSH_FLOW_RESUME (backslash-normalized, or NONE) to the
        push marker, then pushes origin main (the local HEAD)."""
        return self._write_push_shim(
            "import os, pathlib, subprocess\n"
            "val = os.environ.get('PA_PUSH_FLOW_RESUME')\n"
            "pathlib.Path(os.environ['PUSH_MARKER']).open('a', encoding='utf-8')"
            ".write('RESUME_ENV=' + (val.replace(chr(92), '/') if val else 'NONE')"
            " + chr(10))\n"
            "subprocess.run(['git', 'push', 'origin', 'main'],\n"
            "               cwd=os.environ['PA_PUSH_CADENCE_REPO'], check=True)\n")

    def _push_pinned_sha(self) -> str:
        """Pushes the PINNED sha (PIN_SHA env) as an explicit refspec —
        ships the gated sha even though live HEAD has moved past it."""
        return self._write_push_shim(
            "import os, subprocess\n"
            "subprocess.run(['git', 'push', 'origin',"
            " os.environ['PIN_SHA'] + ':refs/heads/main'],\n"
            "               cwd=os.environ['PA_PUSH_CADENCE_REPO'], check=True)\n")

    def _make_resume_throw_mutant(self) -> Path:
        """A scratch copy of the wrapper under test with a deterministic
        throw injected just before Step 6 (after the dispatch stamp, so
        inFlight is already written) — drives the crashRecord catch-all
        under --resume without mutating the live file."""
        text = _SCRIPT.read_text(encoding='utf-8')
        idx = text.index('  // Step 6')
        mutant = self.tmp / 'push-cadence-p21-mutant.mjs'
        mutant.write_text(
            text[:idx] + "  throw new Error('pdur-p21-injected-crash');\n\n"
            + text[idx:], encoding='utf-8')
        return mutant

    # ---- P17: --resume skips the guards, spawns the runner child, appends

    def test_p17_resume_skips_guards_spawns_runner_child_appends_log(self):
        journal = self._seed_journal(target_sha=self.sha1)
        # BOTH fresh-mode guards would stop this run: a fresh inFlight row
        # (the belt-and-braces return) and today's dispatch (idempotence).
        self._seed_state(inFlight=True, lastDispatchDay=self._today(),
                         lastDispatchAtMs=int(
                             datetime.datetime.now().timestamp() * 1000),
                         consecutiveFailures=1)
        self.log.parent.mkdir(parents=True, exist_ok=True)
        self.log.write_text('SEEDED-FIRST-RUN-MARKER\n', encoding='utf-8')
        res = self._run(push_cmd=self._push_dump_env_push(),
                        extra_args=['--resume', str(journal)])
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        # guards skipped: the child ran, no stale-inFlight page fired
        self.assertIn('started', self._push_marks())
        self.assertEqual(self._notifies(), [])
        st = self._read_state()
        self.assertEqual(st['lastOutcome'], 'pushed')
        self.assertEqual(st['lastPushedSha'], self.sha1[:12])
        self.assertFalse(st['inFlight'])
        self.assertEqual(st['consecutiveFailures'], 0)  # reset on the landing
        # append mode: the original run's seeded marker survives the run
        self.assertIn('SEEDED-FIRST-RUN-MARKER',
                      self.log.read_text(encoding='utf-8'))
        # the runner child was told to resume THIS journal
        self.assertIn('RESUME_ENV=' + journal.as_posix(), self._push_marks())
        self.assertIn('finished', self._push_marks())

    # ---- P18: resume landing baseline = journal pinned.targetSha ---------

    def test_p18_resume_landing_baseline_is_journal_pinned_sha(self):
        journal = self._seed_journal(target_sha=self.sha1)
        # HEAD moves AFTER the run started — a later commit is NOT this run's
        # (commit-range pinning, spec §0.6); the child ships the PINNED sha.
        (self.repo / 'g.txt').write_text('three\n', encoding='utf-8')
        self._git('add', '-A')
        self._git('commit', '-m', 'three', '--no-gpg-sign')
        self.sha2 = self._git('rev-parse', 'HEAD')
        self._seed_state(consecutiveFailures=2)
        res = self._run(push_cmd=self._push_pinned_sha(),
                        extra_env={'PIN_SHA': self.sha1},
                        extra_args=['--resume', str(journal)])
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        st = self._read_state()
        self.assertEqual(st['lastOutcome'], 'pushed')
        self.assertEqual(st['lastPushedSha'], self.sha1[:12])  # PINNED sha
        self.assertEqual(st['consecutiveFailures'], 0)
        self.assertFalse(st['inFlight'])
        self.assertEqual(self._notifies(), [])

    # ---- P19: corrupt/missing journal ⇒ fail-open fresh baseline, no env -

    def test_p19_resume_corrupt_or_missing_journal_fails_open_fresh_no_env(self):
        for name, seed in (('pf-missing.json', None),
                           ('pf-corrupt.json', 'not json {{{')):
            self._init_repos()  # fresh ahead-fixture per leg (a prior leg's
            # push moves the origin; the pre-check would honestly read
            # nothing-to-push against it)
            jpath = self.pa_home / 'push-flow-journal' / name
            if seed is not None:
                jpath.parent.mkdir(parents=True, exist_ok=True)
                jpath.write_text(seed, encoding='utf-8')
            self._seed_state()  # a fresh ladder for each leg
            res = self._run(push_cmd=self._push_dump_env_push(),
                            extra_args=['--resume', str(jpath)])
            self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
            st = self._read_state()
            # fresh-rev-parse baseline (HEAD = sha1) — landing on sha1 = pushed
            self.assertEqual(st['lastOutcome'], 'pushed')
            self.assertEqual(st['lastPushedSha'], self.sha1[:12])
            self.assertFalse(st['inFlight'])
            # the runner child was NOT told to resume (nothing parseable)
            self.assertIn('RESUME_ENV=NONE', self._push_marks())
            self._rm_tree(self.pa_home / 'push-flow-journal')

    # ---- P20: DEFAULT_CHILD argv shape is the deterministic runner -------

    def test_p20_default_child_argv_shape_is_the_deterministic_runner(self):
        probe = (
            "import { pathToFileURL } from 'node:url';\n"
            "const m = await import(pathToFileURL(process.env.PUSHCAD_IMPORT_TARGET).href);\n"
            "const c = m.DEFAULT_CHILD();\n"
            "console.log(JSON.stringify({isArray: Array.isArray(c),"
            " len: c.length, exe: c[0], script: c[1]}));\n"
        )
        env = os.environ.copy()
        env['PUSHCAD_IMPORT_TARGET'] = str(_SCRIPT)
        env['PYTHONUTF8'] = '1'
        res = subprocess.run(['node', '--input-type=module', '-e', probe],
                             capture_output=True, text=True, env=env, timeout=60)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        doc = json.loads(res.stdout.strip().splitlines()[-1])
        self.assertTrue(doc['isArray'])  # the array spawn shape (P12's trap)
        self.assertEqual(doc['len'], 2)
        self.assertTrue(Path(doc['exe']).name.lower().startswith('node'))
        self.assertEqual(doc['script'].replace('\\', '/').split('/')[-3:],
                         ['pa', 'scripts', 'push-flow-run.mjs'])

    # ---- P21: resume-mode crash catch-all still records `crashed` --------

    def test_p21_resume_crash_catchall_records_crashed_clears_inflight_exit0(self):
        mutant = self._make_resume_throw_mutant()
        journal = self._seed_journal(target_sha=self.sha1)
        self._seed_state(inFlight=True, lastDispatchDay=self._yesterday(),
                         lastDispatchAtMs=int(
                             datetime.datetime.now().timestamp() * 1000),
                         consecutiveFailures=1)
        res = self._run(push_cmd=self._push_marker_only(), script=mutant,
                        extra_args=['--resume', str(journal)])
        self.assertEqual(res.returncode, 0)  # exit 0 ALWAYS
        st = self._read_state()
        self.assertEqual(st['lastOutcome'], 'crashed')
        self.assertFalse(st['inFlight'])  # cleared — never stuck inFlight
        self.assertEqual(st['consecutiveFailures'], 2)  # failure class
        pages = self._notifies()
        self.assertEqual(len(pages), 1)
        argv = pages[0]['argv']
        self.assertEqual(argv[argv.index('--subject') + 1],
                         'Daily push failed 2 nights in a row')
        self.assertEqual(self._push_marks(), [])  # the child never ran


    # ---- P22: runner single-flight skip line is NEUTRAL (spec §4.6/§4.10) ----

    def test_p22_single_flight_skip_line_is_lock_skipped_no_page(self):
        self._seed_state(consecutiveFailures=2)
        res = self._run(push_cmd=self._push_prints(
            'single-flight: run already active (pid 4242)'))
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        st = self._read_state()
        self.assertEqual(st['lastOutcome'], 'lock-skipped')
        self.assertEqual(st['consecutiveFailures'], 2)  # neither ++ nor reset
        self.assertFalse(st['inFlight'])
        self.assertEqual(self._notifies(), [])

    # ---- P23: --force bypasses ONLY the lastDispatchDay check ---------------

    def test_p23_force_bypasses_day_check_but_not_fresh_inflight(self):
        now_ms = int(datetime.datetime.now().timestamp() * 1000)
        # (a) same-day state: no --force = no-op (P8); --force dispatches
        self._seed_state(lastDispatchDay=self._today(), consecutiveFailures=1)
        res = self._run(push_cmd=self._push_git_push(), extra_args=['--force'])
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn('started', self._push_marks())
        self.assertEqual(self._read_state()['lastOutcome'], 'pushed')
        # (b) a FRESH inFlight row still returns (belt-and-braces stays)
        self.push_marker.unlink()
        self._seed_state(lastDispatchDay=self._today(), inFlight=True,
                         lastDispatchAtMs=now_ms)
        res = self._run(push_cmd=self._push_git_push(), extra_args=['--force'])
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(self._push_marks(), [])

    # ---- P24: landing = localHead is ON origin (post-judgment re-pin) --------

    def test_p24_child_pushing_a_descendant_of_dispatch_head_is_pushed(self):
        # The runner's post-judgment re-pin ships the FIX commit's HEAD, not the
        # wrapper's dispatch-time localHead; tip !== localHead but contains it.
        self._seed_state(consecutiveFailures=2)
        child = self._write_push_shim(
            "import os, subprocess\n"
            "cwd = os.environ['PA_PUSH_CADENCE_REPO']\n"
            "open(os.path.join(cwd, 'fix.txt'), 'w').write('fix')\n"
            "subprocess.run(['git', 'add', '-A'], cwd=cwd, check=True)\n"
            "subprocess.run(['git', 'commit', '-m', 'fix', '--no-gpg-sign'],"
            " cwd=cwd, check=True)\n"
            "subprocess.run(['git', 'push', 'origin', 'main'], cwd=cwd, check=True)\n")
        res = self._run(push_cmd=child)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        st = self._read_state()
        self.assertEqual(st['lastOutcome'], 'pushed')
        self.assertEqual(st['consecutiveFailures'], 0)
        new_head = self._git('rev-parse', 'HEAD')
        self.assertNotEqual(new_head, self.sha1)
        self.assertEqual(st['lastPushedSha'], new_head[:12])
        self.assertEqual(self._notifies(), [])

    def test_p24b_unrelated_origin_move_is_not_a_landing(self):
        # origin moves to a NON-descendant of localHead: not landed (the
        # ancestor test must not turn any tip movement into `pushed`).
        self._seed_state()
        child = self._write_push_shim(
            "import os, subprocess\n"
            "bare = os.environ['BARE_PATH']\n"
            "cwd = os.environ['PA_PUSH_CADENCE_REPO']\n"
            "subprocess.run(['git', 'checkout', '-q', '--orphan', 'other'], cwd=cwd, check=True)\n"
            "subprocess.run(['git', 'commit', '-q', '--allow-empty', '-m', 'o', '--no-gpg-sign'],"
            " cwd=cwd, check=True)\n"
            "subprocess.run(['git', 'push', '-q', '-f', 'origin', 'other:main'], cwd=cwd, check=True)\n"
            "subprocess.run(['git', 'checkout', '-q', '-f', 'main'], cwd=cwd, check=True)\n"
            "print('boom')\n")
        res = self._run(push_cmd=child)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(self._read_state()['lastOutcome'], 'crashed')

    # ---- P25: a LANDED push whose CI went red is ci-failed, not pushed -------

    def test_p25_landed_push_with_ci_failed_marker_is_ci_failed_and_pages(self):
        self._seed_state()
        marker = f'⚠️ push: pushed {self.sha1[:12]}, but CI failed — pa-test: 1 red.'
        child = self._write_push_shim(
            "import os, subprocess\n"
            "subprocess.run(['git', 'push', 'origin', 'main'],"
            " cwd=os.environ['PA_PUSH_CADENCE_REPO'], check=True)\n"
            f"print({marker!r})\n")
        res = self._run(push_cmd=child)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        st = self._read_state()
        self.assertEqual(st['lastOutcome'], 'ci-failed')
        self.assertEqual(st['lastPushedSha'], self.sha1[:12])
        self.assertEqual(st['consecutiveFailures'], 1)
        self.assertEqual(len(self._notifies()), 1)


    # ==================== branch-merge-flow WP-16 (2026-12-05): pairs, backup, release ====================

    def _add_private_remote(self, branch='mac'):
        """A bare `private` remote and a local machine branch (the framework backup fixture)."""
        self.private = self.tmp / 'private'
        self.private.mkdir()
        self._git('init', '-b', 'main', '--bare', cwd=self.private)
        self._git('remote', 'add', 'private', str(self.private))
        self._git('branch', branch)

    def _bare_ref(self, bare, ref):
        res = subprocess.run(['git', '--git-dir', str(bare), 'rev-parse', '-q', '--verify', ref],
                             capture_output=True, text=True)
        return res.stdout.strip()

    def _pair_state(self, repo='framework', flow='release'):
        return json.loads((self.pa_home / f'push-cadence-state.{repo}.{flow}.json').read_text(encoding='utf-8'))

    def _release_child(self, line):
        return self._write_push_shim(f"print({line!r})")

    # ---- P26: the backup flow pushes the machine branch to the private remote ----

    def test_p26_backup_flow_pushes_machine_branch_reads_back_and_sets_status(self):
        self._add_private_remote('mac')
        self._set_config(degenerate=False, machine='mac', private_remote='private', machine_branch='mac',
                         public_remote='public', merge_branch='merge')
        res = self._run(push_cmd=self._push_marker_only(), extra_args=['--flow', 'backup'], pair_files=True)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        tip = self._git('rev-parse', 'refs/heads/mac')
        self.assertEqual(self._bare_ref(self.private, 'refs/heads/mac'), tip)
        line = f'BACKUP LANDED repo=framework ref=mac tip={tip}'
        self.assertIn(line, res.stdout)
        log = (self.pa_home / 'push-cadence-last-run.framework.backup.log').read_text(encoding='utf-8')
        self.assertIn(line, log)
        self.assertIn('--phase backup-done', self.status_marker.read_text(encoding='utf-8'))
        self.assertEqual(self._push_marks(), [])  # no child process: built in, no build, no tests
        st = self._pair_state('framework', 'backup')
        self.assertEqual(st['lastOutcome'], 'pushed')
        self.assertEqual(st['lastPushedSha'], tip[:12])
        self.assertFalse(st['inFlight'])
        self.assertEqual(self._notifies(), [])
        # the release pair stays untouched
        self.assertFalse((self.pa_home / 'push-cadence-state.framework.release.json').exists())

    def test_p26b_backup_flow_of_the_profile_pushes_origin_and_current_branch_without_status(self):
        self._git('checkout', '-q', '-b', 'data-branch')
        res = self._run(extra_args=['--repo', 'profile', '--repo-root', str(self.repo), '--flow', 'backup'],
                        pair_files=True)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        tip = self._git('rev-parse', 'HEAD')
        self.assertEqual(self._bare_ref(self.origin, 'refs/heads/data-branch'), tip)
        self.assertIn(f'BACKUP LANDED repo=profile ref=data-branch tip={tip}', res.stdout)
        self.assertFalse(self.status_marker.exists(), 'the profile backup writes no status ref')
        self.assertEqual(self._pair_state('profile', 'backup')['lastOutcome'], 'pushed')

    def test_p27_backup_flow_below_the_disk_floor_skips_pages_and_pushes_nothing(self):
        self._add_private_remote('mac')
        self._set_config(degenerate=False, private_remote='private', machine_branch='mac',
                         flow={'disk_floor_gb': 8})
        res = self._run(extra_args=['--flow', 'backup'], pair_files=True,
                        extra_env={'PA_FLOW_DISK_FREE_GB': '2'})
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(self._bare_ref(self.private, 'refs/heads/mac'), '')
        st = self._pair_state('framework', 'backup')
        self.assertEqual(st['lastOutcome'], 'disk-floor')
        self.assertEqual(st['consecutiveFailures'], 1)
        pages = self._notifies()
        self.assertEqual(len(pages), 1)
        argv = pages[0]['argv']
        self.assertEqual(argv[argv.index('--dedup-key') + 1], 'push-cadence-failed:framework:backup')

    def test_p28_backup_flow_rejected_push_is_diverged_and_pages(self):
        self._add_private_remote('mac')
        # the private branch already holds an unrelated commit: a plain push is non-fast-forward
        other = self.tmp / 'other'
        other.mkdir()
        self._git('init', '-b', 'mac', cwd=other)
        self._git('config', 'user.email', 'o@example.invalid', cwd=other)
        self._git('config', 'user.name', 'o', cwd=other)
        (other / 'x.txt').write_text('x', encoding='utf-8')
        self._git('add', '-A', cwd=other)
        self._git('commit', '-m', 'unrelated', '--no-gpg-sign', cwd=other)
        self._git('push', str(self.private), 'mac:mac', cwd=other)
        self._set_config(degenerate=False, private_remote='private', machine_branch='mac')
        res = self._run(extra_args=['--flow', 'backup'], pair_files=True)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(self._pair_state('framework', 'backup')['lastOutcome'], 'diverged')
        self.assertEqual(len(self._notifies()), 1)
        self.assertNotIn('BACKUP LANDED', res.stdout)

    # ---- P29: per-pair files, the one-time rename, pair isolation ----

    def test_p29_old_single_files_are_renamed_once_to_the_framework_release_names(self):
        self._init_repos(synced=True)
        self.pa_home.mkdir(parents=True, exist_ok=True)
        old_state = self.pa_home / 'push-cadence-state.json'
        old_state.write_text(json.dumps({'version': 2, 'consecutiveFailures': 4, 'lastDispatchDay': None,
                                         'lastDispatchAtMs': 0, 'inFlight': False, 'lastOutcome': 'crashed',
                                         'lastPushedSha': None, 'refId': None, 'detail': ''}), encoding='utf-8')
        old_log = self.pa_home / 'push-cadence-last-run.log'
        old_log.write_text('OLD-LOG\n', encoding='utf-8')
        res = self._run(pair_files=True)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertFalse(old_state.exists())
        self.assertFalse(old_log.exists())
        st = self._pair_state()
        self.assertEqual(st['lastOutcome'], 'nothing-to-push')  # the renamed state was loaded, then run
        self.assertEqual(st['consecutiveFailures'], 0)          # (it carried 4: reset by the quiet night)
        self.assertEqual((self.pa_home / 'push-cadence-last-run.framework.release.log').read_text(encoding='utf-8'),
                         'OLD-LOG\n')

    def test_p29b_pairs_keep_separate_state_logs_and_page_dedup_keys(self):
        # framework.release fails (gate marker); profile.release lands independently
        res = self._run(push_cmd=self._push_prints(GATE_MARKER), pair_files=True)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(self._pair_state()['lastOutcome'], 'gate-failed')
        res2 = self._run(push_cmd=self._push_git_push(), pair_files=True,
                         extra_args=['--repo', 'profile', '--repo-root', str(self.repo)])
        self.assertEqual(res2.returncode, 0, res2.stdout + res2.stderr)
        self.assertEqual(self._pair_state('profile', 'release')['lastOutcome'], 'pushed')
        self.assertEqual(self._pair_state()['lastOutcome'], 'gate-failed')  # untouched by the profile run
        pages = self._notifies()
        self.assertEqual(len(pages), 1)
        argv = pages[0]['argv']
        self.assertEqual(argv[argv.index('--dedup-key') + 1], 'push-cadence-failed:framework:release')
        self.assertTrue((self.pa_home / 'push-cadence-last-run.profile.release.log').exists())

    def test_p29c_degenerate_remote_and_branch_come_from_the_ref_map_not_origin_main(self):
        # a degenerate map on a renamed remote and branch: the pre-check must read THAT ref
        self._git('remote', 'rename', 'origin', 'upstream')
        self._git('branch', '-m', 'main', 'trunk')
        self._git('push', 'upstream', f'{self.sha0}:refs/heads/trunk')
        self._set_config(public_remote='upstream', private_remote='upstream', merge_branch='trunk',
                         machine_branch='trunk', release_branch='trunk')
        child = self._write_push_shim(
            "import os, subprocess\n"
            "subprocess.run(['git', 'push', 'upstream', 'trunk'], cwd=os.environ['PA_PUSH_CADENCE_REPO'], check=True)\n")
        res = self._run(push_cmd=child)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        st = self._read_state()
        self.assertEqual(st['lastOutcome'], 'pushed')
        self.assertEqual(st['lastPushedSha'], self.sha1[:12])
        self.assertEqual(self._bare_ref(self.origin, 'refs/heads/trunk'), self.sha1)

    # ---- P30: a non-degenerate release is judged by the runner's terminal line ----

    def test_p30_non_degenerate_release_runs_the_runner_even_when_origin_equals_head(self):
        self._init_repos(synced=True)   # a degenerate pre-check would end the run as nothing-to-push
        self._set_config(degenerate=False, public_remote='public', merge_branch='merge', machine_branch='mac')
        res = self._run(push_cmd=self._release_child('RELEASE QUIET release=abcdef012345'))
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(self._push_marks(), ['started', 'finished'])  # the runner ran: it prechecks itself
        st = self._read_state()
        self.assertEqual(st['lastOutcome'], 'nothing-to-push')
        self.assertEqual(self._notifies(), [])

    def test_p30b_promoted_and_fixed_promoted_are_pushed_with_the_promoted_sha(self):
        self._set_config(degenerate=False, public_remote='public', merge_branch='merge', machine_branch='mac')
        for kind, extra in (('PROMOTED', ''), ('FIXED-PROMOTED', ' fix=0123456789ab')):
            self._seed_state(consecutiveFailures=2)
            line = f'RELEASE {kind} release=abcdef012345..0123456789ab{extra} pullback=done'
            res = self._run(push_cmd=self._release_child(line), extra_args=['--force'])
            self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
            st = self._read_state()
            self.assertEqual(st['lastOutcome'], 'pushed', kind)
            self.assertEqual(st['lastPushedSha'], '0123456789ab')
            self.assertEqual(st['consecutiveFailures'], 0)
        self.assertEqual(self._notifies(), [])

    def test_p30c_stopped_is_a_failure_and_deferred_is_neutral(self):
        self._set_config(degenerate=False, public_remote='public', merge_branch='merge', machine_branch='mac')
        self._seed_state(consecutiveFailures=1)
        res = self._run(push_cmd=self._release_child('RELEASE STOPPED reason=privacy-hit'))
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        st = self._read_state()
        self.assertEqual(st['lastOutcome'], 'stopped')
        self.assertIn('privacy-hit', st['detail'])
        self.assertEqual(st['consecutiveFailures'], 2)
        self.assertEqual(len(self._notifies()), 1)
        self._seed_state(consecutiveFailures=2)
        res = self._run(push_cmd=self._release_child('RELEASE DEFERRED reason=not-on-ac-power'),
                        extra_args=['--force'])
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        st = self._read_state()
        self.assertEqual(st['lastOutcome'], 'deferred')
        self.assertEqual(st['consecutiveFailures'], 2)  # neither ++ nor reset: the runner owns the two-night page
        self.assertEqual(len(self._notifies()), 1)      # still just the earlier page

    def test_p30d_non_degenerate_release_without_a_terminal_line_is_crashed(self):
        self._set_config(degenerate=False, public_remote='public', merge_branch='merge', machine_branch='mac')
        res = self._run(push_cmd=self._release_child('boom'))
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(self._read_state()['lastOutcome'], 'crashed')

    def test_p31_the_ask_helper_is_gone(self):
        text = _SCRIPT.read_text(encoding='utf-8')
        self.assertNotIn('ASK-SENT', text)
        self.assertNotIn('lastAsk', text.replace('delete merged.lastAsk', ''))
        retired = 'push' + '-ask' + '-wait'
        self.assertFalse(any(f.name.startswith(retired) for f in _SCRIPT.parent.iterdir()))

    def test_p32_the_runner_child_gets_the_pair_arguments(self):
        probe = (
            "import { pathToFileURL } from 'node:url';\n"
            "const m = await import(pathToFileURL(process.env.PUSHCAD_IMPORT_TARGET).href);\n"
            "console.log(JSON.stringify(m.DEFAULT_CHILD(['--flow', 'release', '--repo', 'profile']).slice(2)));\n"
        )
        env = os.environ.copy()
        env['PUSHCAD_IMPORT_TARGET'] = str(_SCRIPT)
        res = subprocess.run(['node', '--input-type=module', '-e', probe], capture_output=True, text=True,
                             env=env, timeout=60)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(json.loads(res.stdout.strip().splitlines()[-1]), ['--flow', 'release', '--repo', 'profile'])


if __name__ == '__main__':
    unittest.main()
