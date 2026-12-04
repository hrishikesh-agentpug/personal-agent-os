"""Tests for credential_vault.py — vault backup and values commands.

Run with: python -m unittest test_credential_vault.py
"""
import importlib.util
import json
import os
import shutil
import site
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
# The CLI subprocesses run with HOME pointed at a throwaway dir, which moves
# the user site-packages away — on machines where cryptography (this module's
# only third-party import) is a USER-site install, every subprocess CLI test
# would die on ModuleNotFoundError before testing anything. Bridge the parent
# interpreter's user site in explicitly.
_USER_SITE = site.getusersitepackages()


def _subprocess_env_with_user_site(env: dict) -> dict:
    paths = [_USER_SITE]
    if env.get("PYTHONPATH"):
        paths.append(env["PYTHONPATH"])
    env["PYTHONPATH"] = os.pathsep.join(paths)
    return env


def _load_module(vault_dir: Path, backup_dir: Path, repo_dir: Path = None):
    """Load credential_vault.py as a module with monkeypatched paths."""
    spec = importlib.util.spec_from_file_location("credential_vault", HERE / "credential_vault.py")
    mod = importlib.util.module_from_spec(spec)
    sys.path.insert(0, str(HERE))
    try:
        spec.loader.exec_module(mod)
    finally:
        sys.path.pop(0)
    # Monkeypatch paths
    mod.VAULT_DIR = vault_dir
    mod.KEY_PATH = vault_dir / "vault.key"
    mod.STORE_PATH = vault_dir / "credentials.enc"
    mod.BACKUP_DIR = backup_dir
    mod.REPO_KEY_DIR = repo_dir if repo_dir is not None else vault_dir.parent / "repo-key-backup"
    return mod


