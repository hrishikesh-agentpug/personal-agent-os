"""Unit tests for pa/scripts/push-flow-run.mjs (pdur wave WP-A 2026-11-23; rebuilt for the
machine-branch / merge-branch release flow, branch-merge-flow WP-16, 2026-12-05).

The deterministic nightly runner: per-run journal (tmp+rename + heartbeat), commit pinned by sha,
explicit child environment, process-level single-flight, the release steps of build-spec 2.8 and the
DEGENERATE release (today's gated push minus the judge). The fix loop and the real flow verbs are
covered end to end by pa/tests/flow-e4-nightly-fix.e2e.test.ts and flow-e5-supervision.e2e.test.ts;
this file covers the power step (battery and AC), the degenerate release (M pushed to origin main,
no ledger, lock or status write), precheck outcomes and the shared steps.

HERMETIC: a throwaway working repo + local BARE origin (no network); the pa /
gate / gh / notify / npm children are recording python shims injected through
the PA_PUSH_FLOW_* seams (shim dir on the pinned PATH); journal dir, worktree
root, env pin, single-flight lock and PA_HOME are all temp. The real push, the
real ~/.pa, the wt checkout and the real `pa run push` are NEVER touched.

Run: python -m unittest discover -s pa/scripts/tests -p "test_push_flow_run.py" -v
"""
import datetime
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
if a[:3] == ['flow', 'config', '--json']:
    record('pa-flow-config')
    emit(json.dumps(CFG['config']))
    sys.exit(0)
if a[:2] == ['flow', 'lock']:
    record('pa-flow-lock', verb=a[2] if len(a) > 2 else '')
    if a[2:3] == ['acquire'] and CFG.get('lock_exit'):
        emit('FLOW LOCK BUSY holder=other pid=1')
        sys.exit(9)
    emit('FLOW LOCK OK')
    sys.exit(0)
if a[:2] == ['flow', 'status']:
    record('pa-flow-status', phase=a[a.index('--phase') + 1] if '--phase' in a else '')
    emit('FLOW STATUS SET machine=mac phase=x')
    sys.exit(0)
if a[:2] == ['flow', 'privacy-check']:
    record('pa-flow-privacy')
    emit(CFG.get('privacy_line', 'FLOW PRIVACY CLEAN commits=1'))
    sys.exit(0)
if a[:2] == ['flow', 'promote']:
    record('pa-flow-promote', to=a[a.index('--to') + 1], expect=a[a.index('--expect') + 1])
    to = a[a.index('--to') + 1]
    subprocess.run(['git', 'push', 'public', to + ':refs/heads/main'], check=True, capture_output=True)
    emit('FLOW PROMOTE PROMOTED release=%s..%s' % (a[a.index('--expect') + 1][:12], to[:12]))
    sys.exit(0)
if a[:2] == ['run', 'release-fix']:
    record('pa-release-fix')
    emit('FIX GAVE-UP not in this suite')
    sys.exit(0)
if a[:2] == ['update', '--from']:
    record('pa-update-from', which=a[2] if len(a) > 2 else '')
    emit(CFG.get('pullback_line', 'UPDATE FROM release DONE'))
    sys.exit(0)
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
      env={k: os.environ.get(k) for k in ('PATH', 'Path', 'APPDATA', 'USERPROFILE', 'TEMP', 'PA_PYTHON', 'PA_GATE_FULL', 'PA_GATE_SHA', 'PA_GATE_BASE')})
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
if a[:2] == ['auth', 'status']:
    record('gh-auth', argv=a)
    sys.exit(CFG.get('gh_auth_exit', 0))
if CFG.get('gh_fail'):
    record('gh-fail')
    sys.stderr.write('gh: simulated failure\n')
    sys.exit(1)
if a[:2] == ['run', 'list']:
    record('gh-list', argv=a)
    emit(json.dumps(CFG.get('gh_list', [{'name': 'CI', 'status': 'completed', 'conclusion': 'success',
                                         'databaseId': 777}])))
    sys.exit(0)
if a[:1] == ['api']:
    record('gh-api')
    emit(CFG.get('gh_annotations', ''))
    sys.exit(0)
if a[:2] == ['run', 'rerun']:
    record('gh-rerun', argv=a)
    sys.exit(0)
