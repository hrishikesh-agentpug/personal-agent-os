"""Unit tests for the tenant-read-guard OPERATOR arm (WP-19, 2026-11-26).

Account-isolation wave, SPEC §20 WP-19: an UNARMED (operator) session — no
PA_WORKER_TENANT_ROLE — is refused (exit 2) when it opens a family account's
OWN spaces with a file tool: the bare `spaces/members` node, anything under
`spaces/members/`, a member lane brain dir (`topic-brains/<key>.t-<id>/`),
or a member lane store (`voice-inbox/lane-threads/<key>.t-<id>.json`). A
Grep/Glob rooted AT or INSIDE a member-owned path is refused too; a root
that is an ANCESTOR (`<PA_HOME>`, `spaces/`, `topic-brains/`) stays open —
refusing it would break every operator search of the home folder (residual
H14). Unknown shapes stay open (positive match only). Bash is refused only
when the command names a live member path anchored to THIS home in a
`_pa_home_spells` spelling (a second home's paths and the bare words in a
source grep never match; indirection is a declared residual). Internal
errors fail OPEN for the operator (H22: a bug in this arm must never block
the operator's own sessions); the member arm stays fail-closed and is
pinned unchanged here.

Harness (mirrors test_tenant_read_guard.py): every test drives main()
in-process with stdin payloads, NO role env, and a temp PA_HOME / temp
REPO_ROOT / temp claude home — never the real ~/.pa, the repo checkout, or
the real ~/.claude. New guard symbols are reached with getattr(guard, ...)
(S1) so the file runs against the pre-edit guard; the one deliberate
exception is test_internal_error_fails_open, which patch.object's
`_check_operator_file` and therefore ERRORs (not FAILs) pre-edit — the
red-first split is exact: methods 1, 2, 5, 7, 13 FAIL and 11 ERRORs
pre-edit; 3, 4, 6, 8, 9, 10, 12 pin what must not change and PASS pre-edit.

Run: python -m unittest discover -s pa/scripts/tests -p "test_tenant_read_guard_operator.py"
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
from unittest import mock

_HOOKS_DIR = Path(__file__).resolve().parents[1] / 'hooks'
# TENANT_READ_GUARD_UNDER_TEST redirects the suite at a scratch copy (can-fail
# proofs neuter rules in a copy, never in the live hook).
_MODULE_PATH = Path(os.environ.get('TENANT_READ_GUARD_UNDER_TEST') or (_HOOKS_DIR / 'tenant-read-guard.py'))


def _load_tenant_read_guard():
    spec = importlib.util.spec_from_file_location('tenant_read_guard_operator', _MODULE_PATH)
    module = importlib.util.module_from_spec(spec)
    sys.modules['tenant_read_guard_operator'] = module
    spec.loader.exec_module(module)
    return module


guard = _load_tenant_read_guard()

ENV_KEYS = ('PA_HOME', 'PA_WORKER_TENANT_ROLE', 'PA_VOICE_INBOX_TENANT',
            'PA_VOICE_INBOX_TASK_IDS', 'PA_WORKER_DISPATCH_ID')

MEMBER_TOOLS = ('Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit')
WRITE_TOOLS = ('Edit', 'Write', 'MultiEdit', 'NotebookEdit')


class TenantReadGuardOperatorTestCase(unittest.TestCase):
    def setUp(self):
        # .resolve() is load-bearing (same trap as test_tenant_read_guard.py):
        # the guard resolves every input path, so an unresolved default-TEMP
        # symlink spelling would never match the pinned roots.
        self.tmp_root = Path(tempfile.mkdtemp(prefix='trg-op-test-')).resolve()
        self.repo_root = self.tmp_root / 'repo'
        self.repo_root.mkdir()
        self.pa_home = self.tmp_root / 'pa-home'
        self.pa_home.mkdir()
        self.claude_home = self.tmp_root / 'claude-home'
        self.claude_home.mkdir()

        self._orig_repo_root = guard.REPO_ROOT
        self._orig_claude_home = guard.CLAUDE_HOME
        self._orig_notes_root = guard.NOTES_ROOT
        self.notes_root = self.tmp_root / 'Demo Repos' / 'notes'
        self.notes_root.mkdir(parents=True)
        guard.NOTES_ROOT = self.notes_root
        guard.REPO_ROOT = self.repo_root
        guard.CLAUDE_HOME = self.claude_home

        self._saved_env = {k: os.environ.get(k) for k in ENV_KEYS}
        os.environ['PA_HOME'] = str(self.pa_home)
        for k in ENV_KEYS[1:]:
            os.environ.pop(k, None)
        self._extra_tmp = None

    def tearDown(self):
        guard.REPO_ROOT = self._orig_repo_root
        guard.CLAUDE_HOME = self._orig_claude_home
        guard.NOTES_ROOT = self._orig_notes_root
        for k, v in self._saved_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.tmp_root, ignore_errors=True)
        if self._extra_tmp is not None:
            shutil.rmtree(self._extra_tmp, ignore_errors=True)

    # ---- helpers ----

    def _pa(self, rel):
        return str(self.pa_home / rel)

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
            exit_code = guard.main()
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

    def _tool_payload(self, tool, command):
        p = self._bash_payload(command)
        p['tool_name'] = tool
        return p

    def _guard_entries(self):
        f = self.pa_home / 'app.log.jsonl'
        if not f.exists():
            return []
        return [json.loads(line) for line in f.read_text(encoding='utf-8').splitlines() if line.strip()]

    # ---- 1. file tools on a member space are refused ----

    def test_file_tools_refused_on_member_space(self):
        # Read, Edit, Write, MultiEdit, NotebookEdit of a member's own dir
        # => exit 2; the bare spaces/members node => 2.
        target = self._pa('spaces/members/t-200/x.md')
        self._make_file(target)
        for tool in MEMBER_TOOLS:
            with self.subTest(tool=tool):
                payload = (self._write_payload(target, tool=tool) if tool in WRITE_TOOLS
                           else self._read_payload(target, tool=tool))
                code, _out, _err = self._run_hook(payload)
                self.assertEqual(code, 2, f'unarmed {tool} on a member dir must be refused')
        with self.subTest(tool='Read', path='spaces/members (bare node)'):
            code, _out, _err = self._run_hook(self._read_payload(self._pa('spaces/members')))
            self.assertEqual(code, 2, 'Read of the bare spaces/members node must be refused')

    # ---- 2. member lane brains and stores are refused ----

    def test_member_lane_brain_and_store_refused(self):
        # The MEMBER_SEGMENT_MARK shapes: a brain dir and a lane store under
        # the tenant-allow prefixes carrying `.t-<id>` in their FIRST segment.
        for rel in ('topic-brains/0_9.t-200/BRAIN.md', 'voice-inbox/lane-threads/0_9.t-200.json'):
            self._make_file(self._pa(rel))
            with self.subTest(path=rel):
                code, _out, _err = self._run_hook(self._read_payload(self._pa(rel)))
                self.assertEqual(code, 2, f'Read of member-owned {rel} must be refused')

    # ---- 3. operator-own paths stay open ----

    def test_operator_paths_stay_open(self):
        # No .t- mark and not spaces/members: the operator's own lane files,
        # the shared folder, the operator-only spaces files, a repo file.
        cases = (
            ('topic-brains/0_4/BRAIN.md', 'Read'),
            ('voice-inbox/lane-threads/0_4.json', 'Read'),
            ('spaces/common/x.md', 'Read'),
            ('spaces/approvals.json', 'Read'),
        )
        for rel, tool in cases:
            self._make_file(self._pa(rel))
            with self.subTest(path=rel):
                code, _out, _err = self._run_hook(self._read_payload(self._pa(rel), tool=tool))
                self.assertEqual(code, 0, f'operator {tool} of {rel} must stay open')
        repo_file = self._repo('README.md')
        self._make_file(repo_file)
        with self.subTest(path='repo file'):
            code, _out, _err = self._run_hook(self._read_payload(repo_file))
            self.assertEqual(code, 0, 'a repo file stays open for the operator')

    # ---- 4. unknown shapes stay open ----

    def test_unknown_shape_stays_open(self):
        # Positive match only: `.bak` is not a member segment mark.
        rel = 'topic-brains/0_9.bak/BRAIN.md'
        self._make_file(self._pa(rel))
        code, _out, _err = self._run_hook(self._read_payload(self._pa(rel)))
        self.assertEqual(code, 0, 'an unknown shape stays OPEN for the operator')

    # ---- 5. searches rooted at/inside member paths are refused ----

    def test_search_roots_inside_member_paths_refused(self):
        roots = ('spaces/members', 'spaces/members/t-200', 'topic-brains/0_9.t-200')
        for root in roots:
            for tool in ('Grep', 'Glob'):
                with self.subTest(root=root, tool=tool):
                    code, _out, _err = self._run_hook(self._read_payload(self._pa(root), tool=tool))
                    self.assertEqual(code, 2, f'{tool} rooted at {root} must be refused')

    # ---- 6. ancestor search roots stay open ----

    def test_ancestor_search_roots_allowed(self):
        # Refusing an ANCESTOR root would break every operator search of the
        # home folder (residual H14): the home itself, spaces/, topic-brains/.
        for root in (str(self.pa_home), self._pa('spaces'), self._pa('topic-brains')):
            with self.subTest(root=root):
                code, _out, _err = self._run_hook(self._read_payload(root, tool='Grep'))
                self.assertEqual(code, 0, f'Grep rooted at ancestor {root} must stay open')

    # ---- 7. Bash naming a live member path is refused ----

    def test_bash_naming_member_paths_refused(self):
        # Anchored to the live home, in the spellings _pa_home_spells emits
        # (absolute, ~/.pa, $PA_HOME). NO role env: the OPERATOR arm judges.
        rel = 'spaces/members/t-200/x.md'
        commands = (
            f'cat {self.pa_home}/{rel}',   # absolute
            f'cat ~/.pa/{rel}',            # tilde spelling
            f'cat $PA_HOME/{rel}',         # home-variable spelling
            'ls ~/.pa/topic-brains/0_9.t-200',
        )
        for command in commands:
            with self.subTest(command=command):
                code, _out, _err = self._run_hook(self._bash_payload(command))
                self.assertEqual(code, 2, f'unarmed Bash naming a member path must be refused: {command}')
        with self.subTest(tool='PowerShell'):
            code, _out, _err = self._run_hook(self._tool_payload('PowerShell', f'type {self.pa_home}/{rel}'))
            self.assertEqual(code, 2, 'a command-carrying tool (PowerShell) must be judged too')

    # ---- 8. Bash outside member paths stays open ----

    def test_bash_outside_member_paths_allowed(self):
        # The operator's own home surfaces are not this arm's business.
        for command in ('ls ~/.pa/topic-brains', 'git status'):
            with self.subTest(command=command):
                code, _out, _err = self._run_hook(self._bash_payload(command))
                self.assertEqual(code, 0, f'must stay open: {command}')

    # ---- 9. Bash anchoring ----

    def test_bash_anchoring(self):
        # A SECOND home's member paths, and the bare words in a source grep,
        # never match: the patterns are anchored to THIS home.
        second = Path(tempfile.mkdtemp(prefix='trg-op-second-')).resolve()
        self._extra_tmp = second
        commands = (
            f'cat {second}/spaces/members/t-200/x.md',
            'grep -rn "spaces/members" pa/src',
            'grep -n "topic-brains/0_9.t-200" plans/x.md',
        )
        for command in commands:
            with self.subTest(command=command):
                code, _out, _err = self._run_hook(self._bash_payload(command))
                self.assertEqual(code, 0,
                                 f'a command not naming THIS home\'s member paths must stay open: {command}')

    # ---- 10. malformed payload fails open ----

    def test_malformed_payload_fails_open(self):
        for payload in ('not-json', '[]'):
            with self.subTest(payload=payload):
                code, out, err = self._run_hook(payload)
                self.assertEqual((code, out, err), (0, '', ''),
                                 'malformed input must fail open for the operator')

    # ---- 11. internal error fails open (X40) ----

    def test_internal_error_fails_open(self):
        # H22: an internal error in the operator arm must NEVER block the
        # operator's own sessions — main() routes it to the unarmed branch
        # of _fail_closed, which exits 0.
        with mock.patch.object(guard, '_check_operator_file',
                               side_effect=RuntimeError('boom')):
            code, out, err = self._run_hook(self._read_payload(self._pa('spaces/members/t-200/x.md')))
        self.assertEqual((code, out, err), (0, '', ''),
                         'an operator-arm internal error must fail OPEN')

    # ---- 12. the member arm is unchanged ----

    def test_member_arm_unchanged(self):
        # Member env: her own dir opens, another member's dir is denied by
        # the MEMBER path (fail-closed), with the member refusal text.
        os.environ['PA_WORKER_TENANT_ROLE'] = 'member'
        os.environ['PA_VOICE_INBOX_TENANT'] = 't-A'
        os.environ.pop('PA_VOICE_INBOX_TASK_IDS', None)
        self._make_file(self._pa('spaces/members/t-A/x.md'))
        self._make_file(self._pa('spaces/members/t-B/x.md'))
        code, _out, _err = self._run_hook(self._read_payload(self._pa('spaces/members/t-A/x.md')))
        self.assertEqual(code, 0, 'her own member dir stays open for HER')
        code, _out, err = self._run_hook(self._read_payload(self._pa('spaces/members/t-B/x.md')))
        self.assertEqual(code, 2, "another member's dir stays DENIED for her")
        self.assertIn("isn't available from this account", err)

    # ---- 13. refusal text and log line ----

    def test_refusal_text_and_log(self):
        # The refusal carries OPERATOR_REFUSAL verbatim on stderr and the
        # denial log line is tagged role: 'operator'.
        refusal = getattr(guard, 'OPERATOR_REFUSAL', None)
        target = self._pa('spaces/members/t-200/x.md')
        self._make_file(target)
        code, _out, err = self._run_hook(self._read_payload(target))
        self.assertEqual(code, 2, 'a refused operator Read must exit 2')
        self.assertIsNotNone(refusal, 'OPERATOR_REFUSAL must exist on the guard')
        self.assertIn(refusal, err, 'stderr must carry OPERATOR_REFUSAL verbatim')
        entries = [e for e in self._guard_entries() if e.get('role') == 'operator']
        self.assertTrue(entries, 'the denial log line must carry role: operator')
        self.assertIn('x.md', entries[0]['path'])


if __name__ == '__main__':
    unittest.main()
