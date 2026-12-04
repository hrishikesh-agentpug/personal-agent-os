#!/usr/bin/env python3
"""Local encrypted vault for third-party website/app login credentials, and
for any other frequently-reused personal info (credit card details, bank
account numbers, ID numbers, etc.) kept under the same encrypted store.

Distinct from `secrets.env` (PA's own API keys) and from voice-inbox's
`task_input.py` secret prompts, whose answer files are deliberately purged
by the `auth-answer-reap` maintenance job (1h/24h retention) — that purge is
correct for one-shot OTPs but was also silently eating portal PASSWORDS the
operator would need again (e.g. the e-exampleterm8 portal login, purged before
reuse). This gives any session a place to persist a credential (or other
reusable personal info) it was just handed, so the next session doesn't have
to ask the operator to retype it.

Threat model: same tier as the purged answer files it replaces — protects
against nothing beyond "not sitting in cleartext across multiple files."
The key file and the store live in the same user profile as the plaintext
would anyway; a machine compromise defeats this trivially. Good enough for
"local vault for now" (operator, 2026-09-22) — a real secrets manager is a
separate, later decision.

Blob format (all binary, concatenated):
    b"PAVLT01"     magic + version (7 bytes)
    nonce           12 bytes (AES-GCM)
    ciphertext+tag  rest (GCM tag is the trailing 16 bytes)
Plaintext is UTF-8 JSON: {"<service>": {"username", "password", "note",
"updated_at", "fields"}, ...}. "fields" is an arbitrary dict of extra
key/value pairs (e.g. card_number, expiry, cvv) for entries that aren't a
plain username/password login.

Usage:
    python credential_vault.py set --service e-exampleterm8 --password 'xxx' [--username exampleterm11] [--note '...']
    python credential_vault.py set --service my-visa-card --field card_number=4111111111111111 --field expiry=09/28 --field cvv=123 --field cardholder='exampleterm1' --note 'ExampleBank Bank'
    python credential_vault.py get --service e-exampleterm8        # prints JSON incl. password/fields
    python credential_vault.py list                            # prints JSON array, no secret values
    python credential_vault.py delete --service e-exampleterm8
    python credential_vault.py backup                          # credentials.enc -> Drive folder; vault.key -> <data repo>/vault-key-backup/
    python credential_vault.py wrap-key [--force]              # optional: wrap vault.key with a passphrase (only used by restore --wrapped)
    python credential_vault.py restore [--from DIR] [--check] [--force] [--wrapped]   # rebuild the PA_HOME vault (default ~/.pa/vault) from <data repo>/vault-key-backup/vault.key + the Drive store
    python credential_vault.py values                          # prints JSON array of all secret strings (for leak guards only — never display)

Every write mirrors credentials.enc to the operator's private Drive folder
and vault.key to <data repo>/vault-key-backup/vault.key in the private
profile data repo (operator directive 2026-11-09). Key backup lives in the
private data repo at <data repo>/vault-key-backup/vault.key; Drive holds
only credentials.enc. Neither half alone opens the passwords. Never mirror
vault-key-backup/ to the public framework. The script copies files only and
never runs git; the repo copy is committed by the normal landing flow.
Local use needs no passphrase. The
optional wrap-key / restore --wrapped path takes a passphrase from a getpass
prompt or the one-shot PA_VAULT_PASSPHRASE env var (read then removed from the
environment); it is never printed, logged or stored.
Secrets are never printed into chat; the operator views them only on the
voice-inbox Settings → Passwords page.

Wrapped-key format (binary): b"PAVKW01" | log2(N) 1B | r 1B | p 1B | salt 16B
| nonce 12B | AES-GCM(key) + tag. The first 26 bytes are the GCM AAD.
"""
from __future__ import annotations

import argparse
import getpass
import json
import os
import shutil
import sys
from datetime import datetime, timezone
from pathlib import Path

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.scrypt import Scrypt

