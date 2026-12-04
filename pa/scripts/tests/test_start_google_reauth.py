"""Unit tests for pa/scripts/start_google_reauth.py (WP-G, AI-147; re-pointed
off the telegram-named pair by the 2026-11-14 telegram-elimination WP-05).

The script mints a Google OAuth consent URL and prints it as JSON — delivery
moved to the PWA (--no-send is the only mode; a send request is refused).
Monkeypatches Flow.from_client_secrets_file; never touches the network.

Run: python -m pytest pa/scripts/tests/test_start_google_reauth.py -q
"""
import contextlib
import io
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import start_google_reauth as start  # noqa: E402

# Deliberately carries characters (underscore, parentheses) that Telegram's
# legacy Markdown parser would mangle — kept as a canary even though no
# Telegram send path remains (WP-05 retired it).
FAKE_AUTH_URL = ("https://accounts.google.com/o/oauth2/auth?state=abc_123"
                 "&client_id=fake(app)&scope=x")

REFUSAL_JSON = {"error": "telegram delivery removed; pass --no-send (delivery is the PWA's job now)"}


class FakeFlow:
    def __init__(self, *_a, **_kw):
        self.code_verifier = "fake-verifier"

    def authorization_url(self, **_kw):
        return FAKE_AUTH_URL, "fake-state"

    @classmethod
    def from_client_secrets_file(cls, *_a, **_kw):
        return cls()


class BaseCliTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.d = Path(self.tmp.name)
        self.secrets_file = self.d / "secrets.json"
        self.secrets_file.write_text("{}", encoding="utf-8")
        self.state_file = self.d / "google-reauth-pending.json"
        self._saved_pa_home = os.environ.get("PA_HOME")

        self._orig_flow = start.Flow
        start.Flow = FakeFlow
        self._orig_argv = sys.argv

    def tearDown(self):
        start.Flow = self._orig_flow
        sys.argv = self._orig_argv
        if self._saved_pa_home is None:
            os.environ.pop("PA_HOME", None)
        else:
            os.environ["PA_HOME"] = self._saved_pa_home
        self.tmp.cleanup()

    def _argv(self, *extra):
        return [
            "start_google_reauth.py",
            "--secrets-file", str(self.secrets_file),
            "--state-file", str(self.state_file),
            "--redirect-uri", "https://example.com/bridge",
            *extra,
        ]


class TestDefaultsRepointed(BaseCliTest):
    """WP-05: the store defaults ride the SURVIVING family —
    google-credentials.json (client) + google-reauth-pending.json (pending
    state). The telegram-named pair dies with the bot (OPS-6)."""

    def test_no_send_without_chat_id_succeeds_and_writes_renamed_store(self):
        # No --secrets-file/--state-file/--chat-id: pure defaults under a
        # scratch PA_HOME carrying the surviving-family client file.
        (self.d / "google-credentials.json").write_text("{}", encoding="utf-8")
        os.environ["PA_HOME"] = str(self.d)
        sys.argv = ["start_google_reauth.py", "--no-send",
                    "--redirect-uri", "https://example.com/bridge"]
        start.main()
        pending = json.loads((self.d / "google-reauth-pending.json").read_text())
        self.assertEqual(len(pending), 1)
        self.assertEqual(pending[0]["auth_url"], FAKE_AUTH_URL)
        self.assertFalse((self.d / "google-telegram-auth.json").exists(),
                         "the telegram-named pending store must stay untouched")

    def test_missing_surviving_family_client_file_names_it(self):
        os.environ["PA_HOME"] = str(self.d)
        sys.argv = ["start_google_reauth.py", "--no-send",
                    "--redirect-uri", "https://example.com/bridge"]
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf), self.assertRaises(SystemExit) as ctx:
            start.main()
        self.assertNotEqual(ctx.exception.code, 0)
        printed = json.loads(buf.getvalue().strip().splitlines()[-1])
        self.assertIn("google-credentials.json", printed["error"])


class TestDeliveryRefusal(BaseCliTest):
    """WP-05: the telegram send arm is removed. A send request (no --no-send)
    is refused with the exact contract JSON, before any file is written."""

    def test_no_no_send_refuses_with_exact_json_and_nonzero_exit(self):
        sys.argv = self._argv()  # no --no-send, no --chat-id
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf), self.assertRaises(SystemExit) as ctx:
            start.main()
        self.assertNotEqual(ctx.exception.code, 0)
        self.assertEqual(json.loads(buf.getvalue().strip().splitlines()[-1]), REFUSAL_JSON)
        self.assertFalse(self.state_file.exists(),
                         "the refusal must fire before any pending session is minted")

    def test_refusal_fires_even_with_chat_id_supplied(self):
        sys.argv = self._argv("--chat-id", "-100123")
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf), self.assertRaises(SystemExit) as ctx:
            start.main()
        self.assertNotEqual(ctx.exception.code, 0)
        self.assertEqual(json.loads(buf.getvalue().strip().splitlines()[-1]), REFUSAL_JSON)


class TestExpiry(BaseCliTest):
    def test_expires_at_is_created_at_plus_43200(self):
        sys.argv = self._argv("--no-send")
        start.main()
        pending = json.loads(self.state_file.read_text())
        self.assertEqual(len(pending), 1)
        self.assertEqual(pending[0]["expires_at"] - pending[0]["created_at"], 43200)


class TestNoSend(BaseCliTest):
    def test_no_send_writes_session_mint_and_print_only(self):
        sys.argv = self._argv("--no-send")
        start.main()
        pending = json.loads(self.state_file.read_text())
        self.assertEqual(len(pending), 1)


class TestChatIdAcceptedAndIgnored(BaseCliTest):
    """WP-05: --chat-id lost required=True — accepted and stored as inert
    pending metadata, never used for delivery."""

    def test_chat_id_with_no_send_is_accepted_and_persisted(self):
        sys.argv = self._argv("--no-send", "--chat-id", "-100123")
        start.main()
        pending = json.loads(self.state_file.read_text())
        self.assertEqual(len(pending), 1)
        self.assertEqual(pending[0]["chat_id"], "-100123")


class TestReusePending(BaseCliTest):
    def test_reuse_pending_resends_stored_url_and_does_not_append(self):
        existing = {
            "auth_id": "existing123",
            "state": "s1",
            "code_verifier": "v1",
            "redirect_uri": "https://example.com/bridge",
            "scopes": start.DEFAULT_SCOPES,
            "chat_id": "-100123",
            "thread_id": None,
            "resume_action": None,
            "retry_action": None,
            "created_at": int(time.time()),
            "expires_at": int(time.time()) + 43200,
            "auth_url": "https://accounts.google.com/o/oauth2/auth?stored=1",
        }
        self.state_file.write_text(json.dumps([existing]), encoding="utf-8")

        sys.argv = self._argv("--reuse-pending", "--no-send")
        start.main()

        pending = json.loads(self.state_file.read_text())
        self.assertEqual(len(pending), 1)  # no second entry appended
        self.assertEqual(pending[0]["auth_id"], "existing123")
        printed_auth_id = pending[0]["auth_id"]
        self.assertEqual(printed_auth_id, "existing123")

    def test_reuse_pending_without_a_match_falls_through_to_mint(self):
        """A pruned-but-empty pending list (or scope mismatch) must still
        mint a fresh session rather than error out."""
        sys.argv = self._argv("--reuse-pending", "--no-send")
        start.main()

        pending = json.loads(self.state_file.read_text())
        self.assertEqual(len(pending), 1)
        self.assertEqual(pending[0]["auth_url"], FAKE_AUTH_URL)


class TestStateSurfacedInStdout(BaseCliTest):
    """AI-220 auth broker Phase A: the JSON stdout line must carry the same
    `state` value the pending row persists, on BOTH the fresh-mint and the
    --reuse-pending paths — that value is the ONLY thing the
    /api/v1/auth/callback endpoint can correlate a Google redirect against,
    and this script is the only place that ever learns it (a caller has no
    other way to observe google-auth-oauthlib's internal Flow state)."""

    def test_fresh_mint_stdout_state_matches_the_persisted_pending_row(self):
        sys.argv = self._argv("--no-send")
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            start.main()
        printed = json.loads(buf.getvalue().strip().splitlines()[-1])
        pending = json.loads(self.state_file.read_text())
        self.assertEqual(len(pending), 1)
        self.assertEqual(printed["state"], "fake-state")  # FakeFlow.authorization_url's state
        self.assertEqual(printed["state"], pending[0]["state"])

    def test_reuse_pending_stdout_state_matches_the_stored_row(self):
        existing = {
            "auth_id": "existing123",
            "state": "s1",
            "code_verifier": "v1",
            "redirect_uri": "https://example.com/bridge",
            "scopes": start.DEFAULT_SCOPES,
            "chat_id": "-100123",
            "thread_id": None,
            "resume_action": None,
            "retry_action": None,
            "created_at": int(time.time()),
            "expires_at": int(time.time()) + 43200,
            "auth_url": "https://accounts.google.com/o/oauth2/auth?stored=1",
        }
        self.state_file.write_text(json.dumps([existing]), encoding="utf-8")

        sys.argv = self._argv("--reuse-pending", "--no-send")
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            start.main()
        printed = json.loads(buf.getvalue().strip().splitlines()[-1])
        self.assertEqual(printed["reused"], True)
        self.assertEqual(printed["state"], "s1")


class TestResumeSkill(BaseCliTest):
    def test_resume_skill_stores_run_pa_skill_shape(self):
        sys.argv = self._argv("--no-send", "--resume-skill", "daily-mail-brief")
        start.main()
        pending = json.loads(self.state_file.read_text())
        self.assertEqual(pending[0]["resume_action"], {
            "type": "run_pa_skill",
            "skill": "daily-mail-brief",
            "description": "Retry daily-mail-brief",
        })

    def test_resume_action_json_wins_over_resume_skill(self):
        sys.argv = self._argv(
            "--no-send", "--resume-skill", "daily-mail-brief",
            "--resume-action-json", json.dumps({"type": "custom", "skill": "other"}),
        )
        start.main()
        pending = json.loads(self.state_file.read_text())
        self.assertEqual(pending[0]["resume_action"], {"type": "custom", "skill": "other"})