class CredentialVaultTest(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.tmp = Path(self._td.name)
        self.vault_dir = self.tmp / "vault"
        self.backup_dir = self.tmp / "backup"
        self.vault_dir.mkdir(parents=True)
        self.backup_dir.mkdir(parents=True)
        self.mod = _load_module(self.vault_dir, self.backup_dir)

    def tearDown(self):
        self._td.cleanup()

    def _run_cmd(self, *args):
        """Run a credential_vault command function and return parsed JSON stdout."""
        # Capture stdout
        import io
        import sys
        old_stdout = sys.stdout
        sys.stdout = io.StringIO()
        try:
            # Create argparse namespace
            parser = self.mod.argparse.ArgumentParser()
            sub = parser.add_subparsers(dest="cmd", required=True)
            
            p_set = sub.add_parser("set")
            p_set.add_argument("--service", required=True)
            p_set.add_argument("--username")
            p_set.add_argument("--password")
            p_set.add_argument("--note")
            p_set.add_argument("--field", action="append", default=[])
            p_set.set_defaults(func=self.mod.cmd_set)
            
            p_get = sub.add_parser("get")
            p_get.add_argument("--service", required=True)
            p_get.set_defaults(func=self.mod.cmd_get)
            
            p_list = sub.add_parser("list")
            p_list.set_defaults(func=self.mod.cmd_list)
            
            p_del = sub.add_parser("delete")
            p_del.add_argument("--service", required=True)
            p_del.set_defaults(func=self.mod.cmd_delete)
            
            p_backup = sub.add_parser("backup")
            p_backup.set_defaults(func=self.mod.cmd_backup)
            
            p_values = sub.add_parser("values")
            p_values.set_defaults(func=self.mod.cmd_values)
            
            # Parse args
            parsed = parser.parse_args(list(args))
            parsed.func(parsed)
            output = sys.stdout.getvalue()
        finally:
            sys.stdout = old_stdout
        return output.strip()

    def _sha256(self, path: Path) -> str:
        import hashlib
        return hashlib.sha256(path.read_bytes()).hexdigest()

    def test_set_creates_backup(self):
        """set command mirrors credentials.enc byte-identical; the raw key is NEVER mirrored."""
        out = self._run_cmd("set", "--service", "test-svc", "--password", "secret123")
        data = json.loads(out)
        self.assertTrue(data["ok"])
        self.assertEqual(data["backup"], "ok")

        # Check backup files exist and match originals
        orig_store = self.mod.STORE_PATH
        orig_key = self.mod.KEY_PATH
        backup_store = self.backup_dir / "credentials.enc"
        backup_key = self.backup_dir / "vault.key"

        self.assertTrue(backup_store.exists(), "backup store should exist")
        self.assertFalse(backup_key.exists(), "raw key must never be mirrored")
        self.assertEqual(self._sha256(orig_store), self._sha256(backup_store))

    def test_delete_updates_backup(self):
        """delete command updates backup dir (removes the entry from store backup)."""
        # First set a credential
        self._run_cmd("set", "--service", "test-svc", "--password", "secret123")

        # Get original backup hashes
        orig_store_hash = self._sha256(self.backup_dir / "credentials.enc")

        # Delete the credential
        out = self._run_cmd("delete", "--service", "test-svc")
        data = json.loads(out)
        self.assertTrue(data["ok"])
        self.assertEqual(data["backup"], "ok")

        # Backup should be updated (store changed)
        new_store_hash = self._sha256(self.backup_dir / "credentials.enc")

        self.assertNotEqual(orig_store_hash, new_store_hash, "backup store should change after delete")

    def test_backup_parent_missing_skipped(self):
        """When backup parent dir doesn't exist, returns 'skipped: drive not mounted' and local store still written."""
        # Create a module with non-existent backup parent
        missing_backup = self.tmp / "nonexistent" / "backup"
        self.mod = _load_module(self.vault_dir, missing_backup)

        out = self._run_cmd("set", "--service", "test-svc", "--password", "secret123")
        data = json.loads(out)
        self.assertTrue(data["ok"])
        self.assertEqual(data["backup"], "skipped: drive not mounted")

        # Local store should still be written
        self.assertTrue(self.mod.STORE_PATH.exists(), "local store should exist despite backup skip")
        self.assertTrue(self.mod.KEY_PATH.exists(), "local key should exist despite backup skip")

        # Backup dir should not exist
        self.assertFalse(missing_backup.exists(), "backup dir should not be created when parent missing")

    def test_backup_dir_created_when_parent_exists(self):
        """When backup parent exists but BACKUP_DIR doesn't, it should be created."""
        # Parent exists but BACKUP_DIR doesn't
        parent = self.tmp / "drive"
        parent.mkdir()
        backup_dir = parent / "PA Password Vault Backup"
        self.mod = _load_module(self.vault_dir, backup_dir)

        out = self._run_cmd("set", "--service", "test-svc", "--password", "secret123")
        data = json.loads(out)
        self.assertTrue(data["ok"])
        self.assertEqual(data["backup"], "ok")

        # BACKUP_DIR should be created
        self.assertTrue(backup_dir.exists())
        self.assertTrue((backup_dir / "credentials.enc").exists())
        self.assertFalse((backup_dir / "vault.key").exists(), "raw key must never be mirrored")

    def test_values_returns_password_and_fields(self):
        """values command returns password + field values, skips short ones."""
        # Set credential with password and fields
        self._run_cmd(
            "set", "--service", "test-svc",
            "--password", "longpassword123",
            "--field", "card_number=4111111111111111",
            "--field", "expiry=09/2028",
            "--field", "cvv=123",  # too short, should be skipped
            "--field", "short=abc",  # too short, should be skipped
        )

        out = self._run_cmd("values")
        values = json.loads(out)

        # Should contain password and long fields, not short ones
        self.assertIn("longpassword123", values)
        self.assertIn("4111111111111111", values)
        self.assertIn("09/2028", values)
        self.assertNotIn("123", values, "cvv too short should be skipped")
        self.assertNotIn("abc", values, "short too short should be skipped")

        # All values should be strings of length >= 6
        for v in values:
            self.assertIsInstance(v, str)
            self.assertGreaterEqual(len(v), 6)

    def test_values_deduplicates(self):
        """values command deduplicates identical secrets."""
        self._run_cmd(
            "set", "--service", "svc1", "--password", "sharedsecret123",
            "--field", "api_key=sharedsecret123",
        )
        self._run_cmd(
            "set", "--service", "svc2", "--password", "sharedsecret123",
        )

        out = self._run_cmd("values")
        values = json.loads(out)

        # Should appear only once
        self.assertEqual(values.count("sharedsecret123"), 1)

    def test_backup_subcommand(self):
        """backup subcommand mirrors the store to Drive (never the key) and the key to the repo folder; ok -> exit 0."""
        self._run_cmd("set", "--service", "test-svc", "--password", "secret123")

        import contextlib
        import io
        buf = io.StringIO()
        with contextlib.redirect_stderr(io.StringIO()), contextlib.redirect_stdout(buf):
            self.mod.cmd_backup(None)
        data = json.loads(buf.getvalue())
        self.assertEqual(data, {"ok": True, "backup": "ok"})
        self.assertEqual((self.mod.REPO_KEY_DIR / "vault.key").read_bytes(), self.mod.KEY_PATH.read_bytes())

        self.assertEqual(self._sha256(self.mod.STORE_PATH), self._sha256(self.backup_dir / "credentials.enc"))
        self.assertFalse((self.backup_dir / "vault.key").exists())

    def test_backup_subcommand_fails_when_drive_not_mounted(self):
        """backup subcommand exits 1 with ok=false when drive not mounted."""
        missing_backup = self.tmp / "nonexistent" / "backup"
        self.mod = _load_module(self.vault_dir, missing_backup)
        self._run_cmd("set", "--service", "svc", "--password", "secret123")  # creates the key so only Drive is missing

        # capture SystemExit
        import io
        import sys
        old_stdout = sys.stdout
        sys.stdout = io.StringIO()
        try:
            parser = self.mod.argparse.ArgumentParser()
            sub = parser.add_subparsers(dest="cmd", required=True)
            p_backup = sub.add_parser("backup")
            p_backup.set_defaults(func=self.mod.cmd_backup)
            parsed = parser.parse_args(["backup"])
            try:
                parsed.func(parsed)
                rc = 0
            except SystemExit as e:
                rc = e.code
            output = sys.stdout.getvalue()
        finally:
            sys.stdout = old_stdout
        
        data = json.loads(output.strip())
        self.assertEqual(rc, 1)
        self.assertFalse(data["ok"])
        self.assertEqual(data["backup"], "skipped: drive not mounted")

    def test_backup_copy_failure_never_raises_and_keeps_local_save(self):
        """A copy that fails (the target name is a directory) returns
        'failed: <Exc>', writes one stderr line, keeps the local save, and
        leaves no orphaned .tmp copy in the backup folder (WP-V)."""
        import io
        (self.backup_dir / "credentials.enc").mkdir()
        old_err = sys.stderr
        sys.stderr = io.StringIO()
        try:
            out = self._run_cmd("set", "--service", "svc", "--password", "longpassword123")
            err = sys.stderr.getvalue()
        finally:
            sys.stderr = old_err
        data = json.loads(out)
        self.assertTrue(data["ok"])
        self.assertTrue(data["backup"].startswith("failed: "), data["backup"])
        self.assertEqual(err.strip().splitlines(), [f"vault: drive backup failed ({data['backup'][8:]})"])
        self.assertIn("longpassword123", json.loads(self._run_cmd("values")), "local save kept")
        self.assertFalse((self.backup_dir / "credentials.enc.tmp").exists(), "orphaned tmp copy")


class CredentialVaultCliTest(unittest.TestCase):
    """The real CLI (main()'s own parser) in a throwaway home: USERPROFILE/HOME
    move Path.home(), PA_VAULT_BACKUP_DIR moves the backup — never the real
    vault. Output is piped exactly as the Passwords page and the leak guard
    read it, so a non-ASCII value proves the UTF-8 / ASCII-escape contract
    (WP-V: a piped Windows stdout is cp1252 and used to crash on '₹')."""

    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.tmp = Path(self._td.name)
        self.home = self.tmp / "home"
        self.home.mkdir()
        self.backup = self.tmp / "drive" / "backup"
        (self.tmp / "drive").mkdir()

    def tearDown(self):
        self._td.cleanup()

    def _cli(self, *args):
        # PA_HOME must be stripped with HOME: the vault dir derives from
        # PA_HOME when it is set, and an inherited real PA_HOME would vault
        # into the operator's live ~/.pa-work/vault instead of the temp home.
        env = {k: v for k, v in os.environ.items() if k not in ("PYTHONUTF8", "PYTHONIOENCODING", "PA_HOME")}
        env.update({"USERPROFILE": str(self.home), "HOME": str(self.home),
                    "PA_VAULT_BACKUP_DIR": str(self.backup),
                    "PA_VAULT_REPO_KEY_DIR": str(self.tmp / "repo-key")})
        env = _subprocess_env_with_user_site(env)
        r = subprocess.run(
            [sys.executable, str(HERE / "credential_vault.py"), *args],
            capture_output=True, env=env, timeout=60)
        return r.returncode, r.stdout.decode("utf-8"), r.stderr.decode("utf-8", "replace")

    def test_cli_non_ascii_values_list_and_backup(self):
        pw = "Stüb-pässwörd-₹42"
        rc, out, err = self._cli("set", "--service", "stub-svc", "--username", "जय",
                                 "--password", pw, "--note", "Rupee ₹ login.")
        self.assertEqual(rc, 0, err)
        self.assertEqual(json.loads(out)["backup"], "ok")
        vault = self.home / ".pa" / "vault"
        self.assertEqual((vault / "credentials.enc").read_bytes(), (self.backup / "credentials.enc").read_bytes())
        self.assertFalse((self.backup / "vault.key").exists(), "raw key must never reach the backup folder")

        rc, out, err = self._cli("values")
        self.assertEqual(rc, 0, err)
        self.assertEqual(json.loads(out), [pw])

        rc, out, err = self._cli("list")
        self.assertEqual(rc, 0, err)
        listed = json.loads(out)
        self.assertEqual([(e["service"], e["username"], e["note"]) for e in listed],
                         [("stub-svc", "जय", "Rupee ₹ login.")])
        self.assertNotIn(pw, out, "list never carries a secret")

        rc, out, err = self._cli("backup")
        self.assertEqual(rc, 0, err)
        self.assertTrue(json.loads(out)["ok"])


PASSPHRASE = "correct horse battery staple 7"
WRONG = "wrong horse battery staple 7"


def _tree_blobs(root: Path):
    """Every regular file under root, as (relative name, bytes)."""
    return [(str(p.relative_to(root)), p.read_bytes()) for p in sorted(root.rglob("*")) if p.is_file()]


class VaultKeyRepoBackupTest(unittest.TestCase):
    """The key backup lives in the private repo folder, the encrypted store in
    the Drive folder (operator directive 2026-11-09): Drive must never carry
    any vault.key* file. All paths are temp dirs."""

    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.tmp = Path(self._td.name)
        self.vault_dir = self.tmp / "vault"
        self.backup_dir = self.tmp / "backup"
        self.repo_dir = self.tmp / "repo" / "vault-key-backup"
        self.vault_dir.mkdir()
        self.backup_dir.mkdir()
        self.mod = _load_module(self.vault_dir, self.backup_dir, self.repo_dir)
        self._env = os.environ.pop("PA_VAULT_PASSPHRASE", None)

    def tearDown(self):
        os.environ.pop("PA_VAULT_PASSPHRASE", None)
        if self._env is not None:
            os.environ["PA_VAULT_PASSPHRASE"] = self._env
        self._td.cleanup()

    def _ns(self, **kw):
        import argparse
        return argparse.Namespace(**kw)

    def _call(self, fn, args=None):
        """Run a cmd_* function; return (exit_code, stdout, stderr)."""
        import contextlib
        import io
        out, err = io.StringIO(), io.StringIO()
        rc = 0
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                fn(args if args is not None else self._ns())
            except SystemExit as e:
                rc = e.code if isinstance(e.code, int) else 1
                if isinstance(e.code, str):
                    err.write(e.code)
        return rc, out.getvalue(), err.getvalue()

    def _set(self, svc="svc", pw="longpassword123", mod=None):
        mod = mod or self.mod
        rc, out, err = self._call(mod.cmd_set, self._ns(service=svc, username=None, password=pw, note=None, field=[]))
        self.assertEqual(rc, 0, err)
        return json.loads(out), err

    def test_a_drive_gets_store_only_never_a_key_file(self):
        data, err = self._set()
        self.assertEqual(data["backup"], "ok", err)
        self.assertEqual(sorted(p.name for p in self.backup_dir.iterdir()), ["credentials.enc"])
        self.assertEqual([p for p in self.backup_dir.iterdir() if p.name.startswith("vault.key")], [])
        key = self.mod.KEY_PATH.read_bytes()
        import base64
        for name, blob in _tree_blobs(self.backup_dir):
            self.assertNotIn(key, blob, name)
            self.assertNotIn(key.hex().encode(), blob.lower(), name)
            self.assertNotIn(base64.b64encode(key), blob, name)

    def test_b_repo_dir_holds_byte_identical_key(self):
        self._set()
        repo_key = self.repo_dir / "vault.key"
        self.assertEqual(repo_key.read_bytes(), self.mod.KEY_PATH.read_bytes())
        self.assertEqual(len(repo_key.read_bytes()), 32)

    def test_c_second_backup_is_ok_and_leaves_repo_file_untouched(self):
        self._set()
        repo_key = self.repo_dir / "vault.key"
        os.utime(repo_key, (1_000_000_000, 1_000_000_000))
        mtime = repo_key.stat().st_mtime_ns
        self.assertEqual(self.mod._mirror_key_to_repo(), "unchanged")
        rc, out, err = self._call(self.mod.cmd_backup)
        self.assertEqual((rc, json.loads(out)), (0, {"ok": True, "backup": "ok"}), err)
        self.assertEqual(repo_key.stat().st_mtime_ns, mtime, "unchanged key must not be rewritten")

    def test_changed_repo_key_is_replaced_atomically(self):
        self._set()
        (self.repo_dir / "vault.key").write_bytes(b"x" * 32)
        self.assertEqual(self.mod._mirror_key_to_repo(), "ok")
        self.assertEqual((self.repo_dir / "vault.key").read_bytes(), self.mod.KEY_PATH.read_bytes())
        self.assertEqual([p.name for p in self.repo_dir.iterdir()], ["vault.key"], "no .tmp left behind")

    def test_d_fresh_machine_restore_from_repo_key_and_drive_store(self):
        self._set("again", "restoreme-pw-99")
        key = self.mod.KEY_PATH.read_bytes()
        new_vault = self.tmp / "vault2"  # a brand-new machine: empty vault dir, same repo + Drive folders
        new_vault.mkdir()
        mod2 = _load_module(new_vault, self.backup_dir, self.repo_dir)
        rc, out, err = self._call(mod2.cmd_restore, self._ns(from_dir=None, force=False, check=False, wrapped=False))
        self.assertEqual(rc, 0, err)
        self.assertEqual(mod2.KEY_PATH.read_bytes(), key)
        rc, out, err = self._call(mod2.cmd_get, self._ns(service="again"))
        self.assertEqual(json.loads(out)["password"], "restoreme-pw-99")
        rc, out, err = self._call(mod2.cmd_restore, self._ns(from_dir=None, force=False, check=False, wrapped=False))
        self.assertNotEqual(rc, 0, "must not overwrite a live vault without --force")
        rc, out, err = self._call(mod2.cmd_restore, self._ns(from_dir=None, force=True, check=False, wrapped=False))
        self.assertEqual(rc, 0, err)

    def test_restore_with_wrong_or_missing_repo_key_writes_nothing(self):
        self._set()
        new_vault = self.tmp / "vault2"
        new_vault.mkdir()
        other = self.tmp / "other-repo"
        other.mkdir()
        (other / "vault.key").write_bytes(b"k" * 32)
        mod2 = _load_module(new_vault, self.backup_dir, other)
        rc, out, err = self._call(mod2.cmd_restore, self._ns(from_dir=None, force=False, check=False, wrapped=False))
        self.assertNotEqual(rc, 0)
        self.assertEqual(list(new_vault.iterdir()), [], "failed restore must write nothing")
        mod3 = _load_module(new_vault, self.backup_dir, self.tmp / "no-such-dir")
        rc, out, err = self._call(mod3.cmd_restore, self._ns(from_dir=None, force=False, check=False, wrapped=False))
        self.assertNotEqual(rc, 0)
        self.assertEqual(list(new_vault.iterdir()), [])

    def test_e_restore_check_writes_nothing(self):
        self._set()
        before = _tree_blobs(self.vault_dir)
        rc, out, err = self._call(self.mod.cmd_restore, self._ns(from_dir=None, force=False, check=True, wrapped=False))
        self.assertEqual((rc, json.loads(out)["ok"]), (0, True), err)
        self.assertEqual(_tree_blobs(self.vault_dir), before, "--check writes nothing")
        new_vault = self.tmp / "vault2"
        new_vault.mkdir()
        mod2 = _load_module(new_vault, self.backup_dir, self.repo_dir)
        rc, out, err = self._call(mod2.cmd_restore, self._ns(from_dir=None, force=False, check=True, wrapped=False))
        self.assertEqual((rc, json.loads(out)), (0, {"ok": True, "check": True, "entries": 1}), err)
        self.assertEqual(list(new_vault.iterdir()), [], "--check on a fresh machine writes nothing")

    def test_f_read_only_repo_dir_is_a_non_raising_partial(self):
        # A regular file where the repo dir should be makes mkdir/write fail on every platform.
        blocked = self.tmp / "blocked"
        blocked.write_text("not a directory")
        self.mod.REPO_KEY_DIR = blocked / "vault-key-backup"
        data, err = self._set()
        self.assertTrue(data["backup"].startswith("partial: repo key failed ("), data["backup"])
        self.assertEqual(err.strip().splitlines(), [f"vault: repo key backup failed ({data['backup'].split('(')[1]}"])
        self.assertIn("credentials.enc", [p.name for p in self.backup_dir.iterdir()], "Drive part still done")
        self.assertIn("longpassword123", json.loads(self._call(self.mod.cmd_values)[1]), "local save kept")
        rc, out, _e = self._call(self.mod.cmd_backup)
        self.assertEqual(rc, 1)

    def test_drive_failure_and_repo_ok_reports_drive_result(self):
        self.mod = _load_module(self.vault_dir, self.tmp / "nonexistent" / "backup", self.repo_dir)
        data, err = self._set()
        self.assertEqual(data["backup"], "skipped: drive not mounted")
        self.assertTrue((self.repo_dir / "vault.key").exists(), "repo key still mirrored")

    def test_legacy_raw_key_in_drive_folder_warns(self):
        self._set()
        (self.backup_dir / "vault.key").write_bytes(b"k" * 32)
        import contextlib
        import io
        e = io.StringIO()
        with contextlib.redirect_stderr(e):
            result = self.mod._mirror_backup()
        self.assertEqual(result, "ok")
        self.assertIn("WARNING a raw vault.key", e.getvalue())

    def test_wrap_roundtrip_identical_key_and_wrong_passphrase_fails(self):
        self._set()
        key = self.mod.KEY_PATH.read_bytes()
        wrapped = self.mod.wrap_key(key, PASSPHRASE)
        self.assertNotIn(key, wrapped)
        self.assertEqual(self.mod.unwrap_key(wrapped, PASSPHRASE), key)
        with self.assertRaises(self.mod.WrapError):
            self.mod.unwrap_key(wrapped, WRONG)
        tampered = bytearray(wrapped)
        tampered[-1] ^= 1
        with self.assertRaises(self.mod.WrapError):
            self.mod.unwrap_key(bytes(tampered), PASSPHRASE)
        self.assertNotEqual(wrapped, self.mod.wrap_key(key, PASSPHRASE), "fresh salt/nonce each time")

    def test_wrapped_restore_still_works_and_wrong_passphrase_writes_nothing(self):
        self._set(pw="restoreme-pw-99")
        key = self.mod.KEY_PATH.read_bytes()
        os.environ["PA_VAULT_PASSPHRASE"] = PASSPHRASE
        rc, out, err = self._call(self.mod.cmd_wrap_key)
        self.assertEqual(rc, 0, err)
        self.assertNotIn("PA_VAULT_PASSPHRASE", os.environ, "one-shot env var is consumed")
        self.assertEqual(self.mod.KEY_PATH.read_bytes(), key, "local key untouched")
        self._set("again", "restoreme-pw-99")
        self.assertEqual(sorted(p.name for p in self.backup_dir.iterdir()), ["credentials.enc"], "wrapped key is not mirrored to Drive")
        src = self.tmp / "wrapped-src"
        src.mkdir()
        shutil.copy2(self.vault_dir / "vault.key.wrapped", src / "vault.key.wrapped")
        shutil.copy2(self.backup_dir / "credentials.enc", src / "credentials.enc")
        new_vault = self.tmp / "vault2"
        new_vault.mkdir()
        mod2 = _load_module(new_vault, self.backup_dir, self.tmp / "no-repo-key")
        os.environ["PA_VAULT_PASSPHRASE"] = WRONG
        rc, out, err = self._call(mod2.cmd_restore, self._ns(from_dir=str(src), force=False, check=False, wrapped=True))
        self.assertNotEqual(rc, 0)
        self.assertEqual(list(new_vault.iterdir()), [], "failed restore must write nothing")
        self.assertNotIn(WRONG, out + err)
        os.environ["PA_VAULT_PASSPHRASE"] = PASSPHRASE
        rc, out, err = self._call(mod2.cmd_restore, self._ns(from_dir=str(src), force=False, check=False, wrapped=True))
        self.assertEqual(rc, 0, err)
        self.assertEqual(mod2.KEY_PATH.read_bytes(), key)
        rc, out, err = self._call(mod2.cmd_get, self._ns(service="again"))
        self.assertEqual(json.loads(out)["password"], "restoreme-pw-99")

    def test_wrap_key_rejects_a_short_passphrase(self):
        """A short passphrase is brute-forceable by anyone holding the wrapped file; wrap-key refuses it."""
        self._set()
        os.environ["PA_VAULT_PASSPHRASE"] = "short-pw"
        rc, out, err = self._call(self.mod.cmd_wrap_key)
        self.assertNotEqual(rc, 0)
        self.assertNotIn("short-pw", out + err)
        self.assertFalse((self.vault_dir / "vault.key.wrapped").exists())
        with self.assertRaises(self.mod.WrapError):
            self.mod.wrap_key(self.mod.KEY_PATH.read_bytes(), "short-pw")

    def test_getpass_prompt_requires_matching_confirmation_and_never_leaks(self):
        self._set()
        answers = iter([PASSPHRASE, WRONG])
        from unittest import mock
        with mock.patch.object(self.mod.getpass, "getpass", lambda prompt="": next(answers)):
            rc, out, err = self._call(self.mod.cmd_wrap_key)
        self.assertNotEqual(rc, 0, "mismatched confirmation must fail")
        self.assertFalse((self.vault_dir / "vault.key.wrapped").exists())
        answers = iter([PASSPHRASE, PASSPHRASE])
        with mock.patch.object(self.mod.getpass, "getpass", lambda prompt="": next(answers)):
            rc, out, err = self._call(self.mod.cmd_wrap_key)
        self.assertEqual(rc, 0, err)
        for name, blob in _tree_blobs(self.tmp):
            self.assertNotIn(PASSPHRASE.encode(), blob, f"passphrase written to disk: {name}")
        self.assertNotIn(PASSPHRASE, out + err)


class VaultKeyRepoBackupCliTest(unittest.TestCase):
    """Real CLI, real subprocesses, throwaway HOME: set -> lose the machine ->
    restore on a fresh HOME from only the repo key folder and the Drive folder."""

    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.tmp = Path(self._td.name)
        self.backup = self.tmp / "drive" / "backup"
        (self.tmp / "drive").mkdir()
        self.repo = self.tmp / "repo" / "vault-key-backup"

    def tearDown(self):
        self._td.cleanup()

    def _cli(self, home, *args):
        home.mkdir(exist_ok=True)
        # Strip PA_HOME with HOME (see CredentialVaultCliTest._cli): an
        # inherited real PA_HOME would vault into the operator's live vault.
        env = {k: v for k, v in os.environ.items()
               if k not in ("PYTHONUTF8", "PYTHONIOENCODING", "PA_VAULT_PASSPHRASE", "PA_HOME")}
        env.update({"USERPROFILE": str(home), "HOME": str(home), "PA_VAULT_BACKUP_DIR": str(self.backup),
                    "PA_VAULT_REPO_KEY_DIR": str(self.repo)})
        env = _subprocess_env_with_user_site(env)
        r = subprocess.run([sys.executable, str(HERE / "credential_vault.py"), *args],
                                         capture_output=True, env=env, timeout=120)
        return r.returncode, r.stdout.decode("utf-8"), r.stderr.decode("utf-8", "replace")

    def test_full_backup_and_restore_on_a_fresh_machine(self):
        h1, h2 = self.tmp / "h1", self.tmp / "h2"
        rc, out, err = self._cli(h1, "set", "--service", "bank", "--password", "Sup3r-secret-pw")
        self.assertEqual((rc, json.loads(out)["backup"]), (0, "ok"), err)
        rc, out, err = self._cli(h1, "set", "--service", "mail", "--password", "Another-pw-123")
        self.assertEqual((rc, json.loads(out)["backup"]), (0, "ok"), err)
        self.assertEqual(sorted(p.name for p in self.backup.iterdir()), ["credentials.enc"])
        self.assertEqual(sorted(p.name for p in self.repo.iterdir()), ["vault.key"])
        raw = (h1 / ".pa" / "vault" / "vault.key").read_bytes()
        self.assertEqual((self.repo / "vault.key").read_bytes(), raw)
        for name, blob in _tree_blobs(self.backup):
            self.assertNotIn(raw, blob, name)
        rc, out, err = self._cli(h2, "restore", "--check")
        self.assertEqual((rc, json.loads(out)), (0, {"ok": True, "check": True, "entries": 2}), err)
        self.assertFalse((h2 / ".pa" / "vault" / "vault.key").exists(), "--check writes nothing")
        rc, out, err = self._cli(h2, "restore")
        self.assertEqual(rc, 0, err)
        self.assertEqual((h2 / ".pa" / "vault" / "vault.key").read_bytes(), raw)
        rc, out, err = self._cli(h2, "restore")
        self.assertNotEqual(rc, 0, "no overwrite without --force")
        rc, out, err = self._cli(h2, "restore", "--force")
        self.assertEqual(rc, 0, err)  # --force through the real parser
        rc, out, err = self._cli(h2, "get", "--service", "mail")
        self.assertEqual(json.loads(out)["password"], "Another-pw-123")
        rc, out, err = self._cli(h2, "backup")
        self.assertEqual((rc, json.loads(out)), (0, {"ok": True, "backup": "ok"}), err)


class RepoKeyDirResolutionE2E(unittest.TestCase):
    """Real-CLI E2E for the key-backup location resolver, run against a FAKE
    TRUNK (a copy of credential_vault.py under <tmp>/trunk, so parents[2] —
    the trunk the module would ever fall back to — is disposable and nothing
    can land in the real framework tree). Resolution order mirrors roots.ts
    resolveCore: env PA_VAULT_REPO_KEY_DIR > env PA_PROFILE_ROOT >
    config.yaml profile.data_repo; unconfigured or trunk-targeted key backups
    FAIL CLOSED (vault write and Drive copy still succeed, repo copy refused).
    Never touches the real vault, the real trunk or any real vault.key."""

    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.tmp = Path(self._td.name)
        self.trunk = self.tmp / "trunk"
        scripts = self.trunk / "pa" / "scripts"
        scripts.mkdir(parents=True)
        shutil.copy2(HERE / "credential_vault.py", scripts / "credential_vault.py")
        self.home = self.tmp / "home"
        self.pahome = self.tmp / "pahome"
        (self.tmp / "drive").mkdir()
        self.backup = self.tmp / "drive" / "backup"

    def tearDown(self):
        self._td.cleanup()

    def _run(self, *args, pahome=None, extra=None):
        pahome = Path(pahome) if pahome is not None else self.pahome
        self.home.mkdir(parents=True, exist_ok=True)
        pahome.mkdir(parents=True, exist_ok=True)
        env = {k: v for k, v in os.environ.items()
               if k not in ("PA_VAULT_REPO_KEY_DIR", "PA_PROFILE_ROOT",
                            "PA_VAULT_PASSPHRASE", "PYTHONUTF8", "PYTHONIOENCODING")}
        env.update({"USERPROFILE": str(self.home), "HOME": str(self.home),
                    "PA_HOME": str(pahome), "PA_VAULT_BACKUP_DIR": str(self.backup)})
        if extra:
            env.update(extra)
        env = _subprocess_env_with_user_site(env)
        script = self.trunk / "pa" / "scripts" / "credential_vault.py"
        r = subprocess.run([sys.executable, str(script), *args], capture_output=True, env=env, timeout=120)
        return r.returncode, r.stdout.decode("utf-8"), r.stderr.decode("utf-8", "replace")

    def _set(self, **kw):
        return self._run("set", "--service", "e-resolver", "--password", "Sup3r-secret-pw", **kw)

    def _write_config(self, pahome, data_repo):
        pahome = Path(pahome)
        pahome.mkdir(parents=True, exist_ok=True)
        (pahome / "config.yaml").write_text('profile:\n  data_repo: "%s"\n' % data_repo, encoding="utf-8")

    def _assert_refused_set(self, rc, out, err):
        self.assertEqual(rc, 0, err)
        data = json.loads(out)
        self.assertEqual(data["backup"], "partial: repo key failed (refused)", out)
        self.assertIn("vault: repo key backup refused (", err)
        vault = self.pahome / "vault"
        self.assertTrue((vault / "vault.key").exists(), "local vault still saved")
        self.assertTrue((vault / "credentials.enc").exists(), "local vault still saved")
        self.assertTrue((self.backup / "credentials.enc").exists(), "Drive copy still happens")
        self.assertFalse((self.trunk / "vault-key-backup").exists(), "fake trunk must stay clean")

    def test_t1_config_data_repo_receives_the_key_and_trunk_stays_clean(self):
        self._write_config(self.pahome, self.tmp / "data")
        rc, out, err = self._set()
        self.assertEqual(rc, 0, err)
        self.assertEqual(json.loads(out)["backup"], "ok", err)
        repo_key = self.tmp / "data" / "vault-key-backup" / "vault.key"
        self.assertTrue(repo_key.exists(), "key must land in the configured data repo")
        self.assertEqual(repo_key.read_bytes(), (self.pahome / "vault" / "vault.key").read_bytes(),
                         "repo key must be byte-identical to the live key")
        self.assertFalse((self.trunk / "vault-key-backup").exists(), "fake trunk must stay clean")

    def test_t2_unconfigured_fails_closed_without_writing_anywhere(self):
        rc, out, err = self._set()
        self._assert_refused_set(rc, out, err)

    def test_t3_env_pointing_into_the_trunk_is_refused(self):
        rc, out, err = self._set(extra={"PA_VAULT_REPO_KEY_DIR": str(self.trunk / "vault-key-backup")})
        self._assert_refused_set(rc, out, err)

    def test_t4_profile_root_env_wins_over_config_data_repo(self):
        self._write_config(self.pahome, self.tmp / "data")
        rc, out, err = self._set(extra={"PA_PROFILE_ROOT": str(self.tmp / "data2")})
        self.assertEqual(rc, 0, err)
        self.assertEqual(json.loads(out)["backup"], "ok", err)
        self.assertTrue((self.tmp / "data2" / "vault-key-backup" / "vault.key").exists(),
                        "PA_PROFILE_ROOT must win over config data_repo")
        self.assertFalse((self.tmp / "data" / "vault-key-backup").exists(),
                         "config data_repo must be ignored when PA_PROFILE_ROOT is set")
        self.assertFalse((self.trunk / "vault-key-backup").exists(), "fake trunk must stay clean")

    def test_t5_restore_refused_when_unconfigured(self):
        self._write_config(self.pahome, self.tmp / "data")
        rc, out, err = self._set()
        self.assertEqual(rc, 0, err)
        rc, out, err = self._run("restore", "--check", pahome=self.tmp / "pahome2",
                                 extra={"USERPROFILE": str(self.tmp / "home2"), "HOME": str(self.tmp / "home2")})
        self.assertNotEqual(rc, 0, "restore must refuse when no data repo is configured")
        self.assertIn("vault: restore refused (", err)


if __name__ == "__main__":
    unittest.main()
