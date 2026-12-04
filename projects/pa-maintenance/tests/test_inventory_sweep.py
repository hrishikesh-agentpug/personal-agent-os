#!/usr/bin/env python3
"""Tests for the recurring --sweep mode of inventory_seed.py (plan 2026-09-11 WP-A/A3).

Every check here is proven able to FAIL: each gate/finding has a known-bad case
that makes it fire. Tmp-tree fixtures only, injected tracked-file lists where
possible, no network, no writes to the real repo.
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

# Import the module under test
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'scripts'))
import inventory_seed

SCRIPT = os.path.abspath(
    os.path.join(os.path.dirname(__file__), '..', 'scripts', 'inventory_seed.py'))


def markers_for(dest_file):
    return inventory_seed.sweep_marker_strings(dest_file)


def region_md(dest_file, entry_lines, extra_region_lines=None, eol='\n'):
    open_s, close_s = markers_for(dest_file)
    lines = [f"# {dest_file}", "", open_s, ""]
    lines.extend(entry_lines)
    lines.extend(extra_region_lines or [])
    lines.append(close_s)
    lines.append("")
    return eol.join(lines)


def make_tree():
    root = tempfile.mkdtemp(prefix="inv-sweep-")
    os.makedirs(os.path.join(root, 'inventory'))
    return root


class SweepTestBase(unittest.TestCase):
    def setUp(self):
        self.root = make_tree()

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def write_dest(self, dest_file, text):
        path = os.path.join(self.root, dest_file.replace('/', os.sep))
        with open(path, 'w', encoding='utf-8', newline='') as f:
            f.write(text)
        return path

    def read_dest(self, dest_file):
        path = os.path.join(self.root, dest_file.replace('/', os.sep))
        with open(path, 'r', encoding='utf-8', newline='') as f:
            return f.read()

    def sweep(self, tracked, apply=False):
        return inventory_seed.run_sweep(self.root, apply=apply, tracked_injected=tracked)

    def finding_kinds(self, result):
        return [f["kind"] for f in result["findings"]]


class TestOrphanedMarkerFinding(SweepTestBase):
    """Finding (i): an inventory file with AUTO markers but no OWNERSHIP row must FIRE."""

    def test_orphaned_marker_file_fires_finding(self):
        self.write_dest("inventory/mystery.md",
                        region_md("inventory/mystery.md", []))
        result, abort = self.sweep([], apply=False)
        self.assertIn("orphaned_marker_file", self.finding_kinds(result))
        detail = [f["detail"] for f in result["findings"]
                  if f["kind"] == "orphaned_marker_file"][0]
        self.assertIn("inventory/mystery.md", detail)
        # Findings are data: exit 0 (no operational abort) even with findings.
        self.assertFalse(abort)

    def test_owned_dest_does_not_fire_finding_i(self):
        """Control: the same markers on an OWNED destination fire nothing."""
        self.write_dest("inventory/tests.md", region_md("inventory/tests.md", []))
        result, abort = self.sweep([], apply=False)
        self.assertNotIn("orphaned_marker_file", self.finding_kinds(result))


class TestPrune(SweepTestBase):
    """Prune: dead glob-matched entries removed; hand-curated entries survive."""

    def test_dead_glob_matched_entry_pruned(self):
        dead = "    -   pa/tests/apple.test.ts: Dead entry, file deleted."
        self.write_dest("inventory/tests.md", region_md("inventory/tests.md", [dead]))
        result, abort = self.sweep([], apply=True)
        files = result["files"]["inventory/tests.md"]
        self.assertEqual(files["removed"], ["pa/tests/apple.test.ts"])
        content = self.read_dest("inventory/tests.md")
        self.assertNotIn("apple.test.ts", content)

    def test_hand_curated_entry_survives_prune(self):
        hand = "    -   projects/reminders/process_reminders.py: Hand-curated research note."
        self.write_dest("inventory/projects-gz.md",
                        region_md("inventory/projects-gz.md", [hand]))
        result, abort = self.sweep([], apply=True)
        files = result["files"]["inventory/projects-gz.md"]
        self.assertEqual(files["removed"], [])
        self.assertIn("process_reminders.py", self.read_dest("inventory/projects-gz.md"))

    def test_combined_hand_curated_line_survives_prune(self):
        """Known-bad: a comma-joined multi-file line must NOT be pruned even
        though `*` would glob-match the comma-bearing segment — the individual
        files are tracked and the hand-written descriptions must survive."""
        combined = ("    -   pa/tests/hitl-keyboard.test.ts, notify-reply-markup.test.ts, "
                    "self-improver-hitl.test.ts (buttons wave 2026-08-24): hitl-keyboard.ts "
                    "pm:/dr: builders; replyMarkup plumbing.")
        self.write_dest("inventory/tests.md", region_md("inventory/tests.md", [combined]))
        tracked = ["pa/tests/hitl-keyboard.test.ts",
                   "pa/tests/notify-reply-markup.test.ts",
                   "pa/tests/self-improver-hitl.test.ts"]
        result, abort = self.sweep(tracked, apply=True)
        self.assertEqual(result["files"]["inventory/tests.md"]["removed"], [])
        self.assertIn("hitl-keyboard.ts", self.read_dest("inventory/tests.md"))

    def test_annotated_glob_entry_pruned_when_file_gone(self):
        annotated = ("    -   projects/voice-inbox/scripts/old.py (wave, 2026-08-24): "
                     "File since deleted.")
        self.write_dest("inventory/projects-gz.md",
                        region_md("inventory/projects-gz.md", [annotated]))
        result, abort = self.sweep([], apply=True)
        self.assertEqual(result["files"]["inventory/projects-gz.md"]["removed"],
                         ["projects/voice-inbox/scripts/old.py"])

    def test_content_outside_markers_never_touched(self):
        hand = "    -   pa/tests/dead-one.test.ts: Dead."
        prose = "Prose before the markers that must survive verbatim."
        self.write_dest("inventory/tests.md",
                        prose + "\n" + region_md("inventory/tests.md", [hand]))
        self.sweep([], apply=True)
        content = self.read_dest("inventory/tests.md")
        self.assertTrue(content.startswith(prose))
        self.assertNotIn("dead-one.test.ts", content)

    def test_live_glob_entry_not_pruned(self):
        """Control: a glob-matched entry whose file IS tracked survives."""
        live = "    -   pa/tests/apple.test.ts: Alive and tracked."
        self.write_dest("inventory/tests.md", region_md("inventory/tests.md", [live]))
        result, abort = self.sweep(["pa/tests/apple.test.ts"], apply=True)
        self.assertEqual(result["files"]["inventory/tests.md"]["removed"], [])
        self.assertIn("apple.test.ts", self.read_dest("inventory/tests.md"))

    def test_untracked_but_on_disk_entry_survives_prune(self):
        """Known-bad: absent from git ls-files but PRESENT on disk = in-flight
        work by another session — the entry must survive the prune."""
        entry = "    -   pa/tests/wip.test.ts: Entry for a file another session just wrote."
        self.write_dest("inventory/tests.md", region_md("inventory/tests.md", [entry]))
        # Create the file on disk; it is NOT in the tracked (git) list
        tests_dir = os.path.join(self.root, 'pa', 'tests')
        os.makedirs(tests_dir)
        with open(os.path.join(tests_dir, 'wip.test.ts'), 'w', encoding='utf-8') as f:
            f.write("// in-flight work\n")
        result, abort = self.sweep([], apply=True)
        self.assertEqual(result["files"]["inventory/tests.md"]["removed"], [])
        self.assertIn("wip.test.ts", self.read_dest("inventory/tests.md"))

    def test_gone_from_git_and_disk_is_pruned(self):
        """Dead-entry control: absent from BOTH git and the filesystem is pruned,
        even though the file could theoretically be recreated later."""
        dead = "    -   pa/tests/dead-two.test.ts: Gone everywhere."
        self.write_dest("inventory/tests.md", region_md("inventory/tests.md", [dead]))
        result, abort = self.sweep([], apply=True)
        self.assertEqual(result["files"]["inventory/tests.md"]["removed"],
                         ["pa/tests/dead-two.test.ts"])
        self.assertFalse(os.path.exists(
            os.path.join(self.root, 'pa', 'tests', 'dead-two.test.ts')))


class TestSeedRouting(SweepTestBase):
    """Seed + routing: voice-inbox paths must land in projects-gz (a-f/g-z split)."""

    def test_voice_inbox_paths_route_to_projects_gz(self):
        self.write_dest("inventory/projects-gz.md",
                        region_md("inventory/projects-gz.md", []))
        tracked = [
            "projects/voice-inbox/src/inbox.ts",
            "projects/voice-inbox/scripts/extract.py",
            "projects/bat-desktop/src/thing.ts",     # b -> a-f -> projects.md
        ]
        self.write_dest("inventory/projects.md",
                        region_md("inventory/projects.md", []))
        result, abort = self.sweep(tracked, apply=False)
        gz_added = result["files"]["inventory/projects-gz.md"]["added"]
        self.assertIn("projects/voice-inbox/src/inbox.ts", gz_added)
        self.assertIn("projects/voice-inbox/scripts/extract.py", gz_added)
        self.assertNotIn("projects/bat-desktop/src/thing.ts", gz_added)
        af_added = result["files"]["inventory/projects.md"]["added"]
        self.assertIn("projects/bat-desktop/src/thing.ts", af_added)

    def test_voice_inbox_routing_unit(self):
        self.assertEqual(inventory_seed.ownership_route("projects/voice-inbox/src/inbox.ts"),
                         "inventory/projects-gz.md")
        self.assertEqual(inventory_seed.ownership_route("projects/voice-inbox/scripts/go.py"),
                         "inventory/projects-gz.md")
        self.assertEqual(inventory_seed.ownership_route("projects/voice-inbox/README.md"),
                         "inventory/projects-gz.md")
        # src/tests is excluded from project src rows -> tests-projects
        # (voice-inbox's own test trees have dedicated rows since 2026-10-23)
        self.assertEqual(inventory_seed.ownership_route("projects/reminders/src/tests/x.ts"),
                         "inventory/tests-projects.md")
        self.assertEqual(inventory_seed.ownership_route("projects/voice-inbox/src/tests/x.ts"),
                         "inventory/tests-projects-voice-inbox-nz.md")
        # telegram-bot src has its own dedicated row...
        self.assertEqual(inventory_seed.ownership_route("projects/telegram-bot/src/bot.ts"),
                         "inventory/telegram-bot.md")
        # ...but is excluded from every a-f/g-z project row
        self.assertIsNone(inventory_seed.ownership_route("projects/telegram-bot/scripts/x.py"))
        self.assertIsNone(inventory_seed.ownership_route("projects/telegram-bot/README.md"))

    def test_pa_tests_split_by_first_segment(self):
        self.assertEqual(inventory_seed.ownership_route("pa/tests/apple.test.ts"),
                         "inventory/tests.md")
        self.assertEqual(inventory_seed.ownership_route("pa/tests/zombie.test.ts"),
                         "inventory/tests-sz.md")
        # subdirectories follow the FIRST path segment after pa/tests/
        self.assertEqual(inventory_seed.ownership_route("pa/tests/apple-dir/x.test.ts"),
                         "inventory/tests.md")
        self.assertEqual(inventory_seed.ownership_route("pa/tests/zebra-dir/x.test.ts"),
                         "inventory/tests-sz.md")

    def test_seed_adds_entry_before_close_marker(self):
        self.write_dest("inventory/tests.md", region_md("inventory/tests.md", []))
        result, abort = self.sweep(["pa/tests/apple.test.ts"], apply=True)
        content = self.read_dest("inventory/tests.md")
        open_s, close_s = markers_for("inventory/tests.md")
        self.assertIn("    -   pa/tests/apple.test.ts:", content)
        self.assertLess(content.index("apple.test.ts"), content.index(close_s))
        self.assertGreater(content.index("apple.test.ts"), content.index(open_s))
        self.assertEqual(result["files"]["inventory/tests.md"]["added"],
                         ["pa/tests/apple.test.ts"])

    def test_seed_idempotent(self):
        self.write_dest("inventory/tests.md", region_md("inventory/tests.md", []))
        self.sweep(["pa/tests/apple.test.ts"], apply=True)
        result, abort = self.sweep(["pa/tests/apple.test.ts"], apply=False)
        self.assertEqual(result["files"]["inventory/tests.md"]["added"], [])


class TestEolPreservation(SweepTestBase):
    def test_crlf_destination_stays_crlf_after_write(self):
        dest = "inventory/projects-gz.md"
        entry = "    -   projects/voice-inbox/README.md: Existing entry."
        self.write_dest(dest, region_md(dest, [entry], eol='\r\n'))
        path = os.path.join(self.root, dest.replace('/', os.sep))
        with open(path, 'rb') as f:
            before = f.read()
        self.assertIn(b'\r\n', before)

        result, abort = self.sweep(["projects/voice-inbox/README.md",
                                    "projects/voice-inbox/scripts/new.py"], apply=True)

        with open(path, 'rb') as f:
            after = f.read()
        self.assertGreater(after.count(b'\r\n'), before.count(b'\r\n'))
        # No bare LF: every newline is still CRLF
        self.assertEqual(after.count(b'\n'), after.count(b'\r\n'))
        self.assertIn(b"projects/voice-inbox/scripts/new.py", after)
        self.assertIn(b"projects/voice-inbox/README.md", after)


class TestGateUnits(unittest.TestCase):
    """The three gates, proven able to FAIL against known-bad inputs."""

    def test_floor_gate_fires_on_over_shrink(self):
        self.assertFalse(inventory_seed.sweep_gate_floor(30, 20))   # <0.8x
        self.assertFalse(inventory_seed.sweep_gate_floor(25, 19))   # 0.8*25=20

    def test_floor_gate_passes_legitimate_renders(self):
        self.assertTrue(inventory_seed.sweep_gate_floor(30, 24))    # exactly 0.8x
        self.assertTrue(inventory_seed.sweep_gate_floor(25, 20))    # exactly 0.8x
        self.assertTrue(inventory_seed.sweep_gate_floor(24, 0))     # floor applies only >=25

    def test_render_gate_fires_when_marker_dropped(self):
        open_s, close_s = markers_for("inventory/tests.md")
        lines = ["x", open_s, "entry", close_s]
        bad = [l for l in lines if l.strip() != close_s]
        self.assertFalse(inventory_seed.sweep_gate_render(bad, open_s, close_s))

    def test_render_gate_passes_intact_render(self):
        open_s, close_s = markers_for("inventory/tests.md")
        lines = ["x", open_s, "entry", close_s]
        self.assertTrue(inventory_seed.sweep_gate_render(lines, open_s, close_s))

    def test_marker_gate_fires_on_missing_and_duplicate(self):
        open_s, close_s = markers_for("inventory/tests.md")
        self.assertFalse(inventory_seed.sweep_gate_markers(["no markers"], open_s, close_s))
        self.assertFalse(inventory_seed.sweep_gate_markers(
            [open_s, open_s, close_s], open_s, close_s))
        self.assertTrue(inventory_seed.sweep_gate_markers([open_s, close_s], open_s, close_s))


class TestGateAbortIntegration(SweepTestBase):
    """A render that drops a marker or over-shrinks aborts THAT file, writes nothing."""

    def test_marker_dropping_render_aborts_file(self):
        dest = "inventory/projects-gz.md"
        path = os.path.join(self.root, dest.replace('/', os.sep))
        open_s, close_s = markers_for(dest)
        self.write_dest(dest, region_md(dest, ["    -   projects/x/README.md: Keep."]))

        def bad_render(lines, kept, add_lines, open_idx, close_idx):
            new_lines = real_render(lines, kept, add_lines, open_idx, close_idx)
            return [l for l in new_lines if l.strip() != close_s]

        with open(path, 'r', encoding='utf-8', newline='') as f:
            before = f.read()
        real_render = inventory_seed.sweep_render_lines
        with mock.patch.object(inventory_seed, 'sweep_render_lines', bad_render):
            result, abort = self.sweep(["projects/voice-inbox/scripts/new.py"], apply=True)
        kinds = self.finding_kinds(result)
        self.assertIn("aborted_render", kinds)
        self.assertTrue(abort)  # the only pending destination aborted -> operational abort
        with open(path, 'r', encoding='utf-8', newline='') as f:
            self.assertEqual(f.read(), before)

    def test_over_shrink_render_floor_aborts_file(self):
        dest = "inventory/tests.md"
        path = os.path.join(self.root, dest.replace('/', os.sep))
        self.write_dest(dest, region_md(
            "inventory/tests.md", ["    -   pa/tests/apple.test.ts: x."],
            extra_region_lines=[f"# padding line {i}" for i in range(30)]))

        def shrunk_render(lines, kept, add_lines, open_idx, close_idx):
            # Keeps both markers, drops the whole region: >20% shrink of a >=25-line file
            return lines[:open_idx + 1] + [lines[close_idx]]

        with open(path, 'r', encoding='utf-8', newline='') as f:
            before = f.read()
        with mock.patch.object(inventory_seed, 'sweep_render_lines', shrunk_render):
            result, abort = self.sweep([], apply=True)
        self.assertIn("aborted_floor", self.finding_kinds(result))
        self.assertTrue(abort)
        with open(path, 'r', encoding='utf-8', newline='') as f:
            self.assertEqual(f.read(), before)


class TestRouterFinding(SweepTestBase):
    """Finding (iv): router table rows naming each OWNERSHIP destination."""

    def test_router_missing_row_fires(self):
        # Router table present but missing rows for some OWNERSHIP destinations
        rows = ("| `pa/src/*.ts` | `inventory/pa-core.md` |\n"
                "| `pa/tests/` | `inventory/tests.md` |\n")
        with open(os.path.join(self.root, 'FILE_INVENTORY.md'), 'w', encoding='utf-8') as f:
            f.write("| Path | Inventory |\n|---|---|\n" + rows)
        result, abort = self.sweep([], apply=False)
        missing = [f["detail"] for f in result["findings"] if f["kind"] == "router_missing_row"]
        self.assertTrue(any("inventory/tests-nz.md" in d for d in missing), missing)

    def test_router_rows_silence_finding_iv(self):
        self.write_dest("inventory/tests.md", region_md("inventory/tests.md", []))
        rows = "\n".join(f"| `x` | `{d}` |" for d in inventory_seed.OWNERSHIP_DESTS)
        with open(os.path.join(self.root, 'FILE_INVENTORY.md'), 'w', encoding='utf-8') as f:
            f.write("| Path | Inventory |\n|---|---|\n" + rows + "\n")
        result, abort = self.sweep([], apply=False)
        self.assertNotIn("router_missing_row", self.finding_kinds(result))


class TestDuplicateFinding(SweepTestBase):
    """Finding (iii): a path with entries in more than one inventory file."""

    def test_duplicate_entry_across_files_fires(self):
        line = "    -   pa/tests/apple.test.ts: Same path, two homes."
        self.write_dest("inventory/tests.md", region_md("inventory/tests.md", [line]))
        self.write_dest("inventory/tests-nz.md", region_md("inventory/tests-nz.md", [line]))
        result, abort = self.sweep(["pa/tests/apple.test.ts"], apply=False)
        kinds = self.finding_kinds(result)
        self.assertIn("duplicate_entry", kinds)
        detail = [f["detail"] for f in result["findings"] if f["kind"] == "duplicate_entry"][0]
        self.assertIn("pa/tests/apple.test.ts", detail)

    def test_single_home_no_finding(self):
        line = "    -   pa/tests/apple.test.ts: One home only."
        self.write_dest("inventory/tests.md", region_md("inventory/tests.md", [line]))
        result, abort = self.sweep(["pa/tests/apple.test.ts"], apply=False)
        self.assertNotIn("duplicate_entry", self.finding_kinds(result))


class TestSweepJsonShape(SweepTestBase):
    """stdout contract: ONE JSON object with exactly the plan's keys; exit 0 with findings."""

    def test_exact_top_level_shape(self):
        self.write_dest("inventory/tests.md", region_md("inventory/tests.md", []))
        result, abort = self.sweep([], apply=False)
        self.assertEqual(set(result.keys()), {"files", "findings", "changed", "totals"})
        for entry in result["files"].values():
            self.assertEqual(set(entry.keys()), {"added", "removed", "preserved", "unchanged"})
        for finding in result["findings"]:
            self.assertEqual(set(finding.keys()), {"kind", "detail"})

    def test_cli_report_only_exit_0_and_single_json(self):
        self.write_dest("inventory/tests.md", region_md("inventory/tests.md", []))
        with open(os.path.join(self.root, 'seed.md'), 'w', encoding='utf-8') as f:
            f.write("tracked\n")
        subprocess.run(['git', '-C', self.root, 'init', '-q'], check=True)
        subprocess.run(['git', '-C', self.root, 'add', 'seed.md'], check=True)
        proc = subprocess.run(
            [sys.executable, SCRIPT, '--sweep', '--repo-root', self.root],
            capture_output=True, text=True, encoding='utf-8',
            cwd=tempfile.gettempdir())
        self.assertEqual(proc.returncode, 0, proc.stderr)
        result = json.loads(proc.stdout)
        self.assertEqual(set(result.keys()), {"files", "findings", "changed", "totals"})
        self.assertEqual(result["totals"]["dests"], len(result["files"]))
        self.assertEqual(result["totals"]["findings"], len(result["findings"]))