if a[:2] == ['run', 'view']:
    record('gh-view')
    run_id = a[2] if len(a) > 2 else '777'
    views = CFG.get('gh_views', {})
    emit(json.dumps(views.get(run_id, CFG.get('gh_view', {'jobs': []}))))
    sys.exit(0)
record('gh-other')
sys.exit(0)
'''

# A python wrapper: the flow runs `<python_bin> scan_verdict.py ...` and `<python_bin> --version`.
_PY_WRAPPER = _COMMON + r'''
a = sys.argv[1:]
if a and a[0].endswith('scan_verdict.py'):
    record('scan-verdict', argv=a)
    emit(CFG.get('scan_out', 'SCAN CLEAN'))
    sys.exit(CFG.get('scan_exit', 0))
print('Python 3.12.0')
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
        self.set_config()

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
        (self.shim / 'flowpy_shim.py').write_text(_PY_WRAPPER, encoding='utf-8')
        (self.shim / 'flowpy.cmd').write_text(
            f'@echo off\r\n"{_PY}" -X utf8 "%~dp0flowpy_shim.py" %*\r\n', encoding='ascii')
        fp = self.shim / 'flowpy'
        fp.write_text(f'#!/bin/sh\nexec "{_PY}" -X utf8 "$(dirname "$0")/flowpy_shim.py" "$@"\n')
        try:
            fp.chmod(0o755)
        except OSError:
            pass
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

    def flow_python(self):
        return str(self.shim / ('flowpy.cmd' if _IS_WIN else 'flowpy'))

    def set_config(self, non_degenerate=False, flow=None, refs=None):
        """The answer of the pa shim's `flow config --json`."""
        if non_degenerate:
            r = {'machine': 'mac', 'private_remote': 'private', 'machine_branch': 'mac',
                 'public_remote': 'public', 'merge_branch': 'merge', 'release_branch': 'main'}
        else:
            r = {'machine': 'main', 'private_remote': 'origin', 'machine_branch': 'main',
                 'public_remote': 'origin', 'merge_branch': 'main', 'release_branch': 'main'}
        r.update(refs or {})
        f = {'python_bin': self.flow_python(), 'disk_floor_gb': 0.001, 'public_repo': 'owner/name',
             'public_identity': {'name': 'flow-test', 'email': 'flow-test@example.invalid'}}
        if non_degenerate:
            f['publisher_clone'] = str(self.publisher)
        f.update(flow or {})
        self.cfg(config={'refs': r, 'flow': f, 'degenerate': not non_degenerate,
                         'paHome': str(self.pa_home), 'trunk': str(self.repo)})

    def init_public(self):
        """A bare `public` repo (release branch `main` at sha0, merge branch `merge` at sha1) and a
        publisher clone with the remote `public`; the trunk gets the remote `public`."""
        self.public = self.tmp / 'public'
        self.public.mkdir()
        self._git('init', '-b', 'main', '--bare', cwd=self.public)
        self._git('push', str(self.public), f'{self.sha0}:refs/heads/main', f'{self.sha1}:refs/heads/merge')
        self._git('remote', 'add', 'public', str(self.public))
        self.publisher = self.tmp / 'publisher.git'
        subprocess.run(['git', 'clone', '-q', '--bare', str(self.public), str(self.publisher)], check=True)
        self._git('remote', 'add', 'public', str(self.public), cwd=self.publisher)

    def public_ref(self, branch):
        return subprocess.run(['git', '--git-dir', str(self.public), 'rev-parse', f'refs/heads/{branch}'],
                              capture_output=True, text=True).stdout.strip()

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
            'PA_PUSH_FLOW_POWER_CMD': f'{_PY} -c "print(\\"Now drawing from \'AC Power\'\\")"',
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
                    except FileNotFoundError:
                        break  # replaced or removed between glob and read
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




def _last(res):
    lines = [l for l in res.stdout.splitlines() if l.strip()]
    return lines[-1] if lines else ''


