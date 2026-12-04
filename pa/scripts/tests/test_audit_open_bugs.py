"""
Tests for audit_open_bugs.py — deterministic staleness triage (BUG-AUDIT wave).

Uses unittest (CI contract — NOT pytest): the CI leg discovers this
directory with `python -m unittest discover`, which collects TestCase
classes only — the original pytest-style bare functions silently
contributed ZERO tests to the gate (per-file discover exited 5,
NO TESTS RAN). Mirrors test_apply_backlog_statuses.py (b08baad).

Covers:
- the parser: fixture md with 3 items (id/title/body, frag timestamp, priority
  token present and absent, body runs to the next item)
- each triage bucket (AUTO-STALE / FRESH / NEEDS-REVIEW) with INJECTED evidence
  providers — fixture file-existence and commit-age maps plus a fixture census,
  so no real git or live alert census is touched
- the glob: finds both open-bugs.md and a post-split open-bugs-<area>.md set
- path extraction hygiene: ~/.pa paths, URLs and non-repo fragments are never
  counted as cited files
"""

import json
import os
import sys
import tempfile
import time
import unittest
from datetime import datetime, timedelta, timezone

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
PA_SCRIPTS = os.path.abspath(os.path.join(SCRIPT_DIR, ".."))
sys.path.insert(0, PA_SCRIPTS)

import audit_open_bugs as aob  # noqa: E402

NOW = time.mktime(time.strptime("20261010000000", "%Y%m%d%H%M%S"))
DAY = 86400.0


# ---------------------------------------------------------------- helpers ----

def make_providers(exists, ages=None, families=None, now=NOW):
    return {
        "file_exists": lambda p: p in exists,
        "commit_age_days": lambda p: (ages or {}).get(p),
        "census_families": lambda: families,
        "now": lambda: now,
    }


def _iso_days_ago(days):
    # match_family ages families against REAL time.time() (not the injected
    # `now` provider), so recency fixtures must be relative — an absolute
    # lastSeen here time-bombed (passed at write time 2026-10-10, failed
    # 2026-11-02 once the fixture aged past FRESH_DAYS).
    return (datetime.now(timezone.utc) - timedelta(days=days)).strftime(
        "%Y-%m-%dT%H:%M:%S.000Z")


def make_item(item_id="AI-900", title="Something broke", body="pa/src/thing.ts is wrong",
              frag_epoch=None):
    return aob.BugItem(item_id=item_id, title=title, body=body, priority=None,
                       source_file="open-bugs.md", frag_epoch=frag_epoch)


FIXTURE_MD = """# Open Items

## Bugs

#### [AI-101] First item (P1)
Cites pa/src/alpha.ts and pa/src/beta.ts. Some narrative.
<!-- frag:20260901-120000-abc123 -->

#### [AI-102] Second item
No frag timestamp here. Mentions docs/gamma.md.

#### [AI-103] Third item (P0)
Cites a missing file pa/src/deleted.ts only.
<!-- frag:20260910-090000-def456 -->
"""


