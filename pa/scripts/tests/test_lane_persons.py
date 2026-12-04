#!/usr/bin/env python3
"""Tests for lane_persons.py — the execution-time lane-person resolver
(profiles phase-3 item (iv), D-A', 2026-11-14).

E2E-first per the WP-02 brief: the tests were written BEFORE the script
existed; the first discover run fails at `import lane_persons` (the red
proof lives in WP-02-REPORT.md).

Real-path rule: the lane-ledger joins are exercised by spawning the REAL
script (`python -I pa/scripts/lane_persons.py`) against fixture PA_HOMEs —
the same argv the hidden brain turn runs — plus direct resolve_lane_persons
calls for the in-process seam topic_brains.lane_owner_map consumes.

Fixture ledgers are minimal twins of the live schema, never copies of
production data. The live ledger was probed 2026-11-14 pre-migration
(`tenants(tenant_id, telegram_user_id, telegram_chat_id, display_name,
created_at)` — NO `role`/`google_email` columns; `user_version: 24`) and
migrated to v25 the same day (`role` + `google_email` present;
`user_version: 25` — re-probed 2026-11-15). Both schema arms stay
fixtured. All timestamps are relative or fixed fixture values inside
temp dirs only.
"""

import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import lane_persons  # noqa: E402

SCRIPT_PATH = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                           "lane_persons.py")

RESULT_PREFIX = "LANE_PERSONS_RESULT: "


class LanePersonsTestBase(unittest.TestCase):
    """Temp PA_HOME fixtures + real-subprocess + in-process call helpers."""

    def setUp(self):
        self.test_dir = tempfile.mkdtemp(prefix="lp-test-")
        self.pa_home = self.test_dir
        self.lane_dir = os.path.join(self.pa_home, "voice-inbox", "lane-threads")
        self.ledger = os.path.join(self.pa_home, "voice-inbox", "ledger.sqlite")

    def tearDown(self):
        import shutil
        shutil.rmtree(self.test_dir, ignore_errors=True)

    # ----- fixture writers -------------------------------------------------

    def write_lane(self, key, records):
        """records: {record_id: {updatedAt, conversationId?, voiceTaskIds?}}."""
        os.makedirs(self.lane_dir, exist_ok=True)
        path = os.path.join(self.lane_dir, key + ".json")
        with open(path, "w", encoding="utf-8") as fh:
            json.dump(records, fh)
        return path

    def make_ledger(self, convos=None, tasks=None, tenants=None,
                    tenants_schema="v25"):
        """Minimal twin of the ledger tables the resolver reads.

        convos: {conversation_id: tenant_id}
        tasks: {task_id: tenant_id}
        tenants: {tenant_id: (display_name, role, google_email)}
        tenants_schema 'v25': tenants(tenant_id, display_name, role, google_email)
        tenants_schema 'prev25': the pre-v25 shape the live ledger carried
        before its 2026-11-14 v25 migration (probed that morning)
        tenants_schema 'minimal': tenants(tenant_id, display_name) only
        """
        os.makedirs(os.path.dirname(self.ledger), exist_ok=True)
        if os.path.exists(self.ledger):
            os.remove(self.ledger)
        conn = sqlite3.connect(self.ledger)
        try:
            conn.execute("CREATE TABLE tasks (task_id TEXT PRIMARY KEY, "
                         "conversation_id TEXT, tenant_id TEXT, routed_to TEXT)")
            conn.execute("CREATE TABLE conversation_meta ("
                         "conversation_id TEXT PRIMARY KEY, tenant_id TEXT, "
                         "updated_at TEXT, viewed_at TEXT)")
            if tenants_schema == "v25":
                conn.execute("CREATE TABLE tenants (tenant_id TEXT PRIMARY KEY, "
                             "display_name TEXT, role TEXT, google_email TEXT)")
            elif tenants_schema == "prev25":
                conn.execute("CREATE TABLE tenants (tenant_id TEXT, "
                             "telegram_user_id INTEGER, telegram_chat_id INTEGER, "
                             "display_name TEXT, created_at TEXT)")
            else:  # minimal
                conn.execute("CREATE TABLE tenants (tenant_id TEXT, display_name TEXT)")
            for cid, tid in (convos or {}).items():
                conn.execute("INSERT INTO conversation_meta VALUES (?, ?, NULL, NULL)",
                             (cid, tid))
            for tid_task, tid in (tasks or {}).items():
                conn.execute("INSERT INTO tasks VALUES (?, NULL, ?, NULL)",
                             (tid_task, tid))
            for tenant_id, fields in (tenants or {}).items():
                display_name, role, email = fields
                if tenants_schema == "v25":
                    conn.execute("INSERT INTO tenants VALUES (?, ?, ?, ?)",
                                 (tenant_id, display_name, role, email))
                else:
                    conn.execute("INSERT INTO tenants (tenant_id, display_name) "
                                 "VALUES (?, ?)", (tenant_id, display_name))
            conn.commit()
        finally:
            conn.close()

    # ----- drivers ----------------------------------------------------------

    def run_script(self, args, cwd=None):
        """Spawn the REAL script with python -I (the same argv the hidden turn
        runs, plus the -I isolation the suite rules pin)."""
        env = dict(os.environ, PA_HOME=self.pa_home)
        proc = subprocess.run(
            [sys.executable, "-I", SCRIPT_PATH] + args,
            capture_output=True, text=True, env=env, cwd=cwd, timeout=60)
        lines = [l for l in proc.stdout.splitlines() if l.startswith(RESULT_PREFIX)]
        payload = None
        if lines:
            payload = json.loads(lines[0][len(RESULT_PREFIX):])
        return proc, lines, payload

    def run_lane(self, key, cwd=None):
        return self.run_script(
            ["--pa-home", self.pa_home, "--key", key], cwd=cwd)