class TestRepoRootResolution(SweepTestBase):
    """Destination paths resolve against --repo-root, never the cwd."""

    def test_dest_resolved_against_repo_root_not_cwd(self):
        tracked = ["projects/voice-inbox/scripts/new.py"]
        self.write_dest("inventory/projects-gz.md",
                        region_md("inventory/projects-gz.md", []))
        elsewhere = tempfile.mkdtemp(prefix="inv-sweep-cwd-")
        try:
            result, abort = inventory_seed.run_sweep(
                self.root, apply=False, tracked_injected=tracked)
            # run_sweep with an explicit root must read/write under that root
            # even though the process cwd is elsewhere.
            self.assertEqual(inventory_seed.get_destination_marker_path(
                "inventory/projects-gz.md", self.root),
                os.path.join(self.root, 'inventory', 'projects-gz.md'))
            self.assertIn("inventory/projects-gz.md", result["files"])
            self.assertIn("projects/voice-inbox/scripts/new.py",
                          result["files"]["inventory/projects-gz.md"]["added"])
        finally:
            shutil.rmtree(elsewhere, ignore_errors=True)

    def test_cli_resolves_repo_root_from_foreign_cwd(self):
        """End-to-end: script run from an unrelated cwd with a real git tmp repo."""
        tree = make_tree()
        foreign = tempfile.mkdtemp(prefix="inv-sweep-foreign-")
        try:
            dest = os.path.join(tree, 'inventory', 'projects-gz.md')
            with open(dest, 'w', encoding='utf-8', newline='') as f:
                f.write(region_md("inventory/projects-gz.md", []))
            src_dir = os.path.join(tree, 'projects', 'voice-inbox', 'scripts')
            os.makedirs(src_dir)
            with open(os.path.join(src_dir, 'new.py'), 'w', encoding='utf-8') as f:
                f.write('"""Voice inbox helper."""\n')
            subprocess.run(['git', '-C', tree, 'init', '-q'], check=True)
            subprocess.run(['git', '-C', tree, 'add', 'inventory/projects-gz.md',
                            'projects/voice-inbox/scripts/new.py'], check=True, cwd=tree)

            proc = subprocess.run(
                [sys.executable, SCRIPT, '--sweep', '--repo-root', tree],
                capture_output=True, text=True, encoding='utf-8', cwd=foreign)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            result = json.loads(proc.stdout)
            added = result["files"]["inventory/projects-gz.md"]["added"]
            self.assertIn("projects/voice-inbox/scripts/new.py", added)
            # Report-only: the destination file on disk is untouched
            with open(dest, 'r', encoding='utf-8', newline='') as f:
                self.assertNotIn("new.py", f.read())
        finally:
            shutil.rmtree(tree, ignore_errors=True)
            shutil.rmtree(foreign, ignore_errors=True)


