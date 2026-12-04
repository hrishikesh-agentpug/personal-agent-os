#!/usr/bin/env python3
"""Weekly encrypted backup of the secret-class files to Google Drive.

The one durability gap git can't close: `secrets.env`, the Google
OAuth token/credentials, `pii-tripwires.txt`, the learn-agent profile pair
(`data/profile.json` + `profile-history-archive.jsonl` — repo-external
since AI-089, 2026-07-27; the archive is the only durable copy of evicted
profile facts), and the CLI wrapper shims (directory set via
`PA_GEMINI_SHIM_DIR`, if any) are single-copy on local disk and (correctly)
never committed to any repo. All of these live under `PA_HOME` (default
`~/.pa`). This bundles them, encrypts with AES-256-GCM (scrypt-derived key,
pure `cryptography` — no external binary), and uploads to Drive.

Threat model — honest about what this does and doesn't do:
  - Protects against DISK FAILURE (restore the blob from Drive) and against
    DRIVE / Google-account COMPROMISE (the blob is ciphertext at rest).
  - Does NOT protect against machine compromise: the plaintext secrets and
    the passphrase both already live on this machine. Encryption only earns
    its keep off-machine.
  - PA_BACKUP_PASSPHRASE must therefore be stored in TWO places:
    `secrets.env` under `PA_HOME` (default `~/.pa`)
    (so the weekly unattended run can encrypt) AND your password
    manager (so a total machine loss is still decryptable). Losing the
    passphrase makes every blob permanently unreadable — there is no recovery.

Restore: `python restore_secrets.py <downloaded.pab> <output-dir>`.

Blob format (all binary, concatenated):
    b"PABKUP\x01"  magic + version (7 bytes)
    salt           16 bytes  (scrypt)
    nonce          12 bytes  (AES-GCM)
    ciphertext+tag rest      (GCM tag is the trailing 16 bytes)
The plaintext is a gzip-compressed tar of the manifest, each member stored
at a repo-relative-ish arcname so restore is unambiguous.
"""
import io
import os
import sys
import gzip
import tarfile
from datetime import datetime, timezone
from pathlib import Path

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.scrypt import Scrypt

MAGIC = b"PABKUP\x01"
SALT_LEN = 16
NONCE_LEN = 12
SCRYPT_N = 2 ** 15
SCRYPT_R = 8
SCRYPT_P = 1
KEY_LEN = 32
KEEP_LAST = 8  # ~2 months of weekly backups
DRIVE_ROOT_FOLDER = os.environ.get("PA_BACKUP_DRIVE_FOLDER", "pa-backup")
DRIVE_SUB_FOLDER = "Secrets_Backups"


def _pa_home() -> Path:
    return Path(os.environ.get("PA_HOME") or (Path.home() / ".pa"))


_SECRETS_CACHE = None


def _load_secrets() -> dict:
    path = _pa_home() / "secrets.env"
    out = {}
    try:
        for line in path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, _, v = line.partition("=")
            out[k.strip()] = v.strip().strip("\"'")
    except FileNotFoundError:
        pass
    return out


def _secret(key: str, required: bool = True):
    global _SECRETS_CACHE
    if key in os.environ:
        return os.environ[key]
    if _SECRETS_CACHE is None:
        _SECRETS_CACHE = _load_secrets()
    if key in _SECRETS_CACHE:
        return _SECRETS_CACHE[key]
    if required:
        raise RuntimeError(f"{key} not set in environment or {_pa_home() / 'secrets.env'}")
    return None


