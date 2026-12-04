#!/usr/bin/env python3
"""WP-L2 (lane-librarian wave, 2026-11-18): rehome_telegram_topics.py
--map / --undo-map — the successor-less-key merge machinery.

The contract, end to end through the REAL script against a temp registry:

  ``--map <manifest>`` verifies every manifest row against the live registry
  (target must be a live non-hidden chat-`0` lane; the dead row's frozen name
  must equal the manifest name byte-for-byte; an existing DIFFERENT
  merged_into is never overwritten), stamps ``merged_into`` on the hidden
  dead rows by field-merge, creates the §3 marker row for ``create_row``
  keys, and writes the applied record ``~/.pa/lane-merge-manifest-applied.json``
  under ``--apply`` (dry-run is the default; ``APPLIED`` iff it wrote).
  ``--undo-map <manifest>`` removes exactly those stamps (value-matched) and
  the marker row (shape-matched), stamping ``undoneAt`` into the record.

Harness: test_route_dead_topic_remap conventions — real subprocess,
per-test temp PA_HOME, the REAL §3 manifest from plans/ (the same bytes the
landing gate drives). unittest-collectable; no pytest import.
"""

from __future__ import annotations

import copy
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

_TESTS_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(_TESTS_DIR))

import test_worker_scripts as tws  # noqa: E402

REHOME = "rehome_telegram_topics.py"
MANIFEST_PATH = (_TESTS_DIR.parent.parent.parent / "plans"
                 / "2026-11-18-lane-librarian-briefs" / "merge-manifest.json")

WAVE_CHAT = "-1000000000000"
INBOX_ROW = {"name": "Inbox", "description": "ops", "channel": "pwa",
             "kind": "ops"}
# Distinct merge targets from the §3 table, with their live lane names.
TARGET_LANES = {
    "0_6": "Pa-support",
    "0_60": "Shopping",
    "0_61": "Investments",
    "0_68": "Money",
    "0_70": "Legal & Admin",
    "0_71": "Travel & Local",
    "0_72": "Food & Cooking",
}
MARKER_KEY = "-1000000000000_7366"
MARKER_NAME = "Credit Cards And Transfers"


def load_manifest() -> dict:
    return json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))


def wave_registry() -> dict:
    """The §3 world: every manifest dead row present (except the create_row
    key, which has no row — that is WHY it needs the marker), every target a
    live chat-`0` lane, plus the reserved inbox lane."""
    manifest = load_manifest()
    dead: dict[str, dict] = {}
    for row in manifest["merges"]:
        if row["from_key"] == MARKER_KEY:
            continue
        thread = row["from_key"].rsplit("_", 1)[-1]
        dead[thread] = {"name": row["name"], "description": "frozen history",
                        "channel": "telegram", "kind": "standing",
                        "hidden": True}
    chat0 = {"0": dict(INBOX_ROW)}
    for key, name in TARGET_LANES.items():
        chat0[key.split("_", 1)[1]] = {"name": name, "description": "",
                                       "channel": "pwa"}
    return {WAVE_CHAT: dead, "0": chat0}


def write_registry(pa_home: Path, registry: dict) -> bytes:
    data = json.dumps(registry, indent=2, ensure_ascii=False).encode("utf-8")
    (pa_home / "telegram-topic-names.json").write_bytes(data)
    return data


def record_path(pa_home: Path) -> Path:
    return pa_home / "lane-merge-manifest-applied.json"


class RehomeMapTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.pa_home = Path(self._tmp.name)
        self._saved_env = os.environ.get("PA_HOME")
        os.environ["PA_HOME"] = str(self.pa_home)

    def tearDown(self) -> None:
        if self._saved_env is None:
            os.environ.pop("PA_HOME", None)
        else:
            os.environ["PA_HOME"] = self._saved_env
        try:
            shutil.rmtree(self.pa_home, ignore_errors=True)
        finally:
            self._tmp.cleanup()

    # -- helpers ----------------------------------------------------------

    def run_rehome(self, *argv: str):
        return tws.run_script(REHOME, *argv, pa_home=self.pa_home)

    def summary_line(self, proc) -> str:
        lines = [line for line in proc.stdout.splitlines() if line.strip()]
        self.assertTrue(lines, f"no stdout: rc={proc.returncode} "
                               f"stderr={proc.stderr}")
        return lines[-2] if lines[-1] in ("APPLIED", "UNDONE") else lines[-1]

    def seed_wave(self) -> bytes:
        return write_registry(self.pa_home, wave_registry())

    # -- M1: dry-run makes no writes ---------------------------------------

    def test_dry_run_makes_no_writes(self):
        before = self.seed_wave()
        proc = self.run_rehome("--map", str(MANIFEST_PATH))
        self.assertEqual(proc.returncode, 0, proc.stderr)
        summary = self.summary_line(proc)
        self.assertIn("mapped=28", summary)
        self.assertIn("created=1", summary)
        self.assertIn("refused=0", summary)
        self.assertNotIn("APPLIED", proc.stdout)
        self.assertEqual((self.pa_home / "telegram-topic-names.json")
                         .read_bytes(), before,
                         "dry-run must not touch the registry")
        self.assertFalse(record_path(self.pa_home).exists(),
                         "dry-run must not write the applied record")

    # -- M2: apply stamps everything, creates the marker, writes the record --

    def test_apply_stamps_rows_creates_marker_and_writes_record(self):
        self.seed_wave()
        manifest = load_manifest()
        proc = self.run_rehome("--map", str(MANIFEST_PATH), "--apply")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("APPLIED", proc.stdout)
        self.assertEqual(
            self.summary_line(proc),
            "merges=29 mapped=28 created=1 already-done=0 refused=0")

        registry = json.loads((self.pa_home / "telegram-topic-names.json")
                              .read_text(encoding="utf-8"))
        for row in manifest["merges"]:
            if row["from_key"] == MARKER_KEY:
                marker = registry[WAVE_CHAT]["7366"]
                self.assertEqual(marker, {
                    "name": MARKER_NAME,
                    "description": (
                        "Mapping marker for the lane-librarian wave "
                        "2026-11-18 - this telegram key had no registry "
                        "row; its deliveries map to 0_68 (Money)."),
                    "channel": "telegram",
                    "hidden": True,
                    "merged_into": "0_68",
                })
                continue
            chat, thread = row["from_key"].rsplit("_", 1)
            entry = registry[chat][thread]
            self.assertEqual(entry["merged_into"], row["into"],
                             row["from_key"])
            self.assertEqual(entry["name"], row["name"],
                             "field-merge must keep the frozen name")
            self.assertTrue(entry["hidden"], row["from_key"])
            self.assertEqual(entry["description"], "frozen history",
                             "field-merge must keep the frozen description")

        record = json.loads(record_path(self.pa_home).read_text("utf-8"))
        self.assertEqual(record["version"], 1)
        self.assertEqual(record["wave"], manifest["wave"])
        self.assertEqual(len(record["rows"]), 29)
        created_rows = [r for r in record["rows"] if r.get("created")]
        self.assertEqual(created_rows, [{"from_key": MARKER_KEY,
                                         "into": "0_68", "created": True}])
        self.assertEqual(record["refusals"], [])

    # -- M3: second identical apply is a full no-op (idempotence) ----------

    def test_second_apply_reports_all_already_done_and_writes_nothing(self):
        self.seed_wave()
        first = self.run_rehome("--map", str(MANIFEST_PATH), "--apply")
        self.assertEqual(first.returncode, 0, first.stderr)
        record_before = record_path(self.pa_home).read_bytes()
        registry_before = (self.pa_home / "telegram-topic-names.json") \
            .read_bytes()

        second = self.run_rehome("--map", str(MANIFEST_PATH), "--apply")
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(
            self.summary_line(second),
            "merges=29 mapped=0 created=0 already-done=29 refused=0")
        self.assertNotIn("APPLIED", second.stdout)
        self.assertEqual((self.pa_home / "telegram-topic-names.json")
                         .read_bytes(), registry_before)
        self.assertEqual(record_path(self.pa_home).read_bytes(),
                         record_before)

    # -- M4: drifted manifest rows refuse ----------------------------------

    def test_name_mismatch_and_unlive_target_refuse(self):
        self.seed_wave()
        manifest = load_manifest()
        bad_name = copy.deepcopy(manifest)
        bad_name["merges"][0]["name"] = "Wrong Name"
        bad_path = self.pa_home / "bad-name.json"
        bad_path.write_text(json.dumps(bad_name), encoding="utf-8")
        proc = self.run_rehome("--map", str(bad_path))
        self.assertIn("REFUSED -1000000000000_1040", proc.stdout)
        self.assertIn("refused=1", self.summary_line(proc))

        bad_target = copy.deepcopy(manifest)
        bad_target["merges"][1]["into"] = "0_999"
        bad_path = self.pa_home / "bad-target.json"
        bad_path.write_text(json.dumps(bad_target), encoding="utf-8")
        proc = self.run_rehome("--map", str(bad_path))
        self.assertIn(
            "REFUSED -1000000000000_4120: target 0_999 is not a live pwa lane",
            proc.stdout)

        hidden_target = copy.deepcopy(manifest)
        registry = wave_registry()
        registry["0"]["55"] = {"name": "Hidden", "channel": "pwa",
                               "hidden": True}
        write_registry(self.pa_home, registry)
        hidden_target["merges"][1]["into"] = "0_55"
        bad_path = self.pa_home / "hidden-target.json"
        bad_path.write_text(json.dumps(hidden_target), encoding="utf-8")
        proc = self.run_rehome("--map", str(bad_path))
        self.assertIn("is not a live pwa lane", proc.stdout)

    def test_different_existing_merged_into_is_never_overwritten(self):
        self.seed_wave()
        manifest = load_manifest()
        registry = wave_registry()
        thread = manifest["merges"][0]["from_key"].rsplit("_", 1)[-1]
        registry[WAVE_CHAT][thread]["merged_into"] = "0_1"
        write_registry(self.pa_home, registry)
        proc = self.run_rehome("--map", str(MANIFEST_PATH))
        self.assertIn("REFUSED -1000000000000_1040", proc.stdout)
        self.assertIn("refused=1", self.summary_line(proc))
        registry_after = json.loads(
            (self.pa_home / "telegram-topic-names.json").read_text("utf-8"))
        self.assertEqual(
            registry_after[WAVE_CHAT][thread]["merged_into"], "0_1")

    def test_live_row_is_never_stamped(self):
        """SPEC WP-L2: 'create_row false: the row must exist and classify
        dead (`_is_dead`)'. A LIVE row (channel pwa, not hidden) whose name
        matches the manifest is REFUSED, never stamped — merged_into goes on
        dead rows only (SPEC §2.1: 'Never on a live row')."""
        self.seed_wave()
        manifest = load_manifest()
        registry = wave_registry()
        thread = manifest["merges"][0]["from_key"].rsplit("_", 1)[-1]
        live_row = registry[WAVE_CHAT][thread]
        del live_row["hidden"]
        live_row["channel"] = "pwa"      # name 'Travel' still matches
        write_registry(self.pa_home, registry)
        proc = self.run_rehome("--map", str(MANIFEST_PATH), "--apply")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn(
            "REFUSED -1000000000000_1040", proc.stdout)
        self.assertIn("refused=1", self.summary_line(proc))
        registry_after = json.loads(
            (self.pa_home / "telegram-topic-names.json").read_text("utf-8"))
        stamped = registry_after[WAVE_CHAT][thread]
        self.assertNotIn("merged_into", stamped,
                         "a live row must never carry the stamp")
        self.assertEqual(stamped["channel"], "pwa")
        self.assertNotIn("hidden", stamped)

    def test_create_row_refuses_a_chat0_from_key(self):
        """The §3 marker is a TELEGRAM-key construct (§3: 'this telegram key
        had no registry row'); a `0_*` from_key must never mint a hidden row
        INSIDE chat `0` — chat-0 hidden rows are the fold-un-hide feature's
        resurrectable class."""
        self.seed_wave()
        manifest = load_manifest()
        manifest["merges"] = [
            {"from_key": "0_999", "into": "0_6", "name": "Ghost",
             "create_row": True}]
        bad_path = self.pa_home / "chat0-from-key.json"
        bad_path.write_text(json.dumps(manifest), encoding="utf-8")
        proc = self.run_rehome("--map", str(bad_path), "--apply")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("REFUSED 0_999", proc.stdout)
        registry_after = json.loads(
            (self.pa_home / "telegram-topic-names.json").read_text("utf-8"))
        self.assertNotIn("999", registry_after.get("0", {}),
                         "no marker row may be created inside chat 0")

    # -- M5: --undo-map removes exactly what apply wrote -------------------

    def test_undo_map_removes_stamps_and_marker_row_only(self):
        self.seed_wave()
        apply_proc = self.run_rehome("--map", str(MANIFEST_PATH), "--apply")
        self.assertEqual(apply_proc.returncode, 0, apply_proc.stderr)
        manifest = load_manifest()

        undo = self.run_rehome("--undo-map", str(MANIFEST_PATH))
        self.assertEqual(undo.returncode, 0, undo.stderr)
        self.assertEqual(self.summary_line(undo), "undone=29 kept=0 missing=0")

        registry = json.loads((self.pa_home / "telegram-topic-names.json")
                              .read_text(encoding="utf-8"))
        self.assertNotIn("7366", registry[WAVE_CHAT],
                         "the marker row must be deleted by undo")
        for row in manifest["merges"]:
            if row["from_key"] == MARKER_KEY:
                continue
            chat, thread = row["from_key"].rsplit("_", 1)
            entry = registry[chat][thread]
            self.assertNotIn("merged_into", entry, row["from_key"])
            self.assertEqual(entry["name"], row["name"])
            self.assertTrue(entry["hidden"])
            self.assertEqual(entry["description"], "frozen history",
                             "undo must not touch any other field")

        record = json.loads(record_path(self.pa_home).read_text("utf-8"))
        self.assertIn("undoneAt", record)

    # -- M6: a foreign merged_into survives undo ---------------------------

    def test_foreign_merged_into_survives_undo(self):
        self.seed_wave()
        manifest = load_manifest()
        self.run_rehome("--map", str(MANIFEST_PATH), "--apply")
        # A foreign stamp arrives AFTER the apply (a later wave's merge):
        registry = json.loads((self.pa_home / "telegram-topic-names.json")
                              .read_text(encoding="utf-8"))
        thread = manifest["merges"][0]["from_key"].rsplit("_", 1)[-1]
        registry[WAVE_CHAT][thread]["merged_into"] = "0_42"
        write_registry(self.pa_home, registry)

        undo = self.run_rehome("--undo-map", str(MANIFEST_PATH))
        self.assertEqual(undo.returncode, 0, undo.stderr)
        self.assertIn("kept=1", self.summary_line(undo))
        registry_after = json.loads(
            (self.pa_home / "telegram-topic-names.json").read_text("utf-8"))
        self.assertEqual(
            registry_after[WAVE_CHAT][thread]["merged_into"], "0_42",
            "undo must never delete a value it did not write")


if __name__ == "__main__":
    unittest.main()
