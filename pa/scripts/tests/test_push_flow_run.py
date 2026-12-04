"""Unit tests for pa/scripts/push-flow-run.mjs (pdur wave WP-A, 2026-11-23).

The deterministic nightly push-flow runner: LLM-free happy path, per-run journal
(tmp+rename + heartbeat), commit-range pinned by sha, pinned-refspec push,
explicit child environment (detached-env fix), process-level single-flight.
Spec: plans/2026-11-23-push-flow-durable-SPEC.md (FR1-FR21 map below).

HERMETIC: a throwaway working repo + local BARE origin (no network); the pa /
gate / gh / notify / npm children are recording python shims injected through
the PA_PUSH_FLOW_* seams (shim dir on the pinned PATH); journal dir, worktree
root, env pin, single-flight lock and PA_HOME are all temp. The real push, the
real ~/.pa, the wt checkout and the real `pa run push` are NEVER touched.

Run: python -m unittest discover -s pa/scripts/tests -p "test_push_flow_run.py" -v
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parents[3]
# PUSH_FLOW_SCRIPT_UNDER_TEST redirects the suite at a mutated SCRATCH copy of
# the runner (can-fail proofs); never set it in real runs.
_SCRIPT = Path(os.environ.get('PUSH_FLOW_SCRIPT_UNDER_TEST') or
               (_REPO_ROOT / 'pa' / 'scripts' / 'push-flow-run.mjs'))
_NODE = shutil.which('node') or 'node'
_PY = sys.executable
_IS_WIN = os.name == 'nt'

SKIP_LINE = 'single-flight: run already active (pid {pid})'

# ---- shim sources -------------------------------------------------------

_COMMON = r'''
import json, os, pathlib, subprocess, sys, time
SHIM_DIR = pathlib.Path(os.environ['SHIM_DIR'])
CFG = json.loads((SHIM_DIR / 'cfg.json').read_text(encoding='utf-8'))
def record(tool, **kw):
    rec = {'tool': tool, 'argv': sys.argv[1:], 'cwd': os.getcwd(), 't': time.time()}
    rec.update(kw)
    with (SHIM_DIR / 'calls.jsonl').open('a', encoding='utf-8') as f:
        f.write(json.dumps(rec) + '\n')
def bump(name):
    p = SHIM_DIR / ('count-' + name + '.txt')
    n = int(p.read_text()) if p.exists() else 0
    p.write_text(str(n + 1))
    return n  # zero-based index of THIS call
def emit(text):
    if text:
        sys.stdout.write(text if text.endswith('\n') else text + '\n')
        sys.stdout.flush()
'''

_PA_SHIM = _COMMON + r'''
a = sys.argv[1:]
if a[:1] == ['reconcile']:
    key = 'range' if '--range' in a else 'live'
    n = bump(key)
    record('pa-' + key)
    c = CFG.get(key, {'exit': 0, 'out': 'No drift detected.'})
    emit(c.get('out', ''))
    sys.exit(c.get('exit', 0))
if a[:2] == ['run', 'push']:
    n = bump('judge')
    record('judge', journal_env=os.environ.get('PA_PUSH_FLOW_JOURNAL'))
    c = CFG.get('judge', {})
    if c.get('commit'):
        pathlib.Path('judge-fix.txt').write_text('fix %d' % n)
        subprocess.run(['git', 'add', '-A'], check=True)
        subprocess.run(['git', 'commit', '-m', 'judge fix', '--no-gpg-sign'], check=True,
                       capture_output=True)
    emit(c.get('out', ''))
    sys.exit(c.get('exit', 0))
record('pa-other')
sys.exit(0)
'''

_GATE_SHIM = _COMMON + r'''
n = bump('gate')
wt = sys.argv[sys.argv.index('--worktree') + 1] if '--worktree' in sys.argv else ''
head = ''
try:
    head = subprocess.run(['git', '-C', wt, 'rev-parse', 'HEAD'], capture_output=True,
                          text=True).stdout.strip()
except Exception:
    pass
dirty = ''
try:
    dirty = subprocess.run(['git', '-C', wt, 'status', '--porcelain', '--untracked-files=no'],
                           capture_output=True, text=True).stdout.strip()
except Exception:
    pass
record('gate', wt=wt, wt_head=head, wt_dirty=dirty, cwd_is_wt=(os.path.normcase(os.path.realpath(os.getcwd()))
      == os.path.normcase(os.path.realpath(wt))) if wt else False,
      env={k: os.environ.get(k) for k in ('PATH', 'Path', 'APPDATA', 'USERPROFILE', 'TEMP')})
barrier = CFG.get('gate_barrier')
if barrier:
    (SHIM_DIR / 'gate-started').write_text('1')
    deadline = time.time() + 90
    while not pathlib.Path(barrier).exists() and time.time() < deadline:
        time.sleep(0.1)
swap = CFG.get('gate_swap_to')
if swap:
    subprocess.run(['git', '-C', wt, 'checkout', '--detach', swap], capture_output=True)
seq = CFG.get('gate', [{'exit': 0, 'out': 'GATE_EXIT=0'}])
c = seq[min(n, len(seq) - 1)]
emit(c.get('out', ''))
sys.exit(c.get('exit', 0))
'''

_NOTIFY_SHIM = _COMMON + r'''
body = None
if '--body-file' in sys.argv:
    try:
        body = pathlib.Path(sys.argv[sys.argv.index('--body-file') + 1]).read_text(encoding='utf-8')
    except Exception as e:
        body = 'ERR ' + str(e)
record('notify', body=body)
sys.exit(0)
'''

_NPM_SHIM = _COMMON + r'''
a = sys.argv[1:]
if a[:1] == ['--version']:
    record('npm-version')
    if CFG.get('npm_version_fail'):
        sys.exit(1)
    emit('10.0.0')
    sys.exit(0)
if a[:1] == ['ci']:
    n = bump('npmci')
    record('npm-ci')
    if n < CFG.get('npm_ci_fail', 0):
        sys.stderr.write('npm ERR! simulated install failure\n')
        sys.exit(1)
    pathlib.Path('node_modules').mkdir(exist_ok=True)
    sys.exit(0)
record('npm-other')
sys.exit(CFG.get('npm_build_exit', 0))
'''

_GH_SHIM = _COMMON + r'''
a = sys.argv[1:]
if a[:1] == ['--version']:
    record('gh-version')
    emit('gh version 2.0.0')
    sys.exit(0)
if CFG.get('gh_fail'):
    record('gh-fail')
    sys.stderr.write('gh: simulated failure\n')
    sys.exit(1)
if a[:2] == ['run', 'list']:
    record('gh-list')
    origin = os.environ['ORIGIN_DIR']
    sha = subprocess.run(['git', '--git-dir', origin, 'rev-parse', 'main'], capture_output=True,
                         text=True).stdout.strip()
    emit(json.dumps(CFG.get('gh_list', [{'headSha': sha, 'databaseId': 777, 'status': 'in_progress',
                      'conclusion': ''}])))
    sys.exit(0)
if a[:1] == ['api']:
    record('gh-api')
    emit(CFG.get('gh_annotations', ''))
    sys.exit(0)
if a[:2] == ['run', 'view']:
    record('gh-view')
    run_id = a[2] if len(a) > 2 else '777'
    views = CFG.get('gh_views', {})
    if run_id in views:
        emit(json.dumps(views[run_id]))
    elif run_id.isdigit() and int(run_id) in views:
        emit(json.dumps(views[int(run_id)]))
    else:
        emit(json.dumps(CFG.get('gh_view', {'status': 'completed', 'conclusion': 'success',
            'jobs': [{'name': 'pa-test', 'conclusion': 'success'}, {'name': 'vi', 'conclusion': 'success'}]})))
    sys.exit(0)
record('gh-other')
sys.exit(0)
'''


class FlowCase(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='push-flow-test-'))
        self.repo = self.tmp / 'repo'
        self.origin = self.tmp / 'origin'
        self.pa_home = self.tmp / 'pa-home'
        self.jdir = self.tmp / 'journals'
        self.wt_root = self.tmp / 'wt'
        self.shim = self.tmp / 'shims'
        self.lock = self.tmp / 'single-flight.lock'
        self.pin = self.tmp / 'env-pin.json'
        self.shim.mkdir()
        self.pa_home.mkdir()
        self._procs = []
        self._write_shims()
        self.cfg()
        self._init_repos()

    def tearDown(self):
        for p in self._procs:
            try:
                if p.poll() is None:
                    subprocess.run(['taskkill', '/PID', str(p.pid), '/T', '/F'],
                                   capture_output=True) if _IS_WIN else p.kill()
            except Exception:
                pass
        time.sleep(0.2)
        self._rm_tree(self.tmp)

    # ---- fixture -------------------------------------------------------
    @staticmethod
    def _rm_tree(path: Path):
        def _chmod_retry(func, p, _exc):
            os.chmod(p, 0o700)
            func(p)
        if path.exists():
            shutil.rmtree(path, onerror=_chmod_retry)

    def _git(self, *args, cwd=None):
        res = subprocess.run(['git', '-C', str(cwd or self.repo), *args],
                             capture_output=True, text=True)
        if res.returncode != 0:
            self.fail(f'git {" ".join(args)} failed: {res.stderr}')
        return res.stdout.strip()

    def _commit(self, name, text, cwd=None):
        p = Path(cwd or self.repo) / name
        p.write_text(text, encoding='utf-8')
        self._git('add', '-A', cwd=cwd)
        self._git('commit', '-m', text, '--no-gpg-sign', cwd=cwd)
        return self._git('rev-parse', 'HEAD', cwd=cwd)

    def _init_repos(self, synced=False):
        self.origin.mkdir()
        self._git('init', '-b', 'main', '--bare', cwd=self.origin)
        self.repo.mkdir()
        self._git('init', '-b', 'main')
        self._git('config', 'user.email', 'flow-test@example.invalid')
        self._git('config', 'user.name', 'flow-test')
        (self.repo / 'pa').mkdir()
        (self.repo / 'projects' / 'voice-inbox').mkdir(parents=True)
        (self.repo / 'pa' / 'package-lock.json').write_text('{"a":1}\n')
        (self.repo / 'projects' / 'voice-inbox' / 'package-lock.json').write_text('{"b":1}\n')
        self._git('add', '-A')
        self._git('commit', '-m', 'one', '--no-gpg-sign')
        self._git('remote', 'add', 'origin', str(self.origin))
        self._git('push', 'origin', 'main')
        self.sha0 = self._git('rev-parse', 'HEAD')
        self.sha1 = self._commit('f.txt', 'two')
        if synced:
            self._git('push', 'origin', 'main')

    def _write_shims(self):
        for name, src in (('pa_shim', _PA_SHIM), ('gate_shim', _GATE_SHIM),
                          ('notify_shim', _NOTIFY_SHIM), ('npm_shim', _NPM_SHIM),
                          ('gh_shim', _GH_SHIM)):
            (self.shim / f'{name}.py').write_text(src, encoding='utf-8')
        for tool in ('npm', 'gh'):
            (self.shim / f'{tool}.cmd').write_text(
                f'@echo off\r\n"{_PY}" -X utf8 "%~dp0{tool}_shim.py" %*\r\n', encoding='ascii')
            sh = self.shim / tool
            sh.write_text(f'#!/bin/sh\nexec "{_PY}" -X utf8 "$(dirname "$0")/{tool}_shim.py" "$@"\n')
            try:
                sh.chmod(0o755)
            except OSError:
                pass
        # The flow prepends dirname(process.execPath) - the REAL path of node (a symlinked
        # Homebrew/toolcache node resolves into its Cellar) - ahead of the pin unless that
        # dir is already on the pin PATH, where a real npm would shadow the npm shim.
        dirs = [str(self.shim), str(Path(_PY).parent), str(Path(_NODE).parent),
                str(Path(os.path.realpath(_NODE)).parent)]
        git = shutil.which('git')
        if git:
            dirs.append(str(Path(git).parent))
        pin_path = os.pathsep.join(dirs + [os.environ.get('PATH', '')])
        self.pin.write_text(json.dumps({'PATH': pin_path}), encoding='utf-8')

    def cfg(self, **kw):
        base = getattr(self, '_cfg', {})
        base.update(kw)
        self._cfg = base
        (self.shim / 'cfg.json').write_text(json.dumps(base), encoding='utf-8')

    # ---- running -------------------------------------------------------
    def _shim_cmd(self, name):
        return f'"{_PY}" -X utf8 "{self.shim / (name + ".py")}"'

    def _env(self, stripped=False, extra=None):
        seam = {
            'PA_HOME': str(self.pa_home),
            'PA_PUSH_FLOW_REPO': str(self.repo),
            'PA_PUSH_FLOW_JOURNAL_DIR': str(self.jdir),
            'PA_PUSH_FLOW_WT_ROOT': str(self.wt_root),
            'PA_PUSH_FLOW_ENV_PIN': str(self.pin),
            'PA_PUSH_FLOW_SINGLE_FLIGHT': str(self.lock),
            'PA_PUSH_FLOW_NOTIFY_CMD': self._shim_cmd('notify_shim'),
            'PA_PUSH_FLOW_PA_CMD': self._shim_cmd('pa_shim'),
            'PA_PUSH_FLOW_GATE_CMD': self._shim_cmd('gate_shim'),
            'PA_PUSH_FLOW_GH_CMD': self._shim_cmd('gh_shim'),
            'PA_PUSH_FLOW_CAPS': json.dumps({'backoffMs': 50, 'ciPollMs': 100}),
            'SHIM_DIR': str(self.shim),
            'ORIGIN_DIR': str(self.origin),
        }
        if stripped:
            env = {k: os.environ[k] for k in ('SystemRoot', 'windir', 'ComSpec') if k in os.environ}
            env['PATH'] = os.path.join(os.environ.get('SystemRoot', r'C:\Windows'), 'System32')
        else:
            env = {k: v for k, v in os.environ.items()
                   if not k.startswith('PA_PUSH_FLOW_') and k != 'PA_HOME'}
        env.update(seam)
        if extra:
            env.update(extra)
        return env

    def run_flow(self, args=(), stripped=False, extra=None, timeout=240):
        res = subprocess.run([_NODE, str(_SCRIPT), *args], cwd=str(self.tmp),
                             env=self._env(stripped, extra), capture_output=True,
                             text=True, encoding='utf-8', timeout=timeout)
        return res

    def start_flow(self, args=(), extra=None):
        out = open(self.tmp / f'runner-{len(self._procs)}.out', 'w', encoding='utf-8')
        p = subprocess.Popen([_NODE, str(_SCRIPT), *args], cwd=str(self.tmp),
                             env=self._env(False, extra), stdout=out, stderr=subprocess.STDOUT)
        p._outfile = Path(out.name)
        self._procs.append(p)
        return p

    def out_of(self, p):
        return p._outfile.read_text(encoding='utf-8', errors='replace')

    def calls(self, tool=None):
        f = self.shim / 'calls.jsonl'
        if not f.exists():
            return []
        rows = [json.loads(x) for x in f.read_text(encoding='utf-8').splitlines() if x.strip()]
        return [r for r in rows if tool is None or r['tool'] == tool]

    def journals(self):
        out = []
        if self.jdir.exists():
            for f in sorted(self.jdir.glob('pf-*.json')):
                for _ in range(5):
                    try:
                        out.append(json.loads(f.read_text(encoding='utf-8')))
                        break
                    except ValueError:
                        time.sleep(0.1)
        return out

    def journal(self):
        js = self.journals()
        self.assertEqual(len(js), 1, f'expected exactly one journal, got {len(js)}')
        return js[0]

    def origin_main(self):
        return subprocess.run(['git', '--git-dir', str(self.origin), 'rev-parse', 'main'],
                              capture_output=True, text=True).stdout.strip()

    def seed_journal(self, **over):
        self.jdir.mkdir(parents=True, exist_ok=True)
        doc = {'schemaVersion': 1, 'runId': 'pf-20261123-010101-aaaa', 'status': 'running',
               'pid': self._dead_pid(), 'startedAtMs': int(time.time() * 1000) - 3_600_000,
               'heartbeatAtMs': int(time.time() * 1000) - 3_000_000,
               'pinned': {'targetSha': self.sha1, 'originTipAtStart': self.sha0},
               'rerunUsed': False, 'attempts': {}, 'steps': {}, 'ask': None,
               'artifacts': {'gateLog': None, 'judgeLog': None}, 'lastError': None}
        doc.update(over)
        path = self.jdir / f'{doc["runId"]}.json'
        path.write_text(json.dumps(doc), encoding='utf-8')
        return path

    @staticmethod
    def _dead_pid():
        p = subprocess.Popen([_PY, '-c', 'pass'])
        p.wait()
        return p.pid

    def seed_lock(self, pid, at_ms=None, raw=None):
        self.lock.write_text(raw if raw is not None else
                             json.dumps({'pid': pid, 'atMs': at_ms if at_ms is not None
                                         else int(time.time() * 1000)}), encoding='utf-8')

    def wait_for(self, fn, timeout=60, step=0.1):
        end = time.time() + timeout
        while time.time() < end:
            if fn():
                return True
            time.sleep(step)
        return False

    def kill_tree(self, p):
        if _IS_WIN:
            subprocess.run(['taskkill', '/PID', str(p.pid), '/T', '/F'], capture_output=True)
        else:
            p.kill()
        p.wait(timeout=30)

    def assert_no_notify(self):
        self.assertEqual(self.calls('notify'), [], 'a failure night must never page from the runner')

    def mid_run_kill(self):
        """Run 1 of a kill/resume scenario: block the gate on a barrier, kill the
        runner tree while it waits. Returns the journal path left behind."""
        barrier = self.tmp / 'barrier'
        self.cfg(gate_barrier=str(barrier))
        p = self.start_flow()
        self.assertTrue(self.wait_for(lambda: (self.shim / 'gate-started').exists(), 120),
                        'gate never started:\n' + self.out_of(p))
        self.kill_tree(p)
        files = list(self.jdir.glob('pf-*.json'))
        self.assertEqual(len(files), 1)
        self.assertTrue(self.lock.exists(), 'a kill leaves the single-flight lock behind (designed)')
        (self.shim / 'gate-started').unlink()
        barrier.write_text('go')   # released for the resumed run
        return files[0]


class TestFlow(FlowCase):
    # FR1 happy path end-to-end
    def test_fr01_happy_path_pinned_push_one_card_no_lock(self):
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        j = self.journal()
        self.assertEqual(j['status'], 'succeeded')
        self.assertEqual(j['pinned']['targetSha'], self.sha1)
        self.assertEqual(self.origin_main(), self.sha1)
        gate = self.calls('gate')
        self.assertEqual(len(gate), 1)
        self.assertTrue(gate[0]['cwd_is_wt'])
        self.assertEqual(gate[0]['wt_head'], self.sha1)
        self.assertEqual(len(self.calls('judge')), 0)
        notify = self.calls('notify')
        self.assertEqual(len(notify), 1)
        self.assertIn('Nightly push landed ' + self.sha1[:12], ' '.join(notify[0]['argv']))
        self.assertIn('--dedup-key', notify[0]['argv'])
        self.assertIn('push-flow-report', notify[0]['argv'])
        self.assertIn(f'✅ push: pushed {self.sha1[:12]} ("two"), CI green on all 2 legs.', res.stdout)
        builds = [c for c in self.calls('npm-other') if c['argv'][:2] == ['run', 'build']]
        self.assertEqual(len(builds), 1)
        self.assertFalse((self.pa_home / 'blackboard.json').exists(), 'runner must hold no git-workflow lock')
        self.assertFalse(self.lock.exists(), 'single-flight lock released at terminal')
        self.assertTrue((self.jdir / f'{j["runId"]}-gate.log').exists())

    # FR23 (verifier pass 2): a foreign checkout of the shared gate worktree
    # during the gate must NEVER yield a push of the (unvalidated) pinned sha.
    def test_fr23_worktree_swapped_during_gate_is_terminal_no_push(self):
        self.cfg(gate_swap_to=self.sha0)
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        j = self.journal()
        self.assertEqual(j['status'], 'crashed')
        self.assertIn('worktree HEAD', res.stdout)
        self.assertIn('NOT pushed', res.stdout)
        self.assertEqual(self.origin_main(), self.sha0, 'nothing may be pushed')
        self.assertEqual(len(self.calls('gate')), 1, 'the swapped tree is never re-gated')
        self.assert_no_notify()
        self.assertFalse(self.lock.exists())

    # FR24 (verifier pass 2): a reused gate worktree carrying a tracked-file
    # modification is force-cleaned — the gate never validates dirty bytes.
    def test_fr24_reused_worktree_with_dirty_tracked_file_is_cleaned(self):
        self.wt_root.mkdir(parents=True)
        # git prints the REAL path (tmp may sit behind a junction); the runner's
        # registered-check compares against the seam path, so use the real one.
        self.wt_root = Path(os.path.realpath(self.wt_root))
        wt = self.wt_root / 'gate-push'
        self._git('worktree', 'add', '--detach', str(wt), self.sha0)
        (wt / 'pa' / 'package-lock.json').write_text('{"dirty":true}'+chr(10), encoding='utf-8')
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        j = self.journal()
        self.assertEqual(j['status'], 'succeeded')
        self.assertEqual(j['steps']['worktree']['verdict'], 'reused', 'the w1 reuse path must be the one exercised')
        gate = self.calls('gate')
        self.assertEqual(len(gate), 1)
        self.assertEqual(gate[0]['wt_head'], self.sha1)
        self.assertEqual(gate[0]['wt_dirty'], '', 'the gate saw a dirty tracked tree')

    # FR2 pinned push ignores later HEAD movement
    def test_fr02_pinned_push_ignores_head_movement(self):
        path = self.seed_journal()
        sha2 = self._commit('g.txt', 'three')   # HEAD moves AFTER the pin
        self.assertNotEqual(sha2, self.sha1)
        res = self.run_flow(['--resume', str(path)])
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(self.journal()['status'], 'succeeded')
        self.assertEqual(self.origin_main(), self.sha1, 'only the PINNED sha may ship')
        self.assertEqual(self.calls('gate')[0]['wt_head'], self.sha1)

    # FR3 nothing-to-push terminal
    def test_fr03_nothing_to_push(self):
        self._rm_tree(self.origin)
        self._rm_tree(self.repo)
        self._init_repos(synced=True)
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(self.journal()['status'], 'nothing-to-push')
        self.assertEqual(self.calls('gate') + self.calls('pa-range'), [])
        self.assert_no_notify()

    # FR4 red -> judgment -> fix commit -> re-pin -> rerun -> success
    def test_fr04_red_judgment_fix_repin_rerun(self):
        self.cfg(gate=[{'exit': 10, 'out': 'gate: pa-tests FAILED (exit 10) — journal updated\nGATE_EXIT=10'},
                       {'exit': 0, 'out': 'GATE_EXIT=0'}],
                 judge={'commit': True, 'out': 'judgment: fixed it'})
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        j = self.journal()
        head = self._git('rev-parse', 'HEAD')
        self.assertNotEqual(head, self.sha1)
        self.assertEqual(j['status'], 'succeeded')
        self.assertTrue(j['rerunUsed'])
        self.assertEqual(j['pinned']['targetSha'], head)
        self.assertEqual(self.origin_main(), head)
        judge = self.calls('judge')
        self.assertEqual(len(judge), 1, 'exactly ONE judgment spawn')
        self.assertEqual(Path(judge[0]['journal_env']).name, f'{j["runId"]}.json')
        self.assertEqual(len(self.calls('gate')), 2)
        self.assertIn('judgment: fixed it', res.stdout)

    # FR5 red -> defer: terminal failed, M1 relayed, no runner-composed asked line
    def test_fr05_red_defer_relays_m1_no_runner_ask_line(self):
        ask = {'to': 'claude@owner#1', 'token': 'pgsh-abc', 'deadline': '2026-11-23T20:00:00Z', 'paths': 2}
        m1 = '⚠️ push: asked claude@owner#1 to fix 2 gate path(s); deferred to tomorrow — NOT pushed.'
        self.cfg(gate=[{'exit': 10, 'out': 'gate: pa-tests FAILED (exit 10)\nGATE_EXIT=10'}],
                 judge={'out': 'ASK-SENT: ' + json.dumps(ask) + '\n' + m1})
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        j = self.journal()
        self.assertEqual(j['status'], 'failed')
        self.assertEqual(j['ask'], ask)
        self.assertEqual(res.stdout.count(m1), 1)
        self.assertIn('ASK-SENT: ', res.stdout)
        self.assertNotIn('the gate re-run still failed', res.stdout)
        self.assertEqual(self.origin_main(), self.sha0)
        self.assert_no_notify()

    # FR6 seeded rerunUsed + red: M2 composed from journal.ask, no judge spawn
    def test_fr06_second_red_composes_m2_from_journal_ask(self):
        ask = {'to': 'claude@owner#1', 'token': 'pgsh-abc', 'deadline': '2026-11-23T20:00:00Z', 'paths': 2}
        path = self.seed_journal(rerunUsed=True, ask=ask)
        self.cfg(gate=[{'exit': 10, 'out': 'gate: pa-tests FAILED (exit 10)\nGATE_EXIT=10'}])
        res = self.run_flow(['--resume', str(path)])
        self.assertEqual(res.returncode, 0, res.stderr)
        want = ('⚠️ push: asked claude@owner#1 to fix 2 gate path(s) (deadline 2026-11-23T20:00:00Z); '
                'the gate re-run still failed — NOT pushed.')
        self.assertIn(want, res.stdout)
        self.assertEqual(self.calls('judge'), [])
        self.assertEqual(self.journal()['status'], 'failed')
        self.assert_no_notify()

    # FR7 stripped-env can-fail: red without buildChildEnv
    def test_fr07_stripped_environment_gets_pin_path_and_computed_appdata(self):
        res = self.run_flow(stripped=True)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(self.journal()['status'], 'succeeded', res.stdout)
        env = self.calls('gate')[0]['env']
        path = env.get('PATH') or env.get('Path') or ''
        self.assertIn(str(self.shim), path, 'pin PATH must reach the child')
        self.assertTrue((env.get('APPDATA') or '').replace('/', '\\').endswith('AppData\\Roaming'),
                        f'APPDATA must be computed, got {env.get("APPDATA")!r}')
        self.assertTrue(env.get('USERPROFILE'))

    # FR8 install retries
    def test_fr08a_install_two_failures_then_green(self):
        self.cfg(npm_ci_fail=2)
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        j = self.journal()
        self.assertEqual(j['status'], 'succeeded')
        self.assertEqual(j['attempts']['install'], 3)
        self.assertEqual(self.origin_main(), self.sha1)

    def test_fr08b_install_three_failures_crashes(self):
        self.cfg(npm_ci_fail=3)
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(self.journal()['status'], 'crashed')
        self.assertIn('⚠️ push: flow crashed at install —', res.stdout)
        self.assertEqual(self.calls('gate'), [])
        self.assertEqual(self.origin_main(), self.sha0)

    # FR9 gate transient (no GATE_EXIT printed) retries once
    def test_fr09_gate_without_gate_exit_is_transient(self):
        self.cfg(gate=[{'exit': 1, 'out': 'killed by the OOM reaper'},
                       {'exit': 0, 'out': 'GATE_EXIT=0'}])
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(len(self.calls('gate')), 2)
        self.assertEqual(self.calls('judge'), [])
        self.assertEqual(self.journal()['status'], 'succeeded')

    # FR10 range FAIL relay + terminal before any worktree step
    def test_fr10_range_fail_relayed_terminal_before_worktree(self):
        out = ('2 pushed file(s) reverted to pre-range history:\n'
               '  pa/a.ts  (matches abc123456789; range base def123456789)\n')
        self.cfg(range={'exit': 1, 'out': out})
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn('pa/a.ts  (matches abc123456789', res.stdout)
        self.assertIn('⚠️ push: drift gate failed — NOT pushed.', res.stdout)
        self.assertFalse((self.wt_root / 'gate-push').exists())
        self.assertEqual(self.calls('pa-live'), [])
        self.assertEqual(self.journal()['status'], 'failed')
        self.assert_no_notify()

    # FR11 live-scan error fail-closed
    def test_fr11_live_scan_error_fails_closed(self):
        self.cfg(live={'exit': 1, 'out': 'pa reconcile: boom went the scan'})
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn('⚠️ push: drift WARN scan itself failed — boom went the scan — NOT pushed.', res.stdout)
        self.assertEqual(len(self.calls('pa-live')), 3)
        self.assertFalse((self.wt_root / 'gate-push').exists())
        self.assertEqual(self.journal()['status'], 'failed')

    # FR12 disk floor line
    def test_fr12_disk_floor(self):
        res = self.run_flow(extra={'PA_PUSH_FLOW_CAPS': json.dumps(
            {'backoffMs': 50, 'diskFloorGb': 999999999})})
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertRegex(res.stdout, r'⚠️ push: C: critically low on space \([\d.]+GB\) — gate skipped, '
                                     r'needs cleanup \(stale C:/wt/\* worktrees, C:/wt/tmp sweep\) before '
                                     r'a reliable verdict is possible\.')
        self.assertEqual(self.calls('pa-range'), [])
        self.assertEqual(self.journal()['status'], 'failed')

    # FR13 resume skip-by-key after a REAL mid-run kill
    def test_fr13_resume_skips_done_steps_by_key(self):
        path = self.mid_run_kill()
        before = json.loads(path.read_text(encoding='utf-8'))
        self.assertEqual(before['steps']['install']['status'], 'done')
        self.assertEqual(len(self.calls('pa-range')), 1)
        ci_before = len(self.calls('npm-ci'))
        self.assertEqual(ci_before, 2)
        res = self.run_flow(['--resume', str(path)])
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        after = json.loads(path.read_text(encoding='utf-8'))
        self.assertEqual(after['status'], 'succeeded')
        self.assertEqual(len(self.calls('pa-range')), 1, 'drift-range must be skipped on key match')
        self.assertEqual(len(self.calls('npm-ci')), ci_before, 'install must be skipped on key match')
        self.assertEqual(after['steps']['worktree']['completedAtMs'],
                         before['steps']['worktree']['completedAtMs'], 'worktree skipped')
        self.assertEqual(len(self.calls('gate')), 2)
        self.assertEqual(self.origin_main(), self.sha1)
        self.assertFalse(self.lock.exists())

    # FR27 resume-kill cap: a step already interrupted budget+3 times is not re-run
    def test_fr27_resume_kill_cap_stops_flow_without_running_gate(self):
        path = self.seed_journal(attempts={'gate': 5})   # gate budget = RETRIES 1 + 1 = 2; 2 + 3 = 5
        res = self.run_flow(['--resume', str(path)])
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn('⚠️ push: local gate run gave up — the gate step was interrupted 5 times '
                      '(the machine kept killing it); nothing was pushed tonight.', res.stdout)
        j = json.loads(path.read_text(encoding='utf-8'))
        self.assertEqual(j['status'], 'failed')
        self.assertEqual(j['attempts']['gate'], 5, 'the cap Stop must not increment attempts')
        self.assertEqual(self.calls('gate'), [], 'gate must NOT be invoked')
        self.assertEqual(self.origin_main(), self.sha0, 'nothing pushed')
        self.assertFalse(self.lock.exists())
        self.assert_no_notify()

    # FR27b one short of the cap: the step still runs
    def test_fr27b_below_cap_step_runs_normally(self):
        path = self.seed_journal(attempts={'gate': 4})
        res = self.run_flow(['--resume', str(path)])
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertNotIn('gave up', res.stdout)
        self.assertEqual(len(self.calls('gate')), 1)
        self.assertEqual(json.loads(path.read_text(encoding='utf-8'))['status'], 'succeeded')
        self.assertEqual(self.origin_main(), self.sha1)

    # FR27c post-push steps are exempt: a ci attempts count over the cap never fails a landed push
    def test_fr27c_post_push_steps_exempt_from_cap(self):
        path = self.seed_journal(attempts={'ci': 50, 'push': 50, 'report': 50})
        res = self.run_flow(['--resume', str(path)])
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertNotIn('gave up', res.stdout)
        self.assertEqual(json.loads(path.read_text(encoding='utf-8'))['status'], 'succeeded')
        self.assertEqual(self.origin_main(), self.sha1)

    # FR14 resume re-runs when a key changed (origin tip moved)
    def test_fr14_resume_reruns_when_origin_tip_moved(self):
        sha2 = self._commit('g.txt', 'three')
        path = self.mid_run_kill()
        self.assertEqual(json.loads(path.read_text(encoding='utf-8'))['pinned']['targetSha'], sha2)
        self._git('push', 'origin', f'{self.sha1}:refs/heads/main')   # origin tip moved (fast-forward)
        res = self.run_flow(['--resume', str(path)])
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(len(self.calls('pa-range')), 2, 'moved origin tip must re-run the range scan')
        self.assertEqual(json.loads(path.read_text(encoding='utf-8'))['status'], 'succeeded')
        self.assertEqual(self.origin_main(), sha2)

    # FR15 double-spawn guard: fresh heartbeat from another live pid
    def test_fr15_double_spawn_guard_silent(self):
        path = self.seed_journal(pid=os.getpid(), heartbeatAtMs=int(time.time() * 1000))
        raw = path.read_text(encoding='utf-8')
        res = self.run_flow(['--resume', str(path)])
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(res.stdout.strip(), '')
        self.assertEqual(self.calls(), [])
        self.assertEqual(path.read_text(encoding='utf-8'), raw)

    # FR16 ci failure marker with derived URL
    def test_fr16_ci_failure_marker_and_url(self):
        self.cfg(gh_view={'status': 'completed', 'conclusion': 'failure', 'jobs': [
            {'name': 'vi', 'conclusion': 'success'},
            {'name': 'pa-test', 'conclusion': 'failure',
             'steps': [{'name': 'Run tests', 'conclusion': 'failure'}]}]})
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn(f'⚠️ push: pushed {self.sha1[:12]}, but CI failed — pa-test: Run tests. '
                      'actions run 777', res.stdout)  # fixture origin is a local bare repo (no github slug) - the run id still surfaces
        self.assertEqual(self.origin_main(), self.sha1)
        self.assertEqual(self.journal()['status'], 'failed')
        self.assert_no_notify()

    # FR26 billing-blocked CI (zero-step failed jobs + billing annotation) is not a CI failure
    def test_fr26_billing_blocked_ci_is_info_not_failure(self):
        self.cfg(gh_view={'status': 'completed', 'conclusion': 'failure', 'jobs': [
            {'name': 'Detect affected paths', 'conclusion': 'failure', 'databaseId': 4242, 'steps': []}]},
            gh_annotations='The job was not started because recent account payments have failed '
                           "or your spending limit needs to be increased. Please check the 'Billing & plans' section")
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn('CI did not run — GitHub Actions is blocked by account billing', res.stdout)
        self.assertNotIn('CI failed', res.stdout)
        self.assertEqual(self.origin_main(), self.sha1)
        self.assertNotEqual(self.journal()['status'], 'failed')

    # FR26b zero-step jobs with an unrelated annotation still page as ci failed
    def test_fr26b_zero_step_unrelated_annotation_still_fails(self):
        self.cfg(gh_view={'status': 'completed', 'conclusion': 'failure', 'jobs': [
            {'name': 'Detect affected paths', 'conclusion': 'failure', 'databaseId': 4242, 'steps': []}]},
            gh_annotations='runner lost')
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn('but CI failed', res.stdout)
        self.assertEqual(self.journal()['status'], 'failed')

    # FR28 multi-run CI: skipped run + billing-blocked run detects billing across runs
    def test_fr28_multi_run_ci_skipped_and_billing_blocked(self):
        self.cfg(
            gh_list=[
                {'headSha': self.sha1, 'databaseId': 888, 'status': 'completed', 'conclusion': 'skipped'},
                {'headSha': self.sha1, 'databaseId': 777, 'status': 'completed', 'conclusion': 'failure'},
            ],
            gh_views={
                '888': {'status': 'completed', 'conclusion': 'skipped', 'jobs': [
                    {'name': 'PII scan', 'conclusion': 'skipped', 'steps': []}]},
                '777': {'status': 'completed', 'conclusion': 'failure', 'jobs': [
                    {'name': 'Detect affected paths', 'conclusion': 'failure', 'databaseId': 4242, 'steps': []}]},
            },
            gh_annotations='The job was not started because recent account payments have failed '
                           "or your spending limit needs to be increased. Please check the 'Billing & plans' section",
        )
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn('CI did not run — GitHub Actions is blocked by account billing', res.stdout)
        self.assertNotIn('unknown leg', res.stdout)
        self.assertNotIn('CI failed', res.stdout)
        self.assertIn('actions run 777', res.stdout)
        self.assertEqual(self.origin_main(), self.sha1)
        self.assertEqual(self.journal()['status'], 'succeeded')

    # FR28b multi-run CI: skipped run + real failure reports real failure on the failing run
    def test_fr28b_multi_run_ci_skipped_and_real_failure(self):
        self.cfg(
            gh_list=[
                {'headSha': self.sha1, 'databaseId': 888, 'status': 'completed', 'conclusion': 'skipped'},
                {'headSha': self.sha1, 'databaseId': 777, 'status': 'completed', 'conclusion': 'failure'},
            ],
            gh_views={
                '888': {'status': 'completed', 'conclusion': 'skipped', 'jobs': [
                    {'name': 'PII scan', 'conclusion': 'skipped', 'steps': []}]},
                '777': {'status': 'completed', 'conclusion': 'failure', 'jobs': [
                    {'name': 'Detect affected paths', 'conclusion': 'failure', 'databaseId': 4242,
                     'steps': [{'name': 'Find paths', 'conclusion': 'failure'}]}]},
            },
        )
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn('but CI failed — Detect affected paths: Find paths. actions run 777', res.stdout)
        self.assertNotIn('unknown leg', res.stdout)
        self.assertEqual(self.journal()['status'], 'failed')

    # FR28c multi-run CI: skipped run + success run reports green
    def test_fr28c_multi_run_ci_skipped_and_success(self):
        self.cfg(
            gh_list=[
                {'headSha': self.sha1, 'databaseId': 888, 'status': 'completed', 'conclusion': 'skipped'},
                {'headSha': self.sha1, 'databaseId': 777, 'status': 'completed', 'conclusion': 'success'},
            ],
            gh_views={
                '888': {'status': 'completed', 'conclusion': 'skipped', 'jobs': [
                    {'name': 'PII scan', 'conclusion': 'skipped', 'steps': []}]},
                '777': {'status': 'completed', 'conclusion': 'success', 'jobs': [
                    {'name': 'pa-test', 'conclusion': 'success'}, {'name': 'vi', 'conclusion': 'success'}]},
            },
        )
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn('CI green on all 2 legs', res.stdout)
        self.assertIn('actions run 777', res.stdout)
        self.assertEqual(self.journal()['status'], 'succeeded')

    # FR28d multi-run CI: only a skipped run so far is NOT a green verdict — keep polling,
    # the cap degrades to "unverified" (never green, never ci-failed)
    def test_fr28d_only_skipped_runs_stay_unverified(self):
        self.cfg(
            gh_list=[{'headSha': self.sha1, 'databaseId': 888, 'status': 'completed',
                      'conclusion': 'skipped'}],
            gh_views={'888': {'status': 'completed', 'conclusion': 'skipped', 'jobs': [
                {'name': 'PII scan', 'conclusion': 'skipped', 'steps': []}]}},
        )
        res = self.run_flow(extra={'PA_PUSH_FLOW_CAPS': json.dumps(
            {'backoffMs': 50, 'ciPollMs': 100, 'ci': 1500})})
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn('CI verdict unverified tonight', res.stdout)
        self.assertNotIn('CI green', res.stdout)
        self.assertNotIn('but CI failed', res.stdout)
        self.assertEqual(self.journal()['status'], 'succeeded')

    # FR17 ci cap: info line + terminal succeeded
    def test_fr17_ci_cap_unverified_but_succeeded(self):
        self.cfg(gh_view={'status': 'in_progress', 'conclusion': '', 'jobs': []})
        res = self.run_flow(extra={'PA_PUSH_FLOW_CAPS': json.dumps(
            {'backoffMs': 50, 'ciPollMs': 100, 'ci': 1500})})
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertRegex(res.stdout, r'ℹ️ push: CI still running after \d+s — landed '
                         + self.sha1[:12] + r'; CI verdict unverified tonight\.')
        self.assertEqual(self.journal()['status'], 'succeeded')

    # FR18 push rejected -> diverged marker
    def test_fr18_rejected_push_diverged_marker(self):
        other = self.tmp / 'other'
        subprocess.run(['git', 'clone', '-q', str(self.origin), str(other)], check=True)
        subprocess.run(['git', '-C', str(other), 'config', 'user.email', 'o@example.invalid'])
        subprocess.run(['git', '-C', str(other), 'config', 'user.name', 'o'])
        theirs = self._commit('theirs.txt', 'theirs', cwd=other)
        self._git('-C', str(other), 'push', 'origin', 'main', cwd=other)
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn('⚠️ push: rejected — remote has diverged. Needs manual resolution.', res.stdout)
        self.assertEqual(self.origin_main(), theirs)
        self.assertEqual(self.journal()['status'], 'failed')

    # FR19 a failure night makes ZERO notify calls
    def test_fr19_failure_night_zero_notify_calls(self):
        self.cfg(gate=[{'exit': 10, 'out': 'gate: pa-tests FAILED (exit 10)\nGATE_EXIT=10'}],
                 judge={'out': '⚠️ push: local pa tests failed — NOT pushed. nothing fixable.'})
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(self.journal()['status'], 'failed')
        self.assert_no_notify()

    # FR20 env probe failure fails fast, naming the tool
    def test_fr20_env_probe_failure_names_tool(self):
        self.cfg(npm_version_fail=True)
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn('⚠️ push: flow crashed at env — npm not runnable under the built environment', res.stdout)
        self.assertEqual(self.journal()['status'], 'crashed')
        self.assertEqual(self.calls('pa-range'), [])

    # FR21 single-flight
    def test_fr21a_live_lock_second_instance_exits_instantly(self):
        self.seed_lock(os.getpid())
        raw = self.lock.read_text(encoding='utf-8')
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(res.stdout.strip(), SKIP_LINE.format(pid=os.getpid()))
        self.assertEqual(self.journals(), [])
        self.assertEqual(self.calls(), [])
        self.assertEqual(self.lock.read_text(encoding='utf-8'), raw)

    def test_fr21b_true_concurrency_exactly_one_reaches_terminal(self):
        barrier = self.tmp / 'barrier'
        self.cfg(gate_barrier=str(barrier))
        a = self.start_flow()
        b = self.start_flow()
        done = self.wait_for(lambda: a.poll() is not None or b.poll() is not None, 90)
        self.assertTrue(done, 'neither instance exited while the gate was held — both proceeded')
        loser, winner = (a, b) if a.poll() is not None else (b, a)
        self.assertEqual(loser.returncode, 0)
        self.assertRegex(self.out_of(loser).strip(), r'^single-flight: run already active \(pid \d+\)$')
        barrier.write_text('go')
        self.assertEqual(winner.wait(timeout=180), 0, self.out_of(winner))
        j = self.journal()
        self.assertEqual(j['status'], 'succeeded')
        self.assertEqual(len(self.calls('gate')), 1)
        self.assertEqual(len(self.calls('notify')), 1)

    def test_fr21c_dead_pid_lock_removed_and_proceeds(self):
        self.seed_lock(self._dead_pid())
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(self.journal()['status'], 'succeeded')
        self.assertFalse(self.lock.exists())

    def test_fr21d_aged_out_holder_treated_stale_live_and_dead(self):
        old = int(time.time() * 1000) - 3_600_000
        for pid in (os.getpid(), self._dead_pid()):
            for f in list(self.jdir.glob('*')) if self.jdir.exists() else []:
                f.unlink()
            self.seed_lock(pid, at_ms=old)
            res = self.run_flow(extra={'PA_PUSH_FLOW_LOCK_MAX_AGE_MS': '60000',
                                       'PA_PUSH_FLOW_CAPS': json.dumps({'backoffMs': 50, 'ciPollMs': 100})})
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertNotIn('single-flight', res.stdout)
            self.assertTrue(any(j['status'] in ('succeeded', 'nothing-to-push') for j in self.journals()))
            self._git('push', '-f', 'origin', f'{self.sha0}:refs/heads/main')   # re-arm for round 2

    def test_fr21e_garbage_lock_is_stale(self):
        self.seed_lock(0, raw='this is not json')
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(self.journal()['status'], 'succeeded')

    # heartbeat (spec §4.1: in-process interval rewrites heartbeatAtMs only)
    def test_fr22_heartbeat_advances_while_running(self):
        barrier = self.tmp / 'barrier'
        self.cfg(gate_barrier=str(barrier))
        p = self.start_flow(extra={'PA_PUSH_FLOW_HEARTBEAT_MS': '150'})
        self.assertTrue(self.wait_for(lambda: (self.shim / 'gate-started').exists(), 120), self.out_of(p))
        first = self.journal()['heartbeatAtMs']
        self.assertTrue(self.wait_for(lambda: self.journals() and self.journals()[0]['heartbeatAtMs'] > first, 10),
                        'heartbeatAtMs never advanced')
        self.assertEqual(self.journals()[0]['status'], 'running')
        self.assertEqual(self.journals()[0]['pid'], p.pid)
        barrier.write_text('go')
        self.assertEqual(p.wait(timeout=180), 0)
        self.assertEqual(self.journal()['status'], 'succeeded')

    # FR25: detached launches inherit a PATH with Git cmd but not Git usr/bin, so WSL's
    # System32 bash.exe wins; buildChildEnv must put Git's bash first.
    @unittest.skipUnless(_IS_WIN, 'win32 PATH composition')
    def test_fr25_child_env_resolves_git_bash_not_wsl_bash(self):
        git = shutil.which('git')
        self.assertTrue(git, 'git must be on PATH for this test')
        git_dir = str(Path(git).parent)
        sysroot = os.environ.get('SystemRoot', 'C:\\Windows')
        minimal = os.pathsep.join([git_dir, os.path.join(sysroot, 'System32')])
        probe = (
            "import {buildChildEnv} from %s;"
            "const e=buildChildEnv({PATH:%s,SystemRoot:%s,PA_HOME:%s},null,{});"
            "process.stdout.write(JSON.stringify(e.PATH||e.Path));"
        ) % (json.dumps(_SCRIPT.resolve().as_uri()), json.dumps(minimal),
             json.dumps(sysroot), json.dumps(str(self.pa_home)))
        r = subprocess.run([_NODE, '--input-type=module', '-e', probe],
                           capture_output=True, text=True, timeout=120)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        path = json.loads(r.stdout)
        entries = [e.lower().rstrip('\\/') for e in path.split(os.pathsep)]
        sys32 = os.path.join(sysroot, 'System32').lower()
        self.assertIn(sys32, entries)
        usr = [i for i, e in enumerate(entries) if e.replace('/', '\\').endswith('usr\\bin')]
        self.assertTrue(usr, 'Git usr/bin missing from PATH: ' + path)
        self.assertLess(usr[0], entries.index(sys32), 'Git bash must precede System32 (WSL bash)')
        # executed probe: the bash this env resolves is Git's MSYS bash, not WSL's
        env = dict(os.environ, PATH=path)
        b = subprocess.run('bash -c "uname -s"', shell=True, env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(b.returncode, 0, b.stdout + b.stderr)
        self.assertTrue(b.stdout.strip().upper().startswith(('MINGW', 'MSYS')), 'got %r' % b.stdout)


if __name__ == '__main__':
    unittest.main()