def build_manifest() -> list:
    """Return [(absolute_path, arcname)] of every secret-class file that exists.

    Missing files are skipped (a fresh machine may lack some) — but the caller
    checks that at least the core secrets.env was captured.
    """
    home = _pa_home()
    entries: list = []

    pa_files = [
        "secrets.env", "google-token.json", "google-credentials.json",
        "google-reauth-pending.json",
        "google_auth.py", "reauth_google.py", "oauth_resume_hook.py",
        "pii-tripwires.txt",
        # AI-089 (2026-07-27): profile pair moved out of the repo tree, so this
        # weekly bundle is now its ONLY durability path (was git history).
        "data/profile.json", "data/profile-history-archive.jsonl",
    ]
    for name in pa_files:
        p = home / name
        if p.is_file():
            entries.append((p, f"pa/{name}"))

    # WB-51: the shim dir is machine-specific, so it is never defaulted — a
    # stale hardcoded path either backed up the wrong machine's files or
    # silently contributed nothing. Configured-but-missing is a LOUD error
    # naming the override; unset means no shim exists and the section skips.
    shim_dir = os.environ.get("PA_GEMINI_SHIM_DIR")
    if shim_dir:
        shim = Path(shim_dir)
        if not shim.is_dir():
            raise RuntimeError(
                f"PA_GEMINI_SHIM_DIR={shim_dir} is set but the directory does "
                "not exist - fix the path or unset it if no shim is installed"
            )
        for p in sorted(shim.iterdir()):
            if p.is_file():
                entries.append((p, f"gemini-shim/{p.name}"))

    return entries


def _pack(entries: list) -> bytes:
    """gzip(tar) the manifest deterministically (fixed mtime → reproducible)."""
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w") as tar:
        for path, arcname in entries:
            info = tarfile.TarInfo(name=arcname)
            data = path.read_bytes()
            info.size = len(data)
            info.mtime = 0
            tar.addfile(info, io.BytesIO(data))
    return gzip.compress(raw.getvalue(), mtime=0)


def encrypt(plaintext: bytes, passphrase: str) -> bytes:
    salt = os.urandom(SALT_LEN)
    key = Scrypt(salt=salt, length=KEY_LEN, n=SCRYPT_N, r=SCRYPT_R, p=SCRYPT_P).derive(
        passphrase.encode("utf-8"))
    nonce = os.urandom(NONCE_LEN)
    ct = AESGCM(key).encrypt(nonce, plaintext, MAGIC)
    return MAGIC + salt + nonce + ct


def decrypt(blob: bytes, passphrase: str) -> bytes:
    if blob[:len(MAGIC)] != MAGIC:
        raise ValueError("Not a PA secrets backup (bad magic) or wrong file.")
    off = len(MAGIC)
    salt = blob[off:off + SALT_LEN]; off += SALT_LEN
    nonce = blob[off:off + NONCE_LEN]; off += NONCE_LEN
    ct = blob[off:]
    key = Scrypt(salt=salt, length=KEY_LEN, n=SCRYPT_N, r=SCRYPT_R, p=SCRYPT_P).derive(
        passphrase.encode("utf-8"))
    # AESGCM.decrypt raises InvalidTag on wrong passphrase OR tampering — both fatal.
    return AESGCM(key).decrypt(nonce, ct, MAGIC)


def build_blob(passphrase: str) -> tuple:
    entries = build_manifest()
    arcnames = [a for _, a in entries]
    if not any(a == "pa/secrets.env" for a in arcnames):
        raise RuntimeError(
            "Refusing to back up: secrets.env not found in the manifest — "
            "nothing meaningful to protect. Check PA_HOME.")
    return encrypt(_pack(entries), passphrase), arcnames


def _has_data_filter() -> bool:
    return hasattr(tarfile, "data_filter")


def safe_extract(tar, member, out_dir) -> bool:
    """Extract one tar member safely; return True if it was extracted.

    Python 3.12+ (and the 3.8.17/3.9.17/3.10.12/3.11.4 backports) provide
    tarfile.data_filter, used via filter="data". Older interpreters (e.g. the
    3.9.6 system python on macOS) reject the filter kwarg, so there only
    regular files and directories whose resolved path stays inside out_dir are
    extracted; symlinks, hardlinks, devices and absolute/.. paths are skipped.
    """
    if _has_data_filter():
        tar.extract(member, out_dir, filter="data")
        return True
    if not (member.isreg() or member.isdir()):
        return False
    root = Path(out_dir).resolve()
    dest = (root / member.name).resolve()
    if dest != root and root not in dest.parents:
        return False
    # Drop setuid/setgid/sticky, and guarantee owner access so a 0o000 member
    # cannot make the restore fail (dir: cannot descend) or leave unreadable output.
    member.mode = (member.mode & 0o777) | (0o700 if member.isdir() else 0o600)
    tar.extract(member, out_dir)
    return True


def _drive():
    sys.path.insert(0, str(_pa_home()))
    import google_auth  # noqa: E402
    return google_auth.get_drive_service()


