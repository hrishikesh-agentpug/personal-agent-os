# Google OAuth setup for pa-framework

> Audience: anyone running a skill that needs Gmail / Drive / Docs access (e.g., the `daily-mail-brief` sample).

The framework ships scripts that depend on Google OAuth at `~/.pa/google_auth.py`. This directory provides those scripts as templates you copy into your `PA_HOME` (`~/.pa/`).

## What's here

| File | Purpose |
|---|---|
| `google_auth.py` | Shared module — exposes `get_credentials()`, `get_gmail_service()`, `get_drive_service()`, `get_docs_service()`. Auto-refreshes tokens with retry on transient errors. |
| `reauth_google.py` | One-time browser-based desktop authentication. Run when token is missing or revoked. |
(WP-12, 2026-11-15: `telegram_oauth_resume_hook.example.py` was deleted — the bot's /auth resume hook died with the bot tree; the widget sign-in flow needs no hook.)
| `requirements.txt` | Python dependencies (`google-auth`, `google-auth-oauthlib`, `google-api-python-client`). |

## One-time setup

### 1. Create an OAuth Client ID in Google Cloud Console

1. Visit https://console.cloud.google.com and create a new project (or pick an existing one).
2. **APIs & Services → Library** — enable the APIs you need: Gmail API, Google Drive API, Google Docs API (and Google Chat API if using chat-related scopes).
3. **APIs & Services → OAuth consent screen**:
   - User Type: **External**
   - Publishing status: **Testing** is fine for personal use (no review needed).
   - Add yourself as a Test User in the consent screen settings.
   - **Note (inferred, not verified in the GCP console):** a Testing-status consent screen appears to issue refresh tokens that Google invalidates after about 7 days of inactivity. This pattern held across every re-auth gap observed between 2026-06-29 and 2026-08-22. For unattended automation, publish the consent screen to **Production**, or expect to re-authorize roughly weekly via the Telegram/mobile flow below.
4. **APIs & Services → Credentials → Create Credentials → OAuth Client ID**:
   - Application type: **Desktop app**
   - Name: anything (e.g., `pa-framework-personal`)
   - Click **Create** → on the popup, click **Download JSON**.
5. Save the downloaded file as `~/.pa/google-credentials.json`.

### 2. Install Python dependencies + copy scripts

From the pa-framework root:

```
pip install -r examples/oauth/requirements.txt
```

```powershell
# PowerShell (Windows)
Copy-Item examples/oauth/google_auth.py $HOME/.pa/google_auth.py
Copy-Item examples/oauth/reauth_google.py $HOME/.pa/reauth_google.py
```

```bash
# Bash / POSIX
cp examples/oauth/google_auth.py ~/.pa/google_auth.py
cp examples/oauth/reauth_google.py ~/.pa/reauth_google.py
```

If you're running the `daily-mail-brief` sample, its `projects/daily-mail-brief/requirements.txt` already includes the OAuth deps — `pip install -r projects/daily-mail-brief/requirements.txt` also works.

### 3. Run the auth flow

```bash
python3 ~/.pa/reauth_google.py || python ~/.pa/reauth_google.py
```

A browser window opens. Sign in with your Google account. Approve the requested scopes. The token is written to `~/.pa/google-token.json`.

### 4. Verify

```bash
# Should print the expiry timestamp (Windows: `python` instead of `python3`):
python3 -c "from pathlib import Path; import sys; sys.path.insert(0, str(Path.home() / '.pa')); from google_auth import get_credentials; print('Token expires:', get_credentials().expiry)"
```

Or just try running a sample skill that uses OAuth (e.g., `daily-mail-brief`).

## Scopes

`google_auth.py`'s `ALL_SCOPES` list covers 7 scopes (Chat read, Drive, Gmail send/read/compose, Docs). To narrow:

1. Edit `~/.pa/google_auth.py` — remove unwanted entries from `ALL_SCOPES`.
2. Delete `~/.pa/google-token.json` to force re-auth.
3. Re-run `python3 ~/.pa/reauth_google.py` (Windows: `python ~/.pa/reauth_google.py`).

The new token will be limited to your edited scope set. A token granted a subset of scopes still works for consumers that only need that subset, because `get_credentials()` loads the token with its own granted scopes rather than `ALL_SCOPES`.

## Blocked-skill re-auth (PWA sign-in card)

Use this when a blocked Google-backed skill needs a fresh consent link and you
prefer finishing the sign-in from your inbox app rather than running
`reauth_google.py` locally.

### Files involved

- `pa/scripts/start_google_reauth.py` — mints the consent URL (mint-only;
  delivery is the inbox app's job).
- `pa/scripts/finish_google_reauth.py` — exchanges the returned code and
  clears the auth-blocked marker.
- `pa/scripts/google_reauth_kick.py` — the choke point every consumer goes
  through: auth-blocked marker plus a 6-hour rate limit.

### One-time setup

1. Register the redirect URI your inbox app completes sign-ins on, under the
   OAuth client's authorized redirect URIs in Google Cloud Console.
2. Save the client JSON as `~/.pa/google-credentials.json` (the same file the
   desktop flow in step 1 above uses).
3. Set `GOOGLE_AUTH_REDIRECT_URI=<registered redirect URI>` in
   `~/.pa/secrets.env`.

### Runtime flow

1. A blocked skill calls `google_reauth_kick.py`, which mints a pending
   session into `~/.pa/google-reauth-pending.json` (valid for 12 hours).
2. The sign-in card in the inbox app renders the consent link from that
   session.
3. Approving it redirects to the registered URI; the inbox app's server
   exchanges the code via `finish_google_reauth.py` and writes
   `~/.pa/google-token.json`. No copy-paste step.

### Contract

- `resume_action` payloads are opaque metadata persisted with the pending
  session.
- Storage paths stay private under `~/.pa/` by default.

## Token rotation (when the client is compromised)

If your OAuth client ID is exposed (e.g., committed to a repo by accident):

1. Visit https://console.cloud.google.com/apis/credentials.
2. Select the compromised OAuth Client ID → **Delete**.
3. Create a new Desktop OAuth Client ID (step 1 above).
4. Download the new JSON → overwrite `~/.pa/google-credentials.json`.
5. Delete `~/.pa/google-token.json` (the old token is now bound to a dead client).
6. Re-run `python3 ~/.pa/reauth_google.py` (Windows: `python ~/.pa/reauth_google.py`).

All existing skills resume working without code changes — they read the new credentials/token automatically.

## Overwriting existing setup

If you already have `~/.pa/google_auth.py` or `~/.pa/reauth_google.py` from a previous installation, the copy commands above will overwrite them. To preserve your customized version first:

```powershell
# PowerShell
Copy-Item $HOME/.pa/google_auth.py $HOME/.pa/google_auth.py.bak
Copy-Item $HOME/.pa/reauth_google.py $HOME/.pa/reauth_google.py.bak
```

```bash
# Bash / POSIX
cp ~/.pa/google_auth.py ~/.pa/google_auth.py.bak
cp ~/.pa/reauth_google.py ~/.pa/reauth_google.py.bak
```

## Troubleshooting

- **"Missing credentials file"** at startup → you haven't completed step 1 above. Download the JSON from Cloud Console and save as `~/.pa/google-credentials.json`.
- **"invalid_grant" or "refresh_token failure"** → token revoked or scope changed. Delete `~/.pa/google-token.json` and re-run `reauth_google.py`.
- **Browser doesn't open during `reauth_google.py`** → ensure you're running on a machine with a GUI browser. For headless servers, see Google's `run_console()` alternative (requires `google-auth-oauthlib >= 0.4`).
- **403 errors on API calls** → check the OAuth consent screen has the right scopes added, and that you're a Test User on the consent screen.

## See also

- `examples/skills/daily-mail-brief/` — sample skill that uses these helpers
- `projects/daily-mail-brief/scripts/auth.py` — thin wrapper that imports `google_auth.get_credentials` after adding `PA_HOME` to `sys.path`
- `docs/CONFIGURATION.md` — `secrets.env` reference (for non-OAuth secrets)