MAGIC = b"PAVLT01"
WRAP_MAGIC = b"PAVKW01"
WRAPPED_NAME = "vault.key.wrapped"
PASSPHRASE_ENV = "PA_VAULT_PASSPHRASE"
SCRYPT_LOG2N, SCRYPT_R, SCRYPT_P = 17, 8, 1  # OWASP-minimum scrypt cost (~128 MiB, a fraction of a second)
SCRYPT_MAX = (20, 16, 4)  # ceilings accepted from a file header, so a crafted file cannot demand unbounded memory
MIN_PASSPHRASE_LEN = 12  # the wrapped key sits next to the ciphertext; a short passphrase is an offline brute-force away
VAULT_DIR = Path(os.environ.get("PA_HOME") or (Path.home() / ".pa")) / "vault"
KEY_PATH = VAULT_DIR / "vault.key"
STORE_PATH = VAULT_DIR / "credentials.enc"
BACKUP_DIR = Path(os.environ.get("PA_VAULT_BACKUP_DIR", r"G:/My Drive/PA Password Vault Backup"))


def _default_repo_key_dir() -> Path | None:
    """Key-backup directory, resolved once at import in the same order as the
    TS resolver (pa/src/lib/roots.ts resolveCore): env PA_VAULT_REPO_KEY_DIR,
    else env PA_PROFILE_ROOT + vault-key-backup, else the profile data repo
    (config.yaml profile.data_repo under PA_HOME or ~/.pa, leading ~ expanded)
    + vault-key-backup. Unreadable config, missing yaml module or missing key
    all mean "unconfigured" -> None. There is NO fallback to the framework
    trunk, and the import never raises."""
    env = os.environ.get("PA_VAULT_REPO_KEY_DIR")
    if env:
        return Path(env)
    profile_root = os.environ.get("PA_PROFILE_ROOT")
    if profile_root:
        return Path(profile_root) / "vault-key-backup"
    try:
        import yaml

        config_file = Path(os.environ.get("PA_HOME") or (Path.home() / ".pa")) / "config.yaml"
        block = yaml.safe_load(config_file.read_text(encoding="utf-8")) or {}
        data_repo = (block.get("profile") or {}).get("data_repo")
    except Exception:  # noqa: BLE001 - any config problem means "unconfigured", never a crash
        return None
    if isinstance(data_repo, str) and data_repo:
        return Path(os.path.expanduser(data_repo)) / "vault-key-backup"
    return None


REPO_KEY_DIR = _default_repo_key_dir()


def _restrict(path: Path) -> None:
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass


class WrapError(Exception):
    """Wrapped-key problem. The message never contains the passphrase or key."""


def _wrapped_path() -> Path:
    return VAULT_DIR / WRAPPED_NAME


def _derive(passphrase: str, salt: bytes, log2n: int, r: int, p: int) -> bytes:
    return Scrypt(salt=salt, length=32, n=1 << log2n, r=r, p=p).derive(passphrase.encode("utf-8"))


def wrap_key(key: bytes, passphrase: str) -> bytes:
    """Encrypt the raw vault key under a passphrase-derived key (scrypt -> AES-GCM)."""
    if len(passphrase) < MIN_PASSPHRASE_LEN:
        raise WrapError(f"passphrase too short (minimum {MIN_PASSPHRASE_LEN} characters)")
    salt, nonce = os.urandom(16), os.urandom(12)
    header = WRAP_MAGIC + bytes([SCRYPT_LOG2N, SCRYPT_R, SCRYPT_P]) + salt
    kek = _derive(passphrase, salt, SCRYPT_LOG2N, SCRYPT_R, SCRYPT_P)
    return header + nonce + AESGCM(kek).encrypt(nonce, key, header)


