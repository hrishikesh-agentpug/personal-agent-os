"""Tests for task_complete.py secret leak guard (2026-11-09).

Run with: python -m unittest test_task_complete_secret_guard.py
"""
import importlib.util
import json
import os
import sqlite3
import sys
import tempfile
import unittest
import unittest.mock
from pathlib import Path

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parent
SCRIPTS = PROJECT / "scripts"

# Load test_worker_scripts for constants
sys.path.insert(0, str(SCRIPTS))
import test_worker_scripts as tws


def _load_task_complete():
    """Load task_complete.py as a module."""
    spec = importlib.util.spec_from_file_location("task_complete", SCRIPTS / "task_complete.py")
    mod = importlib.util.module_from_spec(spec)
    sys.path.insert(0, str(SCRIPTS))
    try:
        spec.loader.exec_module(mod)
    finally:
        sys.path.pop(0)
    return mod


class TaskCompleteSecretGuardTest(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.tmp = Path(self._td.name)
        
        # Set up PA_HOME env var
        self._env_patcher = unittest.mock.patch.dict(os.environ, {"PA_HOME": str(self.tmp)})
        self._env_patcher.start()
        
        # Create ledger manually with task in "running" state
        self.db_path = self._make_ledger(task_state="running")
        
        # Load task_complete module
        self.tc_mod = _load_task_complete()
        
        # Create a temp file with test secrets for the vault command
        self.secret = "Zq9!secretXY"
        self.vault_values_file = self.tmp / "vault_values.json"
        self.vault_values_file.write_text(json.dumps([self.secret]), encoding="utf-8")
        
        # Shell command that reads the JSON file and prints it (shlex-split compatible)
        # Use forward slashes for ALL paths to avoid Windows shlex.split backslash escaping issues
        # Use json.dumps to output valid JSON (double quotes), not Python repr
        vault_file_posix = self.vault_values_file.as_posix()
        py_posix = sys.executable.replace("\\", "/")
        self.vault_cmd = f'{py_posix} -c "import json; print(json.dumps(json.load(open(\'{vault_file_posix}\'))))"'

    def tearDown(self):
        self._env_patcher.stop()
        self._td.cleanup()

    def _make_ledger(self, task_state="running"):
        """Create a fresh ledger with a test task in the given state."""
        vi_dir = self.tmp / "voice-inbox"
        vi_dir.mkdir(parents=True)
        db_path = vi_dir / "ledger.sqlite"
        conn = sqlite3.connect(db_path)
        conn.execute("PRAGMA journal_mode = WAL")
        conn.executescript(tws.extract_schema_sql())
        conn.execute(f"PRAGMA user_version = {tws.extract_ledger_schema_version()}")
        
        # Seed tenant and task
        conn.execute(
            "INSERT OR IGNORE INTO tenants"
            " (tenant_id, telegram_user_id, telegram_chat_id, display_name, created_at)"
            " VALUES (?, 42, ?, 'Operator', ?)",
            (tws.TENANT_ID, tws.CHAT_ID, tws.iso_now()),
        )
        conn.execute(
            "INSERT INTO tasks (task_id, tenant_id, source, transcript, request_text,"
            " state, result_summary, created_at, updated_at, conversation_id, steer_mode,"
            " worker_dispatch_id, feedback_about, routed_to, skill,"
            " device_os, device_install, device_timezone, device_locale)"
            " VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (tws.TASK_ID, tws.TENANT_ID, "text", tws.REQUEST_TEXT, task_state, None,
             tws.iso_now(), tws.iso_now(), tws.TASK_ID, None, None, None, None, None,
             None, None, None, None),
        )
        
        # Seed topics
        (self.tmp / "telegram-topic-names.json").write_text(json.dumps({
            str(tws.CHAT_ID): {str(tws.THREAD_ID): {"name": "Reports", "description": "report tasks"}},
        }), encoding="utf-8")
        
        conn.commit()
        conn.close()
        return db_path

    def _run_task_complete(self, *args, extra_env=None):
        """Run task_complete.py and return (returncode, stdout, stderr)."""
        import subprocess
        env = {**os.environ, "PA_HOME": str(self.tmp), "PA_NOTIFY_DISABLED": "1"}
        if extra_env:
            env.update(extra_env)
        result = subprocess.run(
            [sys.executable, str(SCRIPTS / "task_complete.py"), *args],
            capture_output=True,
            text=True,
            encoding="utf-8",  # task_complete writes UTF-8; the refusal has an em dash
            env=env,
            timeout=30,
        )
        return result.returncode, result.stdout.strip(), result.stderr.strip()

    def _fetch_task(self, task_id=tws.TASK_ID):
        conn = sqlite3.connect(self.db_path)
        conn.row_factory = sqlite3.Row
        row = conn.execute("SELECT * FROM tasks WHERE task_id = ?", (task_id,)).fetchone()
        conn.close()
        return dict(row) if row else None

    def test_secret_in_short_refused(self):
        """Close with --short containing a vault secret is refused with exact message."""
        rc, out, err = self._run_task_complete(
            "--task", tws.TASK_ID,
            "--summary", "Task completed successfully.",
            "--short", f"The password is {self.secret}",
            extra_env={"PA_VAULT_VALUES_CMD": self.vault_cmd},
        )
        
        # Should exit 2 with exact refusal message
        self.assertEqual(rc, 2, f"Expected exit 2, got {rc}. stdout={out} stderr={err}")
        self.assertIn("refused: the answer contains a saved password", out)
        self.assertIn("Never show passwords in answers", out)
        self.assertIn("Passwords page in Settings", out)
        
        # Task should remain unchanged (no ledger write)
        task = self._fetch_task()
        self.assertIsNotNone(task)
        self.assertEqual(task["state"], "running")
        self.assertIsNone(task["result_summary"])

    def test_secret_in_summary_refused(self):
        """Close with --summary containing a vault secret is refused."""
        rc, out, err = self._run_task_complete(
            "--task", tws.TASK_ID,
            "--summary", f"The password is {self.secret}",
            "--short", "Done.",
            extra_env={"PA_VAULT_VALUES_CMD": self.vault_cmd},
        )
        
        self.assertEqual(rc, 2, f"Expected exit 2, got {rc}. stderr={err}")
        self.assertIn("refused: the answer contains a saved password", out)
        task = self._fetch_task()
        self.assertEqual(task["state"], "running")

    def test_secret_in_recap_refused(self):
        """Close with --recap containing a vault secret is refused."""
        rc, out, err = self._run_task_complete(
            "--task", tws.TASK_ID,
            "--summary", "Task done.",
            "--short", "Done.",
            "--recap", f"Used password {self.secret}",
            extra_env={"PA_VAULT_VALUES_CMD": self.vault_cmd},
        )
        
        self.assertEqual(rc, 2, f"Expected exit 2, got {rc}. stderr={err}")
        self.assertIn("refused: the answer contains a saved password", out)

    def test_secret_in_next_refused(self):
        """Close with --next containing a vault secret is refused."""
        rc, out, err = self._run_task_complete(
            "--task", tws.TASK_ID,
            "--summary", "Task done.",
            "--short", "Done.",
            "--next", f"Use password {self.secret} next time",
            extra_env={"PA_VAULT_VALUES_CMD": self.vault_cmd},
        )
        
        self.assertEqual(rc, 2, f"Expected exit 2, got {rc}. stderr={err}")
        self.assertIn("refused: the answer contains a saved password", out)

    def test_secret_in_title_refused(self):
        """Close with --title containing a vault secret is refused."""
        rc, out, err = self._run_task_complete(
            "--task", tws.TASK_ID,
            "--summary", "Task done.",
            "--short", "Done.",
            "--title", f"Login with {self.secret}",
            extra_env={"PA_VAULT_VALUES_CMD": self.vault_cmd},
        )
        
        self.assertEqual(rc, 2, f"Expected exit 2, got {rc}. stderr={err}")
        self.assertIn("refused: the answer contains a saved password", out)

    def test_secret_in_suggest_refused(self):
        """Close with --suggest containing a vault secret is refused."""
        rc, out, err = self._run_task_complete(
            "--task", tws.TASK_ID,
            "--summary", "Task done.",
            "--short", "Done.",
            "--suggest", f"Use {self.secret}",
            extra_env={"PA_VAULT_VALUES_CMD": self.vault_cmd},
        )
        
        self.assertEqual(rc, 2, f"Expected exit 2, got {rc}. stderr={err}")
        self.assertIn("refused: the answer contains a saved password", out)

    def test_no_secret_not_refused(self):
        """Close without any vault secret in texts is not refused by the guard."""
        rc, out, err = self._run_task_complete(
            "--task", tws.TASK_ID,
            "--summary", "Task completed successfully with no secrets leaked.",
            "--short", "All done.",
            extra_env={"PA_VAULT_VALUES_CMD": self.vault_cmd},
        )
        
        # Should succeed (exit 0)
        self.assertEqual(rc, 0, f"Expected exit 0, got {rc}. stdout={out} stderr={err}")
        data = json.loads(out)
        self.assertTrue(data["ok"])
        
        # Task should be marked done
        task = self._fetch_task()
        self.assertEqual(task["state"], "done")
        self.assertEqual(task["result_summary"], "Task completed successfully with no secrets leaked.")

    def _py(self, code):
        """A PA_VAULT_VALUES_CMD running `python -c <code>`. Forward slashes:
        shlex.split (POSIX rules) eats the backslashes of a raw Windows
        sys.executable, which turns every command into a spawn failure and
        hides which fail-open branch actually ran."""
        return f'{sys.executable.replace(chr(92), "/")} -c "{code}"'

    def _assert_fails_open(self, vault_cmd, expected_warning):
        rc, out, err = self._run_task_complete(
            "--task", tws.TASK_ID,
            "--summary", "Task done.",
            "--short", "Done.",
            extra_env={"PA_VAULT_VALUES_CMD": vault_cmd},
        )
        self.assertEqual(rc, 0, f"Expected exit 0 (fail open), got {rc}. stdout={out} stderr={err}")
        self.assertTrue(json.loads(out)["ok"])
        self.assertIn(expected_warning, err)
        self.assertEqual(self._fetch_task()["state"], "done")

    def test_failing_values_command_fails_open(self):
        """A values command that exits non-zero fails open with that warning."""
        self._assert_fails_open(self._py("import sys; sys.exit(1)"),
                                "vault leak guard: credential_vault.py values exited 1")

    def test_timeout_values_command_fails_open(self):
        """A values command that outlives the 15 s timeout fails open."""
        self._assert_fails_open(self._py("import time; time.sleep(20)"),
                                "vault leak guard: credential_vault.py values timed out")

    def test_invalid_json_values_command_fails_open(self):
        """A values command that prints non-JSON fails open."""
        self._assert_fails_open(self._py("print('not json')"),
                                "vault leak guard: credential_vault.py values returned invalid JSON")

    def test_unrunnable_values_command_fails_open(self):
        """A values command that cannot even start fails open."""
        self._assert_fails_open("/nonexistent/python-xyz values",
                                "vault leak guard: failed to run credential_vault.py")

    def test_missing_vault_script_fails_open(self):
        """No seam and no credential_vault.py on disk: fail open, one warning."""
        import io
        env = {k: v for k, v in os.environ.items() if k != "PA_VAULT_VALUES_CMD"}
        missing = self.tmp / "nope" / "credential_vault.py"
        buf = io.StringIO()
        with unittest.mock.patch.dict(os.environ, env, clear=True), \
                unittest.mock.patch.object(self.tc_mod, "_vault_script_path", return_value=missing), \
                unittest.mock.patch.object(sys, "stderr", buf):
            self.assertIsNone(self.tc_mod._get_vault_values())
        self.assertIn("vault leak guard: credential_vault.py not found", buf.getvalue())

    def test_create_mode_secret_in_long_refused(self):
        """--create mode with --long containing a vault secret is refused."""
        rc, out, err = self._run_task_complete(
            "--create",
            "--skill", "test-skill",
            "--title", "Test deliverable",
            "--short", "Delivered.",
            "--long", f"The secret is {self.secret}",
            extra_env={"PA_VAULT_VALUES_CMD": self.vault_cmd},
        )
        
        self.assertEqual(rc, 2, f"Expected exit 2, got {rc}. stderr={err}")
        self.assertIn("refused: the answer contains a saved password", out)

    def test_create_mode_secret_in_short_refused(self):
        """--create mode with --short containing a vault secret is refused."""
        rc, out, err = self._run_task_complete(
            "--create",
            "--skill", "test-skill",
            "--title", "Test deliverable",
            "--short", f"The secret is {self.secret}",
            "--long", "Delivered successfully.",
            extra_env={"PA_VAULT_VALUES_CMD": self.vault_cmd},
        )
        
        self.assertEqual(rc, 2, f"Expected exit 2, got {rc}. stderr={err}")
        self.assertIn("refused: the answer contains a saved password", out)

    def test_create_mode_no_secret_succeeds(self):
        """--create mode without vault secret succeeds."""
        rc, out, err = self._run_task_complete(
            "--create",
            "--skill", "test-skill",
            "--title", "Test deliverable",
            "--short", "Delivered.",
            "--long", "Task completed successfully.",
            extra_env={"PA_VAULT_VALUES_CMD": self.vault_cmd},
        )
        
        self.assertEqual(rc, 0, f"Expected exit 0, got {rc}. stdout={out} stderr={err}")
        data = json.loads(out)
        self.assertTrue(data["ok"])
        self.assertEqual(data["state"], "done")

    def test_default_vault_script_path_resolves(self):
        """Without the seam the guard must find the real credential_vault.py
        (regression: repo_root was one level too shallow and the guard
        silently failed open on every close). Checks the path only - it never
        runs the operator's real vault."""
        path = self.tc_mod._vault_script_path()
        self.assertEqual(path, PROJECT.parent.parent / "pa" / "scripts" / "credential_vault.py")
        self.assertTrue(path.is_file(), f"{path} missing: the guard would fail open")

    # --- every persisted text field is guarded (WP-V, 2026-11-09) ----------

    def test_refusal_is_the_exact_stderr_line(self):
        """The contract: exit 2 and stderr's last line is exactly the refusal."""
        rc, out, err = self._run_task_complete(
            "--task", tws.TASK_ID,
            "--summary", "Task done.",
            "--short", f"It is {self.secret}",
            extra_env={"PA_VAULT_VALUES_CMD": self.vault_cmd},
        )
        self.assertEqual(rc, 2, f"stdout={out} stderr={err}")
        self.assertEqual(err.splitlines()[-1], self.tc_mod.REFUSAL_MESSAGE)
        self.assertEqual(json.loads(out), {"ok": False, "error": self.tc_mod.REFUSAL_MESSAGE})

    def _assert_refused(self, rc, out, err):
        self.assertEqual(rc, 2, f"Expected exit 2, got {rc}. stdout={out} stderr={err}")
        self.assertEqual(err.splitlines()[-1], self.tc_mod.REFUSAL_MESSAGE)

    def _ledger_task_count(self):
        conn = sqlite3.connect(self.db_path)
        try:
            return conn.execute("SELECT COUNT(*) FROM tasks").fetchone()[0]
        finally:
            conn.close()

    def test_create_mode_secret_in_long_file_refused(self):
        """--create --long-file: the file body is the card's answer, so a
        secret inside it is refused and no card is minted."""
        body = self.tmp / "answer.md"
        body.write_text(f"Here is the login.\n\nPassword: {self.secret}\n", encoding="utf-8")
        before = self._ledger_task_count()
        rc, out, err = self._run_task_complete(
            "--create", "--skill", "test-skill", "--title", "Test deliverable",
            "--short", "Delivered.", "--long-file", str(body),
            extra_env={"PA_VAULT_VALUES_CMD": self.vault_cmd},
        )
        self._assert_refused(rc, out, err)
        self.assertEqual(self._ledger_task_count(), before)

    def test_create_mode_clean_long_file_succeeds(self):
        body = self.tmp / "answer.md"
        body.write_text("Here is the summary. Nothing secret.\n", encoding="utf-8")
        rc, out, err = self._run_task_complete(
            "--create", "--skill", "test-skill", "--title", "Test deliverable",
            "--short", "Delivered.", "--long-file", str(body),
            extra_env={"PA_VAULT_VALUES_CMD": self.vault_cmd},
        )
        self.assertEqual(rc, 0, f"stdout={out} stderr={err}")

    def test_create_failed_reason_with_secret_refused(self):
        """--create --failed --reason is shown on the failed card."""
        before = self._ledger_task_count()
        rc, out, err = self._run_task_complete(
            "--create", "--skill", "test-skill", "--title", "Test deliverable",
            "--failed", "--reason", f"login {self.secret} was rejected",
            extra_env={"PA_VAULT_VALUES_CMD": self.vault_cmd},
        )
        self._assert_refused(rc, out, err)
        self.assertEqual(self._ledger_task_count(), before)

    def test_create_trigger_summary_with_secret_refused(self):
        """--trigger-summary is rendered as the machine turn's request text."""
        before = self._ledger_task_count()
        rc, out, err = self._run_task_complete(
            "--create", "--skill", "test-skill", "--title", "Test deliverable",
            "--short", "Delivered.", "--long", "Done.", "--machine-turn",
            "--trigger-summary", f"Checked the account with {self.secret}",
            extra_env={"PA_VAULT_VALUES_CMD": self.vault_cmd},
        )
        self._assert_refused(rc, out, err)
        self.assertEqual(self._ledger_task_count(), before)

    def test_structured_with_secret_refused(self):
        """--structured is stored as result_structured and rendered on the
        card; a secret in any attribute is refused and the task stays
        unchanged. The file spells '!' as a JSON escape, so only a decoded
        walk of the document can see the secret."""
        doc = {"type": "listing", "title": "Logins", "items": [
            {"name": "Bank", "attributes": {"Password": "SECRET_HERE"}}]}
        raw = json.dumps(doc).replace("SECRET_HERE", self.secret.replace("!", "\\u0021"))
        self.assertNotIn(self.secret, raw)
        self.assertEqual(json.loads(raw)["items"][0]["attributes"]["Password"], self.secret)
        path = self.tmp / "structured.json"
        path.write_text(raw, encoding="utf-8")
        rc, out, err = self._run_task_complete(
            "--task", tws.TASK_ID, "--summary", "Task done.", "--short", "Done.",
            "--structured", str(path),
            extra_env={"PA_VAULT_VALUES_CMD": self.vault_cmd},
        )
        self._assert_refused(rc, out, err)
        task = self._fetch_task()
        self.assertEqual(task["state"], "running")
        self.assertIsNone(task["result_summary"])


if __name__ == "__main__":
    unittest.main()