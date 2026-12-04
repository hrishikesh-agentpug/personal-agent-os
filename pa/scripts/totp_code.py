#!/usr/bin/env python3
"""Current TOTP code for a vault service — the agent-facing authenticator.

Operator directive (2026-11-23, voice task vi-aeb0c028e5ff): the PA holds the
authenticator itself. When a login asks for a 6-digit code, a session mints it
from the vault entry's `totp_secret` field instead of asking the operator.

The secret is read through `credential_vault.py get` (never re-implemented
here) and stays in this process's memory; stdout carries ONLY the code, the
seconds it stays valid, and the service name. Never log or print the secret.

Usage:
    python pa/scripts/totp_code.py --service example-labeling
    python pa/scripts/totp_code.py --service example-payroll --field totp_secret
    python pa/scripts/totp_code.py --selftest        # RFC 6238 vectors

Exit codes: 0 ok, 1 vault/secret problem, 2 bad usage.
"""

from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import os
import struct
import subprocess
import sys
import time
from pathlib import Path

B32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
STEP_SECONDS = 30
DIGITS = 6

VAULT_SCRIPT = Path(__file__).resolve().parent / "credential_vault.py"


def b32decode(secret: str) -> bytes:
    cleaned = "".join(secret.split()).upper().replace("=", "")
    for ch in cleaned:
        if ch not in B32_ALPHABET:
            raise ValueError("invalid base32 character in totp secret")
    out = bytearray()
    bits = 0
    value = 0
    for ch in cleaned:
        value = (value << 5) | B32_ALPHABET.index(ch)
        bits += 5
        if bits >= 8:
            out.append((value >> (bits - 8)) & 0xFF)
            bits -= 8
    return bytes(out)


def compute_totp(secret_b32: str, at_epoch: float, digits: int = DIGITS) -> str:
    key = b32decode(secret_b32)
    if len(key) < 16:
        raise ValueError("totp secret shorter than 16 bytes")
    counter = int(at_epoch // STEP_SECONDS)
    mac = hmac.new(key, struct.pack(">Q", counter), hashlib.sha1).digest()
    offset = mac[-1] & 0x0F
    binary = struct.unpack(">I", mac[offset : offset + 4])[0] & 0x7FFFFFFF
    return str(binary % (10**digits)).zfill(digits)


def seconds_remaining(at_epoch: float) -> int:
    return max(1, STEP_SECONDS - int(at_epoch % STEP_SECONDS))


def read_secret(service: str, field: str) -> str:
    python = os.environ.get("PA_PYTHON", sys.executable)
    proc = subprocess.run(
        [python, str(VAULT_SCRIPT), "get", "--service", service],
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    if proc.returncode != 0:
        raise RuntimeError(f"vault get failed for {service!r}")
    data = json.loads(proc.stdout)
    if not isinstance(data, dict) or data.get("ok") is False:
        raise RuntimeError(f"vault entry not found: {service!r}")
    fields = data.get("fields") or {}
    secret = fields.get(field)
    if not isinstance(secret, str) or not secret.strip():
        raise RuntimeError(f"{service!r} has no {field!r} field")
    return secret


def selftest() -> int:
    # RFC 6238 appendix B, SHA-1 seed "12345678901234567890" (base32 below),
    # truncated to 6 digits.
    seed = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
    cases = {59: "287082", 1111111109: "081804", 1234567890: "005924"}
    failures = []
    for epoch, expected in cases.items():
        got = compute_totp(seed, epoch)
        if got != expected:
            failures.append(f"T={epoch}: expected {expected}, got {got}")
    if failures:
        print("\n".join(failures), file=sys.stderr)
        return 1
    print("selftest ok (RFC 6238 SHA-1, 6 digits)")
    return 0


def main(argv: list[str] | None = None) -> int:
    if os.environ.get("PA_WORKER_TENANT_ROLE") == "member":
        print("totp_code: refused - family member accounts cannot mint the operator's 2FA codes.", file=sys.stderr)
        return 2
    ap = argparse.ArgumentParser(description="Current TOTP code for a vault service.")
    ap.add_argument("--service", help="vault service name (e.g. example-labeling)")
    ap.add_argument("--field", default="totp_secret", help="vault field holding the base32 secret")
    ap.add_argument("--at", type=float, help="epoch seconds to evaluate (default: now)")
    ap.add_argument("--json", action="store_true", help="print JSON instead of the bare code")
    ap.add_argument("--selftest", action="store_true", help="run RFC 6238 test vectors")
    args = ap.parse_args(argv)

    if args.selftest:
        return selftest()
    if not args.service:
        ap.error("--service is required (or use --selftest)")

    at = args.at if args.at is not None else time.time()
    try:
        code = compute_totp(read_secret(args.service, args.field), at)
    except Exception as exc:  # noqa: BLE001 - one clear line to stderr, no secret
        print(f"totp_code: {exc}", file=sys.stderr)
        return 1

    if args.json:
        print(
            json.dumps(
                {
                    "service": args.service,
                    "code": code,
                    "seconds_remaining": seconds_remaining(at),
                }
            )
        )
    else:
        print(code)
    return 0


if __name__ == "__main__":
    sys.exit(main())