def unwrap_key(blob: bytes, passphrase: str) -> bytes:
    """Inverse of wrap_key. Raises WrapError on a wrong passphrase or damaged file."""
    hlen = len(WRAP_MAGIC) + 3 + 16
    if len(blob) < hlen + 12 + 16 or blob[: len(WRAP_MAGIC)] != WRAP_MAGIC:
        raise WrapError("not a recognized wrapped-key file")
    log2n, r, p = blob[len(WRAP_MAGIC)], blob[len(WRAP_MAGIC) + 1], blob[len(WRAP_MAGIC) + 2]
    if not (1 <= log2n <= SCRYPT_MAX[0] and 1 <= r <= SCRYPT_MAX[1] and 1 <= p <= SCRYPT_MAX[2]):
        raise WrapError("wrapped-key file has unacceptable KDF parameters")
    header, nonce, ct = blob[:hlen], blob[hlen : hlen + 12], blob[hlen + 12 :]
    try:
        kek = _derive(passphrase, header[len(WRAP_MAGIC) + 3 :], log2n, r, p)
        return AESGCM(kek).decrypt(nonce, ct, header)
    except InvalidTag:
        raise WrapError("wrong passphrase or damaged wrapped-key file") from None


def _passphrase(confirm: bool) -> str:
    """One-shot env var first (consumed), else an interactive getpass prompt."""
    env = os.environ.pop(PASSPHRASE_ENV, None)
    if env:
        return env
    pw = getpass.getpass("Vault passphrase: ")
    if confirm and getpass.getpass("Repeat passphrase: ") != pw:
        raise WrapError("passphrases do not match")
    if not pw:
        raise WrapError("empty passphrase")
    return pw


def _write_private(path: Path, data: bytes) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_bytes(data)
    _restrict(tmp)
    os.replace(tmp, path)


def _repo_key_dir_refusal(d) -> str | None:
    """Reason the resolved key-backup target must not be written, or None when
    it is safe: unconfigured (no private data repo), or inside the public
    framework trunk. Evaluated at USE time against the current module-level
    REPO_KEY_DIR (tests reassign mod.REPO_KEY_DIR)."""
    if d is None:
        return "no private data repo configured"
    trunk = Path(__file__).resolve().parents[2]
    resolved = d.resolve()
    if resolved == trunk or trunk in resolved.parents:
        return "target is inside the public framework tree"
    return None


def _mirror_key_to_repo() -> str:
    """Copy vault.key to REPO_KEY_DIR/vault.key (private data repo working
    tree). Only writes when the destination is missing or differs. Never runs
    git. Fails closed: when REPO_KEY_DIR is unconfigured or inside the
    framework trunk it writes NOTHING and returns "failed: refused".

    Returns "ok", "unchanged", or "failed: <ExceptionClass>" (never raises).
    """
    try:
        refusal = _repo_key_dir_refusal(REPO_KEY_DIR)
        if refusal:
            print(f"vault: repo key backup refused ({refusal})", file=sys.stderr)
            return "failed: refused"
        key = KEY_PATH.read_bytes()
        dest = REPO_KEY_DIR / "vault.key"
        if dest.exists() and dest.read_bytes() == key:
            return "unchanged"
        REPO_KEY_DIR.mkdir(parents=True, exist_ok=True)
        _write_private(dest, key)
        return "ok"
    except Exception as e:  # noqa: BLE001 - a backup problem must never break a vault write
        print(f"vault: repo key backup failed ({e.__class__.__name__})", file=sys.stderr)
        return f"failed: {e.__class__.__name__}"


def _mirror_drive() -> str:
    """Copy credentials.enc (only) to BACKUP_DIR.

    Returns "ok", "skipped: drive not mounted", or "failed: <ExceptionClass>".
    """
    if not BACKUP_DIR.parent.exists():
        return "skipped: drive not mounted"
    try:
        BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    except OSError as e:
        print(f"vault: drive backup failed ({e.__class__.__name__})", file=sys.stderr)
        return f"failed: {e.__class__.__name__}"

    if STORE_PATH.exists():
        dest_path = BACKUP_DIR / "credentials.enc"
        tmp_path = dest_path.with_suffix(dest_path.suffix + ".tmp")
        try:
            shutil.copy2(STORE_PATH, tmp_path)
            os.replace(tmp_path, dest_path)
        except OSError as e:
            try:
                tmp_path.unlink(missing_ok=True)  # no orphaned copy in the Drive folder
            except OSError:
                pass
            print(f"vault: drive backup failed ({e.__class__.__name__})", file=sys.stderr)
            return f"failed: {e.__class__.__name__}"

    if (BACKUP_DIR / "vault.key").exists() or (BACKUP_DIR / "vault.key.tmp").exists():
        print("vault: WARNING a raw vault.key (or vault.key.tmp) is still in the Drive backup folder; "
              "delete it (and Drive trash): the key now lives only in the private repo", file=sys.stderr)
    return "ok"