class TempDirTestCase(unittest.TestCase):
    """Per-test scratch dir (the pytest tmp_path fixture equivalent)."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="aob-test-")
        self.tmp = self._tmp.name
        self.addCleanup(self._tmp.cleanup)


# ----------------------------------------------------------------- parser ----

class ParserTest(unittest.TestCase):
    def test_parser_three_items_ids_titles_bodies(self):
        items = aob.parse_open_bugs(FIXTURE_MD, "open-bugs.md")
        self.assertEqual([i.item_id for i in items], ["AI-101", "AI-102", "AI-103"])
        self.assertTrue(items[0].title.startswith("First item"))
        self.assertIn("alpha.ts", items[0].body)
        # body stops at the next item header — no bleed-through
        self.assertNotIn("gamma.md", items[0].body)
        self.assertNotIn("alpha.ts", items[1].body)

    def test_parser_frag_and_priority_tokens(self):
        items = aob.parse_open_bugs(FIXTURE_MD, "open-bugs.md")
        self.assertEqual(items[0].priority, "P1")
        self.assertIsNone(items[1].priority)
        self.assertEqual(items[2].priority, "P0")
        self.assertIsNotNone(items[0].frag_epoch)
        self.assertIsNone(items[1].frag_epoch)
        expected = time.mktime(time.strptime("20260901120000", "%Y%m%d%H%M%S"))
        self.assertEqual(items[0].frag_epoch, expected)

    def test_parser_missing_file_is_not_an_item(self):
        # a '#### ' line that is not an [ID] item must not crash or become an item
        items = aob.parse_open_bugs("#### not an item\nbody\n", "open-bugs.md")
        self.assertEqual(items, [])


# -------------------------------------------------------------- path rules ---

class ExtractPathsTest(unittest.TestCase):
    def test_extract_paths_excludes_non_repo_shapes(self):
        item = make_item(body=(
            "Real: pa/src/thing.ts and docs/x.md. "
            "Ignored: ~/.pa/alert-census.json, https://example.com/a/b.ts, "
            "no-slash.md, .pa/relative.json, plans/2026-01-01-{A,B}.md trailing-brace"
        ))
        paths = aob.extract_cited_paths(item)
        self.assertIn("pa/src/thing.ts", paths)
        self.assertIn("docs/x.md", paths)
        self.assertFalse(any(p.startswith(".pa") for p in paths))
        self.assertFalse(any("example.com" in p for p in paths))
        self.assertFalse(any(p.endswith("-") for p in paths))


# ----------------------------------------------------------------- triage ----

class TriageTest(unittest.TestCase):
    def test_triage_auto_stale_majority_missing(self):
        item = make_item(body="uses pa/src/gone.ts and pa/src/also-gone.ts and docs/here.md")
        prov = make_providers(exists={"docs/here.md"}, ages={"docs/here.md": 400})
        bucket, reason, ev = aob.triage_item(item, prov)
        self.assertEqual(bucket, "AUTO-STALE")
        self.assertIn("missing", reason)
        self.assertEqual(ev.missing, ["pa/src/gone.ts", "pa/src/also-gone.ts"])

    def test_triage_auto_stale_family_silent_over_90d(self):
        item = make_item(title="Bot self restart loop", body="no paths at all here")
        fams = [{"family": "bot-self-restart", "lastSeen": "2026-05-01T00:00:00.000Z"}]
        prov = make_providers(exists=set(), families=fams)
        bucket, reason, _ = aob.triage_item(item, prov)
        self.assertEqual(bucket, "AUTO-STALE")
        self.assertIn("bot-self-restart", reason)

    def test_triage_fresh_family_seen_recently(self):
        item = make_item(title="Voice inbox stuck lane", body="nothing to cite")
        fams = [{"family": "voice-inbox-stuck", "lastSeen": _iso_days_ago(2)}]
        prov = make_providers(exists=set(), families=fams)
        bucket, reason, _ = aob.triage_item(item, prov)
        self.assertEqual(bucket, "FRESH")
        self.assertIn("voice-inbox-stuck", reason)

    def test_triage_fresh_all_cited_files_touched_recently(self):
        item = make_item(body="cites pa/src/fresh.ts and docs/fresh.md")
        prov = make_providers(
            exists={"pa/src/fresh.ts", "docs/fresh.md"},
            ages={"pa/src/fresh.ts": 2, "docs/fresh.md": 10},
        )
        bucket, reason, _ = aob.triage_item(item, prov)
        self.assertEqual(bucket, "FRESH")
        self.assertIn("touched", reason)

    def test_triage_fresh_requires_all_known_ages_not_some(self):
        # one cited file with UNKNOWN age defeats the FRESH-by-churn arm
        item = make_item(body="cites pa/src/fresh.ts and docs/untracked.md")
        prov = make_providers(
            exists={"pa/src/fresh.ts", "docs/untracked.md"},
            ages={"pa/src/fresh.ts": 2},  # untracked.md => None
        )
        bucket, _, _ = aob.triage_item(item, prov)
        self.assertEqual(bucket, "NEEDS-REVIEW")

    def test_triage_needs_review_old_but_present(self):
        item = make_item(body="cites pa/src/old.ts")
        prov = make_providers(exists={"pa/src/old.ts"}, ages={"pa/src/old.ts": 60})
        bucket, _, ev = aob.triage_item(item, prov)
        self.assertEqual(bucket, "NEEDS-REVIEW")
        self.assertEqual(ev.max_churn_days, 60)

    def test_triage_no_cited_files_no_family_is_needs_review(self):
        item = make_item(body="prose only, nothing actionable")
        prov = make_providers(exists=set())
        bucket, _, ev = aob.triage_item(item, prov)
        self.assertEqual(bucket, "NEEDS-REVIEW")
        self.assertEqual(ev.cited_total, 0)

    def test_triage_missing_census_is_unknown_not_stale(self):
        # census absent => family silence unknown => must NOT auto-stale on it
        item = make_item(body="prose only")
        prov = make_providers(exists=set(), families=None)
        bucket, _, ev = aob.triage_item(item, prov)
        self.assertEqual(bucket, "NEEDS-REVIEW")
        self.assertIsNone(ev.family)
        self.assertIsNone(ev.family_days)

    def test_triage_family_requires_all_tokens_single_token_insufficient(self):
        # a family whose tokens only partially appear must not match
        item = make_item(title="Reminder snooze reports success", body="add_reminder.py races")
        fams = [{"family": "bot-self-restart", "lastSeen": "2020-01-01T00:00:00.000Z"}]
        prov = make_providers(exists=set(), families=fams)
        bucket, _, ev = aob.triage_item(item, prov)
        self.assertEqual(bucket, "NEEDS-REVIEW")
        self.assertIsNone(ev.family)


# ------------------------------------------------------------------- glob ----

class GlobTest(TempDirTestCase):
    def test_glob_finds_monolith_and_split_area_files(self):
        backlog = os.path.join(self.tmp, "backlog")
        os.makedirs(backlog)
        for name in ("open-bugs.md", "open-bugs-bot.md", "open-bugs-voice.md"):
            with open(os.path.join(backlog, name), "w", encoding="utf-8") as fh:
                fh.write(FIXTURE_MD)
        found = aob.glob_backlog_files(self.tmp)
        # '-' sorts before '.', so the split-area files come first
        self.assertEqual([os.path.basename(f) for f in found], [
            "open-bugs-bot.md", "open-bugs-voice.md", "open-bugs.md",
        ])


class AuditEndToEndTest(unittest.TestCase):
    def test_audit_end_to_end_buckets_and_json_shape(self):
        items = aob.parse_open_bugs(FIXTURE_MD, "open-bugs.md")
        exists = {"pa/src/alpha.ts": True, "pa/src/beta.ts": True, "docs/gamma.md": True}
        ages = {"pa/src/alpha.ts": 30, "pa/src/beta.ts": 5, "docs/gamma.md": 100}
        prov = make_providers(exists=exists, ages=ages)
        results = aob.audit(items, prov)
        by_id = {r["id"]: r for r in results}
        self.assertEqual(by_id["AI-101"]["bucket"], "NEEDS-REVIEW")  # files exist, churn 30d
        self.assertEqual(by_id["AI-102"]["bucket"], "NEEDS-REVIEW")  # gamma.md churn 100d
        self.assertEqual(by_id["AI-103"]["bucket"], "AUTO-STALE")    # only cited file missing
        for r in results:
            self.assertGreaterEqual(set(r), {"id", "title", "bucket", "evidence", "detail", "source_file"})


class MainTest(TempDirTestCase):
    def test_main_writes_triage_json_and_never_backlog_items(self):
        backlog = os.path.join(self.tmp, "backlog")
        os.makedirs(backlog)
        src = os.path.join(backlog, "open-bugs.md")
        with open(src, "w", encoding="utf-8") as fh:
            fh.write(FIXTURE_MD)
        before = open(src, encoding="utf-8").read()
        # the two cited-and-existing files must EXIST for the churn/main path
        # (main() uses the real filesystem, not injected providers)
        os.makedirs(os.path.join(self.tmp, "pa", "src"))
        os.makedirs(os.path.join(self.tmp, "docs"))
        for rel in ("pa/src/alpha.ts", "pa/src/beta.ts", "docs/gamma.md"):
            with open(os.path.join(self.tmp, rel), "w", encoding="utf-8") as fh:
                fh.write("x\n")
        rc = aob.main(["--repo-root", self.tmp, "--census",
                       os.path.join(self.tmp, "no-census.json"), "--no-write"])
        self.assertEqual(rc, 0)
        self.assertEqual(open(src, encoding="utf-8").read(), before)  # item file untouched
        out = os.path.join(backlog, "bug-audit-triage.json")
        self.assertFalse(os.path.exists(out))  # --no-write suppresses the json too

        rc = aob.main(["--repo-root", self.tmp, "--census", os.path.join(self.tmp, "no-census.json")])
        self.assertEqual(rc, 0)
        self.assertEqual(open(src, encoding="utf-8").read(), before)  # write run also never touches item files
        doc = json.load(open(out, encoding="utf-8"))
        self.assertEqual(doc["version"], aob.TRIAGE_VERSION)
        self.assertEqual(doc["counts"].get("AUTO-STALE"), 1)
        self.assertEqual(len(doc["items"]), 3)


if __name__ == "__main__":
    unittest.main()