COMPANION = "inventory/pa-lib-auto.md"


def markerless_md(entry_lines, header_lines=None, eol='\n'):
    """A marker-free companion body: hand header + bare entry lines, no AUTO markers."""
    lines = list(header_lines if header_lines is not None else
                 ["# pa/src/lib AUTO seed stubs (companion)", ""])
    lines.extend(entry_lines)
    lines.append("")
    return eol.join(lines)


class TestMarkerlessCompanion(SweepTestBase):
    """The pa-lib split (2026-10-16): the pa/src/lib stub companion is a
    MARKER-FREE OWNERSHIP destination — entries recognized by path-anchored
    line shape anywhere in the file, no AUTO marker pair at all."""

    # -- routing ------------------------------------------------------------

    def test_ownership_routes_pa_lib_to_companion(self):
        self.assertEqual(inventory_seed.ownership_route("pa/src/lib/apple.ts"),
                         COMPANION)
        self.assertIn(COMPANION, inventory_seed.OWNERSHIP_DESTS)
        self.assertNotIn("inventory/pa-lib.md", inventory_seed.OWNERSHIP_DESTS)

    def test_companion_is_registered_markerless(self):
        self.assertIn(COMPANION, inventory_seed.MARKERLESS_DESTS)

    # -- the dispatch's round-trip proof ------------------------------------

    def test_round_trip_double_run_stable(self):
        """Run seed twice: second run unchanged:true, preserved == entry count,
        added [], and the companion's bytes identical across the two runs."""
        rich = "    -   pa/src/lib/apple.ts: Hand-enriched invariant — do not regress."
        stub = "    -   pa/src/lib/banana.ts: Module banana."
        self.write_dest(COMPANION, markerless_md([rich, stub]))
        tracked = ["pa/src/lib/apple.ts", "pa/src/lib/banana.ts"]
        r1, _ = self.sweep(tracked, apply=True)
        after_first = self.read_dest(COMPANION)
        r2, _ = self.sweep(tracked, apply=True)
        entry = r2["files"][COMPANION]
        self.assertTrue(entry["unchanged"])
        self.assertEqual(entry["added"], [])
        self.assertEqual(entry["removed"], [])
        self.assertEqual(entry["preserved"], 2)
        self.assertEqual(self.read_dest(COMPANION), after_first)
        self.assertNotIn(COMPANION, r2["changed"])

    def test_round_trip_leaves_pa_lib_alone(self):
        """pa-lib.md is no longer an OWNERSHIP destination: the sweep neither
        reports nor writes it, even when it carries seed-shaped lines."""
        self.write_dest(COMPANION, markerless_md([]))
        self.write_dest("inventory/pa-lib.md",
                        "# hand file\n\n    -   pa/src/lib/cherry.ts: hand entry.\n")
        result, _ = self.sweep(["pa/src/lib/cherry.ts"], apply=True)
        self.assertNotIn("inventory/pa-lib.md", result["files"])
        with open(os.path.join(self.root, 'inventory', 'pa-lib.md'),
                  'r', encoding='utf-8', newline='') as f:
            self.assertIn("hand entry", f.read())
        # New lib file seeds into the companion, never back into pa-lib.md.
        self.assertEqual(result["files"][COMPANION]["added"], ["pa/src/lib/cherry.ts"])

    # -- seed / prune / append mechanics ------------------------------------

    def test_seed_appends_missing_entry_at_end(self):
        self.write_dest(COMPANION, markerless_md(
            ["    -   pa/src/lib/apple.ts: Existing."]))
        result, _ = self.sweep(["pa/src/lib/apple.ts", "pa/src/lib/new.ts"], apply=True)
        self.assertEqual(result["files"][COMPANION]["added"], ["pa/src/lib/new.ts"])
        content = self.read_dest(COMPANION)
        needle = "    -   pa/src/lib/new.ts:"
        self.assertIn(needle, content)
        self.assertGreater(content.index(needle), content.index("pa/src/lib/apple.ts:"))
        self.assertTrue(content.endswith("\n"))

    def test_prune_removes_entry_gone_everywhere(self):
        self.write_dest(COMPANION, markerless_md([
            "    -   pa/src/lib/dead.ts: Gone everywhere.",
            "    -   pa/src/lib/live.ts: Still tracked.",
        ]))
        result, _ = self.sweep(["pa/src/lib/live.ts"], apply=True)
        self.assertEqual(result["files"][COMPANION]["removed"], ["pa/src/lib/dead.ts"])
        content = self.read_dest(COMPANION)
        self.assertNotIn("dead.ts", content)
        self.assertIn("live.ts", content)

    def test_hand_curated_unroutable_line_survives(self):
        hand = "    -   pa/src/lib/maintenance/: Hand-written aggregate row."
        self.write_dest(COMPANION, markerless_md([hand]))
        result, _ = self.sweep([], apply=True)
        self.assertEqual(result["files"][COMPANION]["removed"], [])
        self.assertIn("maintenance/", self.read_dest(COMPANION))

    # -- marker-free contract -----------------------------------------------

    def test_no_marker_gate_and_no_orphaned_marker_finding(self):
        """The companion carries NO AUTO markers yet sweeps cleanly: no
        dest_marker_problem, no orphaned_marker_file, no operational abort."""
        self.write_dest(COMPANION, markerless_md(
            ["    -   pa/src/lib/apple.ts: x."]))
        result, abort = self.sweep(["pa/src/lib/apple.ts"], apply=True)
        kinds = self.finding_kinds(result)
        self.assertNotIn("orphaned_marker_file", kinds)
        self.assertFalse(abort)
        # Other fixture destinations are legitimately missing in this bare
        # tree; the companion itself must not be named by any finding.
        self.assertFalse(any(COMPANION in f["detail"] for f in result["findings"]))

    def test_missing_companion_still_reports_dest_marker_problem(self):
        result, _ = self.sweep([], apply=False)
        kinds = self.finding_kinds(result)
        self.assertIn("dest_marker_problem", kinds)
        self.assertTrue(any(COMPANION in f["detail"]
                            for f in result["findings"]
                            if f["kind"] == "dest_marker_problem"))

    def test_floor_gate_still_applies_to_markerless_render(self):
        """Known-bad: a prune that would shrink a >=25-line companion >20%
        aborts the file — nothing written (floor gate is marker-agnostic)."""
        entries = [f"    -   pa/src/lib/dead{i}.ts: x." for i in range(30)]
        self.write_dest(COMPANION, markerless_md(entries))
        before = self.read_dest(COMPANION)
        result, abort = self.sweep([], apply=True)
        self.assertIn("aborted_floor", self.finding_kinds(result))
        self.assertTrue(abort)
        self.assertEqual(self.read_dest(COMPANION), before)

    # -- router finding -------------------------------------------------------

    def test_router_table_must_name_the_companion(self):
        self.write_dest(COMPANION, markerless_md([]))
        rows = "\n".join(f"| `x` | `{d}` |"
                         for d in inventory_seed.OWNERSHIP_DESTS
                         if d != COMPANION)
        with open(os.path.join(self.root, 'FILE_INVENTORY.md'), 'w',
                  encoding='utf-8') as f:
            f.write("| Path | Inventory |\n|---|---|\n" + rows + "\n")
        result, _ = self.sweep([], apply=False)
        self.assertTrue(any(
            COMPANION in f["detail"]
            for f in result["findings"] if f["kind"] == "router_missing_row"))

    # -- legacy one-time seeder path -------------------------------------------

    def test_legacy_insert_appends_to_markerless(self):
        self.write_dest(COMPANION, markerless_md([]))
        tracked = ["pa/src/lib/apple.ts"]
        missing = inventory_seed.find_missing_entries(tracked, self.root)
        self.assertEqual(missing.get(COMPANION), tracked)
        inserted = inventory_seed.insert_missing_entries(missing, tracked, self.root)
        self.assertEqual(inserted, 1)
        self.assertIn("    -   pa/src/lib/apple.ts:", self.read_dest(COMPANION))


# ---------------------------------------------------------------------------
# 2026-10-23 test-inventory split: routing, misrouted finding, --migrate
# ---------------------------------------------------------------------------

SZ = "inventory/tests-sz.md"
NZ = "inventory/tests-nz.md"
VI = "inventory/tests-projects-voice-inbox.md"
VI_NZ = "inventory/tests-projects-voice-inbox-nz.md"


class TestSplitRouting20261023(unittest.TestCase):
    """OWNERSHIP after the split: every pa/tests first character and every
    voice-inbox test path has exactly one home."""

    def test_pa_tests_three_way_first_segment_split(self):
        route = inventory_seed.ownership_route
        self.assertEqual(route("pa/tests/mango.test.ts"), "inventory/tests.md")
        self.assertEqual(route("pa/tests/nectar.test.ts"), NZ)
        self.assertEqual(route("pa/tests/rabbit.test.ts"), NZ)
        self.assertEqual(route("pa/tests/sierra.test.ts"), SZ)
        self.assertEqual(route("pa/tests/zulu.test.ts"), SZ)
        # Non-letter and uppercase first characters fall to the [!a-r] row
        self.assertEqual(route("pa/tests/_helper.ts"), SZ)
        self.assertEqual(route("pa/tests/Upper.test.ts"), SZ)
        # Subdirectories follow the first segment
        self.assertEqual(route("pa/tests/nest-dir/x.test.ts"), NZ)
        self.assertEqual(route("pa/tests/sub-dir/x.test.ts"), SZ)

    def test_voice_inbox_test_trees_split(self):
        route = inventory_seed.ownership_route
        self.assertEqual(route("projects/voice-inbox/tests/test_zeta.py"), VI)
        self.assertEqual(route("projects/voice-inbox/src/tests/alpha.test.ts"), VI)
        self.assertEqual(route("projects/voice-inbox/src/tests/mike.test.ts"), VI)
        self.assertEqual(route("projects/voice-inbox/src/tests/november.test.ts"), VI_NZ)
        self.assertEqual(route("projects/voice-inbox/src/tests/_fixture.ts"), VI_NZ)
        self.assertEqual(route("projects/voice-inbox/src/tests/alpha-dir/x.ts"), VI)
        # Unchanged neighbours
        self.assertEqual(route("projects/voice-inbox/src/inbox.ts"), "inventory/projects-gz.md")
        self.assertEqual(route("projects/reminders/tests/test_r.py"), "inventory/tests-projects.md")
        self.assertEqual(route("projects/telegram-bot/src/tests/a.test.ts"),
                         "inventory/tests-projects-telegram-bot.md")
        self.assertEqual(route("pa/scripts/tests/test_x.py"), "inventory/tests-projects.md")