def _mirror_backup() -> str:
    """Drive gets credentials.enc only; the key goes to the private repo folder.

    Returns:
        "ok" when the Drive copy and the repo key are both ok/unchanged
        the Drive result ("skipped: drive not mounted" / "failed: <Exc>") when
            the Drive part did not succeed and the repo key did
        "partial: repo key failed (<Exc>)" when Drive is ok but the repo key failed
        both parts joined with "; " when both failed
    Never raises.
    """
    drive = _mirror_drive()
    repo = _mirror_key_to_repo()
    repo_ok = repo in ("ok", "unchanged")
    if drive == "ok" and repo_ok:
        return "ok"
    repo_msg = "" if repo_ok else f"repo key failed ({repo[len('failed: '):]})"
    if drive == "ok":
        return f"partial: {repo_msg}"
    return drive if repo_ok else f"{drive}; {repo_msg}"


def _refuse_member() -> None:
    """Family-member (PA_WORKER_TENANT_ROLE=member) workers never reach the
    operator's credential vault. Binds every CLI (the read-guard hook binds
    claude-family workers only). Runs before any key is read."""
    if os.environ.get("PA_WORKER_TENANT_ROLE") == "member":
        print("credential_vault: refused - family member accounts cannot access the operator's credential vault.", file=sys.stderr)
        raise SystemExit(2)


def _load_key() -> bytes:
    _refuse_member()
    VAULT_DIR.mkdir(parents=True, exist_ok=True)
    if KEY_PATH.exists():
        return KEY_PATH.read_bytes()
    key = AESGCM.generate_key(bit_length=256)
    KEY_PATH.write_bytes(key)
    _restrict(KEY_PATH)
    return key


def _decrypt_blob(blob: bytes, key: bytes) -> dict:
    nonce, ct = blob[7:19], blob[19:]
    plaintext = AESGCM(key).decrypt(nonce, ct, MAGIC)
    return json.loads(plaintext.decode("utf-8"))


def _load_store() -> dict:
    if not STORE_PATH.exists():
        return {}
    blob = STORE_PATH.read_bytes()
    if blob[:7] != MAGIC:
        raise SystemExit(f"vault: {STORE_PATH} is not a recognized vault file")
    return _decrypt_blob(blob, _load_key())


def _save_store(store: dict) -> str:
    key = _load_key()
    nonce = os.urandom(12)
    plaintext = json.dumps(store, ensure_ascii=False).encode("utf-8")
    ct = AESGCM(key).encrypt(nonce, plaintext, MAGIC)
    STORE_PATH.write_bytes(MAGIC + nonce + ct)
    _restrict(STORE_PATH)
    return _mirror_backup()


def cmd_set(args: argparse.Namespace) -> None:
    if args.password is None and not args.field:
        raise SystemExit("vault: set requires --password or at least one --field")
    store = _load_store()
    entry = store.get(args.service, {})
    if args.username is not None:
        entry["username"] = args.username
    if args.password is not None:
        entry["password"] = args.password
    if args.note is not None:
        entry["note"] = args.note
    if args.field:
        fields = entry.get("fields", {})
        for item in args.field:
            if "=" not in item:
                raise SystemExit(f"vault: --field must be KEY=VALUE, got {item!r}")
            key, value = item.split("=", 1)
            fields[key] = value
        entry["fields"] = fields
    entry["updated_at"] = datetime.now(timezone.utc).isoformat()
    store[args.service] = entry
    backup_result = _save_store(store)
    print(json.dumps({"ok": True, "service": args.service, "updated_at": entry["updated_at"], "backup": backup_result}))