def _get_or_create_folder(service, name, parent_id=None):
    q = (f"name = '{name}' and mimeType = 'application/vnd.google-apps.folder' "
         f"and trashed = false")
    if parent_id:
        q += f" and '{parent_id}' in parents"
    res = service.files().list(q=q, spaces="drive", fields="files(id)").execute()
    files = res.get("files", [])
    if files:
        return files[0]["id"]
    meta = {"name": name, "mimeType": "application/vnd.google-apps.folder"}
    if parent_id:
        meta["parents"] = [parent_id]
    return service.files().create(body=meta, fields="id").execute()["id"]


def _upload_and_rotate(service, folder_id, filename, blob):
    from googleapiclient.http import MediaIoBaseUpload
    media = MediaIoBaseUpload(io.BytesIO(blob), mimetype="application/octet-stream")
    service.files().create(
        body={"name": filename, "parents": [folder_id]},
        media_body=media, fields="id").execute()

    res = service.files().list(
        q=f"'{folder_id}' in parents and trashed = false",
        orderBy="createdTime desc", fields="files(id,name)").execute()
    stale = res.get("files", [])[KEEP_LAST:]
    for f in stale:
        try:
            service.files().delete(fileId=f["id"]).execute()
        except Exception:  # noqa: BLE001 — best-effort rotation, never fail the backup
            pass
    return len(stale)


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")

    passphrase = _secret("PA_BACKUP_PASSPHRASE")
    if not passphrase or len(passphrase) < 16:
        print("PA_BACKUP_PASSPHRASE missing or too short (need >=16 chars) — "
              "refusing to create a weakly-encrypted backup.", file=sys.stderr)
        return 1

    blob, arcnames = build_blob(passphrase)
    ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    filename = f"pa-secrets-{ts}.pab"

    try:
        service = _drive()
    except RuntimeError as e:
        # No existing handler around _drive() before this (2026-08-23
        # alerts-wave spec, WP-F correction 14) — an
        # expired/revoked Google token crashed this weekly backup with a raw
        # traceback instead of kicking a reauth link. WP-G's helper rate-limits
        # itself to one Telegram send per 6h across all four Google-auth
        # consumers, so a same-day failure storm still produces one link.
        try:
            sys.path.insert(0, str(Path(__file__).resolve().parent))
            from google_reauth_kick import kick_google_reauth
            kick_google_reauth(resume_skill="secrets-backup", reason=str(e))
        except Exception as kick_err:  # helper missing or failed — never mask the real error
            print(f"[reauth-kick] could not start reauth: {kick_err}", file=sys.stderr)
        print(f"Google auth failure — re-authenticate: "
              f"python \"{_pa_home() / 'reauth_google.py'}\"", file=sys.stderr)
        sys.exit(1)
    root = _get_or_create_folder(service, DRIVE_ROOT_FOLDER)
    folder = _get_or_create_folder(service, DRIVE_SUB_FOLDER, root)
    pruned = _upload_and_rotate(service, folder, filename, blob)

    msg = (f"🔐 *Secrets backup uploaded*\n\n`{filename}` "
           f"({len(blob):,} bytes, {len(arcnames)} files)\n"
           f"Drive: {DRIVE_ROOT_FOLDER}/{DRIVE_SUB_FOLDER}/"
           + (f"\nPruned {pruned} old backup(s), keeping {KEEP_LAST}." if pruned else ""))
    print(msg)
    # Operator notice re-pointed at the `pa notify` card door (WP-12: the
    # telegram_notify import died with the bot; this arm is still best-effort
    # and never masks a successful backup).
    try:
        import shutil  # noqa: E402
        import subprocess  # noqa: E402

        node = shutil.which("node")
        pa_cli = Path(__file__).resolve().parent.parent / "dist" / "bin" / "pa.js"
        if node and pa_cli.exists():
            subprocess.run(
                [node, str(pa_cli), "notify",
                 "--subject", "Secrets backup uploaded", "--body", msg],
                check=False, timeout=60,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
        else:
            print("(backup ok; operator notice skipped — pa CLI not found)", file=sys.stderr)
    except Exception as e:  # noqa: BLE001 — the backup itself succeeded; notice is best-effort
        print(f"(backup ok; operator notice failed: {e})", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
