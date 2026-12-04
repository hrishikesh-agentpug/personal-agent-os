"""Tests for totp_code.py — the agent-facing authenticator.

Run with: python -m unittest test_totp_code.py
"""
import importlib.util
import json
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent


def _load_module():
    spec = importlib.util.spec_from_file_location("totp_code", HERE / "totp_code.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class ComputeTotpTest(unittest.TestCase):
    def setUp(self):
        self.mod = _load_module()

    def test_rfc6238_sha1_vectors(self):
        # RFC 6238 appendix B seed "12345678901234567890", truncated to 6 digits.
        seed = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
        for epoch, expected in {59: "287082", 1111111109: "081804", 1234567890: "005924"}.items():
            self.assertEqual(self.mod.compute_totp(seed, epoch), expected)

    def test_selftest_passes(self):
        self.assertEqual(self.mod.selftest(), 0)

    def test_rejects_bad_base32(self):
        with self.assertRaises(ValueError):
            self.mod.compute_totp("NOT-BASE32!", 0)

    def test_rejects_short_secret(self):
        with self.assertRaises(ValueError):
            self.mod.compute_totp("GEZDGNBV", 0)

    def test_seconds_remaining(self):
        self.assertEqual(self.mod.seconds_remaining(0), 30)
        self.assertEqual(self.mod.seconds_remaining(29), 1)
        self.assertEqual(self.mod.seconds_remaining(30), 30)


class ReadSecretTest(unittest.TestCase):
    def setUp(self):
        self.mod = _load_module()
        self._td = tempfile.TemporaryDirectory()
        self.tmp = Path(self._td.name)

    def tearDown(self):
        self._td.cleanup()

    def _stub_vault(self, payload: dict, exit_code: int = 0) -> Path:
        script = self.tmp / "stub_vault.py"
        script.write_text(
            "import json, sys\n"
            f"print({json.dumps(json.dumps(payload))})\n"
            f"sys.exit({exit_code})\n",
            encoding="utf-8",
        )
        return script

    def test_reads_totp_secret_field(self):
        self.mod.VAULT_SCRIPT = self._stub_vault({"ok": True, "fields": {"totp_secret": "JBSWY3DPEHPK3PXP"}})
        self.assertEqual(self.mod.read_secret("svc", "totp_secret"), "JBSWY3DPEHPK3PXP")

    def test_missing_field_raises(self):
        self.mod.VAULT_SCRIPT = self._stub_vault({"ok": True, "fields": {}})
        with self.assertRaises(RuntimeError):
            self.mod.read_secret("svc", "totp_secret")

    def test_vault_failure_raises(self):
        self.mod.VAULT_SCRIPT = self._stub_vault({"error": "not_found"}, exit_code=1)
        with self.assertRaises(RuntimeError):
            self.mod.read_secret("svc", "totp_secret")


if __name__ == "__main__":
    unittest.main()
