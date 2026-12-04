import unittest
"""
Tests for weekly_digest.py — 2026-09-28 digest-simplify contract.

Tests cover:
- Fixture audit jsonl + maintenance/parked/census readers (hermetic tmp PA_HOME)
- compose_digest exact rendered strings: sections only with content, nested
  dedup-key prefix collapse, self-repair gloss, repeated-problem glossary,
  health lines, plain rules text, feature line, list cap, all-clear week
- [PA_KEYBOARD] envelope absent (retired 2026-11-18); the visible rules text stays plain
- Dedup key stable per week
"""

import json

import os

import re

import sys

import tempfile

from datetime import datetime, timezone, timedelta

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))

PA_SCRIPTS = os.path.abspath(os.path.join(SCRIPT_DIR, ".."))

sys.path.insert(0, PA_SCRIPTS)

import weekly_digest

# Jargon that must NEVER reach operator-visible output (spec global rules).
FORBIDDEN_TOKENS = (
    "SLO", "DLQ", "failover", "Failover", "self-improver", "Self-improver",
    "census", "Census", "families", "dedup", "hitl", "rollback-failed",
    "validation-failed", "parked skills",
)


def _iso_days_ago(days: int) -> str:
    """ISO timestamp exactly <days> days (plus an hour) ago, so _days_since
    lands on <days> despite microsecond drift."""
    ts = datetime.now(timezone.utc) - timedelta(days=days, hours=1)
    return ts.isoformat().replace("+00:00", "Z")


class _FakeCompletedProcess:
    """Minimal stand-in for subprocess.CompletedProcess, for injected runners."""
    def __init__(self, returncode, stdout, stderr=""):
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr


class TestWeeklyDigest(unittest.TestCase):
    def test_read_audit_trail(self):
        """Test reading and filtering audit trail by date."""
        # Create a temporary audit file
        with tempfile.NamedTemporaryFile(mode='w', suffix='.jsonl', delete=False) as f:
            audit_path = f.name

            # Write some test entries
            now = datetime.now(timezone.utc)
            old = now - timedelta(days=10)
            recent = now - timedelta(days=2)

            entries = [
                {"ts": old.isoformat().replace("+00:00", "Z"), "action": "applied", "draft": "old-fix"},
                {"ts": recent.isoformat().replace("+00:00", "Z"), "action": "applied", "draft": "recent-fix"},
                {"ts": now.isoformat().replace("+00:00", "Z"), "action": "rejected", "draft": "rejected-proposal"},
            ]
            for entry in entries:
                f.write(json.dumps(entry) + "\n")

        try:
            # Temporarily override PA_HOME
            old_pa_home = os.environ.get("PA_HOME")
            temp_dir = os.path.dirname(audit_path)
            os.environ["PA_HOME"] = temp_dir

            # Move the audit file to the right location
            import shutil
            target_path = os.path.join(temp_dir, "self-improver-audit.jsonl")
            shutil.copy(audit_path, target_path)

            # Read last 7 days - should exclude the old entry
            result = weekly_digest.read_audit_trail(days=7)

            assert len(result) == 2, f"Expected 2 recent entries, got {len(result)}"
            actions = [e.get("action") for e in result]
            assert "applied" in actions
            assert "rejected" in actions

            # Restore env
            if old_pa_home:
                os.environ["PA_HOME"] = old_pa_home
            else:
                os.environ.pop("PA_HOME", None)

        finally:
            os.unlink(audit_path)
            if os.path.exists(target_path):
                os.unlink(target_path)

    def test_group_by_action(self):
        """Test grouping audit entries by action."""
        entries = [
            {"action": "applied", "draft": "fix-1"},
            {"action": "rejected", "draft": "fix-2"},
            {"action": "applied", "draft": "fix-3"},
            {"action": "rolled_back", "draft": "fix-4"},
        ]

        result = weekly_digest.group_by_action(entries)

        assert "applied" in result
        assert len(result["applied"]) == 2
        assert "rejected" in result
        assert len(result["rejected"]) == 1
        assert "rolled_back" in result
        assert len(result["rolled_back"]) == 1

    def test_read_maintenance_state(self):
        """Test reading maintenance state for skips/sheds."""
        # Create a temporary maintenance-state file
        with tempfile.NamedTemporaryFile(mode='w', suffix='.json', delete=False) as f:
            state_path = f.name

            now = datetime.now(timezone.utc)
            recent_skip = now - timedelta(days=2)

            data = {
                "version": 1,
                "jobs": {
                    "test-job-1": {
                        "lastSkipAt": recent_skip.isoformat().replace("+00:00", "Z"),
                        "lastSkipReason": "dependency-missing",
                        "consecutiveFailures": 0
                    },
                    "test-job-2": {
                        "lastSkipAt": "2026-01-01T00:00:00Z",
                        "lastSkipReason": "not-due",  # Should be ignored
                        "consecutiveFailures": 0
                    },
                    "parked-job": {
                        "consecutiveFailures": 5,  # Should appear in shed
                        "lastOutcome": "failed"
                    }
                }
            }
            json.dump(data, f)

        try:
            # Temporarily override PA_HOME
            old_pa_home = os.environ.get("PA_HOME")
            temp_dir = os.path.dirname(state_path)
            os.environ["PA_HOME"] = temp_dir

            # Move the state file to the right location
            import shutil
            target_path = os.path.join(temp_dir, "maintenance-state.json")
            shutil.copy(state_path, target_path)

            result = weekly_digest.read_maintenance_state(days=7)

            assert len(result["skipped"]) == 1, f"Expected 1 skip, got {len(result['skipped'])}"
            assert result["skipped"][0]["job"] == "test-job-1"
            assert result["skipped"][0]["reason"] == "dependency-missing"

            assert len(result["shed"]) == 1, f"Expected 1 shed, got {len(result['shed'])}"
            assert result["shed"][0]["job"] == "parked-job"
            assert result["shed"][0]["consecutiveFailures"] == 5

            # Restore env
            if old_pa_home:
                os.environ["PA_HOME"] = old_pa_home
            else:
                os.environ.pop("PA_HOME", None)

        finally:
            os.unlink(state_path)
            if os.path.exists(target_path):
                os.unlink(target_path)

    def test_read_parked_skills(self):
        """Test reading parked skills from scheduler latest.json."""
        # Create a temporary scheduler latest.json file
        with tempfile.NamedTemporaryFile(mode='w', suffix='.json', delete=False) as f:
            latest_path = f.name

            data = {
                "version": 1,
                "jobs": {
                    "healthy-skill": {
                        "consecutiveFailures": 0,
                        "lastOutcome": "ran"
                    },
                    "parked-skill-1": {
                        "consecutiveFailures": 3,
                        "lastOutcome": "failed"
                    },
                    "parked-skill-2": {
                        "consecutiveFailures": 7,
                        "lastOutcome": "failed"
                    }
                }
            }
            json.dump(data, f)

        try:
            # Temporarily override PA_HOME
            old_pa_home = os.environ.get("PA_HOME")
            temp_dir = os.path.dirname(latest_path)
            os.environ["PA_HOME"] = temp_dir

            # Create scheduler directory and move the file
            scheduler_dir = os.path.join(temp_dir, "scheduler")
            os.makedirs(scheduler_dir, exist_ok=True)
            import shutil
            target_path = os.path.join(scheduler_dir, "latest.json")
            shutil.copy(latest_path, target_path)

            result = weekly_digest.read_parked_skills()

            assert len(result) == 2, f"Expected 2 parked skills, got {len(result)}"
            job_names = [item["job"] for item in result]
            assert "parked-skill-1" in job_names
            assert "parked-skill-2" in job_names
            assert "healthy-skill" not in job_names

            # Restore env
            if old_pa_home:
                os.environ["PA_HOME"] = old_pa_home
            else:
                os.environ.pop("PA_HOME", None)

        finally:
            os.unlink(latest_path)
            if os.path.exists(target_path):
                os.unlink(target_path)

    def test_router_decline_bullet_only_when_declines_happened(self):
        """Router-decline tally (2026-10-16): one plain Health bullet when the
        routing produced no judgment; silence otherwise. Plain language — the
        jargon words must never surface."""
        assert weekly_digest.router_decline_bullets(None) == []
        assert weekly_digest.router_decline_bullets({}) == []
        bullets = weekly_digest.router_decline_bullets({"timeout": 5, "unavailable": 2})
        assert len(bullets) == 1
        text = bullets[0]
        assert text.startswith("7 requests had to be placed without automatic routing this week")
        assert "the router was too slow x5" in text
        assert "the router was unavailable x2" in text
        single = weekly_digest.router_decline_bullets({"below-confidence": 1})
        assert single == [
            "1 request had to be placed without automatic routing this week "
            "(the router was not sure where they belong)."
        ]
        unknown = weekly_digest.router_decline_bullets({"mystery-word": 3})
        assert "(mystery-word)" in unknown[0], "an unknown cause renders as its own word"

        result = weekly_digest.compose_digest(
            [], {"skipped": [], "shed": []}, [],
            slo_line="svc:OK", rules_summary={"ok": True, "pending_rules": []},
            feature_count=0, router_declines={"timeout": 5},
        )
        assert "placed without automatic routing" in result
        quiet = weekly_digest.compose_digest(
            [], {"skipped": [], "shed": []}, [],
            slo_line="svc:OK", rules_summary={"ok": True, "pending_rules": []},
            feature_count=0, router_declines=None,
        )
        assert "placed without automatic routing" not in quiet

    def test_read_router_declines_tallies_the_ledger_and_fails_silent(self):
        """READ-ONLY sqlite tally over the real column; missing/unreadable
        ledger -> None (the bullet is omitted silently)."""
        import sqlite3

        with tempfile.TemporaryDirectory() as tmp:
            os.environ["PA_HOME"] = tmp
            try:
                # Missing ledger -> None.
                assert weekly_digest.read_router_declines(days=7) is None
                vi_dir = os.path.join(tmp, "voice-inbox")
                os.makedirs(vi_dir)
                db_path = os.path.join(vi_dir, "ledger.sqlite")
                conn = sqlite3.connect(db_path)
                conn.execute("CREATE TABLE tasks (task_id TEXT PRIMARY KEY, router_decline TEXT, created_at TEXT)")
                cutoff = weekly_digest.datetime.now(weekly_digest.timezone.utc) - weekly_digest.timedelta(days=8)
                conn.execute(
                    "INSERT INTO tasks VALUES ('vi-old', 'timeout', ?)",
                    (cutoff.isoformat().replace("+00:00", "Z"),),
                )
                conn.execute(
                    "INSERT INTO tasks VALUES ('vi-new', 'timeout', ?)",
                    (_iso_days_ago(1),),
                )
                conn.execute(
                    "INSERT INTO tasks VALUES ('vi-judged', NULL, ?)",
                    (_iso_days_ago(1),),
                )
                conn.commit()
                conn.close()
                # The 8-day-old decline is outside the window; the judged row never counts.
                assert weekly_digest.read_router_declines(days=7) == {"timeout": 1}
                # A pre-v21 ledger (no such column) -> None, never a crash.
                conn = sqlite3.connect(db_path)
                conn.execute("ALTER TABLE tasks DROP COLUMN router_decline")
                conn.commit()
                conn.close()
                assert weekly_digest.read_router_declines(days=7) is None
            finally:
                os.environ.pop("PA_HOME", None)

    def test_memory_conflicts_section_removed(self):
        """The Memory Conflicts Pending Review section stays deleted."""
        assert not hasattr(weekly_digest, "read_pending_conflicts"), (
            "read_pending_conflicts must be gone"
        )

        result = weekly_digest.compose_digest(
            [], {"skipped": [], "shed": []}, [],
            slo_line="svc:OK", rules_summary={"ok": True, "pending_rules": []},
            feature_count=0,
        )
        assert "Memory Conflicts Pending Review" not in result
        assert "No memory conflicts pending review" not in result

        import inspect
        params = inspect.signature(weekly_digest.compose_digest).parameters
        assert "pending_conflicts" not in params, (
            "compose_digest must not keep a pending_conflicts parameter"
        )

    def test_main_delivers_via_stdout_without_direct_telegram_dispatch(self):
        """main() prints the digest to stdout (the runner relays it via
        telegram_output) and never dispatches Telegram itself, never exits."""
        import contextlib
        import io

        with tempfile.TemporaryDirectory() as temp_dir:
            old_pa_home = os.environ.get("PA_HOME")
            real_slo = weekly_digest.get_slo_summary
            real_rules = weekly_digest.get_rules_summary
            real_secrets = weekly_digest.read_secrets_due
            real_deliver = weekly_digest._deliver_inbox_card

            os.environ["PA_HOME"] = temp_dir
            weekly_digest.get_slo_summary = lambda *a, **k: "bot-reply-delivery:OK"
            weekly_digest.get_rules_summary = lambda *a, **k: {"ok": False}
            weekly_digest.read_secrets_due = lambda *a, **k: []
            weekly_digest._deliver_inbox_card = lambda digest: None

            stdout, stderr = io.StringIO(), io.StringIO()
            try:
                try:
                    with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                        weekly_digest.main()
                except SystemExit as exc:
                    raise AssertionError(
                        f"main() exited with {exc.code}; delivery must be stdout-only "
                        f"(the runner relays successful runs via telegram_output). "
                        f"stderr: {stderr.getvalue()!r}"
                    )
            finally:
                weekly_digest.get_slo_summary = real_slo
                weekly_digest.get_rules_summary = real_rules
                weekly_digest.read_secrets_due = real_secrets
                weekly_digest._deliver_inbox_card = real_deliver
                if old_pa_home is not None:
                    os.environ["PA_HOME"] = old_pa_home
                else:
                    os.environ.pop("PA_HOME", None)

            out = stdout.getvalue()
            err = stderr.getvalue()
            assert "# Weekly Brief — Week" in out
            assert "_Dedup" not in out, (
                f"the _Dedup trailer is dead jargon delivered to the operator; "
                f"stdout:\n{out}"
            )
            assert "[PA_KEYBOARD]" not in out, "no pending rules means no keyboard envelope"
            assert "due for rotation" not in out
            assert err == "", f"main() wrote to stderr in the clean run: {err!r}"

    def _run_hermetic_weekly_main(self, pa_home, slo_line, iso_week, card_log):
        """Run weekly_digest.main() once with hermetic readers in PA_HOME=pa_home.

        Monkeypatches the subprocess readers, the ISO week and the inbox-card
        deliverer; restores them afterwards. Returns (stdout, stderr) text.
        card_log collects the digest passed to each card delivery.
        """
        import contextlib
        import io

        old_pa_home = os.environ.get("PA_HOME")
        os.environ["PA_HOME"] = pa_home
        real_slo = weekly_digest.get_slo_summary
        real_rules = weekly_digest.get_rules_summary
        real_secrets = weekly_digest.read_secrets_due
        real_features = weekly_digest.read_new_feature_count
        real_week = weekly_digest.get_iso_week
        real_deliver = weekly_digest._deliver_inbox_card

        try:
            weekly_digest.get_slo_summary = lambda *a, **k: slo_line
            weekly_digest.get_rules_summary = lambda *a, **k: {"ok": False}
            weekly_digest.read_secrets_due = lambda *a, **k: []
            weekly_digest.read_new_feature_count = lambda since_iso: 0
            weekly_digest.get_iso_week = lambda dt: iso_week
            weekly_digest._deliver_inbox_card = lambda digest: card_log.append(digest)

            stdout, stderr = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                weekly_digest.main()
            return stdout.getvalue(), stderr.getvalue()
        finally:
            weekly_digest.get_slo_summary = real_slo
            weekly_digest.get_rules_summary = real_rules
            weekly_digest.read_secrets_due = real_secrets
            weekly_digest.read_new_feature_count = real_features
            weekly_digest.get_iso_week = real_week
            weekly_digest._deliver_inbox_card = real_deliver
            if old_pa_home is not None:
                os.environ["PA_HOME"] = old_pa_home
            else:
                os.environ.pop("PA_HOME", None)

    def test_main_dedupes_identical_retry_same_week(self):
        """The weekly twin of the 2026-09-25/26 daily duplicate-delivery
        incidents: a failed-send retry re-runs the script and re-delivers an
        identical copy. A second same-week run with identical content must NOT
        re-deliver — stdout is the NO_OUTPUT sentinel (never empty: empty
        stdout on a telegram_output skill is itself recorded as a failure) and
        the inbox card is created only once."""
        with tempfile.TemporaryDirectory() as temp_dir:
            card_log = []
            out1, _ = self._run_hermetic_weekly_main(
                temp_dir, "bot-reply-delivery:OK", "2026-W40", card_log)
            assert "# Weekly Brief — Week 2026-W40" in out1
            assert len(card_log) == 1

            out2, err2 = self._run_hermetic_weekly_main(
                temp_dir, "bot-reply-delivery:OK", "2026-W40", card_log)

            assert out2.strip() == "NO_OUTPUT", (
                f"retry re-delivered the digest instead of deduping; stdout:\n{out2}"
            )
            assert "# Weekly Brief" not in out2
            assert len(card_log) == 1, (
                f"retry re-created the inbox card {len(card_log) - 1} extra time(s)"
            )
            assert "already delivered" in err2

    def test_main_delivers_changed_content_then_next_week(self):
        """Same week, but the content genuinely changed (a service degraded) →
        the update is delivered and the marker now points at the new content;
        the NEXT week's digest still delivers (the marker is per-week, never a
        permanent mute)."""
        with tempfile.TemporaryDirectory() as temp_dir:
            card_log = []
            self._run_hermetic_weekly_main(
                temp_dir, "bot-reply-delivery:OK", "2026-W40", card_log)
            out2, _ = self._run_hermetic_weekly_main(
                temp_dir, "bot-reply-delivery:EXHAUSTED", "2026-W40", card_log)

            assert "# Weekly Brief — " in out2
            assert "Message delivery was unreliable" in out2
            assert len(card_log) == 2

            # A third identical retry is now deduped against the NEW content.
            out3, _ = self._run_hermetic_weekly_main(
                temp_dir, "bot-reply-delivery:EXHAUSTED", "2026-W40", card_log)
            assert out3.strip() == "NO_OUTPUT"
            assert len(card_log) == 2

            out4, _ = self._run_hermetic_weekly_main(
                temp_dir, "bot-reply-delivery:EXHAUSTED", "2026-W41", card_log)
            assert "# Weekly Brief — " in out4
            assert len(card_log) == 3

    def test_deliver_inbox_card_occurrence_key_from_scheduled_run(self):
        """Operator decision (2026-09-28): occurrence-key dedup applies ONLY
        to SCHEDULED runs — a run is scheduled when catchup set
        PA_SKILL_OCCURRENCE. When it is present and parses, the
        task_complete argv must carry --occurrence-key keyed on that
        occurrence's ISO week (not the week the retry happens to execute
        in)."""
        import subprocess as subprocess_module

        with tempfile.TemporaryDirectory() as temp_dir:
            old_pa_home = os.environ.get("PA_HOME")
            old_occurrence = os.environ.get("PA_SKILL_OCCURRENCE")
            real_run = subprocess_module.run
            captured = {}

            def fake_run(argv, **kwargs):
                captured["argv"] = argv
                return _FakeCompletedProcess(0, "")

            os.environ["PA_HOME"] = temp_dir
            os.environ["PA_SKILL_OCCURRENCE"] = "2026-09-21T03:00:00Z"
            subprocess_module.run = fake_run
            try:
                weekly_digest._deliver_inbox_card(
                    "# Weekly Brief — Week 2026-W39\n\nsome content"
                )
            finally:
                subprocess_module.run = real_run
                if old_pa_home is not None:
                    os.environ["PA_HOME"] = old_pa_home
                else:
                    os.environ.pop("PA_HOME", None)
                if old_occurrence is not None:
                    os.environ["PA_SKILL_OCCURRENCE"] = old_occurrence
                else:
                    os.environ.pop("PA_SKILL_OCCURRENCE", None)

            argv = captured.get("argv")
            assert argv is not None, "subprocess.run was never called"
            assert "--occurrence-key" in argv, (
                f"a scheduled run (PA_SKILL_OCCURRENCE set) must carry "
                f"--occurrence-key: {argv}"
            )
            idx = argv.index("--occurrence-key")
            expected_week = weekly_digest.get_iso_week(
                datetime.fromisoformat("2026-09-21T03:00:00+00:00")
            )
            assert argv[idx + 1] == f"weekly-ops-digest:{expected_week}"

    def test_deliver_inbox_card_no_occurrence_key_on_manual_run(self):
        """Operator decision (2026-09-28): a manual run (no
        PA_SKILL_OCCURRENCE, e.g. an operator-triggered `pa run
        weekly-ops-digest`) is deliberate and must never be refused as a
        same-slot duplicate — task_complete argv must carry NO
        --occurrence-key at all, leaving the old title+body 24h guard in
        force."""
        import subprocess as subprocess_module

        with tempfile.TemporaryDirectory() as temp_dir:
            old_pa_home = os.environ.get("PA_HOME")
            old_occurrence = os.environ.get("PA_SKILL_OCCURRENCE")
            real_run = subprocess_module.run
            captured = {}

            def fake_run(argv, **kwargs):
                captured["argv"] = argv
                return _FakeCompletedProcess(0, "")

            os.environ["PA_HOME"] = temp_dir
            os.environ.pop("PA_SKILL_OCCURRENCE", None)
            subprocess_module.run = fake_run
            try:
                weekly_digest._deliver_inbox_card(
                    "# Weekly Brief — Week 2026-W39\n\nsome content"
                )
            finally:
                subprocess_module.run = real_run
                if old_pa_home is not None:
                    os.environ["PA_HOME"] = old_pa_home
                else:
                    os.environ.pop("PA_HOME", None)
                if old_occurrence is not None:
                    os.environ["PA_SKILL_OCCURRENCE"] = old_occurrence
                else:
                    os.environ.pop("PA_SKILL_OCCURRENCE", None)

            argv = captured.get("argv")
            assert argv is not None, "subprocess.run was never called"
            assert "--occurrence-key" not in argv, (
                f"a manual run (no PA_SKILL_OCCURRENCE) must not carry "
                f"--occurrence-key: {argv}"
            )

    def test_weekly_digest_pending_rules_render_plain(self):
        """With pending rules in the rules summary, the digest stdout stays
        plain — no [PA_KEYBOARD] envelope line (retired 2026-11-18), no
        _Dedup trailer, no raw accept command; the pending rule still renders
        its 'waiting for your approval' line."""
        import contextlib
        import io

        with tempfile.TemporaryDirectory() as temp_dir:
            old_pa_home = os.environ.get("PA_HOME")
            real_slo = weekly_digest.get_slo_summary
            real_rules = weekly_digest.get_rules_summary
            real_secrets = weekly_digest.read_secrets_due
            real_deliver = weekly_digest._deliver_inbox_card
            try:
                os.environ["PA_HOME"] = temp_dir
                weekly_digest.get_slo_summary = lambda *a, **k: "bot-reply-delivery:OK"
                weekly_digest.get_rules_summary = lambda *a, **k: {
                    "ok": True,
                    "new_violations": 0,
                    "violations_7d": [],
                    "pending_rules": [{"id": "rule-feedback-9", "key": "k", "text": "t"}],
                }
                weekly_digest.read_secrets_due = lambda *a, **k: []
                weekly_digest._deliver_inbox_card = lambda digest: None

                stdout, stderr = io.StringIO(), io.StringIO()
                with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                    weekly_digest.main()

                out = stdout.getvalue()
                # The envelope is retired; stdout stays plain digest text.
                assert "[PA_KEYBOARD]" not in out, (
                    f"the retired [PA_KEYBOARD] envelope leaked into stdout:\n{out}"
                )
                # The digest text keeps a PLAIN rules line (no raw accept
                # command) and no _Dedup trailer.
                assert "_Dedup" not in out
                assert "waiting for your approval" in out
                assert "pa rules accept" not in out
            finally:
                if old_pa_home is not None:
                    os.environ["PA_HOME"] = old_pa_home
                else:
                    os.environ.pop("PA_HOME", None)
                weekly_digest.get_slo_summary = real_slo
                weekly_digest.get_rules_summary = real_rules
                weekly_digest.read_secrets_due = real_secrets
                weekly_digest._deliver_inbox_card = real_deliver

    def test_read_alert_census_returns_none_when_stale(self):
        """A census file older than max_age_days must not be surfaced as fresh."""
        with tempfile.TemporaryDirectory() as temp_dir:
            old_pa_home = os.environ.get("PA_HOME")
            os.environ["PA_HOME"] = temp_dir

            stale_generated_at = (datetime.now(timezone.utc) - timedelta(days=10)).isoformat().replace("+00:00", "Z")
            census_path = os.path.join(temp_dir, "alert-census.json")
            with open(census_path, "w", encoding="utf-8") as f:
                json.dump({
                    "generatedAt": stale_generated_at,
                    "windowDays": 7,
                    "totalSent": 100,
                    "families": [],
                    "maskedFailures": [],
                    "topLine": "100 alerts / 0 families in 7d",
                }, f)

            try:
                result = weekly_digest.read_alert_census(max_age_days=8)
                assert result is None, f"Expected None for a stale census, got {result}"
            finally:
                if old_pa_home is not None:
                    os.environ["PA_HOME"] = old_pa_home
                else:
                    os.environ.pop("PA_HOME", None)

    def test_read_alert_census_parses_fresh_file(self):
        """A fresh census file round-trips through read_alert_census unchanged."""
        with tempfile.TemporaryDirectory() as temp_dir:
            old_pa_home = os.environ.get("PA_HOME")
            os.environ["PA_HOME"] = temp_dir

            fresh_generated_at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
            census_data = {
                "generatedAt": fresh_generated_at,
                "windowDays": 7,
                "totalSent": 548,
                "families": [
                    {
                        "family": "restore-drill",
                        "sent": 180,
                        "ownerKind": "maintenance-job",
                        "owner": "restore-drill",
                        "ownerStatus": {"status": "failed", "lastError": "ENOENT: no such file"},
                        "classification": "deterministic-defect",
                        "distinctBodies": 1,
                    },
                ],
                "maskedFailures": [],
                "topLine": "548 alerts / 22 families in 7d — top: restore-drill 180",
            }
            census_path = os.path.join(temp_dir, "alert-census.json")
            with open(census_path, "w", encoding="utf-8") as f:
                json.dump(census_data, f)

            try:
                result = weekly_digest.read_alert_census(max_age_days=8)
                assert result is not None, "Expected a fresh census to be returned"
                assert result["topLine"] == census_data["topLine"]
                assert result["totalSent"] == 548
                assert len(result["families"]) == 1
                assert result["families"][0]["family"] == "restore-drill"
            finally:
                if old_pa_home is not None:
                    os.environ["PA_HOME"] = old_pa_home
                else:
                    os.environ.pop("PA_HOME", None)

    # --- compose_digest: the new output shape ---------------------------------

    def test_compose_digest_all_clean_exact(self):
        """Everything quiet → title + all-clear + feature line, nothing else.
        No section headers, no tables, no jargon."""
        result = weekly_digest.compose_digest(
            [], {"skipped": [], "shed": []}, [],
            alert_census=None,
            rules_summary={"ok": True, "new_violations": 0, "violations_7d": [],
                           "pending_rules": []},
            slo_line="bot-reply-delivery:OK | daily-mail-brief:OK",
            feature_count=0,
        )

        assert result == (
            f"# Weekly Brief — Week {weekly_digest.get_iso_week(datetime.now(timezone.utc))}\n"
            "\n"
            "Nothing needs your attention this week.\n"
            "\n"
            "New features shipped this month: 0 (goal: 0 after 1 Sep)."
        )
        for token in FORBIDDEN_TOKENS:
            assert token not in result, f"forbidden token {token!r} in output:\n{result}"
        assert "|" not in result
        assert "##" not in result

    def test_compose_digest_feature_line_omitted_when_source_unavailable(self):
        """feature_count=None (index missing) → the feature line is omitted
        entirely, never rendered as 0."""
        result = weekly_digest.compose_digest(
            [], {"skipped": [], "shed": []}, [],
            rules_summary={"ok": True, "pending_rules": []},
            slo_line="svc:OK",
            feature_count=None,
        )
        assert "New features shipped" not in result
        assert "Nothing needs your attention this week." in result

    def test_decision_bullets_collapse_nested_prefix_and_dedupe(self):
        """The nested hitl-family-operator-action- monster collapses to ONE
        plain bullet about its subject; the raw prefix never reaches output;
        a duplicate family (different nesting depth) dedupes into that bullet,
        keeping the oldest age."""
        alert_census = {
            "families": [
                {
                    "family": "hitl-family-operator-action-" * 3 + "skill-failed-rate-limit-retrospective",
                    "classification": "human-gated",
                    "firstSeen": _iso_days_ago(6),
                },
                {
                    # same subject after prefix stripping → deduped into the above
                    "family": "hitl-family-operator-action-skill-failed-rate-limit-retrospective",
                    "classification": "human-gated",
                    "firstSeen": _iso_days_ago(2),
                },
                {
                    # not human-gated → never rendered
                    "family": "catchup-loop-stalled",
                    "classification": "informational",
                    "firstSeen": _iso_days_ago(1),
                },
                {
                    # content-hash suffix stripped; generic problem phrase
                    "family": "staleness:47546b68505b54e6",
                    "classification": "human-gated",
                    "firstSeen": _iso_days_ago(3),
                },
            ],
        }

        bullets = weekly_digest.decision_bullets(alert_census)
        assert bullets == [
            "rate-limit-retrospective: a skill failure needs your confirmation (6 days old).",
            "staleness: needs your confirmation (3 days old).",
        ]

        result = weekly_digest.compose_digest(
            [], {"skipped": [], "shed": []}, [],
            alert_census=alert_census,
            rules_summary={"ok": True, "pending_rules": []},
            slo_line="svc:OK",
            feature_count=0,
        )
        assert "hitl-family-operator-action" not in result
        assert "47546b68505b54e6" not in result
        assert result.count("rate-limit-retrospective") == 1

    def test_decision_bullets_cap_five(self):
        """More than 5 decision bullets → 5 + '… and N more'."""
        alert_census = {
            "families": [
                {
                    "family": f"hitl-family-operator-action-skill-failed-issue-{i}",
                    "classification": "human-gated",
                    "firstSeen": _iso_days_ago(1),
                }
                for i in range(7)
            ],
        }
        bullets = weekly_digest.decision_bullets(alert_census)
        assert len(bullets) == 6
        assert bullets[-1] == "… and 2 more"
        assert "issue-4" in bullets[4]
        assert "issue-5" not in "".join(bullets[:-1])

    def test_self_repair_bullets_gloss_and_drops(self):
        """45 rollback-failed / 2 applied / 6 validation-failed → exactly three
        plain bullets with top-3 targets only (no per-item name spam);
        rejected-auto / rejected-stale / code-fix-skipped-* are DROPPED."""
        entries = (
            [{"action": "rollback-failed", "draft": f"draft-{i}"} for i in range(45)]
            + [{"action": "applied-code-fix", "draft": "fix-1"},
               {"action": "applied-code-fix", "draft": "fix-2"}]
            + [{"action": "validation-failed"} for _ in range(6)]
            # machine bookkeeping — must be dropped entirely
            + [{"action": "rejected-auto"}, {"action": "rejected_stale"},
               {"action": "code-fix-skipped-concurrent-activity"}]
        )
        bullets = weekly_digest.self_repair_bullets(entries)

        assert bullets == [
            "2 automated fixes were applied (targets: fix-1, fix-2).",
            "6 fix attempts failed their own checks and were undone.",
            "45 cleanup attempts after failed fixes could not complete "
            "(targets: draft-0, draft-1, draft-2) — these need a manual look.",
        ]
        rendered = "\n".join(bullets)
        # No per-item name spam: no target name appears more than 3 times.
        for name in [f"draft-{i}" for i in range(45)] + ["fix-1", "fix-2"]:
            assert rendered.count(name) <= 3, f"{name} spammed {rendered.count(name)}x"
        for token in ("rejected-auto", "rejected", "stale", "code-fix-skipped"):
            assert token not in rendered

    def test_self_repair_bullets_singular_and_fallback(self):
        """Singular grammar for 1 fix; unknown actions fall back to
        '"<action>": N times.'; reverted-verification-failed uses its gloss;
        rollback-accepted is glossed, never shown as a raw action name."""
        bullets = weekly_digest.self_repair_bullets([
            {"action": "applied-code-fix", "draft": "only-fix"},
            {"action": "reverted-verification-failed"},
            {"action": "rollback-accepted"},
        ])
        assert bullets == [
            "1 automated fix was applied (target: only-fix).",
            "1 fix was rolled back after re-checking.",
            "1 attempted fix was safely undone.",
        ]

    def test_self_repair_bullets_unknown_action_fallback(self):
        """A genuinely unknown action still falls back to '"<action>": N times.'"""
        bullets = weekly_digest.self_repair_bullets([{"action": "future-action"}])
        assert bullets == ['"future-action": 1 time.']

    def test_self_repair_bullets_legacy_spellings_and_safety_reverts(self):
        """applied-fix (pre-2026-07-11 spelling) merges into applied-code-fix;
        rolled-back merges into the safely-undone sentence; other reverted-*
        actions render the safety-check sentence — none of the known audit
        vocabulary ever leaks as a raw quoted key."""
        bullets = weekly_digest.self_repair_bullets([
            {"action": "applied-fix", "draft": "old-fix"},
            {"action": "applied-code-fix", "draft": "new-fix"},
            {"action": "rolled-back"},
            {"action": "reverted-protected-path"},
        ])
        assert bullets == [
            "2 automated fixes were applied (targets: old-fix, new-fix).",
            "1 attempted fix was safely undone.",
            "1 fix was undone by a safety check.",
        ]

        plural = weekly_digest.self_repair_bullets(
            [{"action": "reverted-test-weakening"} for _ in range(3)])
        assert plural == ["3 fixes were undone by a safety check."]

    def test_self_repair_bullets_decided_via_gloss(self):
        """Approval-thread wave (2026-09-28): records carrying decided_via are
        operator decisions — counted as "decided by you", never rendered as
        '"<operator-action>": N times.', and excluded from "safely undone"."""
        bullets = weekly_digest.self_repair_bullets([
            {"action": "operator-approved-draft", "draft": "fix-1",
             "decided_via": "pwa"},
            {"action": "operator-muted-family", "draft": "fix-2",
             "decided_via": "telegram"},
            {"action": "operator-handled-cluster", "draft": "fix-3",
             "decided_via": "cli"},
        ])
        assert bullets == ["3 decisions were made by you."]
        rendered = "\n".join(bullets)
        # No raw operator action name ever leaks as a quoted key.
        for token in ("operator-approved-draft", "operator-muted-family",
                      "operator-handled-cluster", '"operator-'):
            assert token not in rendered

    def test_self_repair_bullets_decided_via_excluded_from_safely_undone(self):
        """A rollback-accepted carrying decided_via is an operator KEEP — it
        counts as "decided by you", NOT as "safely undone". A rollback-accepted
        WITHOUT decided_via still counts as "safely undone" (regression)."""
        bullets = weekly_digest.self_repair_bullets([
            {"action": "rollback-accepted", "draft": "fix-1",
             "decided_via": "pwa"},
            {"action": "rollback-accepted", "draft": "fix-2"},
        ])
        assert bullets == [
            "1 attempted fix was safely undone.",
            "1 decision was made by you.",
        ]

    def test_self_repair_bullets_decided_via_singular(self):
        bullets = weekly_digest.self_repair_bullets([
            {"action": "operator-kept-family", "decided_via": "cli"},
        ])
        assert bullets == ["1 decision was made by you."]

    def test_decision_bullets_account_suffix_becomes_subject(self):
        """'worker-account-exhausted:zclaude' → the account name is the subject,
        so the bullet never renders a colon inside the subject."""
        bullets = weekly_digest.decision_bullets({
            "families": [
                {
                    "family": "worker-account-exhausted:zclaude",
                    "classification": "human-gated",
                    "firstSeen": _iso_days_ago(5),
                },
            ],
        })
        assert bullets == [
            "zclaude: an AI worker account used up its quota (5 days old).",
        ]

    def test_repeated_problems_gloss_cap_and_threshold(self):
        """Census families with sent >= 10, max 3, busiest first; glossed
        sentences for known families; < 10 omitted; no tables."""
        alert_census = {
            "families": [
                {"family": "catchup-loop-stalled", "sent": 61, "classification": "informational"},
                {"family": "bot-stale-code", "sent": 35, "classification": "warn"},
                {"family": "bot-self-restart", "sent": 17, "classification": "info"},
                {"family": "skill-lock-busy-topic-commit", "sent": 16, "classification": "transient"},
                {"family": "small-family", "sent": 3, "classification": "transient"},
            ],
        }
        bullets = weekly_digest.repeated_problem_bullets(alert_census)
        assert bullets == [
            "The message catch-up loop stalled 61 times this week.",
            "The bot ran outdated code 35 times this week.",
            "The bot restarted itself 17 times this week.",
        ]
        # 'skill-lock-busy-topic-commit' (16) is bumped by the max-3 cap; the
        # sub-threshold family never appears even when the cap allows room.
        assert all("skill-lock-busy" not in b for b in bullets)
        assert all("small-family" not in b for b in bullets)

        unknown_only = weekly_digest.repeated_problem_bullets({
            "families": [{"family": "mystery-loop", "sent": 12}],
        })
        assert unknown_only == ['"mystery-loop" alerts fired 12 times.']

    def test_health_bullets_lines(self):
        """Health: SLO delivery sentence; ONE grouped paused-checks line for
        failure-backoff jobs (repeated skips alone don't qualify at <3);
        parked skills one bullet each, only when any exist."""
        maintenance = {
            "skipped": [
                {"job": "c-disk-floor-watchdog", "reason": "failure-backoff", "consecutiveSkips": 0},
                {"job": "nonpaged-pool-watch", "reason": "failure-backoff", "consecutiveSkips": 0},
                {"job": "one-off-skip", "reason": "dependency-missing", "consecutiveSkips": 1},
            ],
            "shed": [],
        }
        bullets = weekly_digest.health_bullets(
            "bot-reply-delivery:EXHAUSTED", maintenance,
            [{"job": "broken-skill", "consecutiveFailures": 5}],
        )
        assert bullets == [
            "Message delivery was unreliable this month "
            "(the reliability budget for bot-reply-delivery is used up).",
            "2 background checks paused themselves after repeated failures: "
            "c-disk-floor-watchdog, nonpaged-pool-watch.",
            "broken-skill has failed repeatedly and is disabled until fixed.",
        ]

        quiet = weekly_digest.health_bullets(
            "bot-reply-delivery:OK", {"skipped": [], "shed": []}, [],
        )
        assert quiet == []
        assert "disabled until fixed" not in "\n".join(quiet)

    def test_health_bullets_repeated_skips_qualify(self):
        """A job with ONE skip row in the window but consecutiveSkips >= 3 in
        the ledger qualifies as paused; a low-consecutive non-failure skip
        does not."""
        maintenance = {
            "skipped": [
                {"job": "flaky-job", "reason": "dependency-missing", "consecutiveSkips": 3},
                {"job": "one-off-job", "reason": "dependency-missing", "consecutiveSkips": 1},
            ],
            "shed": [],
        }
        bullets = weekly_digest.health_bullets("svc:OK", maintenance, [])
        assert bullets == [
            "1 background check paused itself after repeated failures: flaky-job.",
        ]

    def test_rules_lines_plain_text_and_omissions(self):
        """Rules section: count line + escalated bullets + plain pending lines;
        all-zero → omitted; failed source (None / ok False) → omitted; no raw
        commands or ids in the visible text (ids ride the keyboard payload)."""
        summary = {
            "ok": True,
            "new_violations": 2,
            "violations_7d": [
                {"key": "no-unreviewed-pushes", "count": 3, "rule_id": "rule-9"},
                {"key": "one-off-violation", "count": 1, "rule_id": "rule-8"},
            ],
            "pending_rules": [
                {"id": "rule-feedback-9", "key": "standup-notes",
                 "text": "Always attach notes to the standup update."},
            ],
        }
        lines = weekly_digest.rules_lines(summary)
        assert lines == [
            "## Rules",
            "2 new rule violations this week.",
            "- `no-unreviewed-pushes` broke 3 times this week — consider replacing the rule.",
            '- `standup-notes`: "Always attach notes to the standup update." — waiting for your approval.',
        ]
        rendered = "\n".join(lines)
        for fragment in ("pa rules accept", "pa rules supersede", "rule-feedback-9", "rule-9"):
            assert fragment not in rendered, f"raw id/command leaked: {fragment}"

        assert weekly_digest.rules_lines(
            {"ok": True, "new_violations": 0, "violations_7d": [], "pending_rules": []}
        ) == []
        assert weekly_digest.rules_lines(None) == []
        assert weekly_digest.rules_lines({"ok": False}) == []

    def test_compose_digest_full_shape_order(self):
        """Sections render in spec order, each only with content."""
        alert_census = {
            "families": [
                {"family": "hitl-family-operator-action-skill-failed-x",
                 "classification": "human-gated", "firstSeen": _iso_days_ago(4)},
                {"family": "catchup-loop-stalled", "sent": 61, "classification": "informational"},
            ],
        }
        maintenance = {
            "skipped": [{"job": "restore-drill", "reason": "failure-backoff",
                         "consecutiveSkips": 0}],
            "shed": [],
        }
        result = weekly_digest.compose_digest(
            [{"action": "rollback-failed", "draft": "d1"}],
            maintenance,
            [{"job": "broken-skill", "consecutiveFailures": 2}],
            alert_census=alert_census,
            rules_summary={"ok": True, "new_violations": 1, "violations_7d": [],
                           "pending_rules": []},
            slo_line="bot-reply-delivery:EXHAUSTED",
            feature_count=2,
        )

        order = [result.index(marker) for marker in (
            "## Needs your decision",
            "## Self-repair",
            "## Repeated problems",
            "## Health",
            "## Rules",
            "New features shipped this month: 2 (goal: 0 after 1 Sep).",
        )]
        assert order == sorted(order), f"sections out of order: {order}"
        assert "Nothing needs your attention" not in result
        for token in FORBIDDEN_TOKENS:
            assert token not in result, f"forbidden token {token!r} in output:\n{result}"
        assert "|" not in result

    def test_secrets_due_bullet_and_omissions(self):
        """Secrets due for rotation render ONE plain bullet under Needs your
        decision (cap 5 names with '… and N more'); [] (none due) and None
        (check failed) omit it entirely; forbidden tokens stay absent."""
        base = dict(
            rules_summary={"ok": True, "pending_rules": []},
            slo_line="svc:OK",
            feature_count=0,
        )
        due = weekly_digest.compose_digest(
            [], {"skipped": [], "shed": []}, [],
            secrets_due=["alpha-key", "beta-token"], **base,
        )
        assert "- 2 secrets are due for rotation: alpha-key, beta-token." in due
        assert "## Needs your decision" in due
        for token in FORBIDDEN_TOKENS:
            assert token not in due, f"forbidden token {token!r} in output:\n{due}"

        none_due = weekly_digest.compose_digest(
            [], {"skipped": [], "shed": []}, [], secrets_due=[], **base,
        )
        assert "due for rotation" not in none_due
        assert "Nothing needs your attention this week." in none_due

        failed = weekly_digest.compose_digest(
            [], {"skipped": [], "shed": []}, [], secrets_due=None, **base,
        )
        assert "due for rotation" not in failed

        capped = weekly_digest.compose_digest(
            [], {"skipped": [], "shed": []}, [],
            secrets_due=[f"key-{i}" for i in range(7)], **base,
        )
        assert (
            "- 7 secrets are due for rotation: "
            "key-0, key-1, key-2, key-3, key-4, … and 2 more."
        ) in capped

        single = weekly_digest.compose_digest(
            [], {"skipped": [], "shed": []}, [], secrets_due=["only-key"], **base,
        )
        assert "- 1 secret is due for rotation: only-key." in single

    def test_read_secrets_due_with_injected_runner(self):
        """read_secrets_due parses rotate_secrets.py --due output lines as
        names; 'No secrets' or empty successful output → [] (check ran,
        nothing due); non-zero exit or raising runner → None (never raises)."""
        calls = []

        def ok_runner(cmd):
            calls.append(cmd)
            return _FakeCompletedProcess(0, "alpha-key\nbeta-token\n")

        assert weekly_digest.read_secrets_due(runner=ok_runner) == ["alpha-key", "beta-token"]
        assert len(calls) == 1
        assert calls[0][1].endswith("rotate_secrets.py")
        assert "--due" in calls[0]

        assert weekly_digest.read_secrets_due(
            runner=lambda cmd: _FakeCompletedProcess(0, "No secrets are due.")
        ) == []
        assert weekly_digest.read_secrets_due(
            runner=lambda cmd: _FakeCompletedProcess(0, "")
        ) == []
        assert weekly_digest.read_secrets_due(
            runner=lambda cmd: _FakeCompletedProcess(1, "some names")
        ) is None

        def boom(cmd):
            raise RuntimeError("timeout")

        assert weekly_digest.read_secrets_due(runner=boom) is None

    def test_clean_family_name_strips_repeated_prefix_and_hex_suffix(self):
        """The hitl-family-operator-action- prefix is stripped whatever the repeat
        pattern: leading run, mid-string repeats, or none; a colon-suffixed 8+ hex
        token is dropped, non-hex suffixes survive."""
        assert weekly_digest._clean_family_name(
            "hitl-family-operator-action-" * 4 + "skill-failed-rate-limit-retrospective"
        ) == "skill-failed-rate-limit-retrospective"
        assert weekly_digest._clean_family_name(
            "hitl-family-operator-action-hitl-family-operator-action-foo"
        ) == "foo"
        assert weekly_digest._clean_family_name("worker-account-exhausted:zclaude") == (
            "worker-account-exhausted:zclaude"
        )
        assert weekly_digest._clean_family_name("staleness:47546b68505b54e6") == "staleness"
        assert weekly_digest._clean_family_name("worker-edit-audit:7eb112788905") == "worker-edit-audit"
        assert weekly_digest._clean_family_name("short:abc123") == "short:abc123"  # <8 hex chars
        assert weekly_digest._clean_family_name("") == ""
        assert weekly_digest._clean_family_name(None) == ""

    def test_slo_problems_plain_known_unknown_and_warning(self):
        """Known services render the spec's delivery sentence (EXHAUSTED →
        'is used up', WARNING → 'is running low'); unknown services render
        '"<service>": degraded'; OK/UNKNOWN stay silent."""
        sentences = weekly_digest.slo_problems_plain(
            "bot-reply-delivery:EXHAUSTED | daily-mail-brief:WARNING | "
            "svc-mystery:EXHAUSTED | catchup-heartbeat:OK | reading-list-alerts:UNKNOWN"
        )
        assert sentences == [
            "Message delivery was unreliable this month "
            "(the reliability budget for bot-reply-delivery is used up).",
            "The morning email brief was unreliable this month "
            "(the reliability budget for daily-mail-brief is running low).",
            '"svc-mystery": degraded',
        ]

    def test_compose_short_line_both_branches(self):
        """Weekly short line: quiet week → all-clear + feature line; problems →
        first bullet; clamped to 160 chars."""
        quiet = (
            "# Weekly Brief — Week 2026-W39\n\n"
            "Nothing needs your attention this week.\n\n"
            "New features shipped this month: 2 (goal: 0 after 1 Sep)."
        )
        assert weekly_digest.compose_short_line(quiet, "fallback") == (
            "Nothing needs your attention this week. "
            "New features shipped this month: 2 (goal: 0 after 1 Sep)."
        )

        busy = (
            "# Weekly Brief — Week 2026-W39\n\n"
            "## Needs your decision\n"
            "- rate-limit-retrospective: a skill failure needs your confirmation (6 days old).\n"
        )
        assert weekly_digest.compose_short_line(busy, "fallback") == (
            "Needs attention: rate-limit-retrospective: a skill failure needs "
            "your confirmation (6 days old)."
        )

        # An attention week whose only content is a rules-count line (no
        # bullets at all) still surfaces — not the bare title fallback.
        rules_only = (
            "# Weekly Brief — Week 2026-W39\n\n"
            "## Rules\n"
            "1 new rule violation this week.\n"
        )
        assert weekly_digest.compose_short_line(rules_only, "fallback") == (
            "Needs attention: 1 new rule violation this week."
        )

    def test_get_iso_week(self):
        """Test ISO week format is stable."""
        # Test a known date
        dt = datetime(2026, 8, 17, 12, 0, 0, tzinfo=timezone.utc)  # 2026-08-17 is week 34
        result = weekly_digest.get_iso_week(dt)
        assert result == "2026-W34", f"Expected 2026-W34, got {result}"

        # Test that same week produces same result
        dt2 = datetime(2026, 8, 18, 15, 0, 0, tzinfo=timezone.utc)  # Still week 34
        result2 = weekly_digest.get_iso_week(dt2)
        assert result2 == result

        # Test different week produces different result
        dt3 = datetime(2026, 8, 24, 12, 0, 0, tzinfo=timezone.utc)  # Week 35
        result3 = weekly_digest.get_iso_week(dt3)
        assert result3 == "2026-W35"
        assert result3 != result

    def test_get_slo_summary_renders_generic_service_status_pairs(self):
        """get_slo_summary with an injected runner returning D1 JSON must render
        the exact D2 format: "<service>:<STATUS>" joined by " | ", using full
        service names and uppercased statuses."""
        payload = {
            "month": "2026-08",
            "generatedAt": "2026-08-27T12:00:00Z",
            "services": [
                {"service": "bot-reply-delivery", "target": 99.5, "targetHuman": "99.5%",
                 "periodStart": "2026-08-01T00:00:00Z", "periodEnd": "2026-08-27T12:00:00Z",
                 "totalEvents": 1000, "errorBudgetUsed": 5.0, "errorBudgetRemaining": 95.0,
                 "status": "ok", "eventBreakdown": {}, "missingData": []},
                {"service": "daily-mail-brief", "target": 95.0, "targetHuman": "95%",
                 "periodStart": "2026-08-01T00:00:00Z", "periodEnd": "2026-08-27T12:00:00Z",
                 "totalEvents": 62, "errorBudgetUsed": 15.0, "errorBudgetRemaining": 85.0,
                 "status": "warning", "eventBreakdown": {}, "missingData": []},
                {"service": "svc-c", "target": 99.0, "targetHuman": "99%",
                 "periodStart": "2026-08-01T00:00:00Z", "periodEnd": "2026-08-27T12:00:00Z",
                 "totalEvents": 31, "errorBudgetUsed": 99.5, "errorBudgetRemaining": 0.5,
                 "status": "exhausted", "eventBreakdown": {}, "missingData": []},
            ],
        }

        calls = []

        def fake_runner(cmd):
            calls.append(cmd)
            return _FakeCompletedProcess(0, json.dumps(payload))

        result = weekly_digest.get_slo_summary(month="2026-08", runner=fake_runner)

        # Exact D2 rendering
        assert result == "bot-reply-delivery:OK | daily-mail-brief:WARNING | svc-c:EXHAUSTED", (
            f"expected exact generic rendering, got: {result!r}"
        )

        # Verify CLI call
        assert len(calls) == 1
        assert calls[0][0] == "node"
        assert "slo" in calls[0]
        assert "--month" in calls[0]
        assert "2026-08" in calls[0]
        assert "--json" in calls[0]

    def test_get_slo_summary_empty_services_list(self):
        """get_slo_summary with an empty services list must render the D2 fallback."""
        payload = {
            "month": "2026-08",
            "generatedAt": "2026-08-27T12:00:00Z",
            "services": [],
        }

        def fake_runner(cmd):
            return _FakeCompletedProcess(0, json.dumps(payload))

        result = weekly_digest.get_slo_summary(month="2026-08", runner=fake_runner)
        assert result == "No services configured"

    def test_get_slo_summary_fallback_on_failure(self):
        """get_slo_summary must render the D2 unavailable line on any failure:
        runner raising, non-zero exit, or unparseable JSON — and NEVER raise.
        The unavailable line contains no renderable problems, so the health
        section stays silent (source failure → omit silently)."""
        import subprocess

        def timeout_runner(cmd):
            raise subprocess.TimeoutExpired(cmd=cmd, timeout=30)

        def failing_runner(cmd):
            return _FakeCompletedProcess(1, "")

        def garbage_runner(cmd):
            return _FakeCompletedProcess(0, "not json at all")

        for runner in (timeout_runner, failing_runner, garbage_runner):
            result = weekly_digest.get_slo_summary(month="2026-08", runner=runner)
            assert result == "unavailable (`pa slo report --json` failed)", (
                f"expected D2 unavailable line from {runner.__name__}, got: {result!r}"
            )
            assert weekly_digest.slo_problems_plain(result) == []

    def test_get_slo_summary_default_month_is_current_utc(self):
        """get_slo_summary with no month argument must default to current UTC YYYY-MM."""
        payload = {
            "month": "2026-08",
            "generatedAt": "2026-08-27T12:00:00Z",
            "services": [
                {"service": "test-service", "target": 99.5, "targetHuman": "99.5%",
                 "periodStart": "2026-08-01T00:00:00Z", "periodEnd": "2026-08-27T12:00:00Z",
                 "totalEvents": 100, "errorBudgetUsed": 0.5, "errorBudgetRemaining": 99.5,
                 "status": "ok", "eventBreakdown": {}, "missingData": []},
            ],
        }

        calls = []

        def fake_runner(cmd):
            calls.append(cmd)
            return _FakeCompletedProcess(0, json.dumps(payload))

        # Call with no month argument
        result = weekly_digest.get_slo_summary(runner=fake_runner)

        # Verify it called with the current UTC month
        assert len(calls) == 1
        current_month = datetime.now(timezone.utc).strftime("%Y-%m")
        assert current_month in calls[0]
        assert result == "test-service:OK"

    def test_read_new_feature_count_counts_rows_and_returns_none_when_absent(self):
        """read_new_feature_count counts BUILT plan rows since the cutoff
        (excluding assessment/study titles and not-yet-built rows) against a
        temp repo layout, and returns None (not 0) when the index file is
        missing — the feature line's 'source unavailable' signal."""
        with tempfile.TemporaryDirectory() as temp_dir:
            plans_dir = os.path.join(temp_dir, "plans")
            os.makedirs(plans_dir)
            index_path = os.path.join(plans_dir, "INDEX.md")
            with open(index_path, "w", encoding="utf-8") as f:
                f.write("# Plans Index\n\n")
                f.write("| Date | Title | Status | Link |\n")
                f.write("|---|---|---|---|\n")
                # Built feature (should count)
                f.write("| 2026-08-20 | AI-168 outcome digests | BUILT 2026-08-21 | [link](x) |\n")
                # Built+verified variant spelling (should count)
                f.write("| 2026-08-19 | AI-167 catch-up queue | BUILT+VERIFIED 2026-08-19 | [link](x) |\n")
                # Spec not yet built (must NOT count — it is a plan, not shipped)
                f.write("| 2026-08-18 | AI-166 some spec | SPEC FIXED 2026-08-18 (not yet built) | [link](x) |\n")
                # Stage-1 plan (must NOT count)
                f.write("| 2026-08-17 | AI-165 architecture plan | STAGE-1 PLAN (ready for deep-plan) | [link](x) |\n")
                # Built but excluded keyword (must NOT count)
                f.write("| 2026-08-16 | Performance assessment | BUILT 2026-08-16 | [link](x) |\n")
                # Old feature (before cutoff)
                f.write("| 2026-07-01 | AI-164 decision traces | BUILT | [link](x) |\n")

            real_file = weekly_digest.__file__
            # <temp>/a/b/weekly_digest.py → repo_root = <temp>
            weekly_digest.__file__ = os.path.join(temp_dir, "a", "b", "weekly_digest.py")
            try:
                assert weekly_digest.read_new_feature_count("2026-08-01") == 2
                assert weekly_digest.read_new_feature_count("2999-01-01") == 0
                os.unlink(index_path)
                assert weekly_digest.read_new_feature_count("2026-08-01") is None
            finally:
                weekly_digest.__file__ = real_file

    def test_budget_start_constant_exists(self):
        """BUDGET_START module constant is defined."""
        assert hasattr(weekly_digest, "BUDGET_START")
        assert weekly_digest.BUDGET_START == "2026-09-01"

    # --- systemic-findings section (2026-09-28 systemic-failure spec §5.10) ----

    def test_read_systemic_state_missing_file_returns_none(self):
        """No ~/.pa/systemic-findings.json → None (section omitted silently)."""
        with tempfile.TemporaryDirectory() as temp_dir:
            old_pa_home = os.environ.get("PA_HOME")
            os.environ["PA_HOME"] = temp_dir
            try:
                assert weekly_digest.read_systemic_state() is None
            finally:
                if old_pa_home is not None:
                    os.environ["PA_HOME"] = old_pa_home
                else:
                    os.environ.pop("PA_HOME", None)

    def test_read_systemic_state_corrupt_file_returns_none(self):
        """Unparseable JSON, non-object content, and version != 1 all read as
        None — never a crash, matching the TS reader's corrupt handling."""
        with tempfile.TemporaryDirectory() as temp_dir:
            old_pa_home = os.environ.get("PA_HOME")
            os.environ["PA_HOME"] = temp_dir
            state_path = os.path.join(temp_dir, "systemic-findings.json")
            try:
                with open(state_path, "w", encoding="utf-8") as f:
                    f.write("{not json")
                assert weekly_digest.read_systemic_state() is None

                with open(state_path, "w", encoding="utf-8") as f:
                    f.write("[1, 2, 3]")
                assert weekly_digest.read_systemic_state() is None

                with open(state_path, "w", encoding="utf-8") as f:
                    json.dump({"version": 2, "families": {}, "clusters": {}}, f)
                assert weekly_digest.read_systemic_state() is None
            finally:
                if old_pa_home is not None:
                    os.environ["PA_HOME"] = old_pa_home
                else:
                    os.environ.pop("PA_HOME", None)

    def test_read_systemic_state_valid_file(self):
        """A well-formed version-1 file is returned as a plain dict."""
        with tempfile.TemporaryDirectory() as temp_dir:
            old_pa_home = os.environ.get("PA_HOME")
            os.environ["PA_HOME"] = temp_dir
            state_path = os.path.join(temp_dir, "systemic-findings.json")
            payload = {
                "version": 1,
                "lastWindowUntil": "2026-09-29T05:00:09.000Z",
                "families": {
                    "sys-router-fail-open": {
                        "firstSeen": "2026-09-28T02:00:00.000Z",
                        "lastSeen": "2026-09-29T04:00:00.000Z",
                        "nights": ["2026-09-28", "2026-09-29"],
                    }
                },
                "clusters": {},
            }
            try:
                with open(state_path, "w", encoding="utf-8") as f:
                    json.dump(payload, f)
                result = weekly_digest.read_systemic_state()
                assert result == payload
            finally:
                if old_pa_home is not None:
                    os.environ["PA_HOME"] = old_pa_home
                else:
                    os.environ.pop("PA_HOME", None)

    def test_systemic_gloss_exact(self):
        """_SYSTEMIC_GLOSS matches the spec's family→plain-sentence table
        exactly (§5.10 point 2) — a cross-language contract with systemic-types.ts."""
        assert weekly_digest._SYSTEMIC_GLOSS == {
            "sys-voice-route-unpicked": "Voice requests waited with no worker picking them up",
            "voice-inbox-reroute-parked": "Voice requests were parked after repeated re-routes",
            "sys-router-fail-open": "The model router failed open",
            "sys-typed-route-escalated": "Typed routing timed out or failed",
            "sys-delivery-dlq-churn": "Deliveries piled up in the retry queue",
            "pwa-dlq-quarantined": "Deliveries were quarantined after repeated failures",
            "sys-routing-receipt-closed": "A task was closed with a routing receipt instead of an answer",
            "voice-inbox-transcribe-failed": "Voice notes failed to transcribe",
            "topic-lane-stalled": "A conversation lane stalled",
            "sys-worker-spawn-auth": "A worker failed to start for an authentication reason",
            "sys-complaint-open": "Your complaints went unresolved",
        }

    def test_systemic_bullets_order_and_gloss(self):
        """Bullets are sorted by (-n, family); glossed families render their
        plain sentence, an unknown family gets the generic fallback."""
        today = "2026-09-29"
        last_7 = [f"2026-09-{d:02d}" for d in range(23, 30)]  # 23..29
        state = {
            "version": 1,
            "families": {
                # n = 3 nights inside the 7-day window
                "sys-router-fail-open": {"nights": last_7[-3:]},
                # n = 5 nights inside the window, glossless family
                "unknown-family-x": {"nights": last_7[-5:]},
                # entirely outside the window → dropped
                "topic-lane-stalled": {"nights": ["2026-09-01"]},
            },
            "clusters": {},
        }
        bullets = weekly_digest.systemic_bullets(state, today)
        assert bullets == [
            '"unknown-family-x" was detected on 5 of the last 7 days.',
            "The model router failed open on 3 of the last 7 days.",
        ]

    def test_systemic_bullets_filed_sentence(self):
        """A family filed within the last 7 days gets the filed-note suffix;
        one filed more than 7 days ago does not."""
        today = "2026-09-29"
        state = {
            "version": 1,
            "families": {
                "sys-complaint-open": {
                    "nights": ["2026-09-29"],
                    "filedAt": _iso_days_ago(2),
                },
                "sys-worker-spawn-auth": {
                    "nights": ["2026-09-29"],
                    "filedAt": _iso_days_ago(40),
                },
            },
            "clusters": {},
        }
        bullets = weekly_digest.systemic_bullets(state, today)
        assert (
            "Your complaints went unresolved on 1 of the last 7 days. "
            "A backlog item was filed."
        ) in bullets
        spawn_bullet = next(
            b for b in bullets
            if b.startswith("A worker failed to start for an authentication reason")
        )
        assert "filed" not in spawn_bullet

    def test_systemic_bullets_quiet_week_no_bullets(self):
        """No family has a night inside the 7-day window → no bullets at all."""
        state = {
            "version": 1,
            "families": {
                "sys-router-fail-open": {"nights": ["2026-08-01"]},
            },
            "clusters": {},
        }
        assert weekly_digest.systemic_bullets(state, "2026-09-29") == []
        assert weekly_digest.systemic_bullets(None, "2026-09-29") == []
        assert weekly_digest.systemic_bullets({"version": 1, "families": {}, "clusters": {}}, "2026-09-29") == []

    def test_compose_digest_systemic_section_position_and_content(self):
        """The systemic section renders between Repeated problems and Health,
        titled 'Recurring system problems', only when systemic_state has a
        family with a night in the trailing 7 local days."""
        real_ist_today = weekly_digest._ist_today
        weekly_digest._ist_today = lambda: "2026-09-29"
        try:
            systemic_state = {
                "version": 1,
                "families": {
                    "sys-router-fail-open": {"nights": ["2026-09-29"]},
                },
                "clusters": {},
            }
            alert_census = {
                "families": [
                    {"family": "voice-inbox-stuck", "sent": 12, "firstSeen": _iso_days_ago(1)},
                ],
            }
            result = weekly_digest.compose_digest(
                [], {"skipped": [], "shed": []}, [],
                alert_census=alert_census,
                rules_summary={"ok": True, "pending_rules": []},
                slo_line="svc:WARNING",
                feature_count=None,
                systemic_state=systemic_state,
            )
            assert "## Recurring system problems" in result
            assert (
                result.index("## Repeated problems")
                < result.index("## Recurring system problems")
                < result.index("## Health")
            )
            assert "The model router failed open on 1 of the last 7 days." in result
            for token in FORBIDDEN_TOKENS:
                assert token not in result, f"forbidden token {token!r} in output:\n{result}"
        finally:
            weekly_digest._ist_today = real_ist_today

    def test_compose_digest_systemic_state_none_omits_section(self):
        """systemic_state=None (default) never renders the section — a quiet
        week stays byte-identical to the pre-WP-G2 shape."""
        result = weekly_digest.compose_digest(
            [], {"skipped": [], "shed": []}, [],
            alert_census=None,
            rules_summary={"ok": True, "new_violations": 0, "violations_7d": [],
                           "pending_rules": []},
            slo_line="bot-reply-delivery:OK | daily-mail-brief:OK",
            feature_count=0,
        )
        assert result == (
            f"# Weekly Brief — Week {weekly_digest.get_iso_week(datetime.now(timezone.utc))}\n"
            "\n"
            "Nothing needs your attention this week.\n"
            "\n"
            "New features shipped this month: 0 (goal: 0 after 1 Sep)."
        )
        assert "Recurring system problems" not in result

    def test_main_reads_systemic_state(self):
        """main() calls read_systemic_state() and threads it into
        compose_digest — never crashes when the file is absent."""
        import contextlib
        import io

        with tempfile.TemporaryDirectory() as temp_dir:
            old_pa_home = os.environ.get("PA_HOME")
            real_slo = weekly_digest.get_slo_summary
            real_rules = weekly_digest.get_rules_summary
            real_secrets = weekly_digest.read_secrets_due
            real_deliver = weekly_digest._deliver_inbox_card
            real_read_systemic = weekly_digest.read_systemic_state

            calls = []

            def fake_read_systemic_state():
                calls.append(True)
                return None

            os.environ["PA_HOME"] = temp_dir
            weekly_digest.get_slo_summary = lambda *a, **k: "bot-reply-delivery:OK"
            weekly_digest.get_rules_summary = lambda *a, **k: {"ok": False}
            weekly_digest.read_secrets_due = lambda *a, **k: []
            weekly_digest._deliver_inbox_card = lambda digest: None
            weekly_digest.read_systemic_state = fake_read_systemic_state

            stdout, stderr = io.StringIO(), io.StringIO()
            try:
                with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                    weekly_digest.main()
            finally:
                weekly_digest.get_slo_summary = real_slo
                weekly_digest.get_rules_summary = real_rules
                weekly_digest.read_secrets_due = real_secrets
                weekly_digest._deliver_inbox_card = real_deliver
                weekly_digest.read_systemic_state = real_read_systemic
                if old_pa_home is not None:
                    os.environ["PA_HOME"] = old_pa_home
                else:
                    os.environ.pop("PA_HOME", None)

            assert calls == [True]