def cmd_get(args: argparse.Namespace) -> None:
    store = _load_store()
    entry = store.get(args.service)
    if entry is None:
        print(json.dumps({"ok": False, "error": "not_found", "service": args.service}))
        sys.exit(1)
    print(json.dumps({"ok": True, "service": args.service, **entry}))


def cmd_list(_args: argparse.Namespace) -> None:
    store = _load_store()
    out = [
        {
            "service": svc,
            "username": e.get("username"),
            "note": e.get("note"),
            "updated_at": e.get("updated_at"),
            "fields": sorted(e.get("fields", {}).keys()),
        }
        for svc, e in sorted(store.items())
    ]
    print(json.dumps(out, ensure_ascii=False, indent=2))


def cmd_delete(args: argparse.Namespace) -> None:
    store = _load_store()
    if args.service not in store:
        print(json.dumps({"ok": False, "error": "not_found", "service": args.service}))
        sys.exit(1)
    del store[args.service]
    backup_result = _save_store(store)
    print(json.dumps({"ok": True, "deleted": args.service, "backup": backup_result}))


def cmd_wrap_key(args: argparse.Namespace) -> None:
    """One-time setup: wrap vault.key under an operator-held passphrase."""
    if not KEY_PATH.exists():
        raise SystemExit("vault: no vault.key to wrap (nothing has been stored yet)")
    if _wrapped_path().exists() and not getattr(args, "force", False):
        raise SystemExit("vault: vault.key.wrapped already exists; pass --force to replace it (this changes the passphrase)")
    key = KEY_PATH.read_bytes()
    try:
        blob = wrap_key(key, _passphrase(confirm=True))
    except WrapError as e:
        raise SystemExit(f"vault: {e}")
    _write_private(_wrapped_path(), blob)
    print(json.dumps({"ok": True, "wrapped": WRAPPED_NAME, "backup": _mirror_backup()}))


def cmd_restore(args: argparse.Namespace) -> None:
    """Rebuild the local vault: key from the private data repo
    (<data repo>/vault-key-backup/), store from the Drive folder. --wrapped
    uses the passphrase-wrapped key instead."""
    src = Path(args.from_dir) if getattr(args, "from_dir", None) else BACKUP_DIR
    store = src / "credentials.enc"
    wrapped_blob = None
    if getattr(args, "wrapped", False):
        wrapped = src / WRAPPED_NAME
        if not wrapped.exists() or not store.exists():
            raise SystemExit(f"vault: {src} needs both credentials.enc and {WRAPPED_NAME}")
        wrapped_blob = wrapped.read_bytes()  # read once: the local copy must be the bytes that were unwrapped
        try:
            key = unwrap_key(wrapped_blob, _passphrase(confirm=False))
        except WrapError as e:
            raise SystemExit(f"vault: {e}")
    else:
        refusal = _repo_key_dir_refusal(REPO_KEY_DIR)
        if refusal:
            raise SystemExit(
                f"vault: restore refused ({refusal}); "
                "set profile.data_repo in config.yaml or PA_VAULT_REPO_KEY_DIR"
            )
        key_file = REPO_KEY_DIR / "vault.key"
        if not key_file.exists() or not store.exists():
            raise SystemExit(f"vault: restore needs the repo key {key_file} and the Drive store {store}")
        key = key_file.read_bytes()
    store_blob = store.read_bytes()
    if store_blob[:7] != MAGIC:
        raise SystemExit("vault: backup credentials.enc is not a recognized vault file")
    try:
        entries = len(_decrypt_blob(store_blob, key))  # proves this key opens this store
    except (InvalidTag, ValueError):
        raise SystemExit("vault: the backup key does not open the backup credentials.enc (stale key?)")
    if getattr(args, "check", False):
        print(json.dumps({"ok": True, "check": True, "entries": entries}))
        return
    if (KEY_PATH.exists() or STORE_PATH.exists()) and not getattr(args, "force", False):
        raise SystemExit("vault: a local vault already exists; pass --force to overwrite it")
    VAULT_DIR.mkdir(parents=True, exist_ok=True)
    _write_private(KEY_PATH, key)
    _write_private(STORE_PATH, store_blob)
    if wrapped_blob is not None:
        _write_private(_wrapped_path(), wrapped_blob)
    print(json.dumps({"ok": True, "restored": True, "entries": entries}))


