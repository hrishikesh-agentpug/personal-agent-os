"""Tests for retire_abandoned_relogin_conversations.py (AI-386 one-off cleanup).

Builds a throwaway ledger with only the columns the script reads, then checks
the selection rule: a conversation is abandoned only when EVERY task is
auth-shaped, non-terminal and older than 24 h. Retirement is never exercised
here (it shells out to task_complete.py).
"""

import os
import sqlite3
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.abspath(os.path.join(SCRIPT_DIR, "..")))

import retire_abandoned_relogin_conversations as rar

NOW = datetime(2026, 10, 16, 12, 0, tzinfo=timezone.utc)


def iso(hours_ago):
    return (NOW - timedelta(hours=hours_ago)).isoformat()


class RetireTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.path = os.path.join(self.tmp, "ledger.sqlite")
        c = sqlite3.connect(self.path)
        c.execute("CREATE TABLE tasks (task_id TEXT, conversation_id TEXT, state TEXT, updated_at TEXT)")
        c.execute("CREATE TABLE events (task_id TEXT, kind TEXT, payload_json TEXT)")
        self.c = c

    def add(self, tid, conv, state, hours, auth=True):
        self.c.execute("INSERT INTO tasks VALUES (?,?,?,?)", (tid, conv, state, iso(hours)))
        step = "auth" if auth else "other"
        self.c.execute(
            "INSERT INTO events VALUES (?,?,?)", (tid, "task.progress", '{"step": "%s"}' % step)
        )

    def run_find(self):
        self.c.commit()
        self.c.close()
        conn = rar.open_readonly(self.path)
        try:
            return rar.find_abandoned(conn, now=NOW)
        finally:
            conn.close()

    def test_selection_rule(self):
        self.add("t-old-auth", "cv-abandoned", "awaiting_input", 30)
        self.add("t-recent", "cv-recent", "awaiting_input", 2)
        self.add("t-done", "cv-done", "done", 30)
        self.add("t-nonauth", "cv-nonauth", "running", 30, auth=False)
        self.add("t-mixed-a", "cv-mixed", "awaiting_input", 30)
        self.add("t-mixed-b", "cv-mixed", "done", 30)
        found = self.run_find()
        self.assertEqual(found, {"cv-abandoned": ["t-old-auth"]})

    def test_readonly_connection_cannot_write(self):
        self.add("t1", "cv1", "running", 30)
        self.c.commit()
        self.c.close()
        conn = rar.open_readonly(self.path)
        with self.assertRaises(sqlite3.OperationalError):
            conn.execute("UPDATE tasks SET state = 'failed'")
        conn.close()


if __name__ == "__main__":
    unittest.main()