class TestTopicResumeValidation(BaseCliTest):
    def test_valid_topic_resume_persists_verbatim(self):
        sys.argv = self._argv(
            "--no-send",
            "--resume-action-json", json.dumps({
                "type": "topic_resume",
                "prompt": "continue the contact add",
            })
        )
        start.main()
        pending = json.loads(self.state_file.read_text())
        self.assertEqual(pending[0]["resume_action"], {
            "type": "topic_resume",
            "prompt": "continue the contact add",
        })

    def test_extra_key_description_is_rejected(self):
        sys.argv = self._argv(
            "--no-send",
            "--resume-action-json", json.dumps({
                "type": "topic_resume",
                "prompt": "continue",
                "description": "extra key",
            })
        )
        with self.assertRaises(SystemExit) as ctx:
            start.main()
        self.assertNotEqual(ctx.exception.code, 0)
        # When validation fails, no session file is written
        self.assertFalse(self.state_file.exists(), "Session file should not exist after validation failure")

    def test_prompt_missing_is_rejected(self):
        sys.argv = self._argv(
            "--no-send",
            "--resume-action-json", json.dumps({"type": "topic_resume"})
        )
        with self.assertRaises(SystemExit) as ctx:
            start.main()
        self.assertNotEqual(ctx.exception.code, 0)
        self.assertFalse(self.state_file.exists(), "Session file should not exist after validation failure")

    def test_prompt_non_string_is_rejected(self):
        sys.argv = self._argv(
            "--no-send",
            "--resume-action-json", json.dumps({
                "type": "topic_resume",
                "prompt": 123,
            })
        )
        with self.assertRaises(SystemExit) as ctx:
            start.main()
        self.assertNotEqual(ctx.exception.code, 0)
        self.assertFalse(self.state_file.exists(), "Session file should not exist after validation failure")

    def test_blank_prompt_is_rejected(self):
        sys.argv = self._argv(
            "--no-send",
            "--resume-action-json", json.dumps({
                "type": "topic_resume",
                "prompt": "   ",
            })
        )
        with self.assertRaises(SystemExit) as ctx:
            start.main()
        self.assertNotEqual(ctx.exception.code, 0)
        self.assertFalse(self.state_file.exists(), "Session file should not exist after validation failure")

    def test_multiline_prompt_via_newline_is_rejected(self):
        sys.argv = self._argv(
            "--no-send",
            "--resume-action-json", json.dumps({
                "type": "topic_resume",
                "prompt": "continue\nnow",
            })
        )
        with self.assertRaises(SystemExit) as ctx:
            start.main()
        self.assertNotEqual(ctx.exception.code, 0)
        self.assertFalse(self.state_file.exists(), "Session file should not exist after validation failure")

    def test_501_char_prompt_is_rejected(self):
        sys.argv = self._argv(
            "--no-send",
            "--resume-action-json", json.dumps({
                "type": "topic_resume",
                "prompt": "x" * 501,
            })
        )
        with self.assertRaises(SystemExit) as ctx:
            start.main()
        self.assertNotEqual(ctx.exception.code, 0)
        self.assertFalse(self.state_file.exists(), "Session file should not exist after validation failure")

    def test_500_char_prompt_is_accepted(self):
        sys.argv = self._argv(
            "--no-send",
            "--resume-action-json", json.dumps({
                "type": "topic_resume",
                "prompt": "x" * 500,
            })
        )
        start.main()
        pending = json.loads(self.state_file.read_text())
        self.assertEqual(len(pending), 1)

    def test_prompt_starting_with_slash_is_rejected(self):
        sys.argv = self._argv(
            "--no-send",
            "--resume-action-json", json.dumps({
                "type": "topic_resume",
                "prompt": "/continue",
            })
        )
        with self.assertRaises(SystemExit) as ctx:
            start.main()
        self.assertNotEqual(ctx.exception.code, 0)
        self.assertFalse(self.state_file.exists(), "Session file should not exist after validation failure")

    def test_prompt_with_leading_spaces_starting_with_slash_is_rejected(self):
        """After trimming leading spaces, if the prompt starts with / it is rejected."""
        sys.argv = self._argv(
            "--no-send",
            "--resume-action-json", json.dumps({
                "type": "topic_resume",
                "prompt": "  /continue",
            })
        )
        with self.assertRaises(SystemExit) as ctx:
            start.main()
        self.assertNotEqual(ctx.exception.code, 0)
        self.assertFalse(self.state_file.exists(), "Session file should not exist after validation failure")

    def test_non_topic_resume_payload_stays_opaque(self):
        """A run_pa_skill payload that would FAIL the topic_resume rules
        still mints fine and persists verbatim."""
        sys.argv = self._argv(
            "--no-send",
            "--resume-action-json", json.dumps({
                "type": "run_pa_skill",
                "skill": "x",
                "args": ["a"],
                "worker": "z",
            })
        )
        start.main()
        pending = json.loads(self.state_file.read_text())
        self.assertEqual(pending[0]["resume_action"], {
            "type": "run_pa_skill",
            "skill": "x",
            "args": ["a"],
            "worker": "z",
        })


class TestReusePendingLatestMintWins(BaseCliTest):
    def test_reuse_pending_updates_resume_payload_when_re_minting(self):
        """Mint session A with --resume-skill, then re-run with --reuse-pending
        carrying a NEW topic_resume payload. The stored session should be
        updated with the new payload, thread_id, and chat_id."""
        # Mint initial session with --resume-skill
        sys.argv = self._argv(
            "--no-send",
            "--resume-skill", "old-skill",
            "--thread-id", "11111",
        )
        start.main()

        # Re-mint with --reuse-pending carrying topic_resume
        sys.argv = self._argv(
            "--reuse-pending",
            "--no-send",
            "--resume-action-json", json.dumps({
                "type": "topic_resume",
                "prompt": "continue X",
            }),
            "--thread-id", "12253",
        )
        start.main()

        pending = json.loads(self.state_file.read_text())
        self.assertEqual(len(pending), 1)
        # resume_action updated to topic_resume
        self.assertEqual(pending[0]["resume_action"], {
            "type": "topic_resume",
            "prompt": "continue X",
        })
        # thread_id updated
        self.assertEqual(pending[0]["thread_id"], 12253)
        # auth_url unchanged (still the FAKE_AUTH_URL from first mint)
        self.assertIn("client_id=fake(app)", pending[0]["auth_url"])


if __name__ == "__main__":
    unittest.main()