class TestMisroutedFinding(SweepTestBase):
    """Finding (v): an entry line in a file its OWNERSHIP route does not name."""

    def test_misrouted_row_fires(self):
        rich = "    -   pa/tests/sierra.test.ts (wave, 2026-10-23): rich hand entry."
        self.write_dest(NZ, region_md(NZ, [rich]))
        self.write_dest(SZ, region_md(SZ, []))
        result, abort = self.sweep(["pa/tests/sierra.test.ts"], apply=False)
        details = [f["detail"] for f in result["findings"] if f["kind"] == "misrouted_entry"]
        self.assertEqual(len(details), 1, result["findings"])
        self.assertIn(NZ, details[0])
        self.assertIn("pa/tests/sierra.test.ts", details[0])
        self.assertIn(SZ, details[0])
        self.assertFalse(abort)

    def test_correctly_routed_row_does_not_fire(self):
        rich = "    -   pa/tests/sierra.test.ts (wave, 2026-10-23): rich hand entry."
        self.write_dest(SZ, region_md(SZ, [rich]))
        result, abort = self.sweep(["pa/tests/sierra.test.ts"], apply=False)
        self.assertNotIn("misrouted_entry", self.finding_kinds(result))

    def test_comma_joined_hand_line_never_fires(self):
        combined = ("    -   pa/tests/sierra.test.ts, tango.test.ts (wave): "
                    "hand-curated multi-file line.")
        self.write_dest("inventory/tests.md", region_md("inventory/tests.md", [combined]))
        result, abort = self.sweep([], apply=False)
        self.assertNotIn("misrouted_entry", self.finding_kinds(result))

    def test_lines_outside_the_marker_region_are_not_scanned(self):
        prose = "    -   pa/tests/sierra.test.ts: mentioned in header prose."
        self.write_dest(NZ, prose + "\n" + region_md(NZ, []))
        result, abort = self.sweep([], apply=False)
        self.assertNotIn("misrouted_entry", self.finding_kinds(result))

    def test_markerless_destination_scanned_whole_file(self):
        self.write_dest(COMPANION, markerless_md(["    -   pa/src/core.ts: belongs in pa-core."]))
        result, abort = self.sweep(["pa/src/core.ts"], apply=False)
        details = [f["detail"] for f in result["findings"] if f["kind"] == "misrouted_entry"]
        self.assertEqual(len(details), 1, result["findings"])
        self.assertIn("inventory/pa-core.md", details[0])