class TestLanePersons(LanePersonsTestBase):

    def test_lp_p1_member_attribution_real_argv(self):
        """LP-P1 (RED-FIRST discriminating): the hidden turn's real argv —
        no --key, workdir = the lane's topic home — resolves a member."""
        topic_home = os.path.join(self.pa_home, "topic-brains", "0_9")
        os.makedirs(topic_home, exist_ok=True)
        self.write_lane("0_9", {
            "t-1": {"id": "t-1", "updatedAt": "2026-11-13T07:44:20.005Z",
                    "voiceTaskIds": ["vi-aaaaaaaaaaaa"]},
        })
        self.make_ledger(
            tasks={"vi-aaaaaaaaaaaa": "t-m"},
            tenants={"t-m": ("Asha", "member", "asha@example.com")},
        )
        proc, lines, payload = self.run_script(
            ["--pa-home", self.pa_home], cwd=topic_home)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(len(lines), 1, "exactly one result line on stdout")
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["key"], "0_9")
        self.assertIn({"tenant_id": "t-m", "display_name": "Asha",
                       "role": "member"}, payload["persons"])
        rec = [r for r in payload["records"] if r["record_id"] == "t-1"]
        self.assertEqual(len(rec), 1)
        self.assertEqual(rec[0]["tenant_id"], "t-m")
        self.assertEqual(rec[0]["display_name"], "Asha")
        self.assertEqual(rec[0]["role"], "member")

    def test_lp_p2_missing_tenant_row_is_unknown_never_operator(self):
        """LP-P2: a resolved tenant_id with NO tenants row -> role 'unknown';
        'operator' appears nowhere (a member must never silently ride the
        operator class — the dangerous default this spec exists to pin)."""
        self.write_lane("0_9", {
            "t-1": {"id": "t-1", "updatedAt": "2026-11-13T07:44:20.005Z",
                    "conversationId": "vi-bbbbbbbbbbbb"},
        })
        self.make_ledger(
            convos={"vi-bbbbbbbbbbbb": "t-ghost"},
            tenants={},
        )
        proc, lines, payload = self.run_lane("0_9")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertTrue(payload["ok"])
        self.assertEqual(len(payload["persons"]), 1)
        person = payload["persons"][0]
        self.assertEqual(person["tenant_id"], "t-ghost")
        self.assertEqual(person["role"], "unknown")
        self.assertEqual(person["display_name"], "t-ghost")
        roles = [p["role"] for p in payload["persons"]]
        self.assertNotIn("operator", roles)

    def test_lp_p3_prev25_schema_defaults_operator(self):
        """LP-P3: pre-v25 schema — a `role` COLUMN that is absent resolves
        every tenant as 'operator' (persons impossible pre-v25, D-C(b)).
        The live ledger was exactly this shape when probed 2026-11-14
        (user_version 24) and migrated to v25 the same day; this arm
        stays the regression fixture for any pre-migration ledger."""
        self.write_lane("0_9", {
            "t-1": {"id": "t-1", "updatedAt": "2026-11-13T07:44:20.005Z",
                    "conversationId": "vi-cccccccccccc"},
        })
        self.make_ledger(
            convos={"vi-cccccccccccc": "t-op"},
            tenants={"t-op": ("Vikram", None, None)},
            tenants_schema="prev25",
        )
        proc, lines, payload = self.run_lane("0_9")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertTrue(payload["ok"])
        self.assertEqual(len(payload["persons"]), 1)
        self.assertEqual(payload["persons"][0]["role"], "operator")
        self.assertEqual(payload["persons"][0]["display_name"], "Vikram")

    def test_lp_p4_inbox_lane_shape_and_no_ids(self):
        """LP-P4: the live 0_0 shape — a record with voiceTaskIds and NO
        conversationId resolves via tasks; a lane whose records carry
        neither field yields persons [], reason 'no-person-ids', ok true."""
        # arm 1: voiceTaskIds-only record resolves through tasks
        self.write_lane("0_0", {
            "t-527": {"id": "t-527", "updatedAt": "2026-11-13T07:44:20.005Z",
                      "voiceTaskIds": ["vi-6619e02dbf4a"]},
        })
        self.make_ledger(
            tasks={"vi-6619e02dbf4a": "t-op"},
            tenants={"t-op": ("Vikram", "operator", None)},
        )
        proc, lines, payload = self.run_lane("0_0")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["persons"],
                         [{"tenant_id": "t-op", "display_name": "Vikram",
                           "role": "operator"}])

        # arm 2: records with neither field -> no-person-ids, ledger never opened
        self.write_lane("0_7", {
            "t-9": {"id": "t-9", "updatedAt": "2026-11-13T07:44:20.005Z"},
            "t-10": {"id": "t-10"},
        })
        os.remove(self.ledger)  # prove the empty id set short-circuits pre-open
        proc, lines, payload = self.run_lane("0_7")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["persons"], [])
        self.assertEqual(payload["reason"], "no-person-ids")

    def test_lp_p5_non_lane_key(self):
        """LP-P5: a telegram-shaped key yields 'not-a-lane-key' (the value's
        leading dash must survive argparse — topic_brains has the same
        normalization)."""
        proc, lines, payload = self.run_script(
            ["--pa-home", self.pa_home, "--key", "-1000000000000_7822"])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(len(lines), 1)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["persons"], [])
        self.assertEqual(payload["reason"], "not-a-lane-key")

    def test_lp_p6_fail_open(self):
        """LP-P6: absent lane file -> persons [] ok; absent ledger (with ids
        present) -> ok False, reason 'ledger-unreadable', exit STILL 0."""
        # no lane file at all
        proc, lines, payload = self.run_lane("0_9")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["persons"], [])
        self.assertEqual(payload["reason"], "no-lane-records")

        # lane file with ids but NO ledger
        self.write_lane("0_9", {
            "t-1": {"id": "t-1", "updatedAt": "2026-11-13T07:44:20.005Z",
                    "voiceTaskIds": ["vi-aaaaaaaaaaaa"]},
        })
        proc, lines, payload = self.run_lane("0_9")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["reason"], "ledger-unreadable")
        self.assertEqual(payload["persons"], [])

        # unparseable lane file also fails open
        os.makedirs(self.lane_dir, exist_ok=True)
        with open(os.path.join(self.lane_dir, "0_9.json"), "w") as fh:
            fh.write("{not json")
        proc, lines, payload = self.run_lane("0_9")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["reason"], "no-lane-records")

    def test_lp_p7_id_hygiene_and_caps(self):
        """LP-P7: a poisoned (non-vi-) id is dropped before sqlite; >20 ids
        truncates; >6 persons renders extra; records cap at 60."""
        tenants = {}
        tasks = {}
        # 25 distinct ids -> 25 tenants; only the first 20 may resolve.
        for i in range(25):
            vid = "vi-%012x" % (0xA00 + i)
            tasks[vid] = "t-%02d" % i
            tenants["t-%02d" % i] = ("Person%02d" % i, "member", None)
        records = {
            "t-1": {"id": "t-1", "updatedAt": "2026-11-13T07:44:20.005Z",
                    "conversationId": "bogus-not-vi",
                    "voiceTaskIds": ["rm -rf /; echo vi-000000000000"]
                    + ["vi-%012x" % (0xA00 + i) for i in range(25)]},
        }
        self.write_lane("0_9", records)
        self.make_ledger(tasks=tasks, tenants=tenants)
        proc, lines, payload = self.run_lane("0_9")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertTrue(payload["ok"])
        # 6 shown + extra for the remaining resolved tenants:
        # 20 ids capped -> 20 tenants -> extra = 14.
        self.assertEqual(len(payload["persons"]), 6)
        self.assertEqual(payload["extra"], 14)
        resolved_tenants = {p["tenant_id"] for p in payload["persons"]}
        self.assertNotIn("t-24", resolved_tenants)  # beyond the 20-id cap

        # records cap: 70 records all sharing one resolved id -> 60 entries.
        records = {
            "t-%d" % n: {"id": "t-%d" % n,
                         "updatedAt": "2026-11-13T07:%02d:00.000Z" % (n % 60),
                         "voiceTaskIds": ["vi-0000000000aa"]}
            for n in range(70)
        }
        self.write_lane("0_8", records)
        self.make_ledger(tasks={"vi-0000000000aa": "t-x"},
                         tenants={"t-x": ("X", "member", None)})
        proc, lines, payload = self.run_lane("0_8")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertTrue(payload["ok"])
        self.assertEqual(len(payload["records"]), 60)
        self.assertEqual(len(payload["persons"]), 1)

    def test_lp_p8_mixed_person_order_newest_first(self):
        """LP-P8: two records resolving different tenants -> persons ordered
        newest-record-first."""
        self.write_lane("0_9", {
            "t-1": {"id": "t-1", "updatedAt": "2026-11-10T07:44:20.005Z",
                    "voiceTaskIds": ["vi-111111111111"]},
            "t-2": {"id": "t-2", "updatedAt": "2026-11-13T07:44:20.005Z",
                    "voiceTaskIds": ["vi-222222222222"]},
        })
        self.make_ledger(
            tasks={"vi-111111111111": "t-op", "vi-222222222222": "t-m"},
            tenants={"t-op": ("Vikram", "operator", None),
                     "t-m": ("Asha", "member", None)},
        )
        proc, lines, payload = self.run_lane("0_9")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertTrue(payload["ok"])
        self.assertEqual([p["tenant_id"] for p in payload["persons"]],
                         ["t-m", "t-op"])
        self.assertEqual([p["display_name"] for p in payload["persons"]],
                         ["Asha", "Vikram"])
        self.assertEqual([r["record_id"] for r in payload["records"]],
                         ["t-2", "t-1"])

    def test_lp_inprocess_seam(self):
        """The importable seam topic_brains consumes returns the same dict
        shape the argv wrapper prints (minus 'key')."""
        self.write_lane("0_9", {
            "t-1": {"id": "t-1", "updatedAt": "2026-11-13T07:44:20.005Z",
                    "voiceTaskIds": ["vi-aaaaaaaaaaaa"]},
        })
        self.make_ledger(
            tasks={"vi-aaaaaaaaaaaa": "t-m"},
            tenants={"t-m": ("Asha", "member", None)},
        )
        result = lane_persons.resolve_lane_persons(self.pa_home, "0_9")
        self.assertTrue(result["ok"])
        self.assertEqual(result["persons"][0]["display_name"], "Asha")
        self.assertIsNone(result["reason"])


if __name__ == "__main__":
    unittest.main()
