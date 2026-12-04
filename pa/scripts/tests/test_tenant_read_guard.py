"""Unit tests for pa/scripts/hooks/tenant-read-guard.py (WP-9, 2026-11-18).

Member-tenant leak-fence wave, class C (spec §3.3
plans/2026-11-18-member-tenant-leak-SPEC.md). Every test drives the REAL
guard end-to-end (stdin payload -> exit code / stderr / app.log.jsonl)
against a temp PA_HOME, a temp REPO_ROOT and a temp claude home — never the
real ~/.pa, the repo checkout, or the real ~/.claude:

  1. Operator env (PA_WORKER_TENANT_ROLE absent or 'operator')  -> exit 0
     unless the path is a family account's own space (the WP-19 operator
     arm refuses those); every path OUTSIDE member spaces keeps exit 0
     (account-isolation re-anchor (WP-19)).
  2. Member env + Read of each deny-list class                  -> DENIED (exit 2)
  3. Member env + Read of HER store/brain (tenant substring)    -> allowed
  4. Member env + Read of files/answers carrying one of HER
     PA_VOICE_INBOX_TASK_IDS ids                                -> allowed
  5. Member env + Read of shared-by-design surfaces (docs,
     projects scripts)                                          -> allowed
  6. Bash best-effort layer: db path without `tenant_id` denied, with it
     allowed; logs/plans denied; projects/ script exec allowed; lane/brain/
     files allowances honored.
  7. Corrupt payload -> exit 0 (fail-open, family posture).

Probe precondition (spec WP-9 step 1): these tests prove the guard LOGIC
discriminates; the live binding probe (a member-stamped claude CLI session
in a brain dir hitting a denied Read) is a separate dispatch artifact and is
recorded in plans/2026-11-18-member-tenant-leak-briefs/WP-09-REPORT.md.

Harness note (mirrors test_core_mutation_guard.py): the module file is
hyphenated, so it is loaded via importlib under the underscore name. Every
discriminator/allowance env var is PINNED per test — a suite accidentally
launched inside a member dispatch would otherwise inherit the env and read
the wrong branch.

Run: python -m pytest pa/scripts/tests/test_tenant_read_guard.py -q
     (CI: python -m unittest discover -s pa/scripts/tests -p "test_tenant_read_guard.py")
"""
import base64
import importlib.util
import io
import json
import os
import re
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

_HOOKS_DIR = Path(__file__).resolve().parents[1] / 'hooks'
# TENANT_READ_GUARD_UNDER_TEST redirects the suite at a scratch copy (can-fail
# proofs neuter rules in a copy, never in the live hook).
_MODULE_PATH = Path(os.environ.get('TENANT_READ_GUARD_UNDER_TEST') or (_HOOKS_DIR / 'tenant-read-guard.py'))


def _load_tenant_read_guard():
    spec = importlib.util.spec_from_file_location('tenant_read_guard', _MODULE_PATH)
    module = importlib.util.module_from_spec(spec)
    sys.modules['tenant_read_guard'] = module
    spec.loader.exec_module(module)
    return module


tenant_read_guard = _load_tenant_read_guard()

_TENANT_ID = 't-1700000000001'
_MY_TASK_ID = 'vi-a1b2c3d4e5f6'
# A synthetic Windows-style home path; the guard fences any run-tracked --cwd, so the user name is arbitrary.
_WIN_HOME = 'C:/Users/user'
_MY_OTHER_TASK_ID = 'vi-000000000001'
# A DIFFERENT member tenant's id — never in this session's env.
_FOREIGN_TENANT_ID = 't-9999999999999'
_FOREIGN_TASK_ID = 'vi-ffffffffffff'

ENV_KEYS = ('PA_HOME', 'PA_WORKER_TENANT_ROLE', 'PA_VOICE_INBOX_TENANT',
            'PA_VOICE_INBOX_TASK_IDS', 'PA_WORKER_DISPATCH_ID',
            # Notes-root keys: env overrides secrets.env, so a machine
            # value would leak into the derivation tests.
            'OBSIDIAN_BRIEFS_DIR', 'PA_NOTES_ROOT', 'PA_KB_SOURCES_PATH',
            # WP-FENCE: the operator profile root (env beats config data_repo).
            'PA_PROFILE_ROOT')


class TenantReadGuardTestCase(unittest.TestCase):
    def setUp(self):
        # .resolve() is load-bearing: the guard resolves every input path, so
        # an unresolved default-TEMP link spelling would never match the
        # pinned roots (same trap as test_core_mutation_guard.py's setUp).
        self.tmp_root = Path(tempfile.mkdtemp(prefix='trg-test-')).resolve()
        self.repo_root = self.tmp_root / 'repo'
        self.repo_root.mkdir()
        self.pa_home = self.tmp_root / 'pa-home'
        self.pa_home.mkdir()
        self.claude_home = self.tmp_root / 'claude-home'
        self.claude_home.mkdir()

        self._orig_repo_root = tenant_read_guard.REPO_ROOT
        self._orig_claude_home = tenant_read_guard.CLAUDE_HOME
        self._orig_notes_root = tenant_read_guard.NOTES_ROOT
        self.notes_root = self.tmp_root / 'Demo Repos' / 'notes'
        self.notes_root.mkdir(parents=True)
        tenant_read_guard.NOTES_ROOT = self.notes_root
        tenant_read_guard.REPO_ROOT = self.repo_root
        tenant_read_guard.CLAUDE_HOME = self.claude_home

        self._saved_env = {k: os.environ.get(k) for k in ENV_KEYS}
        os.environ['PA_HOME'] = str(self.pa_home)
        for k in ENV_KEYS[1:]:
            os.environ.pop(k, None)

    def tearDown(self):
        tenant_read_guard.REPO_ROOT = self._orig_repo_root
        tenant_read_guard.CLAUDE_HOME = self._orig_claude_home
        tenant_read_guard.NOTES_ROOT = self._orig_notes_root
        for k, v in self._saved_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.tmp_root, ignore_errors=True)

    # ---- helpers ----

    def _set_member(self):
        os.environ['PA_WORKER_TENANT_ROLE'] = 'member'
        os.environ['PA_VOICE_INBOX_TENANT'] = _TENANT_ID
        os.environ['PA_VOICE_INBOX_TASK_IDS'] = f'{_MY_TASK_ID},{_MY_OTHER_TASK_ID}'

    def _set_member_no_tenant_env(self):
        os.environ['PA_WORKER_TENANT_ROLE'] = 'member'
        os.environ.pop('PA_VOICE_INBOX_TENANT', None)
        os.environ.pop('PA_VOICE_INBOX_TASK_IDS', None)

    def _pa(self, rel):
        return str(self.pa_home / rel)

    def _claude(self, rel):
        return str(self.claude_home / rel)

    def _repo(self, rel):
        return str(self.repo_root / rel)

    def _make_file(self, path):
        p = Path(path)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text('x', encoding='utf-8')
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
            exit_code = tenant_read_guard.main()
        finally:
            sys.stdin, sys.stdout, sys.stderr = old_stdin, old_stdout, old_stderr
        return exit_code, out.getvalue(), err.getvalue()

    def _read_payload(self, path, tool='Read'):
        field = 'path' if tool in ('Grep', 'Glob') else 'file_path'
        return {
            'tool_name': tool,
            'tool_input': {field: path},
            'cwd': str(self.repo_root),
            'session_id': 'sess-test',
        }

    def _write_payload(self, path, tool='Write'):
        return {
            'tool_name': tool,
            'tool_input': {'file_path': path, 'content': 'x'},
            'cwd': str(self.repo_root),
            'session_id': 'sess-test',
        }

    def _bash_payload(self, command):
        return {
            'tool_name': 'Bash',
            'tool_input': {'command': command},
            'cwd': str(self.repo_root),
            'session_id': 'sess-test',
        }

    def _log_lines(self):
        f = self.pa_home / 'app.log.jsonl'
        if not f.exists():
            return []
        return [json.loads(line) for line in f.read_text(encoding='utf-8').splitlines() if line.strip()]

    def _guard_entries(self):
        return [e for e in self._log_lines() if e.get('module') == 'tenant-read-guard']

    # ---- Proof 1: operator/no-env sessions keep exit 0 on every path
    # outside member spaces (account-isolation re-anchor (WP-19): the
    # operator arm now parses the payload and refuses member spaces; all
    # these denied-class paths are outside them). ----

    def test_proof1_no_env_exit_zero_even_for_denied_paths(self):
        self._make_file(self._pa('data/profile.json'))
        for payload in (
            self._read_payload(self._pa('data/profile.json')),
            self._read_payload(self._pa('logs/app.log.jsonl'), tool='Grep'),
            self._read_payload(self._pa('topic-brains/0_0'), tool='Glob'),
            self._write_payload(self._pa('secrets.env')),
            self._bash_payload(f'type "{self._pa("google-token.json")}"'),
            self._bash_payload(f'sqlite3 "{self._pa("voice_inbox.db")}" "select * from tasks"'),
        ):
            with self.subTest(tool=payload['tool_name']):
                code, _out, _err = self._run_hook(payload)
                self.assertEqual(code, 0,
                                 'operator/no-env sessions must not be denied on paths '
                                 'outside member spaces (account-isolation re-anchor (WP-19))')
        self.assertEqual(self._log_lines(), [])

    def test_proof1b_operator_role_env_exit_zero(self):
        os.environ['PA_WORKER_TENANT_ROLE'] = 'operator'
        self._make_file(self._pa('data/profile.json'))
        code, _out, _err = self._run_hook(self._read_payload(self._pa('data/profile.json')))
        self.assertEqual(code, 0)

    # ---- Proof 2: member Read of each deny-list class DENIED ----

    def test_proof2_member_denies_operator_personal_files(self):
        self._set_member()
        denied = (
            'data/profile.json',
            'reminders.json',
            'google-token.json',
            'google-credentials.json',
            'google-credentials-telegram.json',
            'google-telegram-auth.json',
            'secrets.env',
            'config.yaml',
            'voice-inbox/jwt-secret',
            'conversation-history.jsonl',
            'open-promises.json',
            '.claude/open-promises.json',
            'decisions.sqlite',
            'feedback-rules.yaml',
            'self-improver-audit.jsonl',
            'self-improver-reviews.json',
            'systemic-findings.json',
            'fix-ledger.json',
            'alert-census.json',
            'topic-lane-health.json',
            'voice-inbox/ledger.sqlite',
            'voice_inbox.db',
            'voice-inbox/lane-claims.jsonl',
            'voice-inbox/route-queue-2026-11-18.jsonl',
            'voice-inbox/route-queue.jsonl',
            'data/profile-history-archive-2026.json',
            'telegram-topic-names.json',
            'telegram-dlq.jsonl',
            'telegram-bot-state.json',
        )
        for rel in denied:
            with self.subTest(path=rel):
                code, _out, err = self._run_hook(self._read_payload(self._pa(rel)))
                self.assertEqual(code, 2, f'member Read of {rel} must be BLOCKED')
                self.assertIn("isn't available from this account", err)

    def test_proof2b_member_denies_operator_personal_dirs(self):
        self._set_member()
        denied = (
            'archive/2026/shard.jsonl',
            'logs/app.log.jsonl',
            'logs/worker-tee/pwa-lane-x.out',
            'condition-resume/r-abc.json',
            'topic-threads/1000000003_7822.json',
            'session-copies/sess-1.json',
            'topic-tasks/vi-abc/task.json',
            'observations/dispatch-lane-1.jsonl',
            'notes/memo.md',
        )
        for rel in denied:
            with self.subTest(path=rel):
                code, _out, _err = self._run_hook(self._read_payload(self._pa(rel)))
                self.assertEqual(code, 2, f'member Read of {rel} must be BLOCKED')

    def test_proof2c_member_denies_operator_lane_state(self):
        self._set_member()
        self._make_file(self._pa('voice-inbox/lane-threads/0_0.json'))
        self._make_file(self._pa('topic-brains/0_0/BRAIN.md'))
        code, _out, _err = self._run_hook(self._read_payload(self._pa('voice-inbox/lane-threads/0_0.json')))
        self.assertEqual(code, 2, 'the OPERATOR store file must be blocked for a member')
        code, _out, _err = self._run_hook(self._read_payload(self._pa('topic-brains/0_0/BRAIN.md')))
        self.assertEqual(code, 2, 'the OPERATOR lane brain must be blocked for a member')

    def test_proof2d_member_denies_other_tenant_store_even_with_suffix(self):
        # Her allowance keys on HER env tenant id, not just any .t- suffix.
        self._set_member()
        self._make_file(self._pa(f'voice-inbox/lane-threads/0_0.{_FOREIGN_TENANT_ID}.json'))
        code, _out, _err = self._run_hook(
            self._read_payload(self._pa(f'voice-inbox/lane-threads/0_0.{_FOREIGN_TENANT_ID}.json')))
        self.assertEqual(code, 2, "another tenant's store file must stay blocked")

    def test_proof2e_member_denies_task_files_without_her_ids(self):
        self._set_member()
        code, _out, _err = self._run_hook(
            self._read_payload(self._pa(f'voice-inbox/files/{_FOREIGN_TASK_ID}/audio.wav')))
        self.assertEqual(code, 2)
        code, _out, _err = self._run_hook(
            self._read_payload(self._pa('voice-inbox/answers/legacy-task/answer.txt')))
        self.assertEqual(code, 2)

    def test_proof2f_member_denies_operator_brain_and_transcripts(self):
        self._set_member()
        denied = (
            self._claude('projects/X--Demo-Repo/8f2a.jsonl'),
            self._claude('machine-notes.md'),
            self._claude('shared-capabilities.md'),
            self._claude('brain/rationale.md'),
        )
        for path in denied:
            with self.subTest(path=path):
                code, _out, _err = self._run_hook(self._read_payload(path))
                self.assertEqual(code, 2, 'operator CLI transcripts/memory must be blocked')

    def test_proof2g_member_denies_repo_private_surfaces(self):
        self._set_member()
        denied = (
            ('plans/2026-11-18-member-tenant-leak-SPEC.md', 'file'),
            ('inventory/pa-lib.md', 'file'),
            ('scratch/draft.py', 'file'),
            ('BACKLOG.md', 'file'),
            ('MEMORY.md', 'file'),
            ('CLAUDE.md', 'file'),
            ('FILE_INVENTORY.md', 'file'),
        )
        for rel, _kind in denied:
            with self.subTest(path=rel):
                code, _out, _err = self._run_hook(self._read_payload(self._repo(rel)))
                self.assertEqual(code, 2, f'member Read of repo {rel} must be BLOCKED')

    def test_proof2h_denied_even_when_file_absent_and_backslashes(self):
        # Pattern match, not existence; Windows backslash spellings normcase.
        self._set_member()
        code, _out, _err = self._run_hook(self._read_payload(self._pa('data/profile.json')))
        self.assertEqual(code, 2)
        if os.name == 'nt':  # a backslash spelling is only a path separator on Windows
            backslashed = os.path.join(self._pa('data'), 'profile.json')
            self.assertIn('\\', backslashed)
            code, _out, _err = self._run_hook(self._read_payload(backslashed))
            self.assertEqual(code, 2)

    def test_proof2i_write_edit_grep_glob_denied_too(self):
        # Defense in depth: mutation tools share the fence.
        self._set_member()
        cases = (
            self._write_payload(self._pa('data/profile.json')),
            self._write_payload(self._pa('voice-inbox/lane-threads/0_0.json'), tool='Edit'),
            self._write_payload(self._pa('topic-brains/0_0/NOTE.md'), tool='NotebookEdit'),
            self._read_payload(self._pa('logs'), tool='Grep'),
            self._read_payload(self._pa('topic-brains/0_0'), tool='Glob'),
        )
        for payload in cases:
            with self.subTest(tool=payload['tool_name']):
                code, _out, _err = self._run_hook(payload)
                self.assertEqual(code, 2)

    def test_proof2i2_search_on_an_ancestor_of_a_denied_surface_is_denied(self):
        # Leak-fence code recheck (2026-11-23): Grep/Glob are RECURSIVE — a
        # search rooted at PA_HOME, ~/.pa/data, ~/.pa/voice-inbox, the claude
        # home or the repo root returns the CONTENTS of every denied file
        # beneath it (profile.json, reminders.json, the operator's 0_0.json,
        # transcripts, plans/). The target itself is not on the deny list, so
        # the per-path check alone let it through.
        self._set_member()
        self._make_file(self._pa('data/profile.json'))
        self._make_file(self._pa('voice-inbox/lane-threads/0_0.json'))
        self._make_file(self._claude('projects/p/s.jsonl'))
        self._make_file(self._repo('plans/x.md'))
        ancestors = (
            str(self.pa_home),
            self._pa('data'),
            self._pa('voice-inbox'),
            str(self.claude_home),
            str(self.repo_root),
            str(self.tmp_root),  # an ancestor of every root (home-dir shape)
        )
        for tool in ('Grep', 'Glob'):
            for target in ancestors:
                with self.subTest(tool=tool, target=target):
                    code, _out, err = self._run_hook(self._read_payload(target, tool=tool))
                    self.assertEqual(code, 2, f'{tool} on ancestor {target} must be denied')
                    self.assertIn("isn't available from this account", err)
        # An omitted path searches the session cwd — an ancestor cwd is
        # denied the same way.
        payload = {'tool_name': 'Grep', 'tool_input': {'pattern': 'GitHub'},
                   'cwd': str(self.pa_home), 'session_id': 'sess-test'}
        code, _out, _err = self._run_hook(payload)
        self.assertEqual(code, 2, 'a path-less Grep in an ancestor cwd must be denied')

    def test_proof3e_search_inside_her_own_and_shared_dirs_stays_allowed(self):
        # The ancestor rule is scoped: a search rooted at her own brain dir,
        # her own store dir path, or a shared surface is NOT an ancestor of a
        # denied path and stays open; a path-less Grep in her brain-dir cwd
        # (the lane worker's real cwd) stays open too.
        self._set_member()
        her_dir = self._pa(f'topic-brains/0_0.{_TENANT_ID}')
        self._make_file(her_dir + '/BRAIN.md')
        self._make_file(self._repo('docs/x.md'))
        for target in (her_dir, self._repo('docs'), self._repo('projects')):
            for tool in ('Grep', 'Glob'):
                with self.subTest(tool=tool, target=target):
                    code, _out, _err = self._run_hook(self._read_payload(target, tool=tool))
                    self.assertEqual(code, 0)
        payload = {'tool_name': 'Grep', 'tool_input': {'pattern': 'x'},
                   'cwd': her_dir, 'session_id': 'sess-test'}
        code, _out, _err = self._run_hook(payload)
        self.assertEqual(code, 0)

    def test_proof2i3_file_tool_tilde_and_msys_spellings_resolve_before_the_check(self):
        # Pass 8 (2026-11-23): Claude Code's file tools expand `~` and accept
        # Git Bash `/c/...` spellings, but the guard resolved both as paths
        # RELATIVE to the cwd — outside every root — so `Read ~/.pa/...` or
        # `Read /c/Users/user/.pa/...` reached the operator's files unchecked.
        self._set_member()
        home = self.tmp_root / 'home'
        (home / '.pa' / 'data').mkdir(parents=True)
        (home / '.pa' / 'data' / 'profile.json').write_text('x', encoding='utf-8')
        os.environ['PA_HOME'] = str(home / '.pa')
        saved = {k: os.environ.get(k) for k in ('HOME', 'USERPROFILE')}
        os.environ['HOME'] = str(home)
        os.environ['USERPROFILE'] = str(home)
        try:
            code, _out, _err = self._run_hook(self._read_payload('~/.pa/data/profile.json'))
            self.assertEqual(code, 2, '`~/.pa/...` must resolve to the home dir, not the cwd')
            if os.name == 'nt':
                s = str(home / '.pa' / 'data' / 'profile.json').replace('\\', '/')
                msys = '/' + s[0].lower() + s[2:]
                code, _out, _err = self._run_hook(self._read_payload(msys))
                self.assertEqual(code, 2, f'the MSYS spelling {msys} must resolve to the drive path')
        finally:
            for k, v in saved.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v

    def test_proof2j_tenant_substring_allow_is_scoped_to_lane_state(self):
        # The tenant-substring allow applies ONLY to lane-threads/topic-brains —
        # her id inside an unrelated operator surface must NOT open it.
        self._set_member()
        self._make_file(self._pa(f'logs/lane-{_TENANT_ID}.out'))
        code, _out, _err = self._run_hook(self._read_payload(self._pa(f'logs/lane-{_TENANT_ID}.out')))
        self.assertEqual(code, 2)

    def test_proof2k_member_without_tenant_env_gets_no_allowance(self):
        # Fail-closed: the allowance keys on the dispatch env; a missing stamp
        # must never open her-style paths by suffix shape alone.
        self._set_member_no_tenant_env()
        self._make_file(self._pa(f'voice-inbox/lane-threads/0_0.{_TENANT_ID}.json'))
        code, _out, _err = self._run_hook(
            self._read_payload(self._pa(f'voice-inbox/lane-threads/0_0.{_TENANT_ID}.json')))
        self.assertEqual(code, 2)
        code, _out, _err = self._run_hook(
            self._read_payload(self._pa(f'voice-inbox/files/{_MY_TASK_ID}/audio.wav')))
        self.assertEqual(code, 2)

    # ---- Proof 3: member allowed through her own surfaces ----

    def test_proof3_member_reads_her_store_and_brain(self):
        self._set_member()
        self._make_file(self._pa(f'voice-inbox/lane-threads/0_0.{_TENANT_ID}.json'))
        self._make_file(self._pa(f'topic-brains/0_0.{_TENANT_ID}/BRAIN.md'))
        code, _out, _err = self._run_hook(
            self._read_payload(self._pa(f'voice-inbox/lane-threads/0_0.{_TENANT_ID}.json')))
        self.assertEqual(code, 0, 'her OWN store file must be readable')
        code, _out, _err = self._run_hook(
            self._read_payload(self._pa(f'topic-brains/0_0.{_TENANT_ID}/BRAIN.md')))
        self.assertEqual(code, 0, 'her OWN brain dir must be readable')

    def test_proof3b_member_reads_her_own_task_files(self):
        self._set_member()
        code, _out, _err = self._run_hook(
            self._read_payload(self._pa(f'voice-inbox/files/{_MY_TASK_ID}/audio.wav')))
        self.assertEqual(code, 0, 'her own task attachment must be readable')
        code, _out, _err = self._run_hook(
            self._read_payload(self._pa(f'voice-inbox/answers/{_MY_OTHER_TASK_ID}/answer.txt')))
        self.assertEqual(code, 0, 'her own task answer must be readable')

    def test_proof3c_member_reads_shared_and_public_surfaces(self):
        self._set_member()
        allowed = (
            self._repo('docs/ARCHITECTURE.md'),
            self._repo('pa/docs/bus.md'),
            self._repo('projects/activity-data-sync/scripts/generate_plan.py'),
            self._repo('pa/src/lib/lane-engine/lane-key.ts'),
            self._repo('README.md'),
        )
        for path in allowed:
            with self.subTest(path=path):
                code, _out, _err = self._run_hook(self._read_payload(path))
                self.assertEqual(code, 0, 'shared-by-design / published surfaces stay open')

    def test_proof3e_member_denied_whole_notes_tree(self):
        # 2026-11-23 KB-exposure fix: the operator's notes tree (Ecosystem KB,
        # Mail Briefs, archive, privateroot/...) is denied WHOLE to a member.
        self._set_member()
        n = self.notes_root
        targets = (
            n / 'Ecosystem KB' / 'People & Contacts.md',
            n / 'Ecosystem KB' / 'Financial.md',
            n / 'Mail Briefs' / 'x.md',
            n / 'archive' / 'old.md',
            n / 'privateroot' / 'plan.md',
            n,
        )
        for t in targets:
            for tool in ('Read', 'Edit', 'Write'):
                with self.subTest(path=str(t), tool=tool):
                    code, _o, err = self._run_hook(self._read_payload(str(t), tool=tool))
                    self.assertEqual(code, 2)
                    self.assertIn("isn't available from this account", err)
            for tool in ('Grep', 'Glob'):
                with self.subTest(path=str(t), tool=tool):
                    code, _o, _e = self._run_hook(self._read_payload(str(t), tool=tool))
                    self.assertEqual(code, 2)
        # A search rooted at the notes tree's ANCESTOR covers it too.
        for tool in ('Grep', 'Glob'):
            with self.subTest(ancestor=tool):
                code, _o, _e = self._run_hook(self._read_payload(str(n.parent), tool=tool))
                self.assertEqual(code, 2)
        # Slash-direction / drive-letter-case spellings of the same path.
        kb = str(n / 'Ecosystem KB' / 'People & Contacts.md')
        spellings = [kb.replace('\\', '/'), kb[0].swapcase() + kb[1:]]
        if os.name == 'nt':
            # Backslash paths are a Windows path shape; on POSIX `\tmp\x` is just a
            # relative file name, not the notes tree.
            spellings.append(kb.replace('/', '\\'))
        for spelling in spellings:
            with self.subTest(spelling=spelling):
                code, _o, _e = self._run_hook(self._read_payload(spelling))
                self.assertEqual(code, 2)

    def test_proof3f_bash_notes_tree_spellings_denied(self):
        self._set_member()
        base = str(self.notes_root / 'Ecosystem KB' / 'People & Contacts.md')
        fwd = base.replace('\\', '/')
        spellings = [base, fwd]
        if os.name == 'nt':
            # Drive-letter (MSYS), case-folded and backslash spellings only name the
            # same file on Windows; on POSIX they are different (or no) paths.
            spellings += ['/' + fwd[0].lower() + fwd[2:], fwd.lower(), base.replace('/', '\\')]
        for spelling in spellings:
            for tmpl in ('cat "{p}"', "type '{p}'", 'grep -r secret {p}', 'ls {p}'):
                with self.subTest(cmd=tmpl.format(p=spelling)):
                    code, _o, _e = self._run_hook(self._bash_payload(tmpl.format(p=spelling)))
                    self.assertEqual(code, 2)
        bare = str(self.notes_root).replace('\\', '/')
        code, _o, _e = self._run_hook(self._bash_payload(f'grep -rn "PAN" {bare}'))
        self.assertEqual(code, 2)

    def test_proof3g_operator_reads_notes_tree(self):
        # Operator / unarmed sessions: paths outside member spaces exit 0
        # (account-isolation re-anchor (WP-19)).
        kb = str(self.notes_root / 'Ecosystem KB' / 'People & Contacts.md')
        for env_role in (None, 'operator'):
            if env_role is None:
                os.environ.pop('PA_WORKER_TENANT_ROLE', None)
            else:
                os.environ['PA_WORKER_TENANT_ROLE'] = env_role
            for payload in (self._read_payload(kb), self._read_payload(kb, tool='Grep'),
                            self._bash_payload(f'cat "{kb}"')):
                with self.subTest(role=env_role, tool=payload['tool_name']):
                    code, _o, _e = self._run_hook(payload)
                    self.assertEqual(code, 0)

    def test_proof3h_notes_root_derived_from_secrets_env_not_hardcoded(self):
        # No machine path in the hook: the default (None) derives the root
        # from <PA_HOME>/secrets.env. Both the Ecosystem KB key and the
        # briefs-dir key yield the notes root (their common parent).
        self.assertIsNone(self._orig_notes_root)
        tenant_read_guard.NOTES_ROOT = None
        self._set_member()
        derived = self.tmp_root / 'vault' / 'notes'
        (derived / 'Ecosystem KB').mkdir(parents=True)
        (derived / 'Mail Briefs').mkdir(parents=True)
        kb_file = (derived / 'Ecosystem KB' / 'Sources.md').as_posix()
        for key, val in (('PA_KB_SOURCES_PATH', kb_file),
                         ('OBSIDIAN_BRIEFS_DIR', (derived / 'Mail Briefs').as_posix()),
                         ('PA_NOTES_ROOT', derived.as_posix())):
            (self.pa_home / 'secrets.env').write_text(
                f'# c\nOTHER=1\nexport {key}="{val}"\n', encoding='utf-8')
            with self.subTest(key=key):
                code, _o, _e = self._run_hook(
                    self._read_payload(str(derived / 'Ecosystem KB' / 'People & Contacts.md')))
                self.assertEqual(code, 2)
                code, _o, _e = self._run_hook(
                    self._bash_payload(f'cat "{derived.as_posix()}/Ecosystem KB/Financial.md"'))
                self.assertEqual(code, 2)
                # Outside the derived root stays open.
                code, _o, _e = self._run_hook(
                    self._read_payload(str(self.tmp_root / 'vault' / 'elsewhere.md')))
                self.assertEqual(code, 0)

    def test_proof3i_no_notes_key_denies_nothing_extra_and_warns_once(self):
        tenant_read_guard.NOTES_ROOT = None
        tenant_read_guard._notes_warned = False
        self._set_member()
        for k in ('PA_NOTES_ROOT', 'PA_KB_SOURCES_PATH', 'OBSIDIAN_BRIEFS_DIR'):
            os.environ.pop(k, None)
        self.assertFalse((self.pa_home / 'secrets.env').exists())
        other = self.tmp_root / 'vault' / 'notes' / 'x.md'
        for _ in range(2):
            code, _o, _e = self._run_hook(self._read_payload(str(other)))
            self.assertEqual(code, 0)
        # The other protected roots still apply.
        code, _o, _e = self._run_hook(self._read_payload(self._pa('data/profile.json')))
        self.assertEqual(code, 2)
        warns = [l for l in (self.pa_home / 'app.log.jsonl').read_text(encoding='utf-8').splitlines()
                 if 'notes root unresolved' in l]
        self.assertEqual(len(warns), 1, 'exactly one warning line')

    def test_proof3j_recall_index_denied(self):
        self._set_member()
        for name in ('recall.sqlite', 'recall.sqlite-wal', 'recall.sqlite-shm',
                     'recall.sqlite.bak-2026-10-10T18-35-21'):
            for tool in ('Read', 'Grep'):
                with self.subTest(name=name, tool=tool):
                    code, _o, _e = self._run_hook(self._read_payload(self._pa(name), tool=tool))
                    self.assertEqual(code, 2)
            with self.subTest(name=name, tool='Bash'):
                code, _o, _e = self._run_hook(self._bash_payload(f'sqlite3 "{self._pa(name)}" .dump'))
                self.assertEqual(code, 2)
        # Operator unaffected.
        os.environ.pop('PA_WORKER_TENANT_ROLE', None)
        code, _o, _e = self._run_hook(self._read_payload(self._pa('recall.sqlite')))
        self.assertEqual(code, 0)

    def test_proof3l_top_level_pa_home_databases_denied_by_shape(self):
        self._set_member()
        names = ('conversation-history.sqlite', 'pa.sqlite', 'traces.sqlite', 'reminders.sqlite',
                 'condition_resumes.sqlite', 'blackboard.sqlite', 'conversation-history.sqlite-wal',
                 'pa.sqlite-shm', 'future-store.sqlite3', 'ledger.sqlite.bak-2026-11-23')
        for name in names:
            for tool in ('Read', 'Grep', 'Edit'):
                with self.subTest(name=name, tool=tool):
                    code, _o, _e = self._run_hook(self._read_payload(self._pa(name), tool=tool))
                    self.assertEqual(code, 2)
            fwd = self._pa(name).replace(chr(92), '/')
            for cmd in (f'sqlite3 "{self._pa(name)}" .dump', f"sqlite3 '{fwd}' .tables",
                        f'python -c "import sqlite3;sqlite3.connect(r\'{fwd}\')"',
                        f'cat ~/.pa/{name}', f'sqlite3 $HOME/.pa/{name} .dump',
                        f'sqlite3 $PA_HOME/{name} .dump'):
                with self.subTest(name=name, cmd=cmd):
                    code, _o, _e = self._run_hook(self._bash_payload(cmd))
                    self.assertEqual(code, 2)
        # Operator / unarmed unchanged.
        os.environ.pop('PA_WORKER_TENANT_ROLE', None)
        code, _o, _e = self._run_hook(self._read_payload(self._pa('pa.sqlite')))
        self.assertEqual(code, 0)
        code, _o, _e = self._run_hook(self._bash_payload(f'sqlite3 {self._pa("pa.sqlite")} .dump'))
        self.assertEqual(code, 0)

    def test_proof3m_voice_inbox_ledger_subdir_not_caught_by_shape_rule(self):
        # The ledger lives in a SUBDIRECTORY: her own task scripts keep the
        # Bash tenant_id allowance; the top-level shape rule must not catch it.
        self._set_member()
        ledger = self._pa('voice-inbox/ledger.sqlite')
        code, _o, _e = self._run_hook(self._bash_payload(
            f'sqlite3 "{ledger}" "select * from tasks where tenant_id = \'{_TENANT_ID}\'"'))
        self.assertEqual(code, 0, 'own-rows query under the tenant_id allowance stays allowed')
        code, _o, _e = self._run_hook(self._bash_payload(f'sqlite3 "{ledger}" "select * from tasks"'))
        self.assertEqual(code, 2, 'no tenant_id: still denied by the EXISTING db class, not the shape rule')
        self.assertFalse(tenant_read_guard._bash_names_top_level_db(
            tenant_read_guard._norm(f'sqlite3 "{ledger}"')))
        self.assertTrue(tenant_read_guard._bash_names_top_level_db(
            tenant_read_guard._norm(f'sqlite3 "{self._pa("pa.sqlite")}"')))

    def test_proof3k_tenant_allow_is_exact_segment_not_substring(self):
        # Member id t-16500000014 must NOT open t-1650000001448's files.
        os.environ['PA_WORKER_TENANT_ROLE'] = 'member'
        os.environ['PA_VOICE_INBOX_TENANT'] = 't-16500000014'
        os.environ['PA_VOICE_INBOX_TASK_IDS'] = 'vi-a1b2c3d4e5f6'
        own = (self._pa('voice-inbox/lane-threads/0_5.t-16500000014.json'),
               self._pa('topic-brains/0_5.t-16500000014/BRAIN.md'),
               self._pa('topic-brains/-100_2.t-16500000014/BRAIN.md'))
        foreign = (self._pa('voice-inbox/lane-threads/0_5.t-1650000001448.json'),
                   self._pa('topic-brains/0_5.t-1650000001448/BRAIN.md'),
                   self._pa('topic-brains/0_5.xt-16500000014/BRAIN.md'),
                   self._pa('voice-inbox/lane-threads/0_5.json'),
                   self._pa('voice-inbox/lane-threads/t-16500000014/0_5.json'),
                   self._pa('voice-inbox/files/vi-a1b2c3d4e5f6x/audio.wav'),
                   self._pa('voice-inbox/files/other/vi-a1b2c3d4e5f6/audio.wav'))
        for path in own:
            with self.subTest(own=path):
                code, _o, _e = self._run_hook(self._read_payload(path))
                self.assertEqual(code, 0)
        for path in foreign:
            with self.subTest(foreign=path):
                code, _o, _e = self._run_hook(self._read_payload(path))
                self.assertEqual(code, 2)
        # Bash layer: whole-token match, not substring.
        code, _o, _e = self._run_hook(self._bash_payload(
            f'cat {self._pa("voice-inbox/lane-threads/0_5.t-1650000001448.json")}'))
        self.assertEqual(code, 2)
        code, _o, _e = self._run_hook(self._bash_payload(
            f'cat {self._pa("voice-inbox/lane-threads/0_5.t-16500000014.json")}'))
        self.assertEqual(code, 0)

    def test_proof3d_other_pa_home_files_open(self):
        # Not on the deny list -> allowed (model/quota tooling config etc).
        self._set_member()
        for rel in ('model-capabilities.json', 'quota-state/zclaude.json',
                    'voice-inbox/delivery-dlq.jsonl', 'cli-parity-targets.json'):
            with self.subTest(path=rel):
                code, _out, _err = self._run_hook(self._read_payload(self._pa(rel)))
                self.assertEqual(code, 0)

    # ---- Proof 4: Bash best-effort layer ----

    def test_proof4_bash_db_denied_without_tenant_id_allowed_with(self):
        self._set_member()
        db = self._pa('voice_inbox.db')
        code, _out, _err = self._run_hook(
            self._bash_payload(f'sqlite3 "{db}" "SELECT * FROM tasks"'))
        self.assertEqual(code, 2, 'db read without a tenant filter must be blocked')
        code, _out, _err = self._run_hook(
            self._bash_payload(f'sqlite3 "{db}" "SELECT * FROM tasks WHERE tenant_id=\'{_TENANT_ID}\'"'))
        self.assertEqual(code, 0, 'her own tenant-filtered db query must pass')
        ledger = self._pa('voice-inbox/ledger.sqlite')
        code, _out, _err = self._run_hook(self._bash_payload(f'python -c "open(r\'{ledger}\')"'))
        self.assertEqual(code, 2)

    def test_proof4b_bash_logs_and_repo_private_denied(self):
        self._set_member()
        code, _out, _err = self._run_hook(
            self._bash_payload(f'tail -5 "{self._pa("logs/app.log.jsonl")}"'))
        self.assertEqual(code, 2)
        code, _out, _err = self._run_hook(
            self._bash_payload(f'cat "{self._repo("plans/2026-11-18-member-tenant-leak-SPEC.md")}"'))
        self.assertEqual(code, 2)
        code, _out, _err = self._run_hook(
            self._bash_payload(f'type "{self._claude("machine-notes.md")}"'))
        self.assertEqual(code, 2)
        code, _out, _err = self._run_hook(
            self._bash_payload(f'cat "{self._pa("topic-brains/0_0/BRAIN.md")}"'))
        self.assertEqual(code, 2)

    def test_proof4c_bash_lane_brain_files_allowances(self):
        self._set_member()
        code, _out, _err = self._run_hook(
            self._bash_payload(f'cat "{self._pa(f"voice-inbox/lane-threads/0_0.{_TENANT_ID}.json")}"'))
        self.assertEqual(code, 0)
        code, _out, _err = self._run_hook(
            self._bash_payload(f'cat "{self._pa(f"voice-inbox/files/{_MY_TASK_ID}/audio.wav")}"'))
        self.assertEqual(code, 0)
        code, _out, _err = self._run_hook(
            self._bash_payload(f'python "{self._repo("projects/foo/scripts/her_flow.py")}"'))
        self.assertEqual(code, 2, 'repo scripts outside the member allowlist are denied (member CLI deny wave)')

    def test_proof4e_bash_recursive_reach_at_a_bare_denied_or_ancestor_dir_denied(self):
        # Leak-fence code recheck (2026-11-23), the Bash twin of proof2i2: a
        # command naming PA_HOME, ~/.pa/data, ~/.pa/voice-inbox, a denied dir
        # WITHOUT its trailing slash, or the claude home reaches every denied
        # file beneath it (`grep -r`, `rg`, `ls`, `findstr /s`), although the
        # string names no denied FILE path.
        self._set_member()
        commands = (
            f'grep -r GitHub "{self.pa_home}"',
            f'grep -rn billing {self._pa("data")}',
            f'rg "open cards" "{self._pa("voice-inbox")}"',
            f'ls {self._pa("logs")}',
            f'grep -r x "{self._pa("topic-brains")}/"',
            f'findstr /s /i plan "{self.claude_home}"',
            f'grep -r x "{self._claude("projects")}"; echo done',
            'grep -r GitHub ~/.pa',
            'grep -r GitHub ~/.pa/condition-resume | head',
        )
        for command in commands:
            with self.subTest(command=command):
                code, _out, err = self._run_hook(self._bash_payload(command))
                self.assertEqual(code, 2, f'must deny: {command}')
                self.assertIn("isn't available from this account", err)

    def test_proof4g_bash_tilde_spelling_of_the_claude_home_is_denied(self):
        # Leak-fence code recheck pass 7 (2026-11-23): the Bash layer spelled
        # PA_HOME three ways (absolute, `~/.pa`, home/.pa) but the claude home
        # only absolutely — `cat ~/.claude/projects/<p>/<s>.jsonl` (the
        # operator's transcripts) passed.
        self._set_member()
        commands = (
            'cat ~/.claude/projects/p/s.jsonl',
            'grep -r plan ~/.claude',
            'type ~/.claude/machine-notes.md',
            'ls ~/.claude/brain/',
        )
        for command in commands:
            with self.subTest(command=command):
                code, _out, _err = self._run_hook(self._bash_payload(command))
                self.assertEqual(code, 2, f'must deny: {command}')

    def test_proof4h_bash_msys_spelling_is_denied(self):
        # Claude Code's Bash tool on Windows is Git Bash, where a worker
        # naturally writes `/c/Users/user` — the MSYS spelling of the same
        # denied paths must deny too (pass 7, 2026-11-23).
        if os.name != 'nt':
            self.skipTest('MSYS drive spelling is a Windows shape')
        self._set_member()

        def msys(p):
            s = str(p).replace('\\', '/')
            return '/' + s[0].lower() + s[2:] if len(s) > 1 and s[1] == ':' else s
        commands = (
            f'cat "{msys(self._pa("data/profile.json"))}"',
            f'grep -r x {msys(self.pa_home)}',
            f'cat "{msys(self._claude("projects/p/s.jsonl"))}"',
            f'cat "{msys(self._repo("plans/x.md"))}"',
        )
        for command in commands:
            with self.subTest(command=command):
                code, _out, _err = self._run_hook(self._bash_payload(command))
                self.assertEqual(code, 2, f'must deny: {command}')
        code, _out, _err = self._run_hook(self._bash_payload(
            f'cat "{msys(self._pa(f"voice-inbox/lane-threads/0_0.{_TENANT_ID}.json"))}"'))
        self.assertEqual(code, 0, 'her own store stays open in the MSYS spelling')

    def test_proof4i_bash_env_variable_spellings_are_denied(self):
        # Pass 9 (2026-11-23): a worker commonly spells the homes through an
        # environment variable — bash `$HOME`/`${HOME}`, cmd `%USERPROFILE%`,
        # PowerShell `$env:USERPROFILE`, and `$PA_HOME` itself.
        self._set_member()
        commands = (
            'cat $HOME/.pa/reminders.json',
            'cat "${HOME}/.pa/data/profile.json"',
            'type %USERPROFILE%\\.pa\\secrets.env',
            'Get-Content $env:USERPROFILE\\.pa\\data\\profile.json',
            'cat $USERPROFILE/.claude/projects/p/s.jsonl',
            'grep -r GitHub $PA_HOME',
            'cat "${PA_HOME}/condition-resume/cr-1.json"',
            'type %PA_HOME%\\open-promises.json',
            'Get-ChildItem -Recurse $env:PA_HOME',
            'grep -r x $HOME/.claude',
        )
        for command in commands:
            with self.subTest(command=command):
                code, _out, _err = self._run_hook(self._bash_payload(command))
                self.assertEqual(code, 2, f'must deny: {command}')
        code, _out, _err = self._run_hook(self._bash_payload(
            f'cat "$PA_HOME/voice-inbox/lane-threads/0_0.{_TENANT_ID}.json"'))
        self.assertEqual(code, 0, 'her own store stays open through $PA_HOME')

    def test_proof4f_bash_her_own_dirs_and_sanctioned_flows_stay_open(self):
        self._set_member()
        commands = (
            f'grep -r x "{self._pa(f"topic-brains/0_0.{_TENANT_ID}")}"',
            f'ls "{self._pa(f"voice-inbox/files/{_MY_TASK_ID}")}"',
            f'python "{self._repo("projects/voice-inbox/scripts/task_complete.py")}" --task {_MY_TASK_ID} --summary ok',
            f'grep -r term "{self._repo("docs")}"',
        )
        for command in commands:
            with self.subTest(command=command):
                code, _out, _err = self._run_hook(self._bash_payload(command))
                self.assertEqual(code, 0, f'must allow: {command}')

    def test_proof4d_bash_other_member_data_allowed(self):
        self._set_member()
        code, _out, _err = self._run_hook(
            self._bash_payload(f'python "{self._repo("projects/reminders/condition_resume.py")}" list'))
        self.assertEqual(code, 0, 'condition_resume list must pass the path layer (WP-8 filters rows)')

    # ---- Proof 5: log entry shape ----

    def test_proof5_log_entry_shape(self):
        self._set_member()
        self._make_file(self._pa('data/profile.json'))
        code, _out, _err = self._run_hook(self._read_payload(self._pa('data/profile.json')))
        self.assertEqual(code, 2)
        entries = self._guard_entries()
        self.assertEqual(len(entries), 1, 'exactly one deterministic log line per denial')
        e = entries[0]
        self.assertEqual(e['level'], 'warn')
        self.assertEqual(e['message'], 'tenant read denied')
        self.assertRegex(e['refId'], r'^s-[0-9a-f]{12}$')
        self.assertIn('profile.json', e['path'])
        self.assertEqual(e['toolName'], 'Read')
        self.assertEqual(e['hookSessionId'], 'sess-test')

    def test_proof5b_denial_message_is_an_honest_refusal(self):
        self._set_member()
        self._make_file(self._pa('data/profile.json'))
        _code, _out, err = self._run_hook(self._read_payload(self._pa('data/profile.json')))
        self.assertIn("isn't available from this account", err)
        self.assertNotIn('profile.json', err)

    # ---- Proof 6: corrupt payload - member FAILS CLOSED, operator fails open ----

    def test_proof6b_armed_member_fails_closed_on_malformed_or_internal_error(self):
        self._set_member()
        for payload in ('not-json', '', '[]'):
            with self.subTest(payload=payload):
                code, _out, err = self._run_hook(payload)
                self.assertEqual(code, 2)
                self.assertIn("couldn't be checked", err)
                self.assertNotIn('malformed', err)
        # The sentence names no reason, so the denial log must keep it.
        self.assertIn('malformed hook input', [e.get('path') for e in self._guard_entries()])
        # Internal error mid-check (a patched helper raising) also refuses.
        orig = tenant_read_guard._check_file_tool
        tenant_read_guard._check_file_tool = lambda payload: (_ for _ in ()).throw(RuntimeError('boom'))
        try:
            code, _out, err = self._run_hook(self._read_payload(self._repo('README.md')))
        finally:
            tenant_read_guard._check_file_tool = orig
        self.assertEqual(code, 2)
        self.assertIn("couldn't be checked", err)
        # Operator / unarmed: fail-open, no stderr (account-isolation
        # re-anchor (WP-19): the payload IS parsed now; the operator arm
        # judges only member-owned spaces, and malformed input and internal
        # errors still exit 0).
        for role in (None, 'operator'):
            if role is None:
                os.environ.pop('PA_WORKER_TENANT_ROLE', None)
            else:
                os.environ['PA_WORKER_TENANT_ROLE'] = role
            for payload in ('not-json', '', '[]'):
                with self.subTest(role=role, payload=payload):
                    code, out, err = self._run_hook(payload)
                    self.assertEqual((code, out, err), (0, '', ''))
            tenant_read_guard._check_file_tool = lambda payload: (_ for _ in ()).throw(RuntimeError('boom'))
            try:
                code, _o, err = self._run_hook(self._read_payload(self._repo('README.md')))
            finally:
                tenant_read_guard._check_file_tool = orig
            self.assertEqual((code, err), (0, ''))

    def test_proof6_corrupt_payload_fails_open(self):
        # Well-formed JSON the hook has nothing to judge: still exit 0 (not a
        # file read / no command) - only unparseable input fails closed.
        self._set_member()
        for payload in ('{"tool_name": "Read"}',
                        {'tool_name': 'Read', 'tool_input': None},
                        {'tool_name': 'Read', 'tool_input': {}},
                        {'tool_name': 'Bash', 'tool_input': {'command': 42}}):
            with self.subTest(payload=payload):
                code, _out, _err = self._run_hook(payload)
                self.assertEqual(code, 0, 'fail-open: never break the session on our own failure')
        self.assertEqual(self._log_lines(), [])


    # ---- Proof 7: the operator's credential vault (2026-11-23) ----

    def _vault_files(self):
        return (self._pa('vault/vault.key'), self._pa('vault/vault.key.wrapped'),
                self._pa('vault/credentials.enc'), self._repo('vault-key-backup/vault.key'))

    def test_proof7_member_file_tools_denied_vault(self):
        self._set_member()
        for f in self._vault_files():
            self._make_file(f)
        targets = self._vault_files() + (self._pa('vault'), self._repo('vault-key-backup'),
                                         self._pa('vault/not-yet-created.bin'))
        for f in targets:
            for tool in ('Read', 'Grep', 'Glob'):
                with self.subTest(path=f, tool=tool):
                    code, _o, _e = self._run_hook(self._read_payload(f, tool=tool))
                    self.assertEqual(code, 2, f'{tool} must deny {f}')
            for tool in ('Edit', 'Write', 'NotebookEdit'):
                with self.subTest(path=f, tool=tool):
                    code, _o, _e = self._run_hook(self._write_payload(f, tool=tool))
                    self.assertEqual(code, 2, f'{tool} must deny {f}')

    def test_proof7b_member_search_rooted_at_an_ancestor_denied_vault(self):
        self._set_member()
        for f in self._vault_files():
            self._make_file(f)
        for root in (str(self.pa_home), str(self.repo_root)):
            for tool in ('Grep', 'Glob'):
                with self.subTest(root=root, tool=tool):
                    code, _o, _e = self._run_hook(self._read_payload(root, tool=tool))
                    self.assertEqual(code, 2)

    def test_proof7c_member_bash_reach_of_vault_denied(self):
        self._set_member()
        pa, repo = str(self.pa_home), str(self.repo_root)

        def msys(p):
            return '/' + p[0].lower() + p[2:].replace('\\', '/') if len(p) > 2 and p[1] == ':' else p

        commands = (
            f'cat "{pa}/vault/vault.key"',
            f'type "{pa}\\vault\\credentials.enc"',
            f'cat {msys(pa)}/vault/vault.key',
            f'cat "{repo}/vault-key-backup/vault.key"',
            f'cat {msys(repo)}/vault-key-backup/vault.key',
            'cat $PA_HOME/vault/vault.key',
            'type %PA_HOME%\\vault\\vault.key',
            'Get-Content $env:PA_HOME\\vault\\vault.key',
            'cat ~/.pa/vault/vault.key',
            'cat $HOME/.pa/vault/credentials.enc',
            'Get-Content $env:USERPROFILE\\.pa\\vault\\vault.key',
            f'ls "{pa}/vault"',
            f'grep -r x {pa}/vault',
            'cat vault-key-backup/vault.key',
            'cat ../vault-key-backup/vault.key',
        )
        for command in commands:
            with self.subTest(command=command):
                code, _o, _e = self._run_hook(self._bash_payload(command))
                self.assertEqual(code, 2, f'must deny: {command}')

    def test_proof7d_member_bash_invoking_vault_scripts_denied(self):
        self._set_member()
        repo = str(self.repo_root)
        commands = (
            'python pa/scripts/credential_vault.py get --service x',
            f'python "{repo}/pa/scripts/credential_vault.py" get --service x',
            f'python3 {repo}\\pa\\scripts\\totp_code.py --service x',
            'cd pa/scripts && python totp_code.py --service x',
            'py -3 ./totp_code.py --service x',
            '"C:/Program Files/Python/python.exe" D:/r/pa/scripts/credential_vault.py list',
            'PYTHONPATH=pa/scripts python -m credential_vault get --service x',
            'python -c "import totp_code; print(totp_code.main())"',
            'python CREDENTIAL_VAULT.PY get --service x',
        )
        for command in commands:
            with self.subTest(command=command):
                code, _o, _e = self._run_hook(self._bash_payload(command))
                self.assertEqual(code, 2, f'must deny: {command}')

    def test_proof7e_operator_and_unrelated_member_commands_unaffected(self):
        for f in self._vault_files():
            self._make_file(f)
        operator_payloads = (
            self._read_payload(self._pa('vault/vault.key')),
            self._read_payload(str(self.pa_home), tool='Grep'),
            self._bash_payload('python pa/scripts/credential_vault.py get --service x'),
            self._bash_payload('python pa/scripts/totp_code.py --service x'),
            self._bash_payload(f'cat "{self._repo("vault-key-backup/vault.key")}"'),
        )
        for role in (None, 'operator'):
            if role:
                os.environ['PA_WORKER_TENANT_ROLE'] = role
            for payload in operator_payloads:
                with self.subTest(role=role, tool=payload['tool_name']):
                    self.assertEqual(self._run_hook(payload), (0, '', ''))
        self._set_member()
        for command in ('python projects/voice-inbox/scripts/task_input.py --help',
                        'ls pa/scripts', 'echo vaulted'):
            with self.subTest(command=command):
                self.assertEqual(self._run_hook(self._bash_payload(command))[0], 0)
        self._make_file(self._pa('vault-ish/x'))
        self.assertEqual(self._run_hook(self._read_payload(self._pa('vault-ish/x')))[0], 0)

    # ---- Proof 8: member pa CLI / repo-script allowlist (member CLI deny wave) ----

    _ALLOWED_SCRIPTS = (
        'projects/voice-inbox/scripts/task_complete.py',
        'projects/voice-inbox/scripts/task_telemetry.py',
        'projects/voice-inbox/scripts/task_input.py',
        'projects/voice-inbox/scripts/task_request.py',
        'projects/voice-inbox/scripts/check_routed_work.py',
        'projects/reminders/condition_resume.py',
    )

    def _pa_cli_commands(self):
        r = str(self.repo_root).replace('\\', '/')
        enc = base64.b64encode('pa health'.encode('utf-16-le')).decode('ascii')
        return (
            'pa rules list', 'pa', 'pa.cmd ref s-000000000000', 'PA_X=1 pa notify', 'env pa bus inbox',
            'cd /tmp && pa health', 'echo hi | pa ref x', 'true; pa recall x', 'ls || pa doctor',
            'bash -c "pa recall x"', "sh -c 'pa notify'", 'x=$(pa rules list)', 'echo `pa ref a`',
            'echo "$(pa ref a)"', 'node C:/Users/x/node_modules/pa-cli/dist/bin/pa.js health',
            f'node "{r}/pa/dist/bin/pa.js" health', 'npx pa health', 'powershell -NoProfile -Command "pa notify"',
            'cmd /c pa health', 'bash <<EOF\npa notify\nEOF', f'pwsh -EncodedCommand {enc}',
            'timeout 5 pa health', 'nohup pa watch list &', '/usr/local/bin/pa health',
        )

    def _repo_script_commands(self):
        r = str(self.repo_root).replace('\\', '/')
        (self.repo_root / 'pa').mkdir(exist_ok=True)
        return (
            f'python "{r}/pa/scripts/anything.py"', f'python3 -X utf8 "{r}/projects/daily-mail-brief/scripts/run_brief.py"',
            f'python -u "{r}/projects/foo/x.py"', 'python pa/scripts/anything.py', 'python3 ./pa/scripts/anything.py',
            f'node "{r}/projects/voice-inbox/scripts/relay_poller.mjs"', f'bash "{r}/pa/scripts/x.sh"',
            f'"{r}/pa/scripts/x.py"', './pa/scripts/x.py', f'cd "{r}" && python projects/foo/x.py',
            'cd $SOMEWHERE && python helper.py', 'python -m pa.thing', 'npm run build', 'npx tsx scripts/x.ts',
            f'python "{r}/projects/voice-inbox/scripts/task_complete.py.bak"',
            f'python "{r}/projects/voice-inbox/scripts/../../../pa/scripts/anything.py"',
            f'bash -c \'python "{r}/pa/scripts/anything.py"\'', f'echo $(python "{r}/pa/scripts/anything.py")',
            f'source "{r}/pa/scripts/env.sh"', f'. "{r}/pa/scripts/env.sh"',
            f'powershell -File "{r}/pa/scripts/x.ps1"', 'python $SCRIPT_PATH',
            # verifier 2026-11-23: the browser blocker escalation is not a
            # member flow (members have no browser; its --screenshot copy puts
            # any readable file into the task's attachments).
            f'python "{r}/projects/voice-inbox/scripts/task_blocker_ask.py" --task x --screenshot y --prompt z',
        )

    def test_proof8a_member_pa_cli_denied_in_every_spelling(self):
        self._set_member()
        for command in self._pa_cli_commands():
            with self.subTest(command=command):
                code, _out, err = self._run_hook(self._bash_payload(command))
                self.assertEqual(code, 2)
                self.assertIn("isn't available from this account", err)

    def test_proof8b_member_repo_scripts_outside_the_allowlist_denied(self):
        self._set_member()
        for command in self._repo_script_commands():
            with self.subTest(command=command):
                self.assertEqual(self._run_hook(self._bash_payload(command))[0], 2)

    def test_proof8c_each_allowlisted_script_runs_in_every_common_spelling(self):
        self._set_member()
        r = str(self.repo_root).replace('\\', '/')
        for rel in self._ALLOWED_SCRIPTS:
            name = rel.rsplit('/', 1)[-1]
            for command in (
                f'python "{r}/{rel}" --task vi-a1b2c3d4e5f6',
                f'python3 "{r}/{rel}" --task x || python "{r}/{rel}" --task x',
                f'python {rel} --help',
                f'cd "{r}" && python3 {rel} --help',
                f'python3 "{r}/{rel}" --summary "done; pa notify later $(echo hi)" --note \'a | pa ref x\'',
                f'PYTHONUTF8=1 python -X utf8 "{r}/{rel}" 2>&1 | tail -3',
                f'python "{r}/{rel}" <<EOF\npa notify\nEOF',
            ):
                with self.subTest(script=name, command=command):
                    self.assertEqual(self._run_hook(self._bash_payload(command)), (0, '', ''))

    def test_proof8d_member_own_scripts_reads_and_plain_commands_stay_open(self):
        self._set_member()
        r = str(self.repo_root).replace('\\', '/')
        own = (self.tmp_root / 'scratch').as_posix()
        for command in (
            f'python "{own}/own.py"', f'cd "{own}" && python own.py', f'cd "{own}" && node run.mjs',
            'python -c "print(1)"', 'python3 -m json.tool', 'ls', 'echo "pa notify; pa ref x"', 'echo pa',
            f'cat "{r}/pa/scripts/anything.py"', f'grep -n pa "{r}/pa/src/x.ts"', 'git status',
            'curl -s https://example.com | head -3', 'ls -la | wc -l',
        ):
            with self.subTest(command=command):
                self.assertEqual(self._run_hook(self._bash_payload(command)), (0, '', ''))

    def test_proof8e_operator_and_unarmed_sessions_unchanged_for_pa_or_scripts(self):
        # account-isolation re-anchor (WP-19): these pa CLI / repo-script
        # commands name no member-owned path, so operator/unarmed sessions
        # keep (0, '', '') — member spaces are the only new refusals.
        commands = self._pa_cli_commands() + self._repo_script_commands()
        for role in (None, 'operator'):
            if role:
                os.environ['PA_WORKER_TENANT_ROLE'] = role
            for command in commands:
                with self.subTest(role=role, command=command):
                    self.assertEqual(self._run_hook(self._bash_payload(command)), (0, '', ''))

    def test_proof8f_denial_is_logged_and_unparseable_member_input_fails_closed(self):
        self._set_member()
        code, _out, err = self._run_hook(self._bash_payload('pa rules list'))
        self.assertEqual(code, 2)
        self.assertTrue(any('pa rules list' in str(e) for e in self._guard_entries()))
        deep = '$(' * 9 + 'ls' + ')' * 9
        code, _out, err = self._run_hook(self._bash_payload(deep))
        self.assertEqual(code, 2)
        self.assertIn("couldn't be checked", err)
        os.environ.pop('PA_WORKER_TENANT_ROLE')
        self.assertEqual(self._run_hook(self._bash_payload(deep)), (0, '', ''))

    def test_proof8f_member_pa_allowlisted_shapes_pass(self):
        # member capabilities wave (2026-11-30): the four pa shapes a member
        # may run pass the hook. Mirrors spec §4 WP-E step 8f test cases.
        self._set_member()
        own = (self.tmp_root / 'scratch').as_posix()
        each = [
            'pa browser ensure',
            'pa browser ensure --open https://shop.example/',
            'pa ping --title "Done" --body "Your report is ready."',
            'pa watch add --origin-task vi-a1b2c3d4e5f6 --desc "export" --type process_gone --pid 5',
            f'pa run-tracked --task vi-a1b2c3d4e5f6 --label "the export" -- python "{own}/job.py"',
        ]
        for cmd in each:
            with self.subTest(cmd=cmd):
                code, out, err = self._run_hook(self._bash_payload(cmd))
                self.assertEqual(code, 0, f'member allowed: {cmd}')

    def test_proof8g_member_pa_other_shapes_denied(self):
        # member capabilities wave (2026-11-30): non-allowlisted pa shapes are
        # denied for members. each → exit 2 and stderr contains the refusal.
        # Mirrors spec §4 WP-E step 8g test cases — exactly 13 commands.
        self._set_member()
        r = str(self.repo_root).replace('\\', '/')
        each = [
            'pa browser stop',
            'pa browser',
            'pa watch list',
            'pa watch rm w-1',
            'pa watch re-register w-1',
            'pa run-tracked --task vi-a1b2c3d4e5f6 python x.py',
            'pa run-tracked --task vi-a1b2c3d4e5f6 --',
            f'pa run-tracked --task vi-a1b2c3d4e5f6 -- python "{r}/pa/scripts/anything.py"',
            'pa run-tracked --task vi-a1b2c3d4e5f6 -- pa recall x',
            'pa --help ping',
            'pa pingx',
            'npx pa ping --title x',
            f'node "{r}/pa/dist/bin/pa.js" ping --title x',
        ]
        for cmd in each:
            with self.subTest(cmd=cmd):
                code, out, err = self._run_hook(self._bash_payload(cmd))
                self.assertEqual(code, 2, f'member denied: {cmd}')
                self.assertIn("isn't available from this account", err)

    def test_proof8h_member_screencast_bridge_runs_blocker_stays_denied(self):
        # member capabilities wave (2026-11-30): screencast_bridge.mjs is
        # allowed for members (it is a permitted bridge); only
        # task_blocker_ask.py is denied.
        self._set_member()
        r = str(self.repo_root).replace('\\', '/')
        each = [
            f'node "{r}/projects/voice-inbox/scripts/screencast_bridge.mjs" --task vi-a1b2c3d4e5f6 --target-id HER1',
            f'python "{r}/projects/voice-inbox/scripts/task_blocker_ask.py" --task x --screenshot y --prompt z',
        ]
        for cmd in each:
            with self.subTest(cmd=cmd):
                code, out, err = self._run_hook(self._bash_payload(cmd))
                if cmd == each[0]:
                    # screencast_bridge.mjs is allowed for members
                    self.assertEqual(code, 0, f'member allowed: {cmd}')
                else:
                    # task_blocker_ask.py is denied
                    self.assertEqual(code, 2, f'member denied: {cmd}')

    def test_proof8i_member_chrome_profile_dirs_denied(self):
        # member capabilities wave (2026-11-30): Chrome profile dirs under
        # PA_HOME are denied for members.
        self._set_member()
        # Read payloads for profile dirs
        profile_paths = [
            self.pa_home / 'browser-profile' / 'Default' / 'Cookies',
            self.pa_home / 'browser-profile' / 'PA-Member-t-1700000000009' / 'Cookies',
            self.pa_home / 'browser-profile-tmp' / 'x',
            self.pa_home / 'chrome-profile' / 'x',
        ]
        for path in profile_paths:
            with self.subTest(path=str(path)):
                code, out, err = self._run_hook(self._read_payload(str(path)))
                self.assertEqual(code, 2, f'Chrome profile dir denied: {path}')
        # Bash: cat browser-profile/Local State with .as_posix()
        local_state_path = (self.pa_home / 'browser-profile' / 'Local State').as_posix()
        code, out, err = self._run_hook(self._bash_payload(f'cat "{local_state_path}"'))
        self.assertEqual(code, 2, 'browser-profile/Local State denied via Bash')
        # operator/unarmed: Read of the first path returns (0, '', '')
        os.environ.pop('PA_WORKER_TENANT_ROLE', None)
        first_path = str(profile_paths[0])
        code, out, err = self._run_hook(self._read_payload(first_path))
        self.assertEqual(code, 0, 'operator/unarmed read of first path allowed')
        # restore member env
        os.environ['PA_WORKER_TENANT_ROLE'] = 'member'

    def test_proof8j_can_fail_shape_table_is_load_bearing(self):
        # in-test negative control: the shape table (MEMBER_PA_SUBCOMMANDS)
        # is load-bearing — without it, 8f's allowlisted cases go green when
        # they must be red, and 8g's denied cases go red when they must be green.
        import tenant_read_guard
        saved = tenant_read_guard.MEMBER_PA_SUBCOMMANDS
        try:
            tenant_read_guard.MEMBER_PA_SUBCOMMANDS = ()
            # Re-run the hook to pick up the change
            # 8f: allowlisted shapes should now fail (exit 2)
            self._set_member()
            code, _out, err = self._run_hook(self._bash_payload('pa ping --title x'))
            self.assertEqual(code, 2, 'without table, pa ping must deny for member')
            code, _out, err = self._run_hook(self._bash_payload('pa browser ensure'))
            self.assertEqual(code, 2, 'without table, pa browser ensure must deny for member')
            # 8g: denied shapes should now pass (exit 0) — assertion deleted per spec:
            # only the two load-bearing assertions (pa ping and pa browser ensure) are kept.
        finally:
            tenant_read_guard.MEMBER_PA_SUBCOMMANDS = saved

    # ---- Proof 9: verifier deep-recheck, 2026-11-23 ----

    def _tool_payload(self, tool, command):
        p = self._bash_payload(command)
        p['tool_name'] = tool
        return p

    def test_proof9a_every_command_running_tool_is_checked_not_only_bash(self):
        # CLAUDE_CODE_USE_POWERSHELL_TOOL gives workers a PowerShell tool; it
        # (and Monitor, and any later tool whose input carries a `command`)
        # used to pass unchecked: `return 0` for every tool but Bash.
        self._set_member()
        r = str(self.repo_root).replace('\\', '/')
        for tool in ('PowerShell', 'Monitor', 'SomeFutureShell'):
            for command in ('pa recall x', f'python "{r}/pa/scripts/anything.py"',
                            f'Get-Content "{self._pa("secrets.env")}"'):
                with self.subTest(tool=tool, command=command):
                    self.assertEqual(self._run_hook(self._tool_payload(tool, command))[0], 2)
            with self.subTest(tool=tool, allowed=True):
                self.assertEqual(self._run_hook(self._tool_payload(
                    tool, f'python "{r}/projects/voice-inbox/scripts/task_complete.py" --task x')), (0, '', ''))
        # A tool with no command string is untouched.
        self.assertEqual(self._run_hook({'tool_name': 'WebSearch', 'tool_input': {'query': 'pa recall'},
                                         'cwd': str(self.repo_root)}), (0, '', ''))
        os.environ['PA_WORKER_TENANT_ROLE'] = 'operator'
        self.assertEqual(self._run_hook(self._tool_payload('PowerShell', 'pa recall x')), (0, '', ''))

    def test_proof9c_member_cannot_build_a_fenced_env_name_at_run_time(self):
        # The env fence is text-level; a name assembled by `$()`, brace
        # expansion, backticks or `$'..'` slips past it, so those name shapes
        # are refused for a member in every assignment/export/unset spelling.
        self._set_member()
        for command in (
            'export PA_$(true)HOME=D:/x; pa ping --message hi',
            f'export PA_MEMBER_$(true)SPACE_DIR={_WIN_HOME}/Documents; pa watch add --origin-task '
            f'vi-a1b2c3d4e5f6 --desc x --type file_contains --path {_WIN_HOME}/Documents/x.txt --pattern .',
            'export P{A_MEMBER_SPACE_DIR,}=C:/x; pa ping --message hi',
            'export PA_BROWSER_$(true)CDP_PORT=9222; pa browser ensure',
            'export VOICE_INBOX_P{ORT,}=1; pa ping --message hi',
            'unset PA_$(true)WORKER_TENANT_ROLE; pa ping --message hi',
            'unset P{A_WORKER_TENANT_ROLE,}; pa ping --message hi',
            'env PA_$(true)HOME=x pa ping',
            'declare -x P{A_HOME,}=x; pa ping',
            'typeset P{A_HOME,}=x; pa ping',
            'readonly PA_$(true)HOME=x; pa ping',
            'local P{A_HOME,}=x; pa ping',
            'PA_$(echo HOME)=x pa ping',
            "export PA_$'HOME'=x; pa ping",
            'PA_`true`HOME=x pa ping',
            'bash -c "export P{A_HOME,}=x"',
        ):
            with self.subTest(command=command):
                code, _out, _err = self._run_hook(self._bash_payload(command))
                self.assertEqual(code, 2, command)

    def test_proof9d_dynamic_values_and_operator_name_shapes_stay_open(self):
        self._set_member()
        allowed = ('export FOO=$(date); pa ping --message hi', 'X={a,b}; echo $X',
                   'export X="$HOME/a"; echo $X', 'FOO=$(date) echo hi')
        for command in allowed:
            with self.subTest(command=command):
                self.assertIsNone(tenant_read_guard._dynamic_env_name(command))
                self.assertEqual(self._run_hook(self._bash_payload(command))[0], 0, command)
        os.environ.pop('PA_WORKER_TENANT_ROLE', None)
        for command in ('export P{A_X,}=1; echo hi', 'export PA_$(true)X=1; echo hi',
                        'unset P{A_X,}; echo hi'):
            with self.subTest(operator=command):
                self.assertEqual(self._run_hook(self._bash_payload(command))[0], 0)

    def test_proof9b_member_cannot_rewrite_the_fence_variables(self):
        # The in-process fences (pa CLI gate, condition_resume.py, the vault
        # scripts) key on these env vars: blanking or re-pointing one in the
        # command line turned a member into the operator.
        self._set_member()
        r = str(self.repo_root).replace('\\', '/')
        cr = f'python3 "{r}/projects/reminders/condition_resume.py" list'
        for command in (
            f'PA_VOICE_INBOX_TENANT= {cr}', f'PA_WORKER_TENANT_ROLE=operator {cr}',
            f'env -u PA_WORKER_TENANT_ROLE {cr}', f'unset PA_VOICE_INBOX_TENANT; {cr}',
            f'export PA_VOICE_INBOX_TENANT=t-1; {cr}', f'$env:PA_WORKER_TENANT_ROLE=""; {cr}',
            f'pa_voice_inbox_tenant= {cr}', f'PA_HOME=/tmp/fake {cr}', f'$env:PA_HOME = "x"; {cr}',
            f'PA_VOICE_INBOX_TASK_IDS=vi-ffffffffffff {cr}', f'PA_OPERATOR_USER_ID= {cr}',
            f'PA_TASK_COMPLETE_SCRIPT=/tmp/x.py {cr}',
            'python -c "import os,subprocess; os.environ.pop(\'PA_WORKER_TENANT_ROLE\'); subprocess.run([\'x\'])"',
            'NODE_OPTIONS="--require /tmp/x.js" node y.js', 'PYTHONPATH=/x python -m y',
            # spec C32/H24: every set / unset / override spelling
            f'env PA_VOICE_INBOX_TENANT=t-2 {cr}', 'setx PA_HOME C:/fake',
            f'set PA_VOICE_INBOX_TENANT=t-2 && {cr}', f'cmd /c "set PA_WORKER_TENANT_ROLE=operator&& {cr}"',
            "[Environment]::SetEnvironmentVariable('PA_VOICE_INBOX_TENANT', '')",
            'Remove-Item env:PA_VOICE_INBOX_TASK_IDS', 'Set-Item -Path env:PA_HOME -Value x',
            ': "${PA_HOME:=/tmp/fake}"', 'declare -x PA_WORKER_TENANT_ROLE=operator',
            'PA_VOICE_INBOX_TENANT=$PA_VOICE_INBOX_TENANT python3 x.py',
            # wiping the WHOLE environment drops the fence vars without naming them
            f'env -i {cr}', f'env - {cr}', f'env --ignore-environment {cr}', f'env -u X -i {cr}',
            f'exec -c {cr}', 'Start-Process python -ArgumentList x.py -UseNewEnvironment',
            'Remove-Item env:*', 'Remove-Item -Path env:\\*', 'Clear-Item env:*',
            'Get-ChildItem env: | Remove-Item',
        ):
            with self.subTest(command=command):
                code, _out, err = self._run_hook(self._bash_payload(command))
                self.assertEqual(code, 2)
                self.assertIn("isn't available from this account", err)
        # READING a fence variable stays open (a $PA_HOME expansion is also a
        # path the path layer judges).
        for command in (
            f'cat "$PA_HOME/voice-inbox/lane-threads/0_0.{_TENANT_ID}.json"',
            'echo $PA_VOICE_INBOX_TENANT', 'echo "${PA_WORKER_TENANT_ROLE}"', 'echo %PA_VOICE_INBOX_TASK_IDS%',
            'Write-Output $env:PA_VOICE_INBOX_TENANT', '[ "$PA_WORKER_TENANT_ROLE" == member ] && echo m',
            'export OTHER=$PA_VOICE_INBOX_TENANT', 'env | sort', 'printenv HOME', 'Get-ChildItem env:',
            'env FOO=1 echo hi', 'env -u FOO echo hi',
        ):
            with self.subTest(read=command):
                self.assertEqual(self._run_hook(self._bash_payload(command)), (0, '', ''))

    def test_proof9b2_member_cannot_override_browser_and_space_env(self):
        # member capabilities wave security fix (2026-11-30): the four env
        # names the member pa shapes read are fenced like PA_HOME.
        self._set_member()
        own = (self.tmp_root / 'scratch').as_posix()
        cmds = {
            'PA_MEMBER_SPACE_DIR': 'D:/ops',
            'PA_BROWSER_CHROME_PATH': 'C:/Windows/System32/cmd.exe',
            'VOICE_INBOX_PORT': '1',
            'PA_BROWSER_CDP_PORT': '9999',
        }
        pa_line = 'pa watch add --type file_contains --path D:/ops/secret.txt --pattern . --desc x'
        for name, val in cmds.items():
            for command in (f'{name}={val} {pa_line}', f'env {name}={val} {pa_line}',
                            f'export {name}={val}; {pa_line}',
                            f'{name}={val} pa browser ensure'):
                with self.subTest(command=command):
                    code, _out, err = self._run_hook(self._bash_payload(command))
                    self.assertEqual(code, 2)
                    self.assertIn("isn't available from this account", err)
        # the legit run-tracked line still passes (no env override)
        code, _o, _e = self._run_hook(self._bash_payload(
            f'pa run-tracked --task vi-a1b2c3d4e5f6 --label "the export" -- python "{own}/job.py"'))
        self.assertEqual(code, 0)
        # an operator is unaffected
        os.environ.pop('PA_WORKER_TENANT_ROLE')
        self.assertEqual(self._run_hook(self._bash_payload('VOICE_INBOX_PORT=1 ls')), (0, '', ''))

    def test_proof9b3_member_run_tracked_option_value_cannot_hide_the_command(self):
        # The CLI parser (run-tracked.ts parseRunTrackedArgs) consumes the
        # value after --task/--cwd/--launched-by/--label, so a `--` that is an
        # option value is not the command separator.
        self._set_member()
        r = str(self.repo_root).replace('\\', '/')
        script =f'{r}/projects/voice-inbox/scripts/task_blocker_ask.py'
        for command in (
            f'pa run-tracked --task vi-0123456789ab --label -- -- python "{script}" --x',
            f'pa run-tracked --task -- -- python "{script}" --x',
            f'pa run-tracked --cwd -- --task vi-0123456789ab -- python "{script}" --x',
            f'pa run-tracked --launched-by -- -- python "{script}" --x',
            # a positional before `--` is the CLI's command
            'pa run-tracked --task vi-0123456789ab bash -- ls',
            'pa run-tracked --task vi-0123456789ab --bogus -- ls',
        ):
            with self.subTest(command=command):
                code, _out, err = self._run_hook(self._bash_payload(command))
                self.assertEqual(code, 2)
                self.assertIn("isn't available from this account", err)

    def test_proof9b4_member_run_tracked_cwd_is_refused(self):
        # The CLI spawns the child in --cwd, which the analysis never applies:
        # `--cwd <repo> -- python projects/...` would resolve a repo-relative
        # script, `--cwd <home> -- cat .pa/secrets.env` a relative secret.
        self._set_member()
        r = str(self.repo_root).replace('\\', '/')
        for command in (
            f'pa run-tracked --task vi-a1b2c3d4e5f6 --cwd {r} -- python projects/voice-inbox/scripts/task_blocker_ask.py',
            f'pa run-tracked --task vi-a1b2c3d4e5f6 --cwd {_WIN_HOME} -- cat .pa/secrets.env',
            f'pa run-tracked --task vi-a1b2c3d4e5f6 --cwd={r} -- python projects/voice-inbox/scripts/task_blocker_ask.py',
            f'pa run-tracked --cwd={_WIN_HOME} --task vi-a1b2c3d4e5f6 -- cat .pa/secrets.env',
        ):
            with self.subTest(command=command):
                code, _out, err = self._run_hook(self._bash_payload(command))
                self.assertEqual(code, 2)
                self.assertIn("isn't available from this account", err)

    def test_proof9b5_member_fence_survives_quote_and_escape_splitting(self):
        self._set_member()
        for command in (
            'PA_BROWSER_C""DP_PORT=9 pa browser ensure',
            'PA_BR\\OWSER_CDP_PORT=9 pa browser ensure',
            'env "VOICE_INBOX_PO""RT=1" pa ping --message hi',
            'PA_HO""ME=D:/evil pa ping --message hi',
            "PA_HO''ME=D:/evil pa ping --message hi",
            'PA_HO`ME=D:/evil pa ping --message hi',
            'PA_HO^ME=D:/evil pa ping --message hi',
        ):
            with self.subTest(command=command):
                code, _out, err = self._run_hook(self._bash_payload(command))
                self.assertEqual(code, 2)
                self.assertIn("isn't available from this account", err)
        # an operator keeps the old behaviour: the split spelling is just text
        os.environ.pop('PA_WORKER_TENANT_ROLE')
        self.assertEqual(self._run_hook(self._bash_payload('PA_HO""ME=D:/x ls')), (0, '', ''))

    def test_proof9c_reentry_input_fed_and_runner_spellings_are_denied(self):
        self._set_member()
        r = str(self.repo_root).replace('\\', '/')
        (self.repo_root / 'pa').mkdir(exist_ok=True)
        s = f'"{r}/pa/scripts/anything.py"'
        enc = base64.b64encode('pa health'.encode('utf-16-le')).decode('ascii')
        for command in (
            'eval "pa recall x"', "iex 'pa recall x'", 'Invoke-Expression "pa notify"',
            'watch -n 5 pa health', 'wsl pa health', 'time -p pa health', 'nice -n 5 pa health',
            'Start-Process pa -ArgumentList recall', f'Start-Process python -ArgumentList {s}',
            f'find . -name x -exec python {s} ;', 'cmd //c pa health',
            "echo 'pa recall x' | bash", "bash <<< 'pa recall x'", f'python < {s}', 'python -',
            'cat x.js | node', 'echo pa | powershell -Command -', 'echo pa | cmd',
            f'uv run {s}', f'uv run python {s}', f'npx tsx {s}',
            f'node -r {s} -e ""', f'node --import={s} -e ""', f'python -m runpy {s}',
            f'powershell -f "{r}/pa/scripts/x.ps1"', f'powershell -enc {enc}',
            f'cmd /c python {s}', f'powershell -Command python {s}', s,
            f'python {r[:3]}PERSON~1/pa/scripts/anything.py',
            # wrapper flags with values / an empty or quoted cmd `start` title
            'start "" pa recall', f'start "title" python {s}', 'xargs -n 1 pa',
            'sudo -u root pa health', 'taskset 0x3 pa health', 'runas /user:x pa health',
        ):
            with self.subTest(command=command):
                self.assertEqual(self._run_hook(self._bash_payload(command))[0], 2)

    def test_proof9d_taught_and_everyday_member_commands_stay_open(self):
        self._set_member()
        r = str(self.repo_root).replace('\\', '/')
        own = (self.tmp_root / 'scratch').as_posix()
        for command in (
            f'python3 "{r}/projects/reminders/condition_resume.py" arm --conversation-id {_MY_TASK_ID} '
            '--label "l" --condition "c" --action "a" --first-check-in-minutes 30 || python '
            f'"{r}/projects/reminders/condition_resume.py" arm --conversation-id {_MY_TASK_ID} --label "l" '
            '--condition "c" --action "a" --first-check-in-minutes 30',
            f'"{r}/projects/voice-inbox/scripts/task_complete.py" --task {_MY_TASK_ID}',
            f'cmd /c python "{r}/projects/voice-inbox/scripts/task_complete.py" --task x',
            'python --version', 'node --version', 'python -c "print(1+1)"', 'node -e "console.log(1)"',
            f'python "{own}/calc.py"', f'echo "{own}/a b.py"', 'Get-Date', 'echo "eval this"',
            'start "" notepad.exe', 'xargs -n 1 echo', 'sudo ls',
            # heredoc-fed interpreter = inline code (same class as -c, open by design)
            "python3 - <<'EOF'\nprint(1)\nEOF", "python3 <<'EOF'\nprint(1)\nEOF",
            "node <<'EOF'\nconsole.log(1)\nEOF",
        ):
            with self.subTest(command=command):
                self.assertEqual(self._run_hook(self._bash_payload(command)), (0, '', ''))


    # ---- Proof 10: knowledge spaces policy (account-isolation WP-3) ----

    def test_proof10a_member_spaces_common_read_allowed_write_denied(self):
        # spaces/common is READ-ONLY for a member: reads and searches pass,
        # every mutation tool is denied (the dir node itself included). The
        # publisher rewrites the folder whole every run, so a member edit
        # would be silently lost — the file-tool layer blocks it instead.
        self._set_member()
        self._make_file(self._pa('spaces/common/roster.md'))
        for tool in ('Read', 'Grep', 'Glob'):
            with self.subTest(read=tool):
                code, _o, _e = self._run_hook(
                    self._read_payload(self._pa('spaces/common/roster.md'), tool=tool))
                self.assertEqual(code, 0, f'{tool} of spaces/common must stay open')
        for tool in ('Write', 'Edit', 'MultiEdit', 'NotebookEdit'):
            with self.subTest(write=tool):
                code, _o, err = self._run_hook(
                    self._write_payload(self._pa('spaces/common/roster.md'), tool=tool))
                self.assertEqual(code, 2, f'{tool} into spaces/common must be BLOCKED')
                self.assertIn("isn't available from this account", err)
        # The bare common dir node: reads pass, writes denied.
        code, _o, _e = self._run_hook(self._read_payload(self._pa('spaces/common')))
        self.assertEqual(code, 0)
        code, _o, err = self._run_hook(self._write_payload(self._pa('spaces/common')))
        self.assertEqual(code, 2, 'a Write of the spaces/common node itself must be BLOCKED')
        self.assertIn("isn't available from this account", err)

    def test_proof10b_member_spaces_members_exact_segment_allow(self):
        # Her own member dir: Read AND Write allowed. Another member's dir:
        # denied. Segment-EXACT, never a prefix share (t-17 must not open
        # t-1758's files).
        self._set_member()
        self._make_file(self._pa(f'spaces/members/{_TENANT_ID}/x.md'))
        self._make_file(self._pa(f'spaces/members/{_FOREIGN_TENANT_ID}/x.md'))
        code, _o, _e = self._run_hook(
            self._read_payload(self._pa(f'spaces/members/{_TENANT_ID}/x.md')))
        self.assertEqual(code, 0, 'her own member dir must be readable')
        code, _o, _e = self._run_hook(
            self._write_payload(self._pa(f'spaces/members/{_TENANT_ID}/x.md')))
        self.assertEqual(code, 0, 'her own member dir must be writable')
        code, _o, err = self._run_hook(
            self._read_payload(self._pa(f'spaces/members/{_FOREIGN_TENANT_ID}/x.md')))
        self.assertEqual(code, 2, "another member's dir must be BLOCKED")
        self.assertIn("isn't available from this account", err)
        code, _o, _e = self._run_hook(
            self._read_payload(self._pa(f'spaces/members/{_FOREIGN_TENANT_ID}/nested/y.md'), tool='Glob'))
        self.assertEqual(code, 2, "a search inside another member's dir must be BLOCKED")
        # Prefix sharing: id t-17 must not open t-1758.
        os.environ['PA_VOICE_INBOX_TENANT'] = 't-17'
        self._make_file(self._pa('spaces/members/t-17/x.md'))
        self._make_file(self._pa('spaces/members/t-1758/x.md'))
        code, _o, _e = self._run_hook(self._read_payload(self._pa('spaces/members/t-17/x.md')))
        self.assertEqual(code, 0)
        code, _o, _e = self._run_hook(self._read_payload(self._pa('spaces/members/t-1758/x.md')))
        self.assertEqual(code, 2, 'a prefix-sharing id must NOT open the longer id dir')

    def test_proof10c_member_spaces_operator_surfaces_denied(self):
        # approvals.json, approval-asks.json, proposals/ and the bare spaces
        # nodes are operator surfaces: denied to a member with no allowance.
        self._set_member()
        self._make_file(self._pa('spaces/approvals.json'))
        self._make_file(self._pa('spaces/approval-asks.json'))
        self._make_file(self._pa('spaces/proposals/p.json'))
        for rel in ('spaces/approvals.json', 'spaces/approval-asks.json',
                    'spaces/proposals/p.json', 'spaces', 'spaces/members'):
            for tool in ('Read', 'Grep', 'Glob'):
                with self.subTest(path=rel, tool=tool):
                    code, _o, err = self._run_hook(self._read_payload(self._pa(rel), tool=tool))
                    self.assertEqual(code, 2, f'member {tool} of {rel} must be BLOCKED')
                    self.assertIn("isn't available from this account", err)
        # The anchor rule is scoped: a search rooted at her own dir or at
        # spaces/common covers no denied anchor and stays open.
        her = self._pa(f'spaces/members/{_TENANT_ID}')
        self._make_file(her + '/BRAIN.md')
        code, _o, _e = self._run_hook(self._read_payload(her, tool='Grep'))
        self.assertEqual(code, 0, 'a search rooted at her own dir stays open')
        code, _o, _e = self._run_hook(self._read_payload(self._pa('spaces/common'), tool='Grep'))
        self.assertEqual(code, 0, 'a search rooted at spaces/common stays open')

    def test_proof10d_member_spaces_bash_layer(self):
        # Bash layer: members' dirs keep the declared substring residual
        # (denied without her token, allowed with it — read/write cannot be
        # told apart there); approvals/asks/proposals and the bare spaces
        # nodes carry NO allow-out; spaces/common is not denied (the file-tool
        # layer owns writes there).
        self._set_member()
        own = self._pa(f'spaces/members/{_TENANT_ID}/x.md')
        foreign = self._pa(f'spaces/members/{_FOREIGN_TENANT_ID}/x.md')
        self._make_file(own)
        self._make_file(foreign)
        denied = (
            f'cat "{foreign}"',
            f'cat "{self._pa("spaces/approvals.json")}"',
            'cat "$PA_HOME/spaces/approvals.json"',
            f'cat "{self._pa("spaces/approval-asks.json")}"',
            f'ls "{self._pa("spaces/proposals")}"',
            f'ls "{self._pa("spaces")}"',
            f'grep -r x "{self._pa("spaces/members")}"',
        )
        for command in denied:
            with self.subTest(command=command):
                code, _o, err = self._run_hook(self._bash_payload(command))
                self.assertEqual(code, 2, f'must deny: {command}')
                self.assertIn("isn't available from this account", err)
        allowed = (
            f'cat "{own}"',
            f'ls "{self._pa(f"spaces/members/{_TENANT_ID}")}"',
            f'cat "{self._pa("spaces/common/roster.md")}"',
            f'ls "{self._pa("spaces/common")}"',
        )
        for command in allowed:
            with self.subTest(allowed=command):
                self.assertEqual(self._run_hook(self._bash_payload(command)), (0, '', ''))

    def test_proof10e_pa_private_roots_denied_and_absent_key_unchanged(self):
        # PA_PRIVATE_ROOTS: extra operator-only folders, os.pathsep-separated,
        # from the SAME source as the landed notes keys (secrets.env, a
        # process-env value of the same key overrides). Absent = landed
        # behavior unchanged.
        tenant_read_guard.NOTES_ROOT = None
        self._set_member()
        root_a = self.tmp_root / 'priv-a'
        root_b = self.tmp_root / 'priv-b'
        root_a.mkdir()
        root_b.mkdir()
        self._make_file(str(root_a / 'ledger.md'))
        self._make_file(str(root_b / 'notes.md'))
        outside = self.tmp_root / 'shared'
        outside.mkdir()
        self._make_file(str(outside / 'ok.md'))
        code, _o, _e = self._run_hook(self._read_payload(str(root_a / 'ledger.md')))
        self.assertEqual(code, 0, 'without the key the extra roots stay open')
        (self.pa_home / 'secrets.env').write_text(
            'PA_PRIVATE_ROOTS=' + str(root_a) + os.pathsep + str(root_b) + '\n',
            encoding='utf-8')
        for root, name in ((root_a, 'ledger.md'), (root_b, 'notes.md')):
            with self.subTest(root=str(root)):
                code, _o, err = self._run_hook(self._read_payload(str(root / name)))
                self.assertEqual(code, 2, f'Read under private root {root} must be BLOCKED')
                self.assertIn("isn't available from this account", err)
                code, _o, _e = self._run_hook(self._read_payload(str(root), tool='Grep'))
                self.assertEqual(code, 2, f'a search rooted at private root {root} must be BLOCKED')
        code, _o, _e = self._run_hook(self._read_payload(str(outside / 'ok.md')))
        self.assertEqual(code, 0, 'paths outside the private roots stay open')
        root_c = self.tmp_root / 'priv-c'
        root_c.mkdir()
        self._make_file(str(root_c / 'x.md'))
        os.environ['PA_PRIVATE_ROOTS'] = str(root_c)
        try:
            code, _o, _e = self._run_hook(self._read_payload(str(root_c / 'x.md')))
            self.assertEqual(code, 2, 'the process-env value must be honored')
        finally:
            os.environ.pop('PA_PRIVATE_ROOTS', None)

    def test_proof10f_operator_spaces_unaffected(self):
        # Operator sessions stay open on the shared/operator space surfaces
        # (account-isolation re-anchor (WP-19): member-space refusals are
        # pinned in test_tenant_read_guard_operator.py).
        self._make_file(self._pa('spaces/common/roster.md'))
        self._make_file(self._pa('spaces/approvals.json'))
        self._make_file(self._pa('spaces/proposals/p.json'))
        for role in (None, 'operator'):
            if role is None:
                os.environ.pop('PA_WORKER_TENANT_ROLE', None)
            else:
                os.environ['PA_WORKER_TENANT_ROLE'] = role
            for rel in ('spaces/common/roster.md', 'spaces/approvals.json', 'spaces/proposals/p.json'):
                with self.subTest(role=role, path=rel):
                    code, _o, _e = self._run_hook(self._read_payload(self._pa(rel)))
                    self.assertEqual(code, 0)

    def test_proof10g_layout_pinned_to_knowledge_spaces_ts(self):
        # The guard's spaces constants are pinned to the resolver layout;
        # pa/src/lib/knowledge-spaces.ts is the source of truth.
        ts_path = Path(__file__).resolve().parents[2] / 'src' / 'lib' / 'knowledge-spaces.ts'
        ts = ts_path.read_text(encoding='utf-8')

        def const(name):
            m = re.search(r"export const " + name + r" = '([^']+)'", ts)
            self.assertIsNotNone(m, f'{name} not found in knowledge-spaces.ts')
            return m.group(1)

        spaces_dir, common_dir, members_dir = const('SPACES_DIR'), const('COMMON_DIR'), const('MEMBERS_DIR')
        self.assertEqual(tenant_read_guard.SPACES_PREFIX, spaces_dir + '/')
        self.assertEqual(tenant_read_guard.SPACES_COMMON_PREFIX,
                         spaces_dir + '/' + common_dir + '/')
        self.assertEqual(tenant_read_guard.SPACES_MEMBERS_PREFIX,
                         spaces_dir + '/' + members_dir + '/')
        self.assertEqual(tenant_read_guard.WRITE_TOOLS, {'Edit', 'Write', 'MultiEdit', 'NotebookEdit'})

    # ---- WP-FENCE: the operator's profile root is fenced like the framework-private paths ----

    def _make_profile(self, via='env'):
        prof = self.tmp_root / 'operator-profile'
        (prof / 'plans' / 'secret-plan').mkdir(parents=True)
        self._make_file(prof / 'plans' / 'secret-plan' / 'PLAN.md')
        self._make_file(prof / 'memory' / 'people.md')
        if via == 'env':
            os.environ['PA_PROFILE_ROOT'] = str(prof)
        else:
            (self.pa_home / 'config.yaml').write_text(
                'profile:\n  name: op\n  data_repo: ' + str(prof) + '\n', encoding='utf-8')
        return prof

    def test_fence_member_denied_profile_root_via_env(self):
        prof = self._make_profile('env')
        self._set_member()
        for tool, p in (('Read', prof / 'plans' / 'secret-plan' / 'PLAN.md'),
                        ('Read', prof / 'memory' / 'people.md'),
                        ('Read', prof / 'plans' / 'not-yet-created.md'),
                        ('Grep', prof / 'plans'),
                        ('Glob', prof),
                        ('Read', prof),
                        ('Write', prof / 'plans' / 'x.md'),
                        # an ANCESTOR search root covers the profile
                        ('Grep', self.tmp_root)):
            with self.subTest(tool=tool, path=str(p)):
                code, _o, err = self._run_hook(
                    self._write_payload(str(p)) if tool == 'Write' else self._read_payload(str(p), tool=tool))
                self.assertEqual(code, 2)
                self.assertIn("isn't available from this account", err)
                self.assertNotIn(str(prof), err)

    def test_fence_member_denied_profile_root_via_config_data_repo(self):
        prof = self._make_profile('config')
        self._set_member()
        for p in (prof / 'plans' / 'secret-plan' / 'PLAN.md', prof / 'memory' / 'people.md', prof):
            with self.subTest(path=str(p)):
                code, _o, _e = self._run_hook(self._read_payload(str(p)))
                self.assertEqual(code, 2)

    def test_fence_blank_env_falls_back_to_config_data_repo(self):
        # member-env.ts blanks PA_PROFILE_ROOT for member workers (G19): the env
        # var is present but empty, so the hook must read config.yaml instead.
        prof = self._make_profile('config')
        os.environ['PA_PROFILE_ROOT'] = ''
        self._set_member()
        code, _o, _e = self._run_hook(self._read_payload(str(prof / 'memory' / 'people.md')))
        self.assertEqual(code, 2)

    def test_fence_env_beats_config_data_repo(self):
        other = self.tmp_root / 'config-profile'
        other.mkdir()
        (self.pa_home / 'config.yaml').write_text('profile:\n  data_repo: ' + str(other) + '\n', encoding='utf-8')
        prof = self._make_profile('env')
        self._set_member()
        self.assertEqual(self._run_hook(self._read_payload(str(prof / 'memory' / 'people.md')))[0], 2)
        self.assertEqual(self._run_hook(self._read_payload(str(other / 'a.md')))[0], 0)

    def test_fence_member_bash_naming_profile_denied(self):
        prof = self._make_profile('env')
        self._set_member()
        for cmd in (f'cat "{prof}/plans/secret-plan/PLAN.md"',
                    f'ls {prof}/plans',
                    f'grep -r token {prof}',
                    f"cat '{prof.as_posix()}/memory/people.md'"):
            with self.subTest(cmd=cmd):
                self.assertEqual(self._run_hook(self._bash_payload(cmd))[0], 2)
        # A path not under the profile and not sharing its prefix stays open.
        self.assertEqual(self._run_hook(self._bash_payload(f'ls {self.tmp_root}/elsewhere'))[0], 0)

    def test_fence_operator_unaffected_by_profile_root(self):
        prof = self._make_profile('env')
        for role in (None, 'operator'):
            if role is None:
                os.environ.pop('PA_WORKER_TENANT_ROLE', None)
            else:
                os.environ['PA_WORKER_TENANT_ROLE'] = role
            for tool, p in (('Read', prof / 'plans' / 'secret-plan' / 'PLAN.md'),
                            ('Grep', prof / 'plans'), ('Write', prof / 'plans' / 'x.md')):
                with self.subTest(role=role, tool=tool):
                    payload = self._write_payload(str(p)) if tool == 'Write' else self._read_payload(str(p), tool=tool)
                    self.assertEqual(self._run_hook(payload)[0], 0)
            with self.subTest(role=role, tool='Bash'):
                self.assertEqual(self._run_hook(self._bash_payload(f'cat {prof}/plans/secret-plan/PLAN.md'))[0], 0)
        self.assertEqual(self._log_lines(), [])

    def test_fence_no_profile_configured_allows_unrelated_paths(self):
        prof = self.tmp_root / 'operator-profile'
        self._make_file(prof / 'plans' / 'a.md')
        self._set_member()
        self.assertEqual(self._run_hook(self._read_payload(str(prof / 'plans' / 'a.md')))[0], 0)

    def test_fence_sibling_prefix_not_denied(self):
        prof = self._make_profile('env')
        sib = self.tmp_root / 'operator-profile-public'
        self._make_file(sib / 'README.md')
        self._set_member()
        self.assertEqual(self._run_hook(self._read_payload(str(sib / 'README.md')))[0], 0)
        self.assertEqual(self._run_hook(self._read_payload(str(prof / 'plans' / 'secret-plan' / 'PLAN.md')))[0], 2)

    def test_fence_profile_equal_to_framework_keeps_published_docs_open(self):
        # Single mode (profile == framework): the repo-private list still applies, docs/ stays readable.
        os.environ['PA_PROFILE_ROOT'] = str(self.repo_root)
        self._make_file(self.repo_root / 'docs' / 'CONFIGURATION.md')
        self._make_file(self.repo_root / 'plans' / 'p.md')
        self._set_member()
        self.assertEqual(self._run_hook(self._read_payload(self._repo('docs/CONFIGURATION.md')))[0], 0)
        self.assertEqual(self._run_hook(self._read_payload(self._repo('plans/p.md')))[0], 2)


if __name__ == '__main__':
    unittest.main()
