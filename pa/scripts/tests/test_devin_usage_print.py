#!/usr/bin/env python3
"""devin-usage-print.py — the user_status cache decoder.

Contract under test (2026-11-16 devin-usage landing):
- happy path: ONE stdout line  `<Plan> · <N>% remaining (resets in <dur>)`,
  UTF-8 MIDDLE DOT (U+00B7) — the byte-exact shape pa's parseDevinUsage binds;
- fail closed: out-of-range percent, sentinel/unset reset epoch, missing plan
  string, garbage cache — non-zero exit, EMPTY stdout;
- a rolled-over reset keeps the reading with `(resets soon)` (no invented
  expiry), exit 0.

Fixtures are SYNTHETIC protobufs built here (tiny encoder) and fed through the
DEVIN_USER_STATUS_PATH test seam — the real cache is never read. Timestamps
are RELATIVE to real time (absolute fixtures are time bombs).
"""

import json
import os
import subprocess
import sys
import tempfile
import time
import unittest

SCRIPT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "devin-usage-print.py")
INT64_MAX = 2**63 - 1


def varint(n):
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        if n:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


def tag(fnum, wt):
    return varint((fnum << 3) | wt)


def vfield(fnum, n):
    return tag(fnum, 0) + varint(n)


def sfield(fnum, s):
    b = s.encode("utf-8")
    return tag(fnum, 2) + varint(len(b)) + b


def mfield(fnum, body):
    return tag(fnum, 2) + varint(len(body)) + body


def fixture_bin(plan, remaining, reset, fetched=None):
    now = int(time.time())
    plan_msg = sfield(2, plan)
    acct = mfield(1, plan_msg)
    if remaining is not None:
        acct += vfield(14, remaining)
    if reset is not None:
        acct += vfield(17, reset)
    payload = acct + mfield(13, acct)
    return {
        "version": 1,
        "identity_digest": "0" * 64,
        "fetched_at_secs": fetched if fetched is not None else now,
        "payload": __import__("base64").b64encode(payload).decode(),
    }


def run(bin_obj):
    with tempfile.NamedTemporaryFile("w", suffix=".bin", delete=False, encoding="utf-8") as f:
        json.dump(bin_obj, f)
        path = f.name
    env = dict(os.environ, DEVIN_USER_STATUS_PATH=path)
    try:
        p = subprocess.run(
            [sys.executable, "-I", SCRIPT],
            capture_output=True, encoding="utf-8", timeout=30, env=env,
        )
        return p.returncode, p.stdout, p.stderr
    finally:
        os.unlink(path)


class DevinUsagePrint(unittest.TestCase):
    def test_happy_path_prints_the_banner_shape_utf8_middle_dot(self):
        reset = int(time.time()) + 62_160  # 17h 16m from now
        rc, out, err = run(fixture_bin("Pro", 40, reset))
        self.assertEqual(rc, 0, err)
        self.assertEqual(out.count("\n"), 1)
        line = out.strip()
        self.assertIn("·", line, "the MIDDLE DOT must survive as U+00B7 (UTF-8), never cp1252 0xB7")
        self.assertTrue(line.startswith("Pro · 40% remaining (resets in "), line)
        self.assertRegex(line, r"resets in (1[0-8]h|\d{1,2}h \d{1,2}m)")

    def test_rollover_keeps_the_reading_with_resets_soon_no_invented_expiry(self):
        reset = int(time.time()) - 500  # already past
        rc, out, err = run(fixture_bin("Pro", 9, reset))
        self.assertEqual(rc, 0, err)
        self.assertEqual(out.strip(), "Pro · 9% remaining (resets soon)")

    def test_percent_out_of_range_fails_closed_with_empty_stdout(self):
        rc, out, _ = run(fixture_bin("Pro", 140, int(time.time()) + 3600))
        self.assertNotEqual(rc, 0)
        self.assertEqual(out, "")

    def test_sentinel_reset_fails_closed(self):
        rc, out, _ = run(fixture_bin("Pro", 40, INT64_MAX))
        self.assertNotEqual(rc, 0)
        self.assertEqual(out, "")

    def test_missing_plan_string_fails_closed(self):
        now = int(time.time())
        acct = vfield(14, 40) + vfield(17, now + 3600)  # field 1 (plan msg) absent
        payload = acct + mfield(13, acct)
        bin_obj = {
            "version": 1,
            "identity_digest": "0" * 64,
            "fetched_at_secs": now,
            "payload": __import__("base64").b64encode(payload).decode(),
        }
        rc, out, _ = run(bin_obj)
        self.assertNotEqual(rc, 0)
        self.assertEqual(out, "")

    def test_garbage_cache_fails_closed(self):
        rc, out, _ = run({"version": 1, "fetched_at_secs": int(time.time()), "payload": "!!!notb64!!!"})
        self.assertNotEqual(rc, 0)
        self.assertEqual(out, "")


if __name__ == "__main__":
    unittest.main()