class TestDegenerateRelease(FlowCase):
    """The degenerate ref map: today's gated push minus the judge. M = trunk tip, R = origin/main,
    regex-only privacy, a plain `git push origin M:main`; no ledger, lock or status write."""

    def flow_calls(self):
        return [c for c in self.calls() if c['tool'].startswith('pa-flow-') and c['tool'] != 'pa-flow-config']

    def test_fr01_degenerate_release_pushes_m_to_origin_main_and_writes_no_flow_state(self):
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        j = self.journal()
        self.assertEqual(j['status'], 'succeeded')
        self.assertEqual(j['pinned']['targetSha'], self.sha1)
        self.assertEqual(self.origin_main(), self.sha1)
        self.assertEqual(_last(res), f'RELEASE PROMOTED release={self.sha0[:12]}..{self.sha1[:12]} pullback=none')
        self.assertEqual(self.flow_calls(), [])
        self.assertEqual(self.calls('pa-update-from'), [])
        self.assertFalse((self.pa_home / 'flow').exists(), 'no flow state dir (ledger, lock, nights) is created')
        gate = self.calls('gate')
        self.assertEqual(len(gate), 1)
        self.assertTrue(gate[0]['cwd_is_wt'])
        self.assertEqual(gate[0]['wt_head'], self.sha1)
        self.assertEqual(gate[0]['env']['PA_PYTHON'], self.flow_python())
        self.assertEqual(gate[0]['env']['PA_GATE_SHA'], self.sha1)
        sv = self.calls('scan-verdict')
        self.assertEqual(len(sv), 1)
        self.assertIn('--regex-only', sv[0]['argv'])
        self.assertEqual(sv[0]['argv'][sv[0]['argv'].index('--commit') + 1], self.sha1)
        notify = self.calls('notify')
        self.assertEqual(len(notify), 1)
        self.assertIn('Nightly push landed ' + self.sha1[:12], json.dumps(notify[0]))
        builds = [c for c in self.calls('npm-other')]
        self.assertEqual(builds, [], 'the refresh step is gone')
        self.assertFalse(self.lock.exists(), 'single-flight lock released at terminal')
        self.assertFalse((self.wt_root / 'release').exists(), 'the worktree is removed when the run ends')

    def test_the_terminal_line_is_the_last_and_only_release_line(self):
        res = self.run_flow()
        lines = [l for l in res.stdout.splitlines() if l.strip()]
        self.assertTrue(lines[-1].startswith('RELEASE PROMOTED release='), lines[-3:])
        self.assertEqual(sum(1 for l in lines if l.startswith('RELEASE ')), 1)

    def test_fr02_pinned_push_ignores_head_movement(self):
        path = self.seed_journal()
        sha2 = self._commit('g.txt', 'three')
        self.assertNotEqual(sha2, self.sha1)
        res = self.run_flow(['--resume', str(path)])
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(self.journal()['status'], 'succeeded')
        self.assertEqual(self.origin_main(), self.sha1, 'only the PINNED sha may ship')
        self.assertEqual(self.calls('gate')[0]['wt_head'], self.sha1)

    def test_fr03_nothing_to_push_is_release_quiet(self):
        self._rm_tree(self.origin)
        self._rm_tree(self.repo)
        self._init_repos(synced=True)
        self.set_config()
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(_last(res), f'RELEASE QUIET release={self.sha1[:12]}')
        self.assertEqual(self.calls('gate'), [])
        self.assert_no_notify()

    def test_gate_red_once_is_re_run_once_on_the_same_sha(self):
        self.cfg(gate=[{'exit': 10, 'out': 'gate: pa-test FAILED (exit 10)\nGATE_EXIT=10'},
                       {'exit': 0, 'out': 'GATE_EXIT=0'}])
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        gate = self.calls('gate')
        self.assertEqual(len(gate), 2)
        self.assertEqual({g['wt_head'] for g in gate}, {self.sha1})
        self.assertEqual(self.origin_main(), self.sha1)
        self.assertTrue(_last(res).startswith('RELEASE PROMOTED'))

    def test_gate_red_twice_stops_without_a_push_or_a_page(self):
        self.cfg(gate=[{'exit': 10, 'out': 'gate: pa-test FAILED (exit 10)\nGATE_EXIT=10'}])
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(len(self.calls('gate')), 2)
        self.assertEqual(_last(res), 'RELEASE STOPPED reason=red-after-fixes')
        self.assertEqual(self.origin_main(), self.sha0)
        self.assertEqual(self.calls('pa-release-fix'), [], 'the degenerate flow has no fixer and no judge')
        self.assertEqual(self.journal()['status'], 'failed')
        self.assert_no_notify()

    def test_privacy_hit_stops_before_any_push(self):
        self.cfg(scan_exit=1, scan_out='SCAN DIRTY')
        res = self.run_flow()
        self.assertEqual(_last(res), 'RELEASE STOPPED reason=privacy-hit')
        self.assertEqual(self.origin_main(), self.sha0)

    def test_fr23_worktree_swapped_during_gate_is_terminal_no_push(self):
        self.cfg(gate_swap_to=self.sha0)
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(self.journal()['status'], 'crashed')
        self.assertIn('NOT pushed', res.stdout)
        self.assertEqual(self.origin_main(), self.sha0, 'nothing may be pushed')
        self.assertEqual(len(self.calls('gate')), 1, 'the swapped tree is never re-gated')
        self.assert_no_notify()
        self.assertFalse(self.lock.exists())

    def test_fr24_a_leftover_dirty_worktree_is_recreated_clean(self):
        self.wt_root.mkdir(parents=True)
        self.wt_root = Path(os.path.realpath(self.wt_root))
        wt = self.wt_root / 'release'
        self._git('worktree', 'add', '--detach', str(wt), self.sha0)
        (wt / 'pa' / 'package-lock.json').write_text('{"dirty":true}\n', encoding='utf-8')
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        j = self.journal()
        self.assertEqual(j['status'], 'succeeded')
        gate = self.calls('gate')
        self.assertEqual(gate[0]['wt_head'], self.sha1)
        self.assertEqual(gate[0]['wt_dirty'], '', 'the gate saw a dirty tracked tree')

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
        self.assertIn('flow crashed at install', res.stdout)
        self.assertEqual(self.calls('gate'), [])
        self.assertEqual(self.origin_main(), self.sha0)

    def test_fr09_gate_without_gate_exit_is_transient(self):
        self.cfg(gate=[{'exit': 1, 'out': 'killed by the OOM reaper'}, {'exit': 0, 'out': 'GATE_EXIT=0'}])
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(len(self.calls('gate')), 2)
        self.assertEqual(self.journal()['status'], 'succeeded')

    def test_fr12_disk_floor_stops_the_night_with_the_release_key(self):
        self.set_config(flow={'disk_floor_gb': 8})
        res = self.run_flow(extra={'PA_FLOW_DISK_FREE_GB': '1'})
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(_last(res), 'RELEASE STOPPED reason=disk-floor')
        self.assertEqual(self.calls('gate'), [])

    def test_fr20_env_probe_failure_names_tool(self):
        self.cfg(npm_version_fail=True)
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn('flow crashed at env', res.stdout)
        self.assertEqual(self.journal()['status'], 'crashed')

    def test_fr13_resume_skips_done_steps_by_key(self):
        path = self.mid_run_kill()
        before = json.loads(path.read_text(encoding='utf-8'))
        self.assertEqual(before['steps']['install']['status'], 'done')
        ci_before = len(self.calls('npm-ci'))
        res = self.run_flow(['--resume', str(path)])
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        after = json.loads(path.read_text(encoding='utf-8'))
        self.assertEqual(after['status'], 'succeeded')
        self.assertEqual(len(self.calls('npm-ci')), ci_before, 'install must be skipped on key match')
        self.assertEqual(after['steps']['worktree']['completedAtMs'],
                         before['steps']['worktree']['completedAtMs'], 'worktree skipped')
        self.assertEqual(self.origin_main(), self.sha1)
        self.assertFalse(self.lock.exists())
        self.assertTrue(_last(res).startswith('RELEASE PROMOTED'))

    def test_fr27_resume_kill_cap_stops_flow_without_running_gate(self):
        path = self.seed_journal(attempts={'gate': 5})
        res = self.run_flow(['--resume', str(path)])
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn('the gate step was interrupted 5 times', res.stdout)
        j = json.loads(path.read_text(encoding='utf-8'))
        self.assertEqual(j['status'], 'failed')
        self.assertEqual(j['attempts']['gate'], 5, 'the cap Stop must not increment attempts')
        self.assertEqual(self.calls('gate'), [], 'gate must NOT be invoked')
        self.assertEqual(self.origin_main(), self.sha0, 'nothing pushed')
        self.assert_no_notify()

    def test_fr27b_below_cap_step_runs_normally(self):
        path = self.seed_journal(attempts={'gate': 4})
        res = self.run_flow(['--resume', str(path)])
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertNotIn('interrupted', res.stdout)
        self.assertEqual(len(self.calls('gate')), 1)
        self.assertEqual(self.origin_main(), self.sha1)

    def test_fr27c_post_push_steps_exempt_from_cap(self):
        path = self.seed_journal(attempts={'ci': 50, 'push': 50, 'report': 50})
        res = self.run_flow(['--resume', str(path)])
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertNotIn('interrupted', res.stdout)
        self.assertEqual(self.origin_main(), self.sha1)

    def test_fr15_double_spawn_guard_silent(self):
        path = self.seed_journal(pid=os.getpid(), heartbeatAtMs=int(time.time() * 1000))
        raw = path.read_text(encoding='utf-8')
        res = self.run_flow(['--resume', str(path)])
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(res.stdout.strip(), '')
        self.assertEqual([c for c in self.calls() if c['tool'] != 'pa-flow-config'], [])
        self.assertEqual(path.read_text(encoding='utf-8'), raw)

    def test_fr16_ci_red_prints_the_marker_with_the_run_url(self):
        self.cfg(gh_list=[{'name': 'pa-test', 'status': 'completed', 'conclusion': 'failure', 'databaseId': 777}])
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn(f'pushed {self.sha1[:12]}, but CI failed', res.stdout)
        self.assertEqual(_last(res), 'RELEASE STOPPED reason=red-after-fixes')
        self.assertEqual(self.origin_main(), self.sha1)

    def test_ci_runs_are_listed_per_commit_with_the_repo_flag(self):
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        argv = self.calls('gh-list')[0]['argv']
        self.assertEqual(argv[argv.index('--commit') + 1], self.sha1)

    def test_ci_skipped_and_success_runs_are_green(self):
        self.cfg(gh_list=[{'name': 'PII scan', 'status': 'completed', 'conclusion': 'skipped', 'databaseId': 888},
                          {'name': 'CI', 'status': 'completed', 'conclusion': 'success', 'databaseId': 777}])
        res = self.run_flow()
        self.assertEqual(self.journal()['status'], 'succeeded')
        self.assertTrue(_last(res).startswith('RELEASE PROMOTED'))

    def test_fr17_ci_cap_is_unverified_but_the_push_stands(self):
        self.cfg(gh_list=[{'name': 'CI', 'status': 'in_progress', 'conclusion': '', 'databaseId': 777}])
        res = self.run_flow(extra={'PA_PUSH_FLOW_CAPS': json.dumps({'backoffMs': 50, 'ciPollMs': 100, 'ci': 1500})})
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn('CI verdict unverified tonight', res.stdout)
        self.assertEqual(self.journal()['status'], 'succeeded')
        self.assertEqual(self.origin_main(), self.sha1)

    def test_fr18_rejected_push_prints_the_diverged_marker(self):
        other = self.tmp / 'other'
        subprocess.run(['git', 'clone', '-q', str(self.origin), str(other)], check=True)
        subprocess.run(['git', '-C', str(other), 'config', 'user.email', 'o@example.invalid'])
        subprocess.run(['git', '-C', str(other), 'config', 'user.name', 'o'])
        theirs = self._commit('theirs.txt', 'theirs', cwd=other)
        self._git('push', 'origin', 'HEAD:main', cwd=other)
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(self.origin_main(), theirs)
        self.assertEqual(_last(res), 'RELEASE STOPPED reason=main-not-ancestor')

    def test_fr21a_live_lock_second_instance_exits_instantly(self):
        self.seed_lock(os.getpid())
        raw = self.lock.read_text(encoding='utf-8')
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(res.stdout.strip(), SKIP_LINE.format(pid=os.getpid()))
        self.assertEqual(self.journals(), [])
        self.assertEqual(self.lock.read_text(encoding='utf-8'), raw)

    def test_fr21b_true_concurrency_exactly_one_reaches_terminal(self):
        barrier = self.tmp / 'barrier'
        self.cfg(gate_barrier=str(barrier))
        a = self.start_flow()
        b = self.start_flow()
        done = self.wait_for(lambda: a.poll() is not None or b.poll() is not None, 90)
        self.assertTrue(done, 'neither instance exited while the gate was held')
        loser, winner = (a, b) if a.poll() is not None else (b, a)
        self.assertEqual(loser.returncode, 0)
        self.assertRegex(self.out_of(loser).strip(), r'^single-flight: run already active \(pid \d+\)$')
        barrier.write_text('go')
        self.assertEqual(winner.wait(timeout=180), 0, self.out_of(winner))
        self.assertEqual(self.journal()['status'], 'succeeded')
        self.assertEqual(len(self.calls('gate')), 1)

    def test_fr21c_dead_pid_lock_removed_and_proceeds(self):
        self.seed_lock(self._dead_pid())
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(self.journal()['status'], 'succeeded')
        self.assertFalse(self.lock.exists())

    def test_fr21e_garbage_lock_is_stale(self):
        self.seed_lock(0, raw='this is not json')
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(self.journal()['status'], 'succeeded')

    def test_fr22_heartbeat_advances_while_running(self):
        barrier = self.tmp / 'barrier'
        self.cfg(gate_barrier=str(barrier))
        p = self.start_flow(extra={'PA_PUSH_FLOW_HEARTBEAT_MS': '150'})
        self.assertTrue(self.wait_for(lambda: (self.shim / 'gate-started').exists(), 120), self.out_of(p))
        first = self.journal()['heartbeatAtMs']
        self.assertTrue(self.wait_for(lambda: self.journals() and self.journals()[0]['heartbeatAtMs'] > first, 10),
                        'heartbeatAtMs never advanced')
        self.assertEqual(self.journals()[0]['status'], 'running')
        barrier.write_text('go')
        self.assertEqual(p.wait(timeout=180), 0)
        self.assertEqual(self.journal()['status'], 'succeeded')

    def test_unsupported_flow_prints_a_line_and_exits_0(self):
        res = self.run_flow(['--flow', 'nonsense'])
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn('unsupported flow nonsense', res.stdout)
        self.assertEqual(self.journals(), [])


