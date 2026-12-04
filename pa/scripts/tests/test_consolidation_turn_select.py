#!/usr/bin/env python3
"""Tests for consolidation_turn_select.py (memory-consolidation Step 1, 2026-11-06).

E2E-first: written BEFORE the script existed; the first run failed at import
(the red proof lives in WP-1-REPORT.md). Fixture timestamps are computed
relative to real now — never absolute dates, which go stale and silently flip
window edges (same convention as test_topic_consolidation.py).
"""

import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import consolidation_turn_select as cts  # noqa: E402

SCRIPT_PATH = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                           "consolidation_turn_select.py")


def now_utc():
    return datetime.now(timezone.utc)


def iso(dt):
    return dt.isoformat().replace("+00:00", "Z")


class SelectTestBase(unittest.TestCase):
    """Temp PA_HOME-scoped fixtures; drive the module's pure entry points and
    one real-subprocess CLI roundtrip."""

    def setUp(self):
        self.test_dir = tempfile.mkdtemp(prefix="cts-test-")
        self.home = self.test_dir
        self.archive = os.path.join(self.home, cts.ARCHIVE_NAME)
        self.pending = os.path.join(self.home, cts.PENDING_NAME)
        self.held = os.path.join(self.home, cts.HELD_NAME)
        self.watermark = os.path.join(self.home, cts.WATERMARK_NAME)
        self.meta = os.path.join(self.home, cts.META_NAME)
        self.ledger = os.path.join(self.home, "voice-inbox", "ledger.sqlite")

    def write_archive(self, turns):
        with open(self.archive, "w", encoding="utf-8") as fh:
            for t in turns:
                fh.write(json.dumps(t) + "\n")

    def append_archive(self, turns):
        with open(self.archive, "a", encoding="utf-8") as fh:
            for t in turns:
                fh.write(json.dumps(t) + "\n")

    def read_pending(self):
        with open(self.pending, encoding="utf-8") as fh:
            return [json.loads(line) for line in fh if line.strip()]

    def read_held(self):
        return cts.read_held(self.held)

    def make_ledger(self, convos, tasks=None):
        """convos: {conversation_id: (viewed_at_iso_or_None, updated_at_iso)};
        tasks: [(conversation_id, routed_to)]. Minimal twin of the real
        schema's columns this module reads (ledger.ts:190-200)."""
        os.makedirs(os.path.dirname(self.ledger), exist_ok=True)
        if os.path.exists(self.ledger):
            os.remove(self.ledger)  # replace, not add: tests re-mint the ledger
        conn = sqlite3.connect(self.ledger)
        try:
            conn.execute("CREATE TABLE tasks (task_id TEXT PRIMARY KEY, "
                         "conversation_id TEXT, routed_to TEXT)")
            conn.execute("CREATE TABLE conversation_meta ("
                         "conversation_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, "
                         "updated_at TEXT NOT NULL, viewed_at TEXT)")
            for cid, (viewed, updated) in convos.items():
                conn.execute("INSERT INTO conversation_meta VALUES (?, 't', ?, ?)",
                             (cid, updated, viewed))
            for i, (cid, routed) in enumerate(tasks or []):
                conn.execute("INSERT INTO tasks VALUES (?, ?, ?)",
                             ("vi-%012x" % i, cid, routed))
            conn.commit()
        finally:
            conn.close()

    def select(self):
        return cts.run_select(self.home, now=now_utc())

    def commit(self):
        return cts.run_commit(self.home, now=now_utc())


class FirstRunTests(SelectTestBase):
    def test_first_run_window_is_trailing_24h(self):
        old = now_utc() - timedelta(hours=30)
        recent1 = now_utc() - timedelta(hours=2)
        recent2 = now_utc() - timedelta(hours=1)
        self.write_archive([
            {"role": "user", "timestamp": iso(old), "text": "old"},
            {"role": "user", "timestamp": iso(recent1), "text": "r1"},
            {"role": "user", "timestamp": iso(recent2), "text": "r2"},
        ])
        result = self.select()
        self.assertTrue(result["ok"])
        self.assertTrue(result["first_run"])
        self.assertEqual([t["text"] for t in self.read_pending()], ["r1", "r2"])


