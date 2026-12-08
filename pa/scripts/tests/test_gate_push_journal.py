"""Unit tests for pa/scripts/gate-push.mjs (2026-10-30 push-gate durability).

The push skill's pre-push gate used to run as ONE indivisible shell one-liner:
a worker killed at the run ceiling lost ALL gate progress and the retry
re-ran everything. gate-push.mjs runs the same five phases in the same order
but journals each phase result to <PA_HOME>/gate-journal/<headSha>.json
(OUTSIDE the worktree — the worktree is deleted after every gate, the same
reason the lockfile-hash store sits outside it). A phase already `green` in
the journal for the SAME sha is skipped. RUN EVERY LEG (2026-11-26
gate-radius wave): a failed or timed-out TEST phase (name ends `-test`) no
longer stops the run — the remaining legs run, `gate: FAILED phases: <run
order>` prints, the lockfile-hash store is skipped, and the exit is the
FIRST failed leg's code (124 for a timeout); a failed BUILD phase still
stops immediately. PA_GATE_JOURNAL=0 disables journal reads AND writes (a
clean re-run).

These tests NEVER run a real npm build/test and NEVER touch the real PA_HOME:
the phase commands are injected via --commands (name-keyed {cwd, command}
overrides), the journal dir via --journal-dir, and the "worktree" is a throwaway
temp git repo. Fake commands append their phase name to a marker file so the
tests assert exactly which phases ran.

Run: python -m unittest discover -s pa/scripts/tests -p "test_gate_push_journal.py" -v
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parents[3]
_GATE_SCRIPT = _REPO_ROOT / 'pa' / 'scripts' / 'gate-push.mjs'
# The fake phase commands run THIS interpreter: a bare `python` is not on every PATH (the Mac has only
# python3), and the gate's own py-test phase honors PA_PYTHON the same way (branch-merge-flow WP-16).
_PY = f'"{sys.executable}"'

# FIVE phases since ca08b98 (gate-radius wave, 2026-11-26): vi-test
# (projects/voice-inbox `npm test`) joined between pa-test and py-test. The
# bot-build/bot-test phases died with projects/telegram-bot at a673110
# (telegram-elimination WP-12, 2026-11-16).
PHASE_NAMES = ['pa-build', 'vi-build', 'pa-test', 'vi-test', 'py-test']


def _marker_command(name: str) -> str:
    """A fake phase command that records its own name into $GATE_MARKER."""
    code = (
        "import pathlib,os;"
        f"pathlib.Path(os.environ['GATE_MARKER']).open('a').write('{name}\\n')"
    )
    return f'{_PY} -c "{code}"'


def _fail_command(code_int: int) -> str:
    return f'{_PY} -c "import sys;sys.exit({code_int})"'


class GatePushJournalTestCase(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='gate-push-test-'))
        self.worktree = self.tmp / 'wt'
        self.worktree.mkdir()
        self.journal_dir = self.tmp / 'journal'
        self.marker = self.tmp / 'marker.txt'
        # TWO lock files since a673110 (telegram-elimination WP-12): the bot
        # lockfile died with projects/telegram-bot.
        self.lock_files = [
            'pa/package-lock.json',
            'projects/voice-inbox/package-lock.json',
        ]
        # git repo with one commit so `git rev-parse HEAD` resolves, plus the
        # lockfile paths `git hash-object` touches on a green gate.
        for rel in self.lock_files:
            p = self.worktree / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text('{}\n', encoding='utf-8')
        self._git('init')
        self._git('config', 'user.email', 'gate-test@example.invalid')
        self._git('config', 'user.name', 'gate-test')
        self._git('add', '-A')
        self._git('commit', '-m', 'init', '--no-gpg-sign')
        self.sha = self._git('rev-parse', 'HEAD').strip()

    def tearDown(self):
        import shutil
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _git(self, *args: str) -> str:
        res = subprocess.run(['git', '-C', str(self.worktree), *args],
                             capture_output=True, text=True)
        if res.returncode != 0:
            self.fail(f'git {" ".join(args)} failed: {res.stderr}')
        return res.stdout

    def _commands_file(self, extra=None) -> Path:
        cmds = {name: {'cwd': '.', 'command': _marker_command(name)}
                for name in PHASE_NAMES}
        cmds.update(extra or {})
        path = self.tmp / 'commands.json'
        path.write_text(json.dumps(cmds), encoding='utf-8')
        return path

    def _run_gate(self, extra_env=None):
        env = os.environ.copy()
        env['GATE_MARKER'] = str(self.marker)
        env.pop('PA_GATE_JOURNAL', None)
        env.update(extra_env or {})
        return subprocess.run(
            ['node', str(_GATE_SCRIPT),
             '--worktree', str(self.worktree),
             '--commands', str(self._commands_file()),
             '--journal-dir', str(self.journal_dir)],
            capture_output=True, text=True, env=env, timeout=300)

    def _journal_path(self) -> Path:
        return self.journal_dir / f'{self.sha}.json'

    def _write_journal(self, green_names, with_command=True):
        self.journal_dir.mkdir(parents=True, exist_ok=True)
        doc = {
            'sha': self.sha,
            'startedAt': '2026-10-30T00:00:00.000Z',
            'updatedAt': '2026-10-30T00:00:00.000Z',
            'phases': [
                {'name': n, 'status': 'green',
                 'endedAt': '2026-10-30T00:01:00.000Z', 'durationMs': 1000,
                 **({'command': _marker_command(n)} if with_command else {})}
                for n in green_names
            ],
        }
        self._journal_path().write_text(json.dumps(doc), encoding='utf-8')
        return doc

    def _marker_names(self):
        if not self.marker.exists():
            return []
        return [l for l in self.marker.read_text(encoding='utf-8').splitlines() if l]

    # (a) a journal with pa-build green for this sha skips pa-build.
    def test_journal_green_phase_is_skipped(self):
        self._write_journal(['pa-build'])
        res = self._run_gate()
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn('journal-skip: pa-build', res.stdout)
        ran = self._marker_names()
        self.assertNotIn('pa-build', ran)
        self.assertEqual(ran, PHASE_NAMES[1:])
        # final journal: all five phases green, pa-build keeps its original stamp
        doc = json.loads(self._journal_path().read_text(encoding='utf-8'))
        self.assertEqual([p['name'] for p in doc['phases']], PHASE_NAMES)
        self.assertTrue(all(p['status'] == 'green' for p in doc['phases']))
        self.assertEqual(doc['phases'][0]['endedAt'], '2026-10-30T00:01:00.000Z')

    # F3: a legacy journal entry (no `command` field) is honored only for the
    # phase's DEFAULT full command; the injected marker command is not that.
    def test_legacy_journal_without_command_is_not_honored_for_other_command(self):
        self._write_journal(['pa-build'], with_command=False)
        res = self._run_gate()
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertNotIn('journal-skip: pa-build', res.stdout)
        self.assertEqual(self._marker_names(), PHASE_NAMES)

    # F3: a journaled green recorded under a DIFFERENT command is not reused.
    def test_journal_green_under_other_command_is_rerun(self):
        doc = self._write_journal(['pa-build'])
        doc['phases'][0]['command'] = 'npm test -- scoped.test.ts'
        self._journal_path().write_text(json.dumps(doc), encoding='utf-8')
        res = self._run_gate()
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertNotIn('journal-skip: pa-build', res.stdout)
        self.assertEqual(self._marker_names(), PHASE_NAMES)

    # (b) RUN EVERY LEG: a failure in pa-test (a TEST leg) is journaled and
    # the remaining legs still run — vi-test and py-test — `FAILED phases:`
    # prints, the exit is the FIRST failed leg's code, and no lockfile-hash
    # store is written. (The old contract stopped at the first red leg.)
    def test_failure_records_failed_and_exits_nonzero(self):
        env = os.environ.copy()
        env['GATE_MARKER'] = str(self.marker)
        env.pop('PA_GATE_JOURNAL', None)
        cmds = {name: {'cwd': '.', 'command': _marker_command(name)}
                for name in PHASE_NAMES}
        cmds['pa-test'] = {'cwd': '.', 'command': _fail_command(3)}
        path = self.tmp / 'commands-fail.json'
        path.write_text(json.dumps(cmds), encoding='utf-8')
        res = subprocess.run(
            ['node', str(_GATE_SCRIPT),
             '--worktree', str(self.worktree),
             '--commands', str(path),
             '--journal-dir', str(self.journal_dir)],
            capture_output=True, text=True, env=env, timeout=300)
        self.assertEqual(res.returncode, 3,
                         f'exit must be the FIRST failed leg code 3, got {res.returncode}: {res.stdout}')
        self.assertIn('GATE_EXIT=3', res.stdout)
        self.assertIn('gate: FAILED phases: pa-test', res.stdout)
        # the red TEST leg did not stop the later legs: every other phase ran
        ran = self._marker_names()
        self.assertEqual(ran, ['pa-build', 'vi-build', 'vi-test', 'py-test'])
        self.assertNotIn('pa-test', ran)
        doc = json.loads(self._journal_path().read_text(encoding='utf-8'))
        by_name = {p['name']: p for p in doc['phases']}
        self.assertEqual(by_name['pa-test']['status'], 'failed')
        for name in ['pa-build', 'vi-build', 'vi-test', 'py-test']:
            self.assertEqual(by_name[name]['status'], 'green')
        # a failed gate stores NO lockfile hashes
        self.assertFalse(Path(f'{self.worktree}.lock-hashes.json').exists())

    # (c) PA_GATE_JOURNAL=0 ignores the journal AND writes nothing to it.
    def test_journal_disabled_ignores_journal(self):
        original = self._write_journal(PHASE_NAMES)
        res = self._run_gate(extra_env={'PA_GATE_JOURNAL': '0'})
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertNotIn('journal-skip', res.stdout)
        self.assertEqual(self._marker_names(), PHASE_NAMES)
        self.assertEqual(
            json.loads(self._journal_path().read_text(encoding='utf-8')),
            original, 'journal must be untouched when PA_GATE_JOURNAL=0')

    # on a fully green gate the lockfile-hash store is written exactly like
    # the old one-liner: `git hash-object <2 lockfiles> | tr '\n' ' '`.
    def test_green_gate_writes_lock_hashes_tr_style(self):
        res = self._run_gate()
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        raw = self._git('hash-object', *self.lock_files)
        expected = raw.replace('\n', ' ')
        stored = Path(f'{self.worktree}.lock-hashes.json').read_text(encoding='utf-8')
        self.assertEqual(stored, expected)
        self.assertTrue(stored.endswith(' '))

    # GATE_EXIT=<n> is always the final line, so the skill's
    # `grep -c GATE_EXIT` poll keeps working unchanged.
    def test_gate_exit_line_is_always_emitted(self):
        res = self._run_gate()
        self.assertEqual(res.returncode, 0)
        last = [l for l in res.stdout.splitlines() if l.strip()][-1]
        self.assertEqual(last, 'GATE_EXIT=0')

    # --- per-phase wall-clock cap (2026-10-31, npm-test-speed wave) ---------
    #
    # Two gate runs tonight wedged the same way: the pa-test phase's node --test
    # parent spun at ~100% of a core for hours while its last-started child sat
    # blocked on a full stdout pipe. Nothing bounded a phase, so the gate lost
    # the night. The cap (PA_GATE_PHASE_TIMEOUT_MS, default 3600000) kills the
    # phase's PROCESS TREE on breach — spawnSync's `timeout` kills only the
    # direct child (cmd.exe), the tree survives — records the phase failed, and
    # exits non-zero.

    def _commands_file_with_slow_phase(self, wake_ms: int, slow_marker: Path) -> Path:
        """pa-build = a node child that sleeps `wake_ms`, then writes the slow
        marker. If the cap's tree-kill works, the marker is never written.
        Forward slashes keep the JS single-quoted (cmd.exe-safe)."""
        marker_js = str(slow_marker).replace('\\', '/')
        slow_js = ("setTimeout(()=>{require('fs').appendFileSync('"
                   + marker_js + "','woke\\n')}," + str(wake_ms) + ");")
        cmds = {name: {'cwd': '.', 'command': _marker_command(name)}
                for name in PHASE_NAMES}
        cmds['pa-build'] = {'cwd': '.', 'command': 'node -e "' + slow_js + '"'}
        path = self.tmp / 'commands-slow.json'
        path.write_text(json.dumps(cmds), encoding='utf-8')
        return path

    def _run_gate_with_commands(self, commands_path: Path, extra_env=None):
        env = os.environ.copy()
        env['GATE_MARKER'] = str(self.marker)
        env.pop('PA_GATE_JOURNAL', None)
        env.update(extra_env or {})
        return subprocess.run(
            ['node', str(_GATE_SCRIPT),
             '--worktree', str(self.worktree),
             '--commands', str(commands_path),
             '--journal-dir', str(self.journal_dir)],
            capture_output=True, text=True, env=env, timeout=300)

    def test_phase_timeout_kills_tree_and_records_failed(self):
        slow_marker = self.tmp / 'slow-kid.txt'
        res = self._run_gate_with_commands(
            self._commands_file_with_slow_phase(5000, slow_marker),
            extra_env={'PA_GATE_PHASE_TIMEOUT_MS': '2000'})
        # Bounded red: the gate must end at the cap (~2s), never wait the
        # phase's full 5s+ sleep — and GATE_EXIT must name the timeout code.
        self.assertEqual(res.returncode, 124,
                         f'exit must be 124 on phase timeout, got {res.returncode}: {res.stdout}')
        self.assertIn('GATE_EXIT=124', res.stdout)
        self.assertIn('pa-build', res.stdout)
        self.assertIn('TIMEOUT', res.stdout)
        self.assertIn('2000', res.stdout, 'message must name the cap')
        # Later phases never ran after the capped phase — pa-build is a BUILD
        # leg, and under RUN EVERY LEG a failed/timed-out BUILD phase still
        # stops immediately (tests over a broken build prove nothing).
        ran = self._marker_names()
        self.assertNotIn('vi-build', ran)
        # Journal: pa-build failed (NOT green — a re-run must re-run it).
        doc = json.loads(self._journal_path().read_text(encoding='utf-8'))
        by_name = {p['name']: p for p in doc['phases']}
        self.assertEqual(by_name['pa-build']['status'], 'failed')
        # TREE-KILL PROOF: wait past the child's 5s wake point; a surviving
        # process would have appended to the marker. Absence = tree dead.
        import time
        time.sleep(6)
        self.assertFalse(slow_marker.exists(),
                         'the capped phase\'s process tree survived the kill')

    def test_timed_out_test_phase_does_not_stop_later_legs(self):
        slow_marker = self.tmp / 'slow-test-leg.txt'
        marker_js = str(slow_marker).replace('\\', '/')
        slow_js = ("setTimeout(()=>{require('fs').appendFileSync('"
                   + marker_js + "','woke\\n')}," + str(5000) + ");")
        cmds = {name: {'cwd': '.', 'command': _marker_command(name)}
                for name in PHASE_NAMES}
        cmds['pa-test'] = {'cwd': '.', 'command': 'node -e "' + slow_js + '"'}
        path = self.tmp / 'commands-slow-test.json'
        path.write_text(json.dumps(cmds), encoding='utf-8')
        res = self._run_gate_with_commands(
            path, extra_env={'PA_GATE_PHASE_TIMEOUT_MS': '2000'})
        # RUN EVERY LEG, timeout arm: the cap bounds the red TEST leg (~2s)
        # but the gate CONTINUES — vi-test and py-test still run — the exit
        # is the timeout code, and the FAILED phases line prints. (The
        # pa-build timeout test above pins the same cap on a BUILD leg,
        # which still stops the gate.)
        self.assertEqual(res.returncode, 124,
                         f'exit must be 124 on test-phase timeout, got {res.returncode}: {res.stdout}')
        self.assertIn('GATE_EXIT=124', res.stdout)
        self.assertIn('gate: FAILED phases: pa-test', res.stdout)
        self.assertIn('TIMEOUT', res.stdout)
        self.assertIn('2000', res.stdout, 'message must name the cap')
        self.assertEqual(self._marker_names(),
                         ['pa-build', 'vi-build', 'vi-test', 'py-test'])
        doc = json.loads(self._journal_path().read_text(encoding='utf-8'))
        by_name = {p['name']: p for p in doc['phases']}
        self.assertEqual(by_name['pa-test']['status'], 'failed')
        self.assertEqual(by_name['pa-test'].get('reason'), 'timeout')
        for name in ['vi-test', 'py-test']:
            self.assertEqual(by_name[name]['status'], 'green')
        # a failed gate stores NO lockfile hashes
        self.assertFalse(Path(f'{self.worktree}.lock-hashes.json').exists())
        # TREE-KILL PROOF: wait past the child's 5s wake point; a surviving
        # process would have appended to the marker. Absence = tree dead.
        import time
        time.sleep(6)
        self.assertFalse(slow_marker.exists(),
                         "the capped test leg's process tree survived the kill")

    def test_timed_out_phase_is_rerun_not_journal_skipped(self):
        slow_marker = self.tmp / 'slow-kid-2.txt'
        first = self._run_gate_with_commands(
            self._commands_file_with_slow_phase(5000, slow_marker),
            extra_env={'PA_GATE_PHASE_TIMEOUT_MS': '2000'})
        self.assertEqual(first.returncode, 124)
        # Re-run the same sha with NORMAL commands: the capped-failed phase is
        # not green, so the journal must NOT skip it — the gate re-runs it and
        # completes green end to end.
        second = self._run_gate()
        self.assertEqual(second.returncode, 0, second.stdout + second.stderr)
        self.assertNotIn('journal-skip: pa-build', second.stdout)
        self.assertIn('pa-build', self._marker_names())
        doc = json.loads(self._journal_path().read_text(encoding='utf-8'))
        self.assertTrue(all(p['status'] == 'green' for p in doc['phases']))


class GatePushLaneTestCase(unittest.TestCase):
    """Cheap-push lane (2026-11-01 gateperf wave): the gate classifies the
    pending diff (origin/main...HEAD) and skips or scopes the test phases.
    CLI-level: real git range, real lane resolution, real journal. The
    pa-test command is NOT injected — the lane's own scoped command runs
    against a FAKE npm on PATH that records its argv into $GATE_MARKER, so
    the tests assert the exact command strings the lane constructed. The
    build phases, vi-test and py-test are marker-injected (the vi-test
    default would run REAL npm in projects/voice-inbox, the py-test default
    REAL unittest discovery, against this throwaway repo). Anything
    uncertain must fall back to a full gate — the can-fail proof is the
    empty-blast-radius test below."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='gate-lane-test-'))
        self.worktree = self.tmp / 'wt'
        self.worktree.mkdir()
        self.journal_dir = self.tmp / 'journal'
        self.marker = self.tmp / 'marker.txt'
        self.fake_bin = self.tmp / 'fakebin'
        self.fake_bin.mkdir()
        lock_files = [
            'pa/package-lock.json',
            'projects/voice-inbox/package-lock.json',
        ]
        for rel in lock_files:
            p = self.worktree / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text('{}\n', encoding='utf-8')
        self._git('init')
        self._git('config', 'user.email', 'gate-test@example.invalid')
        self._git('config', 'user.name', 'gate-test')
        self._git('add', '-A')
        self._git('commit', '-m', 'init', '--no-gpg-sign')
        # The push target the lane diffs against.
        base = self._git('rev-parse', 'HEAD').strip()
        self._git('update-ref', 'refs/remotes/origin/main', base)
        self._write_fake_npm()

    def tearDown(self):
        import shutil
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _git(self, *args: str) -> str:
        res = subprocess.run(['git', '-C', str(self.worktree), *args],
                             capture_output=True, text=True)
        if res.returncode != 0:
            self.fail(f'git {" ".join(args)} failed: {res.stderr}')
        return res.stdout

    def _write_fake_npm(self):
        if os.name == 'nt':
            script = self.fake_bin / 'npm.cmd'
            script.write_text(
                '@echo off\r\n'
                '>> "%GATE_MARKER%" echo npm %*\r\n'
                'exit /b 0\r\n', encoding='utf-8')
        else:
            script = self.fake_bin / 'npm'
            script.write_text(
                '#!/bin/sh\n'
                'echo "npm $*" >> "$GATE_MARKER"\n', encoding='utf-8')
            script.chmod(0o755)

    def _commit(self, relpath: str, content: str):
        p = self.worktree / relpath
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content, encoding='utf-8')
        self._git('add', '-A')
        self._git('commit', '-m', f'change {relpath}', '--no-gpg-sign')

    def _build_commands_file(self) -> Path:
        # Builds, vi-test and py-test are marker-injected (the vi-test
        # default would run REAL npm in projects/voice-inbox and the py-test
        # default REAL unittest discovery against this throwaway repo, both
        # fail); lane SKIPS still win over injection, and in full-gate tests
        # the injected markers are the observable. pa-test is deliberately
        # NOT injected — the lane's scoped command must reach the fake npm
        # untouched.
        cmds = {name: {'cwd': '.', 'command': _marker_command(name)}
                for name in ['pa-build', 'vi-build', 'vi-test', 'py-test']}
        path = self.tmp / 'commands-builds.json'
        path.write_text(json.dumps(cmds), encoding='utf-8')
        return path

    def _run_gate(self, extra_env=None):
        env = os.environ.copy()
        env['GATE_MARKER'] = str(self.marker)
        env.pop('PA_GATE_JOURNAL', None)
        env.pop('PA_GATE_FULL', None)
        env['PATH'] = str(self.fake_bin) + os.pathsep + env.get('PATH', '')
        env.update(extra_env or {})
        return subprocess.run(
            ['node', str(_GATE_SCRIPT),
             '--worktree', str(self.worktree),
             '--commands', str(self._build_commands_file()),
             '--journal-dir', str(self.journal_dir)],
            capture_output=True, text=True, encoding='utf-8', errors='replace', env=env, timeout=300)

    def _marker_lines(self):
        if not self.marker.exists():
            return []
        return [l for l in self.marker.read_text(encoding='utf-8').splitlines() if l]

    def _journal(self):
        sha = self._git('rev-parse', 'HEAD').strip()
        return json.loads((self.journal_dir / f'{sha}.json').read_text(encoding='utf-8'))

    def _phase(self, doc, name):
        return next(p for p in doc['phases'] if p['name'] == name)

    # docs-only diff -> the two test suites are SKIPPED, builds still run.
    def test_docs_only_diff_skips_test_suites(self):
        self._commit('plans/guide.md', '# guide\n')
        res = self._run_gate()
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn('cheap-lane: docs lane', res.stdout)
        ran = self._marker_lines()
        self.assertEqual(sorted(ran), ['pa-build', 'vi-build'])
        doc = self._journal()
        for name in ['pa-test', 'vi-test', 'py-test']:
            self.assertEqual(self._phase(doc, name)['status'], 'skipped')
        self.assertEqual(doc['lane'], 'docs')
        for name in ['pa-build', 'vi-build']:
            self.assertEqual(self._phase(doc, name)['status'], 'green')
        self.assertIn('GATE_EXIT=0', res.stdout)

    # tests-only diff -> pa-test runs ONLY the touched test file, via the
    # lane-constructed scoped command; the other test suites skip.
    def test_tests_only_diff_runs_only_touched_files(self):
        self._commit('pa/tests/auth.test.ts', "import { test } from 'node:test';\ntest('x', () => {});\n")
        res = self._run_gate()
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn('cheap-lane: tests lane', res.stdout)
        npm_lines = [l for l in self._marker_lines() if l.startswith('npm')]
        # CAN-FAIL: a misclassification (or an unscoped command) puts any
        # other string here — e.g. a bare `npm test` full-suite run.
        self.assertEqual(npm_lines, ['npm test -- auth.test.ts'])
        doc = self._journal()
        self.assertEqual(self._phase(doc, 'py-test')['status'], 'skipped')
        self.assertEqual(self._phase(doc, 'vi-test')['status'], 'skipped')
        self.assertEqual(self._phase(doc, 'pa-test')['status'], 'green')
        self.assertEqual(doc['lane'], 'tests')

    # small code change -> blast radius: the changed module's stem is scanned
    # across the worktree's test sources; the matching file is the scoped run.
    def test_code_small_runs_blast_radius(self):
        self._commit('pa/tests/auth.test.ts', "// exercises pa/src/lib/auth\nimport { test } from 'node:test';\ntest('x', () => {});\n")
        self._commit('pa/src/lib/auth.ts', 'export const auth = 1;\n')
        res = self._run_gate()
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn('cheap-lane: code-small lane', res.stdout)
        npm_lines = [l for l in self._marker_lines() if l.startswith('npm')]
        # pa-test scoped to the radius hit (the bot-test FULL leg died with
        # projects/telegram-bot at WP-12, a673110)
        self.assertEqual(npm_lines, ['npm test -- auth.test.ts'])
        doc = self._journal()
        self.assertEqual(self._phase(doc, 'py-test')['status'], 'skipped')
        self.assertEqual(self._phase(doc, 'vi-test')['status'], 'skipped')
        self.assertEqual(doc['lane'], 'code-small')

    # CAN-FAIL: a code change with an EMPTY blast radius must NOT silently
    # pass a scoped lane — it falls back to the full gate.
    def test_empty_blast_radius_falls_back_to_full(self):
        self._commit('pa/src/lib/orphan.ts', 'export const orphan = 1;\n')
        res = self._run_gate()
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn('cheap-lane: full gate — empty blast radius', res.stdout)
        ran = self._marker_lines()
        npm_lines = [l for l in ran if l.startswith('npm')]
        self.assertEqual(sorted(npm_lines), ['npm test'])  # pa-test, full
        self.assertIn('py-test', ran, 'py-test runs in a full gate')
        doc = self._journal()
        self.assertEqual(doc['lane'], 'full')

    # Escape hatch: PA_GATE_FULL=1 forces the full stack even on a docs diff.
    def test_pa_gate_full_forces_full_stack(self):
        self._commit('docs/guide.md', '# guide\n')
        res = self._run_gate(extra_env={'PA_GATE_FULL': '1'})
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn('PA_GATE_FULL=1', res.stdout)
        self.assertNotIn(' lane, ', res.stdout)  # no scoped-lane selection line
        ran = self._marker_lines()
        self.assertIn('py-test', ran)
        npm_lines = [l for l in ran if l.startswith('npm')]
        self.assertEqual(sorted(npm_lines), ['npm test'])
        doc = self._journal()
        self.assertEqual(doc['lane'], 'full')

    def _advance_base(self):
        """Move origin/main to HEAD so later commits form the pending diff."""
        self._git('update-ref', 'refs/remotes/origin/main', self._git('rev-parse', 'HEAD').strip())

    def _npm_lines(self):
        return [l for l in self._marker_lines() if l.startswith('npm')]

    # F2: markdown a test reads is NOT a docs-lane skip -- it runs the tests
    # whose source mentions docs/CLAUDE.md/etc, and skips suites with no reader.
    def test_readable_doc_runs_docs_reader_tests_only(self):
        self._commit('pa/tests/docs-lint.test.ts', "// reads docs/guide.md\nimport { test } from 'node:test';\n")
        self._commit('pa/tests/pure.test.ts', "import { test } from 'node:test';\n")
        self._advance_base()
        self._commit('docs/guide.md', '# guide\n')
        res = self._run_gate()
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn('cheap-lane: docs-read lane', res.stdout)
        self.assertEqual(self._npm_lines(), ['npm test -- docs-lint.test.ts'])
        doc = self._journal()
        self.assertEqual(doc['lane'], 'docs-read')
        self.assertEqual(self._phase(doc, 'py-test')['status'], 'skipped')
        self.assertEqual(self._phase(doc, 'vi-test')['status'], 'skipped')

    # F2 CAN-FAIL: a readable doc and NO test that reads docs -> full gate.
    def test_readable_doc_with_no_readers_falls_back_to_full(self):
        self._commit('pa/tests/pure.test.ts', "import { test } from 'node:test';\n")
        self._advance_base()
        self._commit('pa/CLAUDE.md', '# brain\n')
        res = self._run_gate()
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn('cheap-lane: full gate', res.stdout)
        self.assertEqual(self._npm_lines(), ['npm test'])
        self.assertEqual(self._journal()['lane'], 'full')

    # F2: a never-read doc (plans/) still earns the docs lane.
    def test_plans_doc_is_docs_lane(self):
        self._commit('plans/2026-11-01-x.md', '# plan\n')
        res = self._run_gate()
        self.assertIn('cheap-lane: docs lane', res.stdout)
        self.assertEqual(self._npm_lines(), [])

    # F4: a rename must keep the OLD module's stem in the radius (the default
    # rename detection would list only the new name and lose it).
    def test_rename_keeps_old_module_stem_in_radius(self):
        self._commit('pa/tests/auth.test.ts', "// uses oldmod\nimport { test } from 'node:test';\n")
        self._commit('pa/src/lib/oldmod.ts', 'export const oldmod = 1;\nexport const pad = "x".repeat(200);\n')
        self._advance_base()
        self._git('mv', 'pa/src/lib/oldmod.ts', 'pa/src/lib/newname.ts')
        self._git('commit', '-m', 'rename', '--no-gpg-sign')
        res = self._run_gate()
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn('cheap-lane: code-small lane', res.stdout)
        self.assertEqual(self._npm_lines(), ['npm test -- auth.test.ts'])

    # F4: -z output: a non-ASCII markdown path is not git-quoted into a "code"
    # path; it classifies as the never-read doc it is.
    def test_non_ascii_doc_path_is_docs_lane(self):
        self._commit('plans/caf\u00e9.md', '# cafe\n')
        res = self._run_gate()
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn('cheap-lane: docs lane', res.stdout)
        self.assertEqual(self._npm_lines(), [])

    # F5: code outside pa/src and bot src is never a code-small candidate.
    def test_code_outside_src_roots_is_full(self):
        self._commit('pa/tests/gate.test.ts', "// mentions foo\nimport { test } from 'node:test';\n")
        self._commit('pa/scripts/foo.mjs', 'export const foo = 1;\n')
        res = self._run_gate()
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn('cheap-lane: full gate', res.stdout)
        self.assertEqual(self._npm_lines(), ['npm test'])

    # F5: a change reaches tests in the OTHER roots -- python tests mentioning
    # the stem put py-test in the plan instead of skipping it.
    def test_stem_matches_python_tests_in_scripts_tests(self):
        self._commit('pa/tests/widget.test.ts', "// widget\nimport { test } from 'node:test';\n")
        self._commit('pa/scripts/tests/test_widget.py', "# exercises widget\n")
        self._advance_base()
        self._commit('pa/src/lib/widget.ts', 'export const widget = 1;\n')
        res = self._run_gate()
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn('cheap-lane: code-small lane', res.stdout)
        # py-test is marker-injected in this harness; it ran instead of being skipped
        self.assertIn('py-test', self._marker_lines())
        self.assertEqual(self._phase(self._journal(), 'py-test')['status'], 'green')

    # F6: a test outside the gate's two roots can never be the whole story.
    def test_test_outside_gate_roots_is_full(self):
        self._commit('projects/reading-list-manager/tests/foo.test.ts', "import { test } from 'node:test';\n")
        res = self._run_gate()
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn('cheap-lane: full gate', res.stdout)
        self.assertEqual(self._npm_lines(), ['npm test'])

    # F6: an empty diff is full, not a docs skip.
    def test_empty_diff_is_full(self):
        res = self._run_gate()
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(self._npm_lines(), ['npm test'])
        self.assertEqual(self._journal()['lane'], 'full')

    # F3 CAN-FAIL: a phase journaled green under a SCOPED lane command must be
    # re-run by a later FULL run of the same sha.
    def test_scoped_green_journal_is_not_reused_by_full_run(self):
        self._commit('pa/tests/auth.test.ts', "import { test } from 'node:test';\n")
        res = self._run_gate()
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(self._npm_lines(), ['npm test -- auth.test.ts'])
        scoped = self._phase(self._journal(), 'pa-test')
        self.assertEqual(scoped['command'], 'npm test -- auth.test.ts')
        self.marker.unlink()
        res2 = self._run_gate(extra_env={'PA_GATE_FULL': '1'})
        self.assertEqual(res2.returncode, 0, res2.stdout + res2.stderr)
        self.assertNotIn('journal-skip: pa-test', res2.stdout)
        self.assertEqual(self._npm_lines(), ['npm test'])
        self.assertEqual(self._phase(self._journal(), 'pa-test')['command'], 'npm test')

    # F3: lane skips journal a `skipped:<reason>` command string.
    def test_lane_skip_records_skipped_command(self):
        self._commit('plans/x.md', '# x\n')
        self._run_gate()
        entry = self._phase(self._journal(), 'pa-test')
        self.assertEqual(entry['status'], 'skipped')
        self.assertTrue(entry['command'].startswith('skipped:'), entry)

    # -- PA_GATE_EXTRA_TESTS (branch-merge-flow WP-16 verify, spec 2.8 fixgate:
    #    "plus the files red on M by name"). Applied ONLY under an active cheap
    #    lane: appended to the lane's scoped command, or run alone when the lane
    #    would skip the phase. A full gate already runs every file.

    def test_extra_tests_append_to_lane_scoped_command(self):
        self._commit('pa/tests/keep.test.ts', "import { test } from 'node:test';\n")
        res = self._run_gate(extra_env={
            'PA_GATE_EXTRA_TESTS': json.dumps(['/x/pa/tests/red.test.ts']),
        })
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(self._npm_lines(), ['npm test -- keep.test.ts red.test.ts'])
        entry = self._phase(self._journal(), 'pa-test')
        self.assertEqual(entry['command'], 'npm test -- keep.test.ts red.test.ts')

    def test_extra_tests_run_a_lane_skipped_phase(self):
        self._commit('plans/guide.md', '# guide\n')
        res = self._run_gate(extra_env={
            'PA_GATE_EXTRA_TESTS': json.dumps(['/x/pa/tests/red.test.ts']),
        })
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        # docs lane would skip pa-test; the red-on-base file runs alone instead.
        self.assertEqual(self._npm_lines(), ['npm test -- red.test.ts'])
        entry = self._phase(self._journal(), 'pa-test')
        self.assertEqual(entry['status'], 'green')
        self.assertEqual(entry['command'], 'npm test -- red.test.ts')

    def test_extra_tests_append_to_py_lane_command(self):
        # red_extra.py exists at the lane base (so discover runs it) but is NOT
        # in the pending diff (so only the extras name puts it in the command).
        self._commit('pa/scripts/tests/red_extra.py',
                     'import unittest\n\nclass RedExtra(unittest.TestCase):\n'
                     '    def test_ok(self):\n        self.assertTrue(True)\n')
        self._git('update-ref', 'refs/remotes/origin/main',
                  self._git('rev-parse', 'HEAD').strip())
        self._commit('pa/scripts/tests/test_lane_py.py',
                     'import unittest\n\nclass LanePy(unittest.TestCase):\n'
                     '    def test_ok(self):\n        self.assertTrue(True)\n')
        cmds = {name: {'cwd': '.', 'command': _marker_command(name)}
                for name in ['pa-build', 'vi-build', 'vi-test']}
        cmds_path = self.tmp / 'commands-nopy.json'
        cmds_path.write_text(json.dumps(cmds), encoding='utf-8')
        env = os.environ.copy()
        env['GATE_MARKER'] = str(self.marker)
        env.pop('PA_GATE_JOURNAL', None)
        env.pop('PA_GATE_FULL', None)
        env['PA_GATE_EXTRA_TESTS'] = json.dumps(['/x/pa/scripts/tests/red_extra.py'])
        env['PA_PYTHON'] = sys.executable
        env['PATH'] = str(self.fake_bin) + os.pathsep + env.get('PATH', '')
        res = subprocess.run(
            ['node', str(_GATE_SCRIPT),
             '--worktree', str(self.worktree),
             '--commands', str(cmds_path),
             '--journal-dir', str(self.journal_dir)],
            capture_output=True, text=True, encoding='utf-8', errors='replace',
            env=env, timeout=300)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        entry = self._phase(self._journal(), 'py-test')
        self.assertEqual(entry['status'], 'green')
        self.assertIn('test_lane_py.py', entry['command'])
        self.assertIn('red_extra.py', entry['command'])

    def test_extra_tests_do_not_scope_a_full_gate(self):
        self._commit('scripts/tool.js', 'x\n')
        res = self._run_gate(extra_env={
            'PA_GATE_EXTRA_TESTS': json.dumps(['/x/pa/tests/red.test.ts']),
        })
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(self._npm_lines(), ['npm test'])
        self.assertNotIn('red.test.ts', res.stdout + res.stderr)

    def test_malformed_extra_tests_are_ignored(self):
        self._commit('pa/tests/keep.test.ts', "import { test } from 'node:test';\n")
        res = self._run_gate(extra_env={'PA_GATE_EXTRA_TESTS': 'not-json{'})
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(self._npm_lines(), ['npm test -- keep.test.ts'])


if __name__ == '__main__':
    unittest.main()