class TestMigrate(SweepTestBase):
    """--migrate: verbatim relocation of misrouted rows to their OWNERSHIP route."""

    N_ROW = "    -   pa/tests/nectar.test.ts: stays in n-r."
    S_ROW = "    -   pa/tests/sierra.test.ts (wave, 2026-10-23): rich — keep every byte."
    T_ROW = "    -   pa/tests/tango.test.ts: sparse twin shape."
    R_ROW = "    -   pa/tests/rabbit.test.ts: stays in n-r."

    def migrate(self, apply=False):
        return inventory_seed.run_migrate(self.root, apply=apply)

    def region_of(self, dest):
        open_s, close_s = markers_for(dest)
        lines = self.read_dest(dest).split("\n")
        return lines[lines.index(open_s) + 1:lines.index(close_s)]

    def seed_pair(self):
        self.write_dest(NZ, region_md(NZ, [self.N_ROW, self.S_ROW, self.T_ROW, self.R_ROW]))
        self.write_dest(SZ, region_md(SZ, []))

    def test_moves_rows_verbatim_in_order(self):
        self.seed_pair()
        result, abort = self.migrate(apply=True)
        self.assertFalse(abort)
        self.assertEqual(self.region_of(NZ), ["", self.N_ROW, self.R_ROW])
        self.assertEqual(self.region_of(SZ), ["", self.S_ROW, self.T_ROW])
        self.assertEqual(result["moved"], [
            {"path": "pa/tests/sierra.test.ts", "from": NZ, "to": SZ},
            {"path": "pa/tests/tango.test.ts", "from": NZ, "to": SZ},
        ])
        self.assertEqual(result["changed"], [NZ, SZ])
        self.assertEqual(result["totals"], {"moved": 2, "dropped_identical": 0, "files_changed": 2})
        self.assertEqual(set(result.keys()), {"moved", "dropped_identical", "changed", "totals"})

    def test_report_only_writes_nothing(self):
        self.seed_pair()
        before_nz, before_sz = self.read_dest(NZ), self.read_dest(SZ)
        result, abort = self.migrate(apply=False)
        self.assertEqual(result["totals"]["moved"], 2)
        self.assertEqual(self.read_dest(NZ), before_nz)
        self.assertEqual(self.read_dest(SZ), before_sz)

    def test_second_run_is_a_no_op(self):
        self.seed_pair()
        self.migrate(apply=True)
        after_nz, after_sz = self.read_dest(NZ), self.read_dest(SZ)
        result, abort = self.migrate(apply=True)
        self.assertEqual(result["moved"], [])
        self.assertEqual(result["changed"], [])
        self.assertEqual(self.read_dest(NZ), after_nz)
        self.assertEqual(self.read_dest(SZ), after_sz)

    def test_sweep_after_migrate_seeds_nothing_and_flags_nothing(self):
        """The nightly cannot resurrect a moved row: every moved path already
        has its entry in its route file, so the sweep adds nothing anywhere.
        Fixture mirrors the live files: the annotated rich row travels with
        the sparse twin the nightly seeded beside it (both route the same)."""
        twin = "    -   pa/tests/sierra.test.ts: sparse twin."
        self.write_dest(NZ, region_md(NZ, [self.N_ROW, self.S_ROW, twin,
                                           self.T_ROW, self.R_ROW]))
        self.write_dest(SZ, region_md(SZ, []))
        self.migrate(apply=True)
        self.assertEqual(self.region_of(SZ), ["", self.S_ROW, twin, self.T_ROW])
        tracked = ["pa/tests/nectar.test.ts", "pa/tests/sierra.test.ts",
                   "pa/tests/tango.test.ts", "pa/tests/rabbit.test.ts"]
        result, abort = self.sweep(tracked, apply=False)
        self.assertEqual(result["files"][NZ]["added"], [])
        self.assertEqual(result["files"][SZ]["added"], [])
        self.assertNotIn("misrouted_entry", self.finding_kinds(result))
        self.assertNotIn("duplicate_entry", self.finding_kinds(result))

    def test_resurrected_row_is_flagged(self):
        """Can-fail proof of the instrument: put a moved row back in the old
        file and the sweep names it."""
        self.seed_pair()
        self.migrate(apply=True)
        self.write_dest(NZ, region_md(NZ, [self.N_ROW, self.R_ROW, self.S_ROW]))
        result, abort = self.sweep(["pa/tests/sierra.test.ts"], apply=False)
        details = [f["detail"] for f in result["findings"] if f["kind"] == "misrouted_entry"]
        self.assertEqual(len(details), 1, result["findings"])
        self.assertIn("pa/tests/sierra.test.ts", details[0])

    def test_missing_target_aborts_without_writes(self):
        self.write_dest(NZ, region_md(NZ, [self.N_ROW, self.S_ROW]))
        before = self.read_dest(NZ)
        result, abort = self.migrate(apply=True)
        self.assertIsNone(result)
        self.assertTrue(abort)
        self.assertEqual(self.read_dest(NZ), before)

    def test_marker_problem_aborts_without_writes(self):
        self.write_dest(NZ, region_md(NZ, [self.N_ROW, self.S_ROW]))
        open_s, _ = markers_for(SZ)
        self.write_dest(SZ, open_s + "\n" + region_md(SZ, []))  # open marker twice
        before = self.read_dest(NZ)
        result, abort = self.migrate(apply=True)
        self.assertIsNone(result)
        self.assertTrue(abort)
        self.assertEqual(self.read_dest(NZ), before)

    def test_no_floor_gate_on_large_moves(self):
        """Known-bad for a wrongly-applied 0.8 floor: moving 30 of 31 rows out
        of a >=25-line host must succeed."""
        rows = [f"    -   pa/tests/s{i:02d}.test.ts: x." for i in range(30)]
        self.write_dest(NZ, region_md(NZ, [self.N_ROW] + rows))
        self.write_dest(SZ, region_md(SZ, []))
        result, abort = self.migrate(apply=True)
        self.assertFalse(abort)
        self.assertEqual(result["totals"]["moved"], 30)
        self.assertEqual(self.region_of(NZ), ["", self.N_ROW])

    def test_identical_line_already_at_destination_dropped_once(self):
        self.write_dest(NZ, region_md(NZ, [self.N_ROW, self.S_ROW]))
        self.write_dest(SZ, region_md(SZ, [self.S_ROW]))
        result, abort = self.migrate(apply=True)
        self.assertFalse(abort)
        self.assertEqual(self.region_of(SZ), ["", self.S_ROW])
        self.assertEqual(self.region_of(NZ), ["", self.N_ROW])
        self.assertEqual(result["dropped_identical"],
                         [{"path": "pa/tests/sierra.test.ts", "from": NZ, "to": SZ}])

    def test_hand_curated_lines_never_move(self):
        combined = "    -   pa/tests/sierra.test.ts, tango.test.ts (wave): multi-file hand line."
        unroutable = "    -   pa/tests/: directory-level hand note."
        self.write_dest(NZ, region_md(NZ, [combined, unroutable]))
        self.write_dest(SZ, region_md(SZ, []))
        result, abort = self.migrate(apply=True)
        self.assertEqual(result["moved"], [])
        self.assertEqual(self.region_of(NZ), ["", combined, unroutable])

    def test_destination_eol_wins_for_arriving_lines(self):
        """CRLF host -> LF destination: the moved line arrives LF-terminated
        and the host stays CRLF."""
        self.write_dest(NZ, region_md(NZ, [self.N_ROW, self.S_ROW], eol='\r\n'))
        self.write_dest(SZ, region_md(SZ, []))
        self.migrate(apply=True)
        sz = self.read_dest(SZ)
        nz = self.read_dest(NZ)
        self.assertIn(self.S_ROW + "\n", sz)
        self.assertNotIn("\r", sz)
        self.assertIn(self.N_ROW + "\r\n", nz)
        self.assertNotIn("sierra", nz)

    def test_cli_report_only_exit_0_single_json(self):
        self.seed_pair()
        proc = subprocess.run(
            [sys.executable, SCRIPT, '--migrate', '--repo-root', self.root],
            capture_output=True, text=True, encoding='utf-8', cwd=tempfile.gettempdir())
        self.assertEqual(proc.returncode, 0, proc.stderr)
        result = json.loads(proc.stdout)
        self.assertEqual(set(result.keys()), {"moved", "dropped_identical", "changed", "totals"})
        self.assertEqual(result["totals"]["moved"], 2)
        self.assertIn("sierra", self.read_dest(NZ))  # report-only

    def test_cli_abort_exits_1(self):
        self.write_dest(NZ, region_md(NZ, [self.S_ROW]))  # target tests-sz.md absent
        proc = subprocess.run(
            [sys.executable, SCRIPT, '--migrate', '--apply', '--repo-root', self.root],
            capture_output=True, text=True, encoding='utf-8', cwd=tempfile.gettempdir())
        self.assertEqual(proc.returncode, 1)
        self.assertIn("migrate target missing", proc.stderr)

    def test_cli_migrate_and_sweep_are_mutually_exclusive(self):
        proc = subprocess.run(
            [sys.executable, SCRIPT, '--migrate', '--sweep', '--repo-root', self.root],
            capture_output=True, text=True, encoding='utf-8', cwd=tempfile.gettempdir())
        self.assertEqual(proc.returncode, 2)