class WatermarkTests(SelectTestBase):
    def test_second_run_processes_only_the_delta(self):
        t1 = now_utc() - timedelta(hours=3)
        t2 = now_utc() - timedelta(hours=2)
        self.write_archive([
            {"role": "user", "timestamp": iso(t1), "text": "a"},
            {"role": "user", "timestamp": iso(t2), "text": "b"},
        ])
        self.select()
        self.commit()
        self.assertIsNotNone(cts.read_watermark(self.watermark))
        t3 = now_utc() - timedelta(minutes=10)
        self.append_archive([{"role": "user", "timestamp": iso(t3), "text": "c"}])
        result = self.select()
        self.assertFalse(result["first_run"])
        self.assertEqual([t["text"] for t in self.read_pending()], ["c"])

    def test_rotation_preserves_the_watermark(self):
        # The archive rotates before appending: old content moves to a shard
        # and the live file starts fresh. A timestamp watermark survives that;
        # a line-count watermark would not.
        base = now_utc() - timedelta(hours=2)
        self.write_archive([
            {"role": "user", "timestamp": iso(base), "text": "pre-rotation"},
            {"role": "user", "timestamp": iso(base + timedelta(minutes=1)), "text": "also-pre"},
        ])
        self.select()
        self.commit()
        wm_after_commit = cts.read_watermark(self.watermark)
        fresh = now_utc() - timedelta(minutes=5)
        self.write_archive([{"role": "user", "timestamp": iso(fresh), "text": "post-rotation"}])
        result = self.select()
        self.assertEqual(result["examined"], 1)
        self.assertEqual([t["text"] for t in self.read_pending()], ["post-rotation"])
        self.assertEqual(cts.read_watermark(self.watermark), wm_after_commit)


class SeenGuardTests(SelectTestBase):
    def setUp(self):
        super().setUp()
        self.unseen_convo = "vi-unseen000001"
        self.viewed_convo = "vi-viewed000001"
        self.make_ledger(
            {
                self.unseen_convo: (None, iso(now_utc() - timedelta(hours=1))),
                self.viewed_convo: (iso(now_utc() - timedelta(minutes=30)),
                                    iso(now_utc() - timedelta(hours=2))),
            },
            tasks=[
                (self.unseen_convo, "-1000000000000_298"),
                (self.viewed_convo, "-1000000000000_300"),
            ],
        )

    def test_unseen_excluded_viewed_not(self):
        hour_ago = iso(now_utc() - timedelta(hours=1))
        self.write_archive([
            {"role": "user", "timestamp": hour_ago, "via": "route", "thread_id": 298,
             "text": "unseen"},
            {"role": "user", "timestamp": hour_ago, "via": "route", "thread_id": 300,
             "text": "viewed"},
            {"role": "user", "timestamp": hour_ago, "thread_id": 298,
             "text": "native-telegram"},
            {"role": "user", "timestamp": hour_ago, "via": "route", "thread_id": None,
             "text": "threadless"},
        ])
        result = self.select()
        self.assertTrue(result["ledger_ok"])
        self.assertEqual(result["excluded_unseen"], 1)
        self.assertEqual([t["text"] for t in self.read_pending()],
                         ["viewed", "native-telegram", "threadless"])
        held = self.read_held()
        self.assertEqual(len(held), 1)
        self.assertEqual(json.loads(held[0]["line"])["text"], "unseen")

    def test_promotion_once_viewed(self):
        self.write_archive([
            {"role": "user", "timestamp": iso(now_utc() - timedelta(hours=1)),
             "via": "route", "thread_id": 298, "text": "unseen"},
        ])
        self.select()
        self.assertEqual([t["text"] for t in self.read_pending()], [])
        self.commit()
        # The operator views the conversation.
        conn = sqlite3.connect(self.ledger)
        try:
            conn.execute("UPDATE conversation_meta SET viewed_at = ? WHERE conversation_id = ?",
                         (iso(now_utc()), self.unseen_convo))
            conn.commit()
        finally:
            conn.close()
        result = self.select()
        # Exactly ONE copy: the promoted held line, not a second fresh copy
        # (the turn is still at/after the inclusive watermark boundary).
        self.assertEqual(result["promoted"], 1)
        self.assertEqual([t["text"] for t in self.read_pending()], ["unseen"])
        self.assertEqual(self.read_held(), [])

    def test_pwa_lane_keys_and_thread_zero_never_guard(self):
        # '0_298' is a PWA lane (chat part '0'), NOT telegram thread 298, and
        # PWA-lane turns never reach this archive — an unseen lane must not
        # block a real telegram thread whose id collides. Thread '0' (the
        # general catch-all) is exempt, same spirit as the topic-merge pass.
        self.make_ledger(
            {"vi-pwa000000001": (None, iso(now_utc() - timedelta(hours=1))),
             "vi-gen000000001": (None, iso(now_utc() - timedelta(hours=1)))},
            tasks=[("vi-pwa000000001", "0_298"),
                   ("vi-gen000000001", "-1000000000000_0")],
        )
        hour_ago = iso(now_utc() - timedelta(hours=1))
        self.write_archive([
            {"role": "user", "timestamp": hour_ago, "via": "route", "thread_id": 298,
             "text": "telegram-298"},
            {"role": "user", "timestamp": hour_ago, "via": "route", "thread_id": 0,
             "text": "general"},
        ])
        result = self.select()
        self.assertEqual(result["excluded_unseen"], 0)
        self.assertEqual(len(self.read_pending()), 2)


