"""credential_vault.py / totp_code.py refuse member-armed callers (2026-11-23).

Defense in depth for every CLI: the tenant-read-guard hook binds claude-family
workers only. Each script exits 2 with a one-line stderr message, before
reading any key, when PA_WORKER_TENANT_ROLE == 'member'. Uses a temp PA_HOME,
never the live vault.

Run: python -m unittest discover -s pa/scripts/tests -p "test_vault_member_refusal.py"
"""
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[1]
VAULT = SCRIPTS / 'credential_vault.py'
TOTP = SCRIPTS / 'totp_code.py'


class VaultMemberRefusalTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.env = {k: v for k, v in os.environ.items() if not k.startswith('PA_')}
        self.env.update(PA_HOME=self.tmp.name,
                        PA_VAULT_REPO_KEY_DIR=str(Path(self.tmp.name) / 'repo-key'),
                        PA_VAULT_BACKUP_DIR=str(Path(self.tmp.name) / 'drive'),
                        PYTHONUTF8='1')

    def _run(self, script, args, role=None):
        env = dict(self.env)
        if role:
            env['PA_WORKER_TENANT_ROLE'] = role
        return subprocess.run([sys.executable, str(script), *args], env=env,
                              capture_output=True, text=True, encoding='utf-8', timeout=60)

    def test_member_refused_every_vault_command_and_no_key_created(self):
        for args in (['list'], ['get', '--service', 'x'], ['values'], ['backup'],
                     ['set', '--service', 'x', '--password', 'p']):
            with self.subTest(args=args):
                r = self._run(VAULT, args, role='member')
                self.assertEqual(r.returncode, 2, r.stderr)
                self.assertEqual(r.stdout, '')
                self.assertEqual(len(r.stderr.strip().splitlines()), 1)
        self.assertFalse((Path(self.tmp.name) / 'vault').exists(), 'refusal must precede any key IO')

    def test_member_refused_totp_including_selftest(self):
        for args in (['--service', 'x'], ['--selftest'], []):
            with self.subTest(args=args):
                r = self._run(TOTP, args, role='member')
                self.assertEqual(r.returncode, 2, r.stderr)
                self.assertEqual(r.stdout, '')
                self.assertEqual(len(r.stderr.strip().splitlines()), 1)

    def test_member_import_path_refused_at_key_load(self):
        code = ('import sys; sys.path.insert(0, %r); import credential_vault as v; v._load_key()'
                % str(SCRIPTS))
        env = dict(self.env, PA_WORKER_TENANT_ROLE='member')
        r = subprocess.run([sys.executable, '-c', code], env=env, capture_output=True,
                           text=True, encoding='utf-8', timeout=60)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn('member', r.stderr)

    def test_operator_and_unarmed_unchanged(self):
        r = self._run(TOTP, ['--selftest'])
        self.assertEqual((r.returncode, r.stderr), (0, ''))
        self.assertIn('selftest ok', r.stdout)
        r = self._run(TOTP, ['--selftest'], role='operator')
        self.assertEqual(r.returncode, 0)
        r = self._run(VAULT, ['list'], role='operator')
        self.assertNotEqual(r.returncode, 2, r.stderr)


if __name__ == '__main__':
    unittest.main()
