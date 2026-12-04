"""Unit tests for pa/scripts/hooks/core-mutation-guard.py (WP-F, 2026-11-05).

The five can-fail proofs from the wave brief
(plans/2026-11-05-silent-park-page-briefs/WP-F-core-src-mutation-guard.md),
each driving the REAL guard end-to-end (stdin payload -> exit code / stderr /
app.log.jsonl) against a temp PA_HOME and a temp REPO_ROOT — never the real
~/.pa or this repo's own checkout:

  1. Conversation-worker env (PA_WORKER_RESOURCE set, PA_FREE_STACK_LANE
     unset) + Edit pa/src/foo.ts          -> DENIED (exit 2)
  2. Same env + Edit projects/foo/bar.ts  -> allowed (exit 0)
  3. Lane env (PA_FREE_STACK_LANE=1) + Edit pa/src/foo.ts -> allowed (exit 0)
  4. No worker env + Edit pa/src/foo.ts   -> allowed (exit 0)
  5. Conversation-worker env + Bash pa build -> DENIED; vi build -> allowed

Plus scope pins: pa/tests, pa/scripts, pa/dist, pa/package.json, pa/tsconfig.json
denied under worker env; `npm test` never denied; a pa build by cwd denied.

Harness note (mirrors test_reservation_guard.py): the module file is
hyphenated, so it is loaded via importlib under the underscore name. The
discriminator env vars are PINNED per call — a suite accidentally launched
inside a worker dispatch (push gate, skill run) would otherwise inherit
PA_WORKER_* and read the wrong branch.

Run: python -m unittest pa.scripts.tests.test_core_mutation_guard -v
     (or, matching CI/every skill gate:)
     python -m unittest discover -s pa/scripts/tests -p "test_core_mutation_guard.py" -v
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
_MODULE_PATH = _HOOKS_DIR / 'core-mutation-guard.py'


def _load_core_mutation_guard():
    spec = importlib.util.spec_from_file_location('core_mutation_guard', _MODULE_PATH)
    module = importlib.util.module_from_spec(spec)
    sys.modules['core_mutation_guard'] = module
    spec.loader.exec_module(module)
    return module


core_mutation_guard = _load_core_mutation_guard()


class CoreMutationGuardTestCase(unittest.TestCase):
    def setUp(self):
        # .resolve() is load-bearing: the guard resolves every input path, so
        # an unresolved default-TEMP link spelling would never contain them
        # (same trap as test_reservation_guard.py's setUp).
        self.tmp_root = Path(tempfile.mkdtemp(prefix='cmg-test-')).resolve()
        self.repo_root = self.tmp_root / 'repo'
        self.repo_root.mkdir()
        self.pa_home = self.tmp_root / 'pa-home'
        self.pa_home.mkdir()

        self._orig_repo_root = core_mutation_guard.REPO_ROOT
        core_mutation_guard.REPO_ROOT = self.repo_root

        self._saved_env = {k: os.environ.get(k) for k in
                           ('PA_HOME', 'PA_WORKER_RESOURCE', 'PA_FREE_STACK_LANE',
                            'PA_WORKER_DISPATCH_ID')}
        os.environ['PA_HOME'] = str(self.pa_home)
        os.environ.pop('PA_WORKER_RESOURCE', None)
        os.environ.pop('PA_FREE_STACK_LANE', None)
        os.environ.pop('PA_WORKER_DISPATCH_ID', None)

    def tearDown(self):
        core_mutation_guard.REPO_ROOT = self._orig_repo_root
        for k, v in self._saved_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.tmp_root, ignore_errors=True)

    # ---- helpers ----

    def _set_conversation_worker(self):
        os.environ['PA_WORKER_RESOURCE'] = 'topic-x'
        os.environ.pop('PA_FREE_STACK_LANE', None)

    def _set_lane_worker(self):
        os.environ['PA_FREE_STACK_LANE'] = '1'

    def _make_file(self, rel_path):
        p = self.repo_root / rel_path
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text('// x', encoding='utf-8')
        return p

    def _run_hook(self, payload):
        """Runs main() with stdin/stdout/stderr swapped for exactly the call.
        Returns (exit_code, stdout, stderr)."""
        stdin = io.StringIO(json.dumps(payload) if not isinstance(payload, str) else payload)
        old_stdin, old_stdout, old_stderr = sys.stdin, sys.stdout, sys.stderr
        sys.stdin = stdin
        out, err = io.StringIO(), io.StringIO()
        sys.stdout, sys.stderr = out, err
        try:
            exit_code = core_mutation_guard.main()
        finally:
            sys.stdin, sys.stdout, sys.stderr = old_stdin, old_stdout, old_stderr
        return exit_code, out.getvalue(), err.getvalue()

    def _edit_payload(self, rel_path):
        return {
            'tool_name': 'Edit',
            'tool_input': {'file_path': str(self.repo_root / rel_path)},
            'cwd': str(self.repo_root),
            'session_id': 'sess-test',
        }

    def _bash_payload(self, command, cwd=None):
        return {
            'tool_name': 'Bash',
            'tool_input': {'command': command},
            'cwd': cwd or str(self.repo_root),
            'session_id': 'sess-test',
        }

    def _log_lines(self):
        f = self.pa_home / 'app.log.jsonl'
        if not f.exists():
            return []
        return [json.loads(line) for line in f.read_text(encoding='utf-8').splitlines() if line.strip()]

    # ---- Proof 1: conversation worker + pa/src edit -> DENIED ----

    def test_proof1_conversation_worker_pa_src_edit_denied(self):
        self._set_conversation_worker()
        self._make_file('pa/src/foo.ts')
        code, _out, err = self._run_hook(self._edit_payload('pa/src/foo.ts'))
        self.assertEqual(code, 2, 'conversation-worker pa/src edit must be BLOCKED (exit 2)')
        self.assertIn('core infrastructure', err)
        self.assertIn('pa/src/foo.ts', err)
        entries = [e for e in self._log_lines() if e.get('module') == 'core-mutation-guard']
        self.assertEqual(len(entries), 1, 'the denial must log exactly one deterministic line')
        self.assertEqual(entries[0]['path'], 'pa/src/foo.ts')
        self.assertEqual(entries[0]['message'], 'core mutation denied')

    # ---- Proof 2: conversation worker + projects edit -> allowed ----

    def test_proof2_conversation_worker_projects_edit_allowed(self):
        self._set_conversation_worker()
        self._make_file('projects/foo/bar.ts')
        code, _out, _err = self._run_hook(self._edit_payload('projects/foo/bar.ts'))
        self.assertEqual(code, 0)
        self.assertEqual(self._log_lines(), [])

    # ---- Proof 3: lane env + pa/src edit -> allowed ----

    def test_proof3_lane_worker_pa_src_edit_allowed(self):
        self._set_lane_worker()
        self._make_file('pa/src/foo.ts')
        code, _out, _err = self._run_hook(self._edit_payload('pa/src/foo.ts'))
        self.assertEqual(code, 0)

    def test_proof3b_lane_plus_worker_env_pa_src_edit_allowed(self):
        # A lane-spawned shell that ALSO carries a worker var is still a lane.
        os.environ['PA_WORKER_RESOURCE'] = 'topic-x'
        os.environ['PA_FREE_STACK_LANE'] = '1'
        self._make_file('pa/src/foo.ts')
        code, _out, _err = self._run_hook(self._edit_payload('pa/src/foo.ts'))
        self.assertEqual(code, 0)

    # ---- Proof 4: no worker env + pa/src edit -> allowed ----

    def test_proof4_no_worker_env_pa_src_edit_allowed(self):
        self._make_file('pa/src/foo.ts')
        code, _out, _err = self._run_hook(self._edit_payload('pa/src/foo.ts'))
        self.assertEqual(code, 0)

    # ---- Proof 5: builds ----

    def test_proof5a_conversation_worker_pa_build_denied(self):
        self._set_conversation_worker()
        code, _out, err = self._run_hook(self._bash_payload('cd pa && npm run build'))
        self.assertEqual(code, 2, 'conversation-worker pa build must be BLOCKED (exit 2)')
        self.assertIn('BLOCKED', err)
        entries = [e for e in self._log_lines() if e.get('module') == 'core-mutation-guard']
        self.assertEqual(len(entries), 1)

    def test_proof5b_conversation_worker_vi_build_allowed(self):
        self._set_conversation_worker()
        code, _out, _err = self._run_hook(
            self._bash_payload('cd projects/voice-inbox && npm run build'))
        self.assertEqual(code, 0)
        self.assertEqual(self._log_lines(), [])

    def test_proof5c_conversation_worker_pa_build_by_cwd_denied(self):
        self._set_conversation_worker()
        pa_dir = self.repo_root / 'pa'
        pa_dir.mkdir(exist_ok=True)
        code, _out, _err = self._run_hook(
            self._bash_payload('npm run build', cwd=str(pa_dir)))
        self.assertEqual(code, 2, 'a bare `npm run build` whose cwd IS pa/ must be BLOCKED')

    def test_proof5d_conversation_worker_npm_test_allowed(self):
        # Tests are allowed — they do not write src/dist (brief contract §3).
        self._set_conversation_worker()
        code, _out, _err = self._run_hook(self._bash_payload('cd pa && npm test'))
        self.assertEqual(code, 0)

    # ---- Deny-scope pins ----

    def test_scope_pa_dist_write_denied(self):
        self._set_conversation_worker()
        self._make_file('pa/dist/bin/pa.js')
        code, _out, _err = self._run_hook(self._edit_payload('pa/dist/bin/pa.js'))
        self.assertEqual(code, 2, 'dist writes are deploys — must be blocked')

    def test_scope_pa_tests_denied(self):
        self._set_conversation_worker()
        self._make_file('pa/tests/foo.test.ts')
        code, _out, _err = self._run_hook(self._edit_payload('pa/tests/foo.test.ts'))
        self.assertEqual(code, 2)

    def test_scope_pa_scripts_denied(self):
        self._set_conversation_worker()
        self._make_file('pa/scripts/foo.py')
        code, _out, _err = self._run_hook(self._edit_payload('pa/scripts/foo.py'))
        self.assertEqual(code, 2)

    def test_scope_exact_files_denied(self):
        self._set_conversation_worker()
        for rel in ('pa/package.json', 'pa/tsconfig.json'):
            self._make_file(rel)
            with self.subTest(rel=rel):
                code, _out, _err = self._run_hook(self._edit_payload(rel))
                self.assertEqual(code, 2)

    def test_scope_sibling_prefix_not_denied(self):
        # Prefix-exact: `pa/srcx/...` and `pa/src-other.ts` are NOT pa-core.
        self._set_conversation_worker()
        for rel in ('pa/srcx/foo.ts', 'pa/src-thing.ts'):
            self._make_file(rel)
            with self.subTest(rel=rel):
                code, _out, _err = self._run_hook(self._edit_payload(rel))
                self.assertEqual(code, 0)

    def test_relative_path_resolves_repo_relative(self):
        # A worker handing a repo-relative path still resolves into pa/src.
        self._set_conversation_worker()
        self._make_file('pa/src/rel.ts')
        payload = {
            'tool_name': 'Write',
            'tool_input': {'file_path': 'pa/src/rel.ts'},
            'cwd': str(self.repo_root),
            'session_id': 'sess-test',
        }
        code, _out, _err = self._run_hook(payload)
        self.assertEqual(code, 2)

    def test_malformed_payload_fails_open(self):
        # Never break the session on our own failure (family posture, V4).
        self._set_conversation_worker()
        code, _out, _err = self._run_hook('not-json')
        self.assertEqual(code, 0)
        code, _out, _err = self._run_hook({'tool_name': 'Edit'})
        self.assertEqual(code, 0)


if __name__ == '__main__':
    unittest.main()
