"""Unit tests for pa/scripts/hooks/checkout-guard.py (backlog P2, 2026-10-16,
unattributed-reverter RCA).

A peer session's manual `git checkout`/`git restore` silently reverted another
session's fresh uncommitted edits — no infra saw working-tree git mutations.
This suite pins the guard's decision contract, driving the DECISION FUNCTION
DIRECTLY (evaluate()) for the four spec scenarios plus the verb/dirty matrix,
and the full hook (main()) end-to-end against a temp PA_HOME / temp REPO_ROOT
with the git-status provider SEAMED (STATUS_PROVIDER) so no test ever spawns
real git or touches this repo's own checkout.

Import note: the module file is named `checkout-guard.py` (hyphenated,
matching the hook command that will be registered in .claude/settings.json),
which a bare `import checkout_guard` cannot locate. Loaded via
importlib.util.spec_from_file_location under the module name `checkout_guard`,
the same pattern test_reservation_guard.py uses.

Run: python -m unittest discover -s pa/scripts/tests -p "test_checkout_guard.py" -v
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
_MODULE_PATH = _HOOKS_DIR / 'checkout-guard.py'


def _load_checkout_guard():
    spec = importlib.util.spec_from_file_location('checkout_guard', _MODULE_PATH)
    module = importlib.util.module_from_spec(spec)
    sys.modules['checkout_guard'] = module
    spec.loader.exec_module(module)
    return module


checkout_guard = _load_checkout_guard()


def _iso(dt: datetime) -> str:
    return dt.strftime('%Y-%m-%dT%H:%M:%S.') + f'{dt.microsecond // 1000:03d}Z'


def _future_iso(minutes=30):
    return _iso(datetime.now(timezone.utc) + timedelta(minutes=minutes))


def _past_iso(minutes=30):
    return _iso(datetime.now(timezone.utc) - timedelta(minutes=minutes))


class ParseGitMutationsTestCase(unittest.TestCase):
    """parse_git_mutations is pure string work — no filesystem, no subprocess."""

    def test_plain_checkout_with_pathspec(self):
        segs = checkout_guard.parse_git_mutations('git checkout -- pa/src/x.ts')
        self.assertEqual(len(segs), 1)
        self.assertEqual(segs[0]['verb'], 'checkout')
        self.assertFalse(segs[0]['whole_tree'])
        self.assertEqual(segs[0]['path_tokens'], ['pa/src/x.ts'])

    def test_restore_without_pathspec_is_whole_tree(self):
        segs = checkout_guard.parse_git_mutations('git restore pa/src/x.ts')
        self.assertEqual(segs[0]['verb'], 'restore')
        # A bare positional could be a branch OR a path — it is a candidate,
        # so whole_tree is decided only when no candidate exists on disk; the
        # raw parse keeps the token and flags it undecided.
        self.assertEqual(segs[0]['path_tokens'], ['pa/src/x.ts'])

    def test_checkout_branch_only_is_whole_tree_candidate(self):
        segs = checkout_guard.parse_git_mutations('git checkout main')
        self.assertEqual(segs[0]['verb'], 'checkout')
        self.assertEqual(segs[0]['path_tokens'], ['main'])

    def test_clean_pathless_is_whole_tree(self):
        segs = checkout_guard.parse_git_mutations('git clean -fd')
        self.assertEqual(segs[0]['verb'], 'clean')
        self.assertEqual(segs[0]['path_tokens'], [])
        self.assertTrue(segs[0]['whole_tree'])

    def test_flags_are_skipped_but_value_flags_consume_their_value(self):
        segs = checkout_guard.parse_git_mutations('git restore -s HEAD -- f.ts')
        self.assertEqual(segs[0]['path_tokens'], ['f.ts'])
        segs2 = checkout_guard.parse_git_mutations('git checkout -b newbranch')
        self.assertEqual(segs2[0]['path_tokens'], [], '-b consumes the branch name as its value')

    def test_segment_split_on_command_separators(self):
        segs = checkout_guard.parse_git_mutations(
            'cd pa && git restore x.ts; git status && git clean -fd y dir')
        verbs = [s['verb'] for s in segs]
        self.assertEqual(verbs, ['restore', 'clean'])
        self.assertEqual(segs[0]['path_tokens'], ['x.ts'])
        self.assertEqual(segs[1]['path_tokens'], ['y', 'dir'])

    def test_read_only_git_commands_produce_no_segments(self):
        for cmd in ['git status', 'git diff HEAD', 'git log --oneline -5',
                    'git add pa/src/x.ts', 'git commit -m "msg"',
                    'git checkout-file -- nothing', 'echo git restore']:
            self.assertEqual(checkout_guard.parse_git_mutations(cmd), [], cmd)

    def test_unbalanced_quote_falls_back_to_naive_split(self):
        # Degenerate input: the fallback must not raise and must still yield
        # the segment (no real file matches the fragments, so the decision
        # path degrades to the safe whole-tree warn).
        segs = checkout_guard.parse_git_mutations('git restore "pa/src/broken name.ts')
        self.assertEqual(len(segs), 1)
        self.assertEqual(segs[0]['verb'], 'restore')

    def test_dry_run_clean_flag_detected(self):
        segs = checkout_guard.parse_git_mutations('git clean -n -d')
        self.assertTrue(segs[0]['dry_run'])
        segs2 = checkout_guard.parse_git_mutations('git clean --dry-run')
        self.assertTrue(segs2[0]['dry_run'])
        segs3 = checkout_guard.parse_git_mutations('git clean -fdx')
        self.assertFalse(segs3[0]['dry_run'])

    def test_standalone_dry_run_is_not_a_mutation(self):
        seg = checkout_guard.parse_git_mutations('git clean -n')
        self.assertEqual(len(seg), 1)
        self.assertTrue(seg[0]['dry_run'], 'a lone dry-run is flagged, and evaluate() passes it')


class ParseStatusZTestCase(unittest.TestCase):

    def test_simple_entries(self):
        text = ' M pa/src/a.ts\x00?? new.ts\x00'
        entries = checkout_guard.parse_status_z(text)
        self.assertEqual(entries, [(' M', 'pa/src/a.ts'), ('??', 'new.ts')])

    def test_rename_entry_yields_both_paths(self):
        text = 'R  old.ts\x00new.ts\x00'
        entries = checkout_guard.parse_status_z(text)
        self.assertEqual(sorted(entries), [('R ', 'new.ts'), ('R ', 'old.ts')])

    def test_empty_and_garbage_are_tolerated(self):
        self.assertEqual(checkout_guard.parse_status_z(''), [])
        self.assertEqual(checkout_guard.parse_status_z('\x00\x00'), [])


class DirtyForVerbTestCase(unittest.TestCase):

    ENTRIES = [(' M', 'tracked.ts'), ('??', 'untracked.ts'), ('A ', 'staged.ts')]

    def test_checkout_restore_see_tracked_only(self):
        self.assertEqual(checkout_guard.dirty_for_verb('checkout', self.ENTRIES),
                         {'tracked.ts', 'staged.ts'})
        self.assertEqual(checkout_guard.dirty_for_verb('restore', self.ENTRIES),
                         {'tracked.ts', 'staged.ts'})

    def test_clean_sees_untracked_only(self):
        self.assertEqual(checkout_guard.dirty_for_verb('clean', self.ENTRIES),
                         {'untracked.ts'})


class EvaluateTestCase(unittest.TestCase):
    """The four spec scenarios, driven directly against evaluate().

    evaluate() resolves path tokens against `cwd` with a REAL existence check,
    so each test materializes its target file inside a temp repo root."""

    def setUp(self):
        self.tmp_root = Path(tempfile.mkdtemp(prefix='cg-eval-')).resolve()
        self.repo_root = self.tmp_root / 'repo'
        self.repo_root.mkdir()
        self.cwd = self.repo_root
        self._orig_repo_root = checkout_guard.REPO_ROOT
        checkout_guard.REPO_ROOT = self.repo_root

    def tearDown(self):
        checkout_guard.REPO_ROOT = self._orig_repo_root
        shutil.rmtree(self.tmp_root, ignore_errors=True)

    def _make_file(self, rel):
        p = self.repo_root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text('// x', encoding='utf-8')
        return p

    def _claim(self, **overrides):
        r = {
            'id': 'r-claim1',
            'paths': ['pa/src/x.ts'],
            'session': 'peer-session',
            'note': 'refactoring x',
            'bus': 'claude@repo#42',
            'claimedAt': _past_iso(60),
            'expiresAt': _future_iso(30),
        }
        r.update(overrides)
        return r

    def _observed(self, rel='pa/src/x.ts', **overrides):
        line = {
            'ts': _iso(datetime.now(timezone.utc) - timedelta(minutes=10)),
            'kind': 'observed',
            'source': 'hook',
            'provider': 'claude',
            'session': 'claude@repo#99',
            'bus': 'claude@repo#99',
            'pid': 1234,
            'paths': [rel],
        }
        line.update(overrides)
        return line

    # ---- spec scenario 1: dirty + claimed -> BLOCK ----

    def test_dirty_claimed_path_blocks(self):
        self._make_file('pa/src/x.ts')
        result = checkout_guard.evaluate(
            'git checkout -- pa/src/x.ts',
            cwd=str(self.cwd),
            status_entries=[(' M', 'pa/src/x.ts')],
            claims=[self._claim()],
            observed_lines=[],
        )
        self.assertEqual(result['action'], 'block')
        self.assertIn('r-claim1', result['text'])
        self.assertIn('peer-session', result['text'])

    # ---- spec scenario 2: dirty + observed (no claim) -> WARN ----

    def test_dirty_observed_path_warns(self):
        self._make_file('pa/src/x.ts')
        result = checkout_guard.evaluate(
            'git restore pa/src/x.ts',
            cwd=str(self.cwd),
            status_entries=[(' M', 'pa/src/x.ts')],
            claims=[],
            observed_lines=[self._observed()],
        )
        self.assertEqual(result['action'], 'warn')
        self.assertIn('claude@repo#99', result['text'])

    # ---- spec scenario 3: clean path -> PASS ----

    def test_clean_path_passes_even_under_claim_and_observation(self):
        self._make_file('pa/src/x.ts')
        result = checkout_guard.evaluate(
            'git checkout -- pa/src/x.ts',
            cwd=str(self.cwd),
            status_entries=[],
            claims=[self._claim()],
            observed_lines=[self._observed()],
        )
        self.assertEqual(result['action'], 'pass')
        self.assertEqual(result['text'], '')

    # ---- spec scenario 4: whole-tree form -> WARN (always) ----

    def test_whole_tree_always_warns_even_with_claims(self):
        self._make_file('pa/src/x.ts')
        result = checkout_guard.evaluate(
            'git checkout main',
            cwd=str(self.cwd),
            status_entries=[(' M', 'pa/src/x.ts')],
            claims=[self._claim()],
            observed_lines=[],
        )
        self.assertEqual(result['action'], 'warn')
        self.assertNotEqual(result['text'], '')

    def test_pathless_clean_always_warns(self):
        result = checkout_guard.evaluate(
            'git clean -fdx',
            cwd=str(self.cwd),
            status_entries=[],
            claims=[],
            observed_lines=[],
        )
        self.assertEqual(result['action'], 'warn')

    # ---- decision refinement: verb/dirty matrix ----

    def test_clean_only_reacts_to_untracked_dirty(self):
        self._make_file('pa/src/x.ts')
        result = checkout_guard.evaluate(
            'git clean -fd pa/src',
            cwd=str(self.cwd),
            status_entries=[(' M', 'pa/src/x.ts')],  # tracked-dirty only
            claims=[self._claim(paths=['pa/src'])],
            observed_lines=[],
        )
        self.assertEqual(result['action'], 'pass', 'clean cannot touch tracked files')

    def test_checkout_only_reacts_to_tracked_dirty(self):
        self._make_file('pa/src/x.ts')
        result = checkout_guard.evaluate(
            'git checkout -- pa/src/x.ts',
            cwd=str(self.cwd),
            status_entries=[('??', 'pa/src/x.ts')],  # untracked only
            claims=[self._claim()],
            observed_lines=[],
        )
        self.assertEqual(result['action'], 'pass', 'checkout cannot destroy untracked files')

    # ---- safety refinements ----

    def test_own_claim_never_blocks(self):
        self._make_file('pa/src/x.ts')
        result = checkout_guard.evaluate(
            'git checkout -- pa/src/x.ts',
            cwd=str(self.cwd),
            status_entries=[(' M', 'pa/src/x.ts')],
            claims=[self._claim(bus='claude@repo#7')],
            observed_lines=[],
            self_bus='claude@repo#7',
        )
        self.assertEqual(result['action'], 'pass')

    def test_own_observation_never_warns(self):
        self._make_file('pa/src/x.ts')
        result = checkout_guard.evaluate(
            'git restore pa/src/x.ts',
            cwd=str(self.cwd),
            status_entries=[(' M', 'pa/src/x.ts')],
            claims=[],
            observed_lines=[self._observed(bus='claude@repo#7', session='claude@repo#7')],
            self_bus='claude@repo#7',
        )
        self.assertEqual(result['action'], 'pass')

    def test_expired_claim_does_not_block(self):
        self._make_file('pa/src/x.ts')
        result = checkout_guard.evaluate(
            'git checkout -- pa/src/x.ts',
            cwd=str(self.cwd),
            status_entries=[(' M', 'pa/src/x.ts')],
            claims=[self._claim(expiresAt=_past_iso(5))],
            observed_lines=[],
        )
        self.assertEqual(result['action'], 'pass')

    def test_directory_claim_covers_nested_target(self):
        self._make_file('pa/src/lib/deep.ts')
        result = checkout_guard.evaluate(
            'git checkout -- pa/src/lib/deep.ts',
            cwd=str(self.cwd),
            status_entries=[(' M', 'pa/src/lib/deep.ts')],
            claims=[self._claim(paths=['pa/src'], id='r-dir', session='dir-holder')],
            observed_lines=[],
        )
        self.assertEqual(result['action'], 'block')
        self.assertIn('r-dir', result['text'])

    def test_prefix_sibling_does_not_overlap(self):
        self._make_file('pa/src/ab.ts')
        result = checkout_guard.evaluate(
            'git checkout -- pa/src/ab.ts',
            cwd=str(self.cwd),
            status_entries=[(' M', 'pa/src/ab.ts')],
            claims=[self._claim(paths=['pa/src/a.ts'])],
            observed_lines=[],
        )
        self.assertEqual(result['action'], 'pass')

    def test_unverifiable_dirty_state_with_claim_warns_never_blocks(self):
        self._make_file('pa/src/x.ts')
        result = checkout_guard.evaluate(
            'git checkout -- pa/src/x.ts',
            cwd=str(self.cwd),
            status_entries=None,  # git status could not run
            claims=[self._claim()],
            observed_lines=[],
        )
        self.assertEqual(result['action'], 'warn')
        self.assertIn('could not', result['text'])

    def test_branch_token_that_is_not_a_file_degrades_to_whole_tree(self):
        result = checkout_guard.evaluate(
            'git checkout release-branch',
            cwd=str(self.cwd),
            status_entries=[(' M', 'anything.ts')],
            claims=[],
            observed_lines=[],
        )
        self.assertEqual(result['action'], 'warn')

    def test_dry_run_clean_passes(self):
        result = checkout_guard.evaluate(
            'git clean -n -d pa/src',
            cwd=str(self.cwd),
            status_entries=[('??', 'pa/src/x.ts')],
            claims=[self._claim(paths=['pa/src'])],
            observed_lines=[],
        )
        self.assertEqual(result['action'], 'pass')

    def test_read_only_command_passes(self):
        result = checkout_guard.evaluate(
            'git status && git diff --stat',
            cwd=str(self.cwd),
            status_entries=[(' M', 'pa/src/x.ts')],
            claims=[self._claim()],
            observed_lines=[self._observed()],
        )
        self.assertEqual(result['action'], 'pass')

    def test_block_wins_over_warn_when_both_cover(self):
        self._make_file('pa/src/x.ts')
        result = checkout_guard.evaluate(
            'git checkout -- pa/src/x.ts',
            cwd=str(self.cwd),
            status_entries=[(' M', 'pa/src/x.ts')],
            claims=[self._claim()],
            observed_lines=[self._observed()],
        )
        self.assertEqual(result['action'], 'block')


class MainHookTestCase(unittest.TestCase):
    """End-to-end main() against a temp PA_HOME / temp REPO_ROOT, git-status
    provider seamed. Pins the wire contract: warn -> exit 0 + additionalContext
    on stdout; block -> exit 2 + reason on stderr; pass -> silent."""

    def setUp(self):
        self.tmp_root = Path(tempfile.mkdtemp(prefix='cg-test-')).resolve()
        self.repo_root = self.tmp_root / 'repo'
        self.repo_root.mkdir()
        self.pa_home = self.tmp_root / 'pa-home'
        self.pa_home.mkdir()

        self._orig_repo_root = checkout_guard.REPO_ROOT
        self._orig_status_provider = checkout_guard.STATUS_PROVIDER
        self._orig_self_addr_provider = checkout_guard.SELF_ADDRESS_PROVIDER
        self._orig_pa_home_env = os.environ.get('PA_HOME')
        self._orig_dispatch_env = os.environ.get('PA_WORKER_DISPATCH_ID')
        checkout_guard.REPO_ROOT = self.repo_root
        checkout_guard.SELF_ADDRESS_PROVIDER = lambda payload: ''
        checkout_guard.STATUS_PROVIDER = lambda: []
        os.environ['PA_HOME'] = str(self.pa_home)
        os.environ.pop('PA_WORKER_DISPATCH_ID', None)

    def tearDown(self):
        checkout_guard.REPO_ROOT = self._orig_repo_root
        checkout_guard.STATUS_PROVIDER = self._orig_status_provider
        checkout_guard.SELF_ADDRESS_PROVIDER = self._orig_self_addr_provider
        if self._orig_pa_home_env is None:
            os.environ.pop('PA_HOME', None)
        else:
            os.environ['PA_HOME'] = self._orig_pa_home_env
        if self._orig_dispatch_env is None:
            os.environ.pop('PA_WORKER_DISPATCH_ID', None)
        else:
            os.environ['PA_WORKER_DISPATCH_ID'] = self._orig_dispatch_env
        shutil.rmtree(self.tmp_root, ignore_errors=True)

    # ---- helpers ----

    def _make_file(self, rel):
        p = self.repo_root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text('// x', encoding='utf-8')
        return p

    def _write_reservations(self, reservations):
        with open(self.pa_home / 'reservations.json', 'w', encoding='utf-8', newline='\n') as f:
            json.dump({'reservations': reservations}, f)

    def _write_observation(self, addr, rel, minutes_ago=10, bus=None):
        d = self.pa_home / 'observations'
        d.mkdir(parents=True, exist_ok=True)
        rec = {
            'ts': _iso(datetime.now(timezone.utc) - timedelta(minutes=minutes_ago)),
            'kind': 'observed',
            'source': 'hook',
            'provider': 'claude',
            'session': bus or addr,
            'repo': 'repo',
            'bus': bus or addr,
            'pid': 1234,
            'paths': [rel],
        }
        with open(d / f'{addr}.jsonl', 'a', encoding='utf-8', newline='\n') as f:
            f.write(json.dumps(rec) + '\n')

    def _bash_payload(self, command, cwd=None):
        return {
            'session_id': 'my-claude-session',
            'tool_name': 'Bash',
            'cwd': cwd or str(self.repo_root),
            'tool_input': {'command': command},
        }

    def _run_hook(self, payload):
        stdin = io.StringIO(json.dumps(payload) if not isinstance(payload, str) else payload)
        old_stdin, old_stdout, old_stderr = sys.stdin, sys.stdout, sys.stderr
        sys.stdin = stdin
        captured_out, captured_err = io.StringIO(), io.StringIO()
        sys.stdout, sys.stderr = captured_out, captured_err
        try:
            exit_code = checkout_guard.main()
        finally:
            sys.stdin, sys.stdout, sys.stderr = old_stdin, old_stdout, old_stderr
        return exit_code, captured_out.getvalue(), captured_err.getvalue()

    def _claim(self, **overrides):
        r = {
            'id': 'r-claim1',
            'paths': ['pa/src/x.ts'],
            'session': 'peer-session',
            'note': 'refactoring x',
            'bus': 'claude@repo#42',
            'claimedAt': _past_iso(60),
            'expiresAt': _future_iso(30),
        }
        r.update(overrides)
        return r

    def _app_log_lines(self):
        log_path = self.pa_home / 'app.log.jsonl'
        if not log_path.exists():
            return []
        return [json.loads(l) for l in log_path.read_text(encoding='utf-8').splitlines() if l.strip()]

    # ---- wire contract ----

    def test_whole_tree_warns_exit0_additional_context(self):
        exit_code, out, err = self._run_hook(self._bash_payload('git checkout main'))
        self.assertEqual(exit_code, 0)
        self.assertEqual(err, '')
        parsed = json.loads(out.strip())
        hso = parsed['hookSpecificOutput']
        self.assertEqual(hso['hookEventName'], 'PreToolUse')
        self.assertNotIn('permissionDecision', hso)
        self.assertIn('[pa checkout-guard]', hso['additionalContext'])

    def test_dirty_claimed_path_blocks_exit2_with_stderr_reason(self):
        self._make_file('pa/src/x.ts')
        self._write_reservations([self._claim()])
        checkout_guard.STATUS_PROVIDER = lambda: [(' M', 'pa/src/x.ts')]

        exit_code, out, err = self._run_hook(self._bash_payload('git checkout -- pa/src/x.ts'))

        self.assertEqual(exit_code, 2, 'a dirty claimed path must BLOCK (exit 2)')
        self.assertEqual(out, '')
        self.assertIn('r-claim1', err)
        self.assertIn('pa/src/x.ts', err)

    def test_dirty_observed_path_warns_exit0(self):
        self._make_file('pa/src/x.ts')
        checkout_guard.STATUS_PROVIDER = lambda: [(' M', 'pa/src/x.ts')]
        self._write_observation('claude@repo#99', 'pa/src/x.ts')

        exit_code, out, err = self._run_hook(self._bash_payload('git restore pa/src/x.ts'))

        self.assertEqual(exit_code, 0)
        self.assertEqual(err, '')
        ctx = json.loads(out.strip())['hookSpecificOutput']['additionalContext']
        self.assertIn('[pa checkout-guard]', ctx)
        self.assertIn('claude@repo#99', ctx)

    def test_clean_path_passes_silently(self):
        self._make_file('pa/src/x.ts')
        self._write_reservations([self._claim()])
        checkout_guard.STATUS_PROVIDER = lambda: []

        exit_code, out, err = self._run_hook(self._bash_payload('git checkout -- pa/src/x.ts'))

        self.assertEqual(exit_code, 0)
        self.assertEqual(out, '')
        self.assertEqual(err, '')

    def test_read_only_command_is_silent_and_never_spawns_status(self):
        self._make_file('pa/src/x.ts')
        self._write_reservations([self._claim()])

        def _boom():
            raise AssertionError('STATUS_PROVIDER must not run for a read-only command')
        checkout_guard.STATUS_PROVIDER = _boom

        exit_code, out, err = self._run_hook(self._bash_payload('git status --porcelain'))
        self.assertEqual(exit_code, 0)
        self.assertEqual(out, '')
        self.assertEqual(err, '')

    def test_stale_observation_beyond_2h_is_ignored(self):
        self._make_file('pa/src/x.ts')
        checkout_guard.STATUS_PROVIDER = lambda: [(' M', 'pa/src/x.ts')]
        self._write_observation('claude@repo#old', 'pa/src/x.ts', minutes_ago=180)

        exit_code, out, err = self._run_hook(self._bash_payload('git restore pa/src/x.ts'))
        self.assertEqual(exit_code, 0)
        self.assertEqual(out, '', 'a >2h-old observation must not warn')

    def test_status_provider_failure_on_claim_overlap_warns_never_blocks(self):
        self._make_file('pa/src/x.ts')
        self._write_reservations([self._claim()])
        checkout_guard.STATUS_PROVIDER = lambda: None

        exit_code, out, err = self._run_hook(self._bash_payload('git checkout -- pa/src/x.ts'))
        self.assertEqual(exit_code, 0, 'unverifiable dirty state degrades to warn, never block')
        self.assertEqual(err, '')
        ctx = json.loads(out.strip())['hookSpecificOutput']['additionalContext']
        self.assertIn('[pa checkout-guard]', ctx)

    def test_no_overlap_means_no_status_spawn(self):
        self._make_file('pa/src/other.ts')
        self._make_file('pa/src/x.ts')
        self._write_reservations([])  # live store, zero rows

        def _boom():
            raise AssertionError('STATUS_PROVIDER must not run without a claim/observation overlap')
        checkout_guard.STATUS_PROVIDER = _boom

        exit_code, out, err = self._run_hook(self._bash_payload('git checkout -- pa/src/other.ts'))
        self.assertEqual(exit_code, 0)
        self.assertEqual(out, '')
        self.assertEqual(err, '')

    def test_block_appends_one_log_line(self):
        self._make_file('pa/src/x.ts')
        self._write_reservations([self._claim()])
        checkout_guard.STATUS_PROVIDER = lambda: [(' M', 'pa/src/x.ts')]

        exit_code, out, err = self._run_hook(self._bash_payload('git checkout -- pa/src/x.ts'))
        self.assertEqual(exit_code, 2)

        lines = self._app_log_lines()
        self.assertEqual(len(lines), 1)
        self.assertEqual(lines[0]['module'], 'checkout-guard')
        self.assertEqual(lines[0]['message'], 'checkout block')
        self.assertRegex(lines[0]['refId'], r'^s-[0-9a-f]{12}$')
        self.assertEqual(lines[0]['reservationId'], 'r-claim1')

    def test_malformed_stdin_is_silent_exit0(self):
        exit_code, out, err = self._run_hook('not json at all {{{')
        self.assertEqual(exit_code, 0)
        self.assertEqual(out, '')
        self.assertEqual(err, '')

    def test_non_bash_tool_is_silent(self):
        exit_code, out, err = self._run_hook({
            'session_id': 's-1',
            'tool_name': 'Edit',
            'tool_input': {'file_path': str(self.repo_root / 'x.ts')},
        })
        self.assertEqual(exit_code, 0)
        self.assertEqual(out, '')
        self.assertEqual(err, '')

    def test_own_claim_does_not_block_end_to_end(self):
        self._make_file('pa/src/x.ts')
        self._write_reservations([self._claim(bus='claude@repo#me')])
        checkout_guard.SELF_ADDRESS_PROVIDER = lambda payload: 'claude@repo#me'
        checkout_guard.STATUS_PROVIDER = lambda: [(' M', 'pa/src/x.ts')]

        exit_code, out, err = self._run_hook(self._bash_payload('git checkout -- pa/src/x.ts'))
        self.assertEqual(exit_code, 0, 'own claim must never block')
        self.assertEqual(out, '')
        self.assertEqual(err, '')


if __name__ == '__main__':
    unittest.main()