class FailOpenTests(SelectTestBase):
    def test_absent_ledger_proceeds(self):
        self.write_archive([
            {"role": "user", "timestamp": iso(now_utc() - timedelta(hours=1)),
             "via": "route", "thread_id": 298, "text": "kept"},
        ])
        result = self.select()  # no ledger file at all
        self.assertFalse(result["ledger_ok"])
        self.assertEqual(result["excluded_unseen"], 0)
        self.assertEqual([t["text"] for t in self.read_pending()], ["kept"])

    def test_garbage_ledger_proceeds(self):
        os.makedirs(os.path.dirname(self.ledger), exist_ok=True)
        with open(self.ledger, "wb") as fh:
            fh.write(b"this is not a database")
        self.write_archive([
            {"role": "user", "timestamp": iso(now_utc() - timedelta(hours=1)),
             "via": "route", "thread_id": 298, "text": "kept"},
        ])
        result = self.select()
        self.assertFalse(result["ledger_ok"])
        self.assertEqual(result["excluded_unseen"], 0)
        self.assertEqual([t["text"] for t in self.read_pending()], ["kept"])

    def test_failed_ledger_read_holds_promotions(self):
        # Fail-open on the fresh side must NOT silently promote held turns on
        # an unreadable ledger — the seen-state is unknown, so they stay held.
        self.write_archive([
            {"role": "user", "timestamp": iso(now_utc() - timedelta(hours=1)),
             "via": "route", "thread_id": 298, "text": "parked"},
        ])
        self.make_ledger(
            {"vi-unseen000001": (None, iso(now_utc() - timedelta(hours=1)))},
            tasks=[("vi-unseen000001", "-1000000000000_298")],
        )
        first = self.select()
        self.assertEqual(first["excludedUnseen"], 1)
        # Corrupt the ledger, then select again.
        with open(self.ledger, "wb") as fh:
            fh.write(b"corrupted")
        second = self.select()
        self.assertFalse(second["ledgerOk"])
        self.assertEqual(second["promoted"], 0)
        self.assertEqual(len(self.read_held()), 1)


class CommitTests(SelectTestBase):
    def test_commit_advances_to_max_examined(self):
        t1 = now_utc() - timedelta(hours=2)
        t2 = now_utc() - timedelta(hours=1)
        self.write_archive([
            {"role": "user", "timestamp": iso(t1), "text": "a"},
            {"role": "user", "timestamp": iso(t2), "text": "b"},
        ])
        self.select()
        self.commit()
        self.assertEqual(cts.read_watermark(self.watermark), t2)

    def test_commit_first_run_empty_selection_anchors_now(self):
        # No archive file at all: the commit anchors the watermark at the
        # selection moment, so any turn arriving later is newer.
        result = self.select()
        self.assertTrue(result["archive_missing"])
        self.assertEqual(result["examined"], 0)
        commit_result = self.commit()
        self.assertTrue(commit_result["committed"])
        wm = cts.read_watermark(self.watermark)
        self.assertIsNotNone(wm)
        later = wm + timedelta(seconds=1)
        self.write_archive([{"role": "user", "timestamp": iso(later), "text": "new"}])
        self.select()
        self.assertEqual([t["text"] for t in self.read_pending()], ["new"])

    def test_commit_without_snapshot_errors(self):
        result = self.commit()
        self.assertFalse(result["ok"])


class CliE2eTests(SelectTestBase):
    def test_cli_select_and_commit_roundtrip(self):
        base = now_utc() - timedelta(hours=1)
        self.write_archive([
            {"role": "user", "timestamp": iso(base), "text": "one"},
            {"role": "user", "timestamp": iso(base + timedelta(minutes=30)), "text": "two"},
        ])
        env = dict(os.environ, PA_HOME=self.home)
        sel = subprocess.run([sys.executable, SCRIPT_PATH], capture_output=True,
                             text=True, env=env, timeout=60)
        self.assertEqual(sel.returncode, 0, sel.stderr)
        lines = [l for l in sel.stdout.splitlines()
                 if l.startswith("CONSOLIDATION_TURNS_RESULT: ")]
        self.assertEqual(len(lines), 1)
        payload = json.loads(lines[0].split(": ", 1)[1])
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["mode"], "select")
        self.assertEqual(payload["included"], 2)
        com = subprocess.run([sys.executable, SCRIPT_PATH, "--commit"],
                             capture_output=True, text=True, env=env, timeout=60)
        self.assertEqual(com.returncode, 0, com.stderr)
        self.assertIsNotNone(cts.read_watermark(self.watermark))


if __name__ == "__main__":
    unittest.main()
