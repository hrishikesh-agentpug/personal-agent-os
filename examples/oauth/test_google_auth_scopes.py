"""E2E: get_credentials() must load the token with its OWN granted scopes.

Red-first test for the ALL_SCOPES override defect: passing ALL_SCOPES to
from_authorized_user_file replaces the scopes the token was actually
granted, so refreshing a Drive-only token sends a scope superset and
Google answers invalid_scope.

Only synthetic tokens in a temp PA_HOME are used here — never a real
token file.
"""

import datetime
import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path

from google.oauth2 import credentials as gcredentials

DRIVE_SCOPE = "https://www.googleapis.com/auth/drive"
EXPIRED = "2000-01-01T00:00:00Z"

_GOOGLE_AUTH = Path(__file__).resolve().parent / "google_auth.py"


def _token_json(scopes, token="x", expiry=EXPIRED):
    return {
        "token": token,
        "refresh_token": "r",
        "token_uri": "https://oauth2.googleapis.com/token",
        "client_id": "c",
        "client_secret": "s",
        "scopes": list(scopes),
        "expiry": expiry,
    }


class GoogleAuthScopesTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="gscope-test-")
        self.addCleanup(self._tmp.cleanup)
        self.pa_home = Path(self._tmp.name)
        # Restore the caller's PA_HOME, not just pop it: this machine runs
        # with PA_HOME set, and a same-process combined run must not lose it
        # for suites that follow this one.
        self._orig_pa_home = os.environ.get("PA_HOME")
        os.environ["PA_HOME"] = str(self.pa_home)

        def _restore_pa_home():
            if self._orig_pa_home is None:
                os.environ.pop("PA_HOME", None)
            else:
                os.environ["PA_HOME"] = self._orig_pa_home

        self.addCleanup(_restore_pa_home)

        # Fresh import AFTER PA_HOME is set: PA_HOME and TOKEN_FILE are read
        # at module import time.
        spec = importlib.util.spec_from_file_location(
            "google_auth_under_test", _GOOGLE_AUTH
        )
        self.ga = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.ga)

        self.refresh_calls = []
        self.refresh_side_effect = None  # per-test hook, runs before success

        self._orig_refresh = gcredentials.Credentials.refresh

        def fake_refresh(creds_self, request=None):
            self.refresh_calls.append(list(creds_self.scopes or []))
            if self.refresh_side_effect is not None:
                self.refresh_side_effect(creds_self)
            # Never hit the network: hand back a valid token. Naive UTC
            # matches google-auth's internal datetime convention.
            creds_self.token = "fresh-token"
            creds_self.expiry = datetime.datetime.utcnow() + datetime.timedelta(
                hours=1
            )

        gcredentials.Credentials.refresh = fake_refresh
        self.addCleanup(
            setattr, gcredentials.Credentials, "refresh", self._orig_refresh
        )

    def _write_token(self, scopes, **kw):
        self.ga.TOKEN_FILE.write_text(
            json.dumps(_token_json(scopes, **kw)), encoding="utf-8"
        )

    def test_refresh_uses_token_file_scopes_not_all_scopes(self):
        self._write_token([DRIVE_SCOPE])
        creds = self.ga.get_credentials()
        self.assertEqual(self.refresh_calls, [[DRIVE_SCOPE]])
        self.assertEqual(creds.scopes, [DRIVE_SCOPE])

    def test_full_scope_token_still_gets_all_scopes(self):
        self._write_token(self.ga.ALL_SCOPES)
        creds = self.ga.get_credentials()
        self.assertEqual(self.refresh_calls, [list(self.ga.ALL_SCOPES)])
        self.assertEqual(creds.scopes, list(self.ga.ALL_SCOPES))

    def test_reread_fallback_uses_token_file_scopes(self):
        # Concurrent-refresh fallback: our refresh fails (non-transient)
        # right after another "process" saved a valid drive-only token; the
        # re-read must adopt the file's own scopes, not ALL_SCOPES.
        self._write_token([DRIVE_SCOPE])

        def concurrent_refresh_then_fail(creds_self):
            self._write_token(
                [DRIVE_SCOPE],
                token="concurrent-token",
                expiry="2999-01-01T00:00:00Z",
            )
            raise ValueError("invalid_grant")

        self.refresh_side_effect = concurrent_refresh_then_fail
        creds = self.ga.get_credentials()
        self.assertEqual(creds.scopes, [DRIVE_SCOPE])
        self.assertEqual(creds.token, "concurrent-token")


if __name__ == "__main__":
    unittest.main()