class TestReleaseFlow(FlowCase):
    """The non-degenerate release (machine branches, merge and release branches on a public remote):
    precheck outcomes, the power step and the full green run through the `pa flow` verbs."""

    def setUp(self):
        super().setUp()
        self.init_public()
        self.set_config(non_degenerate=True)

    def nights(self):
        f = self.pa_home / 'flow' / 'nights.jsonl'
        return [json.loads(l) for l in f.read_text(encoding='utf-8').splitlines() if l.strip()] if f.exists() else []

    def statuses(self):
        return [c['phase'] for c in self.calls('pa-flow-status')]

    def pages(self):
        return [json.dumps(c) for c in self.calls('notify')]

    def test_battery_is_a_deferred_night_before_any_lock_or_worktree(self):
        res = self.run_flow(extra={'PA_PUSH_FLOW_POWER_CMD':
                                   f'{_PY} -c "print(\\"Now drawing from \'Battery Power\'\\")"'})
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(_last(res), 'RELEASE DEFERRED reason=not-on-ac-power')
        self.assertEqual(self.calls('pa-flow-lock'), [])
        self.assertEqual(self.calls('gate'), [])
        self.assertEqual(self.public_ref('main'), self.sha0, 'the release branch must not move')
        self.assertEqual([(r['event'], r['result'], r['class'], r['reason']) for r in self.nights()],
                         [('terminal', 'DEFERRED', 'minor', 'not-on-ac-power')])
        self.assertIn('release-done:DEFERRED', self.statuses())

    def test_ac_power_runs_the_whole_release(self):
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(_last(res), f'RELEASE PROMOTED release={self.sha0[:12]}..{self.sha1[:12]} pullback=done',
                         res.stdout)
        self.assertEqual(self.public_ref('main'), self.sha1)
        run_id = self.journal()['runId']
        lock = self.calls('pa-flow-lock')
        self.assertEqual([c['verb'] for c in lock], ['acquire', 'release'])
        promote = self.calls('pa-flow-promote')
        self.assertEqual((promote[0]['to'], promote[0]['expect']), (self.sha1, self.sha0))
        gate = self.calls('gate')
        self.assertEqual(len(gate), 1)
        self.assertEqual(gate[0]['env']['PA_GATE_FULL'], '1')
        self.assertEqual(gate[0]['env']['PA_GATE_SHA'], self.sha1)
        self.assertEqual(gate[0]['env']['PA_PYTHON'], self.flow_python())
        self.assertEqual(self.calls('pa-update-from')[0]['which'], 'release')
        self.assertTrue(self.statuses()[0].startswith('release-running:'))
        self.assertEqual(self.statuses()[-1], 'release-done:PROMOTED')
        self.assertEqual([(r['result'], r['class']) for r in self.nights()], [('PROMOTED', 'ok')])
        self.assertEqual(self.pages(), [], 'a green night pages nobody')
        self.assertTrue(run_id)

    def test_ci_is_listed_on_the_configured_public_repo(self):
        res = self.run_flow()
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        lists = self.calls('gh-list')
        self.assertTrue(lists, res.stdout)
        argv = lists[0]['argv']
        self.assertEqual(argv[argv.index('-R') + 1], 'owner/name')
        self.assertEqual(argv[argv.index('--commit') + 1], self.sha1)

    def test_merge_equal_to_release_is_quiet_and_touches_nothing(self):
        self._git('push', 'public', f'{self.sha1}:refs/heads/main')
        res = self.run_flow()
        self.assertEqual(_last(res), f'RELEASE QUIET release={self.sha1[:12]}')
        self.assertEqual(self.calls('pa-flow-lock'), [])
        self.assertEqual(self.calls('gate'), [])
        self.assertEqual([(r['result'], r['class']) for r in self.nights()], [('QUIET', 'quiet')])

    def test_gh_auth_is_checked_with_the_active_flag_and_a_failure_defers_the_night(self):
        self.cfg(gh_auth_exit=1)
        res = self.run_flow()
        self.assertEqual(_last(res), 'RELEASE DEFERRED reason=gh-unavailable')
        self.assertEqual(self.calls('gh-auth')[0]['argv'], ['auth', 'status', '--active'])
        self.assertEqual(self.calls('pa-flow-lock'), [])

    def test_a_privacy_hit_is_a_major_stop_and_the_lock_is_released(self):
        self.cfg(privacy_line='FLOW PRIVACY HIT locations=2')
        res = self.run_flow()
        self.assertEqual(_last(res), 'RELEASE STOPPED reason=privacy-hit')
        self.assertEqual(self.public_ref('main'), self.sha0)
        self.assertEqual([c['verb'] for c in self.calls('pa-flow-lock')], ['acquire', 'release'])
        self.assertEqual(len(self.pages()), 1)
        self.assertEqual([(r['result'], r['class'], r['reason']) for r in self.nights()],
                         [('STOPPED', 'major', 'privacy-hit')])

    def test_a_busy_public_write_lock_defers_the_night(self):
        self.cfg(lock_exit=9)
        res = self.run_flow()
        self.assertEqual(_last(res), 'RELEASE DEFERRED reason=lock-busy')
        self.assertEqual(self.calls('gate'), [])

    def test_disk_below_the_floor_stops_the_night(self):
        self.set_config(non_degenerate=True, flow={'disk_floor_gb': 8})
        res = self.run_flow(extra={'PA_FLOW_DISK_FREE_GB': '2'})
        self.assertEqual(_last(res), 'RELEASE STOPPED reason=disk-floor')
        self.assertEqual(self.calls('gate'), [])

    def test_the_second_consecutive_minor_night_pages(self):
        yesterday = (datetime.date.today() - datetime.timedelta(days=1)).strftime('%Y-%m-%d')
        flowdir = self.pa_home / 'flow'
        flowdir.mkdir(parents=True, exist_ok=True)
        (flowdir / 'nights.jsonl').write_text(json.dumps(
            {'v': 1, 'night': yesterday, 'event': 'terminal', 'at': '2026-12-04T23:05:00Z', 'runId': 'old',
             'result': 'DEFERRED', 'class': 'minor', 'reason': 'gh-unavailable', 'detail': None}) + '\n',
            encoding='utf-8')
        self.cfg(gh_auth_exit=1)
        res = self.run_flow()
        self.assertEqual(_last(res), 'RELEASE DEFERRED reason=gh-unavailable')
        self.assertEqual(len(self.pages()), 1)

    def test_one_minor_night_does_not_page(self):
        self.cfg(gh_auth_exit=1)
        res = self.run_flow()
        self.assertEqual(_last(res), 'RELEASE DEFERRED reason=gh-unavailable')
        self.assertEqual(self.pages(), [])


class TestCaps(FlowCase):
    def test_print_caps_is_one_json_line(self):
        res = self.run_flow(['--print-caps'])
        self.assertEqual(res.returncode, 0, res.stderr)
        doc = json.loads(res.stdout.strip())
        self.assertEqual(doc['wallCapMin'], 410)
        self.assertEqual(self.journals(), [])


class TestRedFilesOnSha(unittest.TestCase):
    """Spec 2.8 fixgate input: the files red on M by name (WP-16 verify).

    redFilesOnSha gathers them from two fail-open sources: the per-file gate
    journal's `failed` entries (<paHome>/gate-journal/<sha>.files.json —
    greens are never red) and unittest FAIL/ERROR module names harvested from
    the run's gate log (python has no per-file journal). An absent source
    contributes nothing; the blast-radius lane still runs regardless."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='red-files-test-'))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _read(self, pa_home, sha, gate_log):
        helper = self.tmp / 'reader.mjs'
        helper.write_text(
            'import { redFilesOnSha } from ' + json.dumps(_SCRIPT.as_uri()) + ';\n'
            'const out = redFilesOnSha({ paHome: ' + json.dumps(str(pa_home)) + ','
            ' sha: ' + json.dumps(sha) + ','
            ' gateLogPath: ' + json.dumps(str(gate_log)) + ' });\n'
            'console.log(JSON.stringify(out));\n',
            encoding='utf-8')
        res = subprocess.run([_NODE, str(helper)], capture_output=True, text=True, timeout=60)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        return json.loads(res.stdout.strip().splitlines()[-1])

    def test_failed_journal_entries_and_log_modules_are_returned(self):
        sha = 'a' * 40
        gj = self.tmp / 'pa-home' / 'gate-journal'
        gj.mkdir(parents=True)
        (gj / f'{sha}.files.json').write_text(json.dumps({
            'sha': sha,
            'files': {
                '/wt/pa/tests/red.test.ts': {'status': 'failed'},
                '/wt/pa/tests/green.test.ts': {'status': 'green'},
                '/wt/projects/voice-inbox/src/tests/vi_red.test.ts': {'status': 'failed'},
            },
        }), encoding='utf-8')
        log = self.tmp / 'gate.log'
        log.write_text(
            'gate: pa-test :: npm test\n'
            'not ok 1 - something\n'
            'FAIL: test_py_case (test_sample_mod.SomeClass.test_x)\n'
            'ERROR: test_broken (test_other_mod.TC)\n'
            'ok 2 - fine\n',
            encoding='utf-8')
        out = self._read(self.tmp / 'pa-home', sha, log)
        self.assertEqual(sorted(out), sorted([
            '/wt/pa/tests/red.test.ts',
            '/wt/projects/voice-inbox/src/tests/vi_red.test.ts',
            'pa/scripts/tests/test_sample_mod.py',
            'pa/scripts/tests/test_other_mod.py',
        ]))

    def test_wrong_sha_journal_and_missing_log_contribute_nothing(self):
        sha = 'b' * 40
        gj = self.tmp / 'pa-home' / 'gate-journal'
        gj.mkdir(parents=True)
        (gj / f'{sha}.files.json').write_text(json.dumps({
            'sha': 'c' * 40,  # filename sha != doc sha = a different run's record
            'files': {'/wt/pa/tests/red.test.ts': {'status': 'failed'}},
        }), encoding='utf-8')
        out = self._read(self.tmp / 'pa-home', sha, self.tmp / 'missing.log')
        self.assertEqual(out, [])


if __name__ == '__main__':
    unittest.main()