def cmd_backup(_args: argparse.Namespace) -> None:
    """Mirror credentials.enc to Drive and vault.key to the private repo folder."""
    result = _mirror_backup()
    ok = result == "ok"
    print(json.dumps({"ok": ok, "backup": result}))
    if not ok:
        sys.exit(1)


def cmd_values(_args: argparse.Namespace) -> None:
    """Print all secret strings for leak guards (never display)."""
    store = _load_store()
    secrets = set()
    for entry in store.values():
        if not isinstance(entry, dict):
            continue
        password = entry.get("password")
        if isinstance(password, str) and len(password) >= 6:
            secrets.add(password)
        fields = entry.get("fields")
        for value in (fields.values() if isinstance(fields, dict) else ()):
            if isinstance(value, str) and len(value) >= 6:
                secrets.add(value)
    # ASCII escapes on purpose: a piped stdout on Windows is cp1252, so a raw
    # non-ASCII secret (e.g. "₹") would crash this command (guard fails open)
    # or reach the guard mangled (guard misses it).
    print(json.dumps(sorted(secrets)))


def main() -> None:
    _refuse_member()
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_set = sub.add_parser("set", help="Create or update a credential")
    p_set.add_argument("--service", required=True, help="Short stable key, e.g. e-exampleterm8")
    p_set.add_argument("--username")
    p_set.add_argument("--password")
    p_set.add_argument("--note")
    p_set.add_argument(
        "--field",
        action="append",
        default=[],
        metavar="KEY=VALUE",
        help="Arbitrary extra field, repeatable, e.g. --field card_number=4111... --field expiry=09/28 --field cvv=123",
    )
    p_set.set_defaults(func=cmd_set)

    p_get = sub.add_parser("get", help="Retrieve a credential (includes password)")
    p_get.add_argument("--service", required=True)
    p_get.set_defaults(func=cmd_get)

    p_list = sub.add_parser("list", help="List services on file (no passwords)")
    p_list.set_defaults(func=cmd_list)

    p_del = sub.add_parser("delete", help="Remove a credential")
    p_del.add_argument("--service", required=True)
    p_del.set_defaults(func=cmd_delete)

    p_backup = sub.add_parser("backup", help="credentials.enc -> Drive folder; vault.key -> <data repo>/vault-key-backup/")
    p_backup.set_defaults(func=cmd_backup)

    p_wrap = sub.add_parser("wrap-key", help="Optional: wrap vault.key under a passphrase (used only by restore --wrapped)")
    p_wrap.add_argument("--force", action="store_true", help="replace an existing vault.key.wrapped (changes the passphrase)")
    p_wrap.set_defaults(func=cmd_wrap_key)

    p_restore = sub.add_parser("restore", help="Rebuild the PA_HOME vault (default ~/.pa/vault) from <data repo>/vault-key-backup/vault.key + the Drive store")
    p_restore.add_argument("--from", dest="from_dir", help="backup folder (default: the Drive folder)")
    p_restore.add_argument("--check", action="store_true", help="prove the backup is restorable; write nothing")
    p_restore.add_argument("--force", action="store_true", help="overwrite an existing local vault")
    p_restore.add_argument("--wrapped", action="store_true", help="use <from>/vault.key.wrapped + passphrase instead of the repo key")
    p_restore.set_defaults(func=cmd_restore)

    p_values = sub.add_parser("values", help="Print all secret strings (for leak guards only — never display)")
    p_values.set_defaults(func=cmd_values)

    # Every consumer (the voice-inbox Passwords page, the task_complete leak
    # guard) decodes our stdout as UTF-8; a piped stdout on Windows defaults to
    # cp1252, which crashes `list` on a non-ASCII note/username.
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except (AttributeError, ValueError):
        pass
    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
