"""
Shared Google OAuth module for all PA projects.

Token:       ~/.pa/google-token.json
Credentials: ~/.pa/google-credentials.json

To re-authenticate (e.g. after revocation):
    python3 ~/.pa/reauth_google.py   # (Windows: python ~/.pa/reauth_google.py)

The token covers all scopes used across PA projects:
  drive, gmail.send, gmail.readonly, documents
"""

import os
import tempfile
import time
from pathlib import Path
from google.auth.transport.requests import Request
from google.oauth2.credentials import Credentials
from googleapiclient.discovery import build

PA_HOME = Path(os.environ.get("PA_HOME", Path.home() / ".pa"))
TOKEN_FILE = PA_HOME / "google-token.json"
CREDENTIALS_FILE = PA_HOME / "google-credentials.json"

ALL_SCOPES = [
    "https://www.googleapis.com/auth/chat.messages.readonly",
    "https://www.googleapis.com/auth/chat.spaces.readonly",
    "https://www.googleapis.com/auth/contacts",
    "https://www.googleapis.com/auth/drive",
    "https://www.googleapis.com/auth/photoslibrary.readonly",
    "https://www.googleapis.com/auth/gmail.send",
    "https://www.googleapis.com/auth/gmail.readonly",
    "https://www.googleapis.com/auth/gmail.compose",
    "https://www.googleapis.com/auth/documents",
]


def get_credentials():
    """Return valid Google credentials, auto-refreshing and saving if needed."""
    creds = None

    if TOKEN_FILE.exists():
        # Retry the read: a concurrent process may be mid-_save(), and a
        # partial read of the JSON used to fail the whole run.
        for attempt in range(1, 4):
            try:
                # No scopes argument here: passing ALL_SCOPES would override
                # the scopes the token was actually granted, and refreshing a
                # token granted only a subset (e.g. just drive) would send a
                # superset and fail with invalid_scope. Omitting it makes
                # google-auth use the token file's own "scopes" field.
                creds = Credentials.from_authorized_user_file(str(TOKEN_FILE))
                break
            except Exception as e:
                print(f"[google_auth] Token load failed (attempt {attempt}/3): {e}", flush=True)
                if attempt < 3:
                    time.sleep(0.5)

    last_error = None
    if creds and creds.expired and creds.refresh_token:
        _TRANSIENT_KEYWORDS = ('ssl', 'eof', 'connection', 'timeout', 'network', 'reset', 'broken pipe')
        for attempt in range(5):
            try:
                creds.refresh(Request())
                _save(creds)
                print(f"[google_auth] Token refreshed. New expiry: {creds.expiry}", flush=True)
                break
            except Exception as e:
                last_error = str(e)
                err_str = last_error.lower()
                is_transient = any(kw in err_str for kw in _TRANSIENT_KEYWORDS)
                if is_transient and attempt < 4:
                    wait = min(30, 2 ** (attempt + 1))
                    print(f"[google_auth] Refresh failed (attempt {attempt + 1}/5, retrying in {wait}s): {e}", flush=True)
                    time.sleep(wait)
                else:
                    print(f"[google_auth] Refresh failed: {e}", flush=True)
                    creds = None
                    break

        # Another process may have refreshed successfully while we were
        # failing — a stale failure here used to raise even though a valid
        # token was on disk.
        if (not creds or not creds.valid) and TOKEN_FILE.exists():
            try:
                # Same as the initial load: the token file's own scopes, not
                # ALL_SCOPES (see comment above).
                reread = Credentials.from_authorized_user_file(str(TOKEN_FILE))
                if reread.valid:
                    creds = reread
                    print("[google_auth] Refresh failed; using concurrently refreshed token file", flush=True)
            except Exception:
                pass

    if not creds or not creds.valid:
        message = "Google token is missing or invalid"
        if last_error:
            message += f" (last refresh error: {last_error})"
        raise RuntimeError(
            f"{message}.\n"
            f"Run to re-authenticate: python3 \"{PA_HOME / 'reauth_google.py'}\" (Windows: python)"
        )

    return creds


def _save(creds):
    # Atomic write: concurrent skill processes read this file constantly, and
    # a non-atomic write let them load a half-written JSON.
    fd, tmp_path = tempfile.mkstemp(dir=str(TOKEN_FILE.parent), prefix=".google-token-", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(creds.to_json())
        os.replace(tmp_path, TOKEN_FILE)
    except Exception:
        try:
            os.remove(tmp_path)
        except OSError:
            pass
        raise


def get_gmail_service():
    return build("gmail", "v1", credentials=get_credentials())


def get_drive_service():
    return build("drive", "v3", credentials=get_credentials())


def get_docs_service():
    return build("docs", "v1", credentials=get_credentials())