class TestWeeklyDigestFailureDiagnostics(unittest.TestCase):
    """2026-10-04 'unknown error' incidents: both scheduled runs were killed by
    the runner's 300s timeout with EMPTY stdout and EMPTY stderr, so the
    failure alert rendered the opaque placeholder instead of a cause. The
    script must surface the real failing step and error text on every failure
    path — catchable exceptions via stderr + exit 1, hard kills via the
    progress file — and must not leave an unbounded subprocess that can hang
    past the runner's timeout in the first place."""

    def _patch_hermetic(self, temp_dir, compose_digest=None, card=None):
        """Point PA_HOME at temp_dir and stub the subprocess readers."""
        import contextlib
        import io

        self._old_pa_home = os.environ.get("PA_HOME")
        os.environ["PA_HOME"] = temp_dir
        self._saved = {
            name: getattr(weekly_digest, name)
            for name in ("get_slo_summary", "get_rules_summary",
                         "read_secrets_due", "read_new_feature_count",
                         "_deliver_inbox_card", "compose_digest")
        }
        weekly_digest.get_slo_summary = lambda *a, **k: "bot-reply-delivery:OK"
        weekly_digest.get_rules_summary = lambda *a, **k: {"ok": False}
        weekly_digest.read_secrets_due = lambda *a, **k: []
        weekly_digest.read_new_feature_count = lambda since_iso: 0
        if compose_digest is not None:
            weekly_digest.compose_digest = compose_digest
        if card is not None:
            weekly_digest._deliver_inbox_card = card
        else:
            weekly_digest._deliver_inbox_card = lambda digest: None

    def _unpatch(self):
        for name, fn in self._saved.items():
            setattr(weekly_digest, name, fn)
        if self._old_pa_home is not None:
            os.environ["PA_HOME"] = self._old_pa_home
        else:
            os.environ.pop("PA_HOME", None)

    def test_step_failure_reports_step_and_error_text(self):
        """A crash inside a gather/compose step must exit 1 with stderr naming
        the failing step AND the error text — never a bare opaque failure."""
        import contextlib
        import io

        def broken_compose(*a, **k):
            raise RuntimeError("census malformed: missing 'families'")

        with tempfile.TemporaryDirectory() as temp_dir:
            try:
                self._patch_hermetic(temp_dir, compose_digest=broken_compose)
                stdout, stderr = io.StringIO(), io.StringIO()
                with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                    with self.assertRaises(SystemExit) as cm:
                        weekly_digest.main()
                assert cm.exception.code == 1
                err = stderr.getvalue()
                assert "FAILED at step 'compose digest'" in err, (
                    f"stderr must name the failing step; got: {err!r}")
                assert "census malformed: missing 'families'" in err, (
                    f"stderr must carry the real error text; got: {err!r}")
                # Post-mortem capture (survives even a hard kill of a later
                # run): the progress file records the step and the error.
                progress = open(
                    os.path.join(temp_dir, "weekly-digest-progress.txt"),
                    encoding="utf-8").read()
                assert "FAILED at step 'compose digest'" in progress
                assert "census malformed" in progress
            finally:
                self._unpatch()

    def test_success_run_records_steps_and_completion(self):
        """A clean run leaves a progress file naming the steps reached and
        ending in an explicit completion marker, without writing to stderr."""
        import contextlib
        import io

        with tempfile.TemporaryDirectory() as temp_dir:
            try:
                self._patch_hermetic(temp_dir)
                stdout, stderr = io.StringIO(), io.StringIO()
                with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                    weekly_digest.main()
                assert stderr.getvalue() == "", (
                    f"a clean run must keep stderr empty; got: {stderr.getvalue()!r}")
                progress = open(
                    os.path.join(temp_dir, "weekly-digest-progress.txt"),
                    encoding="utf-8").read()
                assert "step: compose digest" in progress
                assert "digest completed OK" in progress
            finally:
                self._unpatch()

    def test_inbox_card_subprocess_is_bounded_and_timeout_survivable(self):
        """The task_complete.py card subprocess must run with a timeout — it
        was unbounded on 2026-10-04 and a hang there (after stdout buffering)
        is the recorded 300s-timeout/'unknown error' failure — and a timeout
        must be survivable (digest already delivered via stdout)."""
        import subprocess
        from unittest import mock

        with tempfile.TemporaryDirectory() as temp_dir:
            try:
                self._patch_hermetic(temp_dir, card=weekly_digest._deliver_inbox_card)
                seen = {}

                def fake_run(argv, **kwargs):
                    seen["argv"] = argv
                    seen["kwargs"] = kwargs
                    return _FakeCompletedProcess(0, "")

                with mock.patch("subprocess.run", side_effect=fake_run):
                    weekly_digest._deliver_inbox_card("# Weekly Brief — Week 2026-W41\n\nbody")
                assert "timeout" in seen.get("kwargs", {}), (
                    "the card subprocess must carry an explicit timeout; an "
                    "unbounded run is what hung past the runner's 300s timeout "
                    f"on 2026-10-04 (kwargs: {seen.get('kwargs')})")

                def slow_run(argv, **kwargs):
                    raise subprocess.TimeoutExpired(argv, 60)

                with mock.patch("subprocess.run", side_effect=slow_run):
                    # must not raise — the digest itself already went to stdout
                    weekly_digest._deliver_inbox_card("# Weekly Brief — Week 2026-W41\n\nbody")
            finally:
                self._unpatch()

    def test_digest_print_flushes_stdout(self):
        """The digest print must flush stdout: piped stdout is block-buffered,
        and a later hard kill (2026-10-04 timeouts) silently discarded the
        already-composed digest, leaving the run with empty output."""
        import contextlib
        import io

        class _RecordingStdout:
            def __init__(self):
                self._buf = []
                self.flushes = 0

            def write(self, s):
                self._buf.append(s)
                return len(s)

            def flush(self):
                self.flushes += 1

            def getvalue(self):
                return "".join(self._buf)

        with tempfile.TemporaryDirectory() as temp_dir:
            try:
                self._patch_hermetic(temp_dir)
                rec = _RecordingStdout()
                with contextlib.redirect_stdout(rec):
                    weekly_digest.main()
                assert "# Weekly Brief" in rec.getvalue()
                assert rec.flushes >= 1, (
                    "stdout was never flushed — a hard kill after the digest "
                    "print would discard the composed digest (the 2026-10-04 "
                    "empty-output timeouts)")
            finally:
                self._unpatch()

    def test_reader_soft_failure_records_error_text_when_tracing(self):
        """A subprocess reader that fails soft (returns None by contract) must
        still record the real error text in the active run's progress file —
        sections stay silent in the digest, but the cause becomes visible."""
        with tempfile.TemporaryDirectory() as temp_dir:
            try:
                weekly_digest._begin_trace(temp_dir)

                def boom(cmd):
                    raise RuntimeError("rotate check hung")

                assert weekly_digest.read_secrets_due(runner=boom) is None
                assert weekly_digest.get_rules_summary(runner=boom) is None
                progress = open(
                    os.path.join(temp_dir, "weekly-digest-progress.txt"),
                    encoding="utf-8").read()
                assert "rotate check hung" in progress, (
                    f"reader error text must land in the progress file; got: {progress!r}")
                assert "secrets-due" in progress
                assert "rules summary" in progress
            finally:
                weekly_digest._TRACE_PATH = None

    def test_reader_nonzero_exit_records_stderr_tail_when_tracing(self):
        """A non-zero subprocess exit records the child's stderr tail — the
        real error text, not just the fact of a failure."""
        with tempfile.TemporaryDirectory() as temp_dir:
            try:
                weekly_digest._begin_trace(temp_dir)
                assert weekly_digest.read_secrets_due(
                    runner=lambda cmd: _FakeCompletedProcess(1, "", "rotate_secrets: keyring locked")
                ) is None
                progress = open(
                    os.path.join(temp_dir, "weekly-digest-progress.txt"),
                    encoding="utf-8").read()
                assert "keyring locked" in progress
            finally:
                weekly_digest._TRACE_PATH = None


if __name__ == '__main__':
    unittest.main()
