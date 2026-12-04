#!/usr/bin/env python3
"""Print the Devin CLI's session-start usage status line, non-interactively.

The Devin CLI (v3000.11.x) has NO usage subcommand: `/usage` and the status
banner are interactive-only, and `devin -p /usage` reads as a PROMPT - a
billed agent turn (quota-sources.ts pollDevinUsage therefore has no default
command). The banner itself renders from the account-status cache the CLI
maintains at `%LOCALAPPDATA%\\devin\\cli\\user_status.<identity>.bin` - a JSON
envelope whose base64 `payload` is a protobuf. Field mapping pinned by direct
observation 2026-11-16 (banner ground truth `Pro · 40% remaining (resets in
17h 16m)` captured from a real interactive session at 20:13 local, cache
re-decoded seconds later):

    13.1.2  plan name                    -> "Pro"
    13.14   remaining percent, 0..100    -> 40   (was 100 earlier the same day)
    13.17   reset epoch, UTC seconds     -> fetch + 62,193 s == "17h 16m"

A second window exists (13.15 remaining, 13.18 reset, ~5.7-day cadence -
likely weekly); the banner does not render it, so neither do we. Field
numbers in an unannotated protobuf can shift with CLI updates: every value
is range/sanity-checked and the script FAILS CLOSED (non-zero exit, note on
stderr) rather than print a wrong number - the pa parser treats a non-zero
exit as `spawn-failed`, never `headroom: 0`.

stdout carries ONLY the status line:
    Pro · 40% remaining (resets in 17h 16m)
(the one shape pa/src/lib/model-router/quota-sources.ts parseDevinUsage binds).

Usage (the config.yaml quota command):
    <python> -I pa/scripts/devin-usage-print.py
"""

import base64
import datetime
import glob
import json
import os
import struct
import sys
import time

INT64_MAX = 2**63 - 1


def die(note):
    print(f"devin-usage-print: {note}", file=sys.stderr)
    sys.exit(1)


def read_varint(buf, i):
    shift = val = 0
    while True:
        if i >= len(buf):
            raise ValueError("truncated varint")
        c = buf[i]
        i += 1
        val |= (c & 0x7F) << shift
        if not c & 0x80:
            return val, i
        shift += 7
        if shift > 70:
            raise ValueError("varint too long")


def fields(buf):
    """One protobuf level: {field_number: value} - last varint wins."""
    out = {}
    i = 0
    while i < len(buf):
        key, i = read_varint(buf, i)
        fnum, wt = key >> 3, key & 7
        if fnum == 0:
            raise ValueError("field 0")
        if wt == 0:
            val, i = read_varint(buf, i)
            out[fnum] = val
        elif wt == 1:
            out[fnum] = struct.unpack("<q", buf[i:i + 8])[0]
            i += 8
        elif wt == 5:
            out[fnum] = struct.unpack("<i", buf[i:i + 4])[0]
            i += 4
        elif wt == 2:
            ln, i = read_varint(buf, i)
            i += ln  # bytes: skipped; only varint leaves matter here
        else:
            raise ValueError(f"wire type {wt}")
    return out


def sub(buf, fnum):
    """The bytes of a length-delimited field, re-scanned as a message."""
    return raw_field(buf, fnum)


def raw_field(buf, fnum):
    """The raw bytes of a length-delimited field (nested message OR string)."""
    i = 0
    while i < len(buf):
        key, i = read_varint(buf, i)
        _, wt = key >> 3, key & 7
        if wt == 0:
            _, i = read_varint(buf, i)
        elif wt == 1:
            i += 8
        elif wt == 5:
            i += 4
        elif wt == 2:
            ln, i = read_varint(buf, i)
            if key >> 3 == fnum:
                return buf[i:i + ln]
            i += ln
        else:
            raise ValueError(f"wire type {wt}")
    raise KeyError(fnum)


def main():
    # The pa parser matches the MIDDLE DOT (U+00B7) byte-exact; piped stdout
    # on Windows defaults to cp1252, which would emit 0xB7 and decode as U+FFFD.
    try:
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    except AttributeError:
        pass
    override = os.environ.get("DEVIN_USER_STATUS_PATH")
    if override:
        cands = [override]  # test seam: a fixture file stands in for the cache
    else:
        pattern = os.path.join(os.environ.get("LOCALAPPDATA", ""), "devin", "cli", "user_status.*.bin")
        cands = sorted(glob.glob(pattern), key=os.path.getmtime, reverse=True)
    if not cands:
        die("no user_status cache found (has the Devin CLI ever signed in on this machine?)")
    path = cands[0]
    env = json.load(open(path, encoding="utf-8"))
    fetched = env.get("fetched_at_secs")
    if not isinstance(fetched, int):
        die(f"{os.path.basename(path)}: no fetched_at_secs")
    payload = base64.b64decode(env.get("payload", ""))
    if not payload:
        die(f"{os.path.basename(path)}: empty payload")

    top = fields(payload)
    acct = sub(payload, 13)
    plan_msg = sub(acct, 1)
    try:
        plan = raw_field(plan_msg, 2).decode("utf-8")  # a STRING field, not a varint
    except (KeyError, UnicodeDecodeError):
        plan = None
    if not isinstance(plan, str) or not plan:
        die(f"{os.path.basename(path)}: plan name (13.1.2) missing - CLI update moved the schema?")
    # 14 (remaining pct) and 17 (reset epoch) are fields OF the account
    # submessage 13 (observed nested: 13.14 / 13.17), not top-level siblings.
    acct_fields = fields(acct)
    remaining = acct_fields.get(14)
    reset = acct_fields.get(17)

    if not isinstance(remaining, int) or not 0 <= remaining <= 100:
        die(f"{os.path.basename(path)}: remaining percent (14) = {remaining!r} out of range")
    if not isinstance(reset, int) or reset <= 1_700_000_000 or reset >= INT64_MAX - 1000:
        die(f"{os.path.basename(path)}: reset epoch (17) = {reset!r} not a plausible epoch")

    now = time.time()
    if reset <= now:
        # Stale cache whose window already rolled over: keep the reading, no
        # invented expiry (the parser stores resetsAt: null for this shape).
        print(f"{plan} · {remaining}% remaining (resets soon)")
    else:
        secs = int(reset - now)
        days, rem = divmod(secs, 86_400)
        hours, rem = divmod(rem, 3_600)
        minutes = rem // 60
        if days > 0:
            dur = f"{days}d {hours}h"
        elif hours > 0:
            dur = f"{hours}h {minutes}m"
        else:
            dur = f"{minutes}m"
        print(f"{plan} · {remaining}% remaining (resets in {dur})")

    age_h = (now - fetched) / 3600
    print(f"cache fetched {age_h:.1f}h ago", file=sys.stderr)


if __name__ == "__main__":
    main()