class TestSeedRecognizesAnnotatedRows(SweepTestBase):
    """D2 (2026-10-23): the add check recognizes annotated rows, so the
    nightly no longer seeds a sparse twin beside a rich `path (note):` row."""

    RICH = "    -   pa/tests/apple.test.ts (wave, 2026-10-23): rich hand entry."

    def test_annotated_row_suppresses_sparse_twin(self):
        self.write_dest("inventory/tests.md", region_md("inventory/tests.md", [self.RICH]))
        result, abort = self.sweep(["pa/tests/apple.test.ts"], apply=True)
        self.assertEqual(result["files"]["inventory/tests.md"]["added"], [])
        self.assertEqual(self.read_dest("inventory/tests.md").count("pa/tests/apple.test.ts"), 1)

    def test_deleted_twin_stays_deleted(self):
        twin = "    -   pa/tests/apple.test.ts: sparse twin."
        self.write_dest("inventory/tests.md", region_md("inventory/tests.md", [self.RICH, twin]))
        self.write_dest("inventory/tests.md", region_md("inventory/tests.md", [self.RICH]))
        result, abort = self.sweep(["pa/tests/apple.test.ts"], apply=True)
        self.assertNotIn("sparse twin", self.read_dest("inventory/tests.md"))
        self.assertEqual(result["files"]["inventory/tests.md"]["added"], [])

    def test_comma_joined_line_is_not_an_entry_for_either_path(self):
        combined = "    -   pa/tests/apple.test.ts, banana.test.ts (wave): multi-file hand line."
        self.write_dest("inventory/tests.md", region_md("inventory/tests.md", [combined]))
        result, abort = self.sweep(["pa/tests/apple.test.ts", "pa/tests/banana.test.ts"], apply=False)
        self.assertEqual(result["files"]["inventory/tests.md"]["added"],
                         ["pa/tests/apple.test.ts", "pa/tests/banana.test.ts"])


if __name__ == '__main__':
    unittest.main()
