"""
Tests for daily_digest.py — 2026-09-28 digest-simplify contract.

Tests cover:
- collect_run_rollup with window filter, corrupt out-of-window proof, status counting, worker mix, truncation
- count_failover from app.log.jsonl
- count_dlq from telegram-dlq.jsonl
- read_cost_rollup with injected runner
- SLO line via weekly_digest.get_slo_summary injected runner
- compose_daily_digest exact rendered strings: sections only with content,
  all-clear day, forbidden jargon absent, list cap; main() delivers body only
  (no _Dedup jargon trailer — the operator-facing text is the digest alone)
- compose_short_line consistency with the all-clear wording
"""

import json
import os
import sys
import tempfile
from datetime import datetime, timezone, timedelta

# Add pa/scripts to path for import
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
PA_SCRIPTS = os.path.abspath(os.path.join(SCRIPT_DIR, ".."))
sys.path.insert(0, PA_SCRIPTS)

import daily_digest

# Jargon that must NEVER reach operator-visible output (spec global rules).
FORBIDDEN_TOKENS = (
    "SLO", "DLQ", "Failover", "failover", "Alerts", "Self-Improver",
    "self-improver", "census", "family", "families", "dedup", "hitl",
    "rollback-failed", "validation-failed", "parked skills", "hitl-family",
)


def _clean_rollup(**skill_overrides):
    """A rollup with no failures — tests override skills as needed."""
    return {
        "runs": 12,
        "success": 12,
        "error": 0,
        "rate_limited": 0,
        "durationMs": 0,
        "workers": {},
        "skills": {},
    }


def test_collect_run_rollup_window_filter_via_corrupt_out_of_window_file():
    """Out-of-window .meta files are never read, even if corrupt.
    Filename timestamp filtering happens BEFORE the file open.
    A deliberately corrupt out-of-window file proves the filter works:
    if the file were read, json.loads would raise and the test would fail."""
    with tempfile.TemporaryDirectory() as temp_dir:
        old_pa_home = os.environ.get("PA_HOME")
        os.environ["PA_HOME"] = temp_dir

        try:
            # Create logs directory structure
            logs_dir = os.path.join(temp_dir, "logs")
            skill_dir = os.path.join(logs_dir, "test-skill")
            os.makedirs(skill_dir, exist_ok=True)

            now = datetime.now(timezone.utc)
            in_window = now - timedelta(hours=12)  # Within 24h window
            out_window = now - timedelta(hours=30)  # Outside 24h window

            # In-window valid .meta file
            in_meta_path = os.path.join(skill_dir, f"{in_window.strftime('%Y%m%d-%H%M%S')}-abc123.meta")
            with open(in_meta_path, "w", encoding="utf-8") as f:
                json.dump({
                    "status": "success",
                    "durationMs": 1234,
                    "worker": "agy"
                }, f)

            # Out-of-window CORRUPT .meta file (invalid JSON that would crash json.loads)
            out_meta_path = os.path.join(skill_dir, f"{out_window.strftime('%Y%m%d-%H%M%S')}-def456.meta")
            with open(out_meta_path, "w", encoding="utf-8") as f:
                f.write("{corrupt json that would fail parse")  # Invalid JSON

            rollup, truncated = daily_digest.collect_run_rollup(hours=24, pa_home=temp_dir)

            # Should count only the in-window file; corrupt out-of-window file never opened
            assert rollup["runs"] == 1, f"Expected 1 run, got {rollup['runs']}"
            assert rollup["success"] == 1
            assert truncated is False

        finally:
            if old_pa_home:
                os.environ["PA_HOME"] = old_pa_home
            else:
                os.environ.pop("PA_HOME", None)


def test_collect_run_rollup_status_counts_and_worker_mix():
    """Aggregates status (success/error/rate_limited) and worker counts correctly per skill and globally."""
    with tempfile.TemporaryDirectory() as temp_dir:
        old_pa_home = os.environ.get("PA_HOME")
        os.environ["PA_HOME"] = temp_dir

        try:
            logs_dir = os.path.join(temp_dir, "logs")
            skill_dir = os.path.join(logs_dir, "test-skill")
            os.makedirs(skill_dir, exist_ok=True)

            now = datetime.now(timezone.utc)
            ts = now - timedelta(hours=1)

            # Create multiple .meta files with different statuses and workers
            for i, (status, worker) in enumerate([
                ("success", "agy"),
                ("success", "agy"),
                ("error", "claude"),
                ("rate_limited", "agy"),
                ("success", "zclaude"),
            ]):
                meta_path = os.path.join(skill_dir, f"{ts.strftime('%Y%m%d-%H%M%S')}-{i:012x}.meta")
                with open(meta_path, "w", encoding="utf-8") as f:
                    json.dump({
                        "status": status,
                        "durationMs": 100 * (i + 1),
                        "worker": worker
                    }, f)

            rollup, truncated = daily_digest.collect_run_rollup(hours=24, pa_home=temp_dir)

            # Top-level totals
            assert rollup["runs"] == 5
            assert rollup["success"] == 3
            assert rollup["error"] == 1
            assert rollup["rate_limited"] == 1
            assert rollup["durationMs"] == 1500  # 100+200+300+400+500
            assert rollup["workers"]["agy"] == 3
            assert rollup["workers"]["claude"] == 1
            assert rollup["workers"]["zclaude"] == 1
            assert truncated is False

            # Per-skill breakdown
            assert "test-skill" in rollup["skills"]
            skill_data = rollup["skills"]["test-skill"]
            assert skill_data["runs"] == 5
            assert skill_data["success"] == 3
            assert skill_data["error"] == 1
            assert skill_data["rate_limited"] == 1
            assert skill_data["workers"]["agy"] == 3
            assert skill_data["workers"]["claude"] == 1
            assert skill_data["workers"]["zclaude"] == 1

        finally:
            if old_pa_home:
                os.environ["PA_HOME"] = old_pa_home
            else:
                os.environ.pop("PA_HOME", None)


def test_collect_run_rollup_truncated_flag():
    """Returns truncated=True when max_meta cap is hit."""
    with tempfile.TemporaryDirectory() as temp_dir:
        old_pa_home = os.environ.get("PA_HOME")
        os.environ["PA_HOME"] = temp_dir

        try:
            logs_dir = os.path.join(temp_dir, "logs")
            skill_dir = os.path.join(logs_dir, "test-skill")
            os.makedirs(skill_dir, exist_ok=True)

            now = datetime.now(timezone.utc)
            ts = now - timedelta(hours=1)

            # Create 5 .meta files but cap at 3
            for i in range(5):
                meta_path = os.path.join(skill_dir, f"{ts.strftime('%Y%m%d-%H%M%S')}-{i:012x}.meta")
                with open(meta_path, "w", encoding="utf-8") as f:
                    json.dump({"status": "success", "durationMs": 100, "worker": "agy"}, f)

            rollup, truncated = daily_digest.collect_run_rollup(hours=24, pa_home=temp_dir, max_meta=3)

            assert rollup["runs"] == 3  # Only 3 read due to cap
            assert truncated is True

        finally:
            if old_pa_home:
                os.environ["PA_HOME"] = old_pa_home
            else:
                os.environ.pop("PA_HOME", None)


def test_count_failover():
    """Counts failover events and skill-exhaustion cascades from app.log.jsonl."""
    with tempfile.TemporaryDirectory() as temp_dir:
        old_pa_home = os.environ.get("PA_HOME")
        os.environ["PA_HOME"] = temp_dir

        try:
            now = datetime.now(timezone.utc)
            recent = now - timedelta(hours=12)
            old = now - timedelta(hours=30)

            log_path = os.path.join(temp_dir, "app.log.jsonl")
            with open(log_path, "w", encoding="utf-8") as f:
                # In-window failover event
                f.write(json.dumps({
                    "timestamp": recent.isoformat().replace("+00:00", "Z"),
                    "kind": "failover",
                    "message": "Worker switched"
                }) + "\n")
                # In-window skill exhaustion
                f.write(json.dumps({
                    "timestamp": recent.isoformat().replace("+00:00", "Z"),
                    "kind": "other",
                    "message": "Skill exhausted: test-skill failed 3 times"
                }) + "\n")
                # Out-of-window event (should be ignored)
                f.write(json.dumps({
                    "timestamp": old.isoformat().replace("+00:00", "Z"),
                    "kind": "failover",
                    "message": "Old switch"
                }) + "\n")
                # Malformed line (should be skipped)
                f.write("not valid json\n")

            counts = daily_digest.count_failover(hours=24, pa_home=temp_dir)

            assert counts["bot_switches"] == 1
            assert counts["exhausted"] == 1

        finally:
            if old_pa_home:
                os.environ["PA_HOME"] = old_pa_home
            else:
                os.environ.pop("PA_HOME", None)


def test_count_dlq():
    """Counts DLQ entries and quarantined items from telegram-dlq.jsonl."""
    with tempfile.TemporaryDirectory() as temp_dir:
        old_pa_home = os.environ.get("PA_HOME")
        os.environ["PA_HOME"] = temp_dir

        try:
            now = datetime.now(timezone.utc)
            recent = now - timedelta(hours=12)
            old = now - timedelta(hours=30)

            dlq_path = os.path.join(temp_dir, "telegram-dlq.jsonl")
            with open(dlq_path, "w", encoding="utf-8") as f:
                # In-window normal entry
                f.write(json.dumps({
                    "timestamp": recent.isoformat().replace("+00:00", "Z"),
                    "quarantined": False
                }) + "\n")
                # In-window quarantined entry
                f.write(json.dumps({
                    "timestamp": recent.isoformat().replace("+00:00", "Z"),
                    "quarantined": True
                }) + "\n")
                # Out-of-window entry (should be ignored)
                f.write(json.dumps({
                    "timestamp": old.isoformat().replace("+00:00", "Z"),
                    "quarantined": False
                }) + "\n")

            counts = daily_digest.count_dlq(hours=24, pa_home=temp_dir)

            assert counts["total"] == 2
            assert counts["quarantined"] == 1

        finally:
            if old_pa_home:
                os.environ["PA_HOME"] = old_pa_home
            else:
                os.environ.pop("PA_HOME", None)


class _FakeCompletedProcess:
    """Minimal stand-in for subprocess.CompletedProcess, for injected runners."""
    def __init__(self, returncode, stdout):
        self.returncode = returncode
        self.stdout = stdout


def test_read_cost_rollup_with_injected_runner():
    """Injected runner returning D4 JSON → totals feed the spend line."""
    payload = {
        "period": "day",
        "generatedAt": "2026-08-27T12:00:00Z",
        "skillFilter": None,
        "rows": [
            {"worker": "agy", "model": None, "skill": "test-skill", "runs": 10,
             "tokensIn": 1000, "tokensOut": 500, "tokensThinking": 0, "tokensCacheRead": 0,
             "totalTokens": 1500, "estCostUsd": 0.001234}
        ],
        "totals": {
            "runs": 10, "tokensIn": 1000, "tokensOut": 500, "tokensThinking": 0,
            "tokensCacheRead": 0, "totalTokens": 1500, "estCostUsd": 0.001234
        },
        "unpricedKeys": []
    }

    calls = []

    def fake_runner(cmd):
        calls.append(cmd)
        return _FakeCompletedProcess(0, json.dumps(payload))

    result = daily_digest.read_cost_rollup(runner=fake_runner)

    assert result == payload
    assert len(calls) == 1
    assert calls[0][0] == "node"
    assert "costs" in calls[0]
    assert "--day" in calls[0]
    assert "--json" in calls[0]


def test_read_cost_rollup_fallback_on_runner_failure():
    """Runner raising or returning non-zero → None → 'AI spend: unavailable today.'"""
    import subprocess

    def timeout_runner(cmd):
        raise subprocess.TimeoutExpired(cmd=cmd, timeout=30)

    def failing_runner(cmd):
        return _FakeCompletedProcess(1, "")

    for runner in (timeout_runner, failing_runner):
        result = daily_digest.read_cost_rollup(runner=runner)
        assert result is None, f"expected None from {runner.__name__}, got {result}"

    # The None costs render the ONE allowed unavailable variant.
    digest = daily_digest.compose_daily_digest(
        rollup=_clean_rollup(),
        costs=None,
        failover={"bot_switches": 0, "exhausted": 0},
        dlq={"total": 0, "quarantined": 0},
        slo_line="bot-reply-delivery:OK",
        today="2026-09-28",
    )
    assert "AI spend: unavailable today." in digest


def test_human_date():
    """human_date renders the spec's human date format for the title."""
    assert daily_digest.human_date("2026-09-28") == "Mon 28 Sep"
    # Fallback: unparseable input is returned unchanged.
    assert daily_digest.human_date("not-a-date") == "not-a-date"


def test_slo_line_via_weekly_digest_import():
    """Proves the import wiring from weekly_digest.get_slo_summary."""
    payload = {
        "month": "2026-08",
        "generatedAt": "2026-08-27T12:00:00Z",
        "services": [
            {"service": "test-service", "status": "ok"}
        ]
    }

    def fake_runner(cmd):
        return _FakeCompletedProcess(0, json.dumps(payload))

    # Import the function from weekly_digest (same-directory import)
    from weekly_digest import get_slo_summary

    result = get_slo_summary(month="2026-08", runner=fake_runner)
    assert "test-service:OK" in result


def test_compose_daily_digest_all_clean_exact():
    """A healthy day: title + spend line + the single all-clear line, nothing
    else — and NONE of the forbidden jargon anywhere."""
    result = daily_digest.compose_daily_digest(
        rollup=_clean_rollup(),
        costs={"totals": {"totalTokens": 58_900_000, "estCostUsd": 16.63}, "unpricedKeys": []},
        failover={"bot_switches": 0, "exhausted": 0},
        dlq={"total": 0, "quarantined": 0},
        slo_line="bot-reply-delivery:OK | daily-mail-brief:OK | catchup-heartbeat:OK",
        today="2026-09-28",
    )

    assert result == (
        "# Daily Brief — Mon 28 Sep\n"
        "\n"
        "AI spend last 24h: $16.63 (58.9M tokens).\n"
        "\n"
        "Nothing needs your attention today."
    )
    for token in FORBIDDEN_TOKENS:
        assert token not in result, f"forbidden token {token!r} in output:\n{result}"


def test_compose_daily_digest_partial_and_all_failed_bullets():
    """One bullet per failing skill: '1 of 3 runs failed' vs 'all 3 runs failed';
    the rate-limit clause only appends when that skill hit rate limits; healthy
    skills never appear."""
    rollup = _clean_rollup()
    rollup["skills"] = {
        "daily-mail-brief": {"runs": 3, "success": 2, "error": 1, "rate_limited": 0, "workers": {}},
        "topic-migration": {"runs": 3, "success": 0, "error": 3, "rate_limited": 0, "workers": {}},
        "flaky-skill": {"runs": 4, "success": 1, "error": 1, "rate_limited": 2, "workers": {}},
        "healthy-skill": {"runs": 5, "success": 5, "error": 0, "rate_limited": 0, "workers": {}},
    }

    result = daily_digest.compose_daily_digest(
        rollup=rollup,
        costs={"totals": {"totalTokens": 1000, "estCostUsd": 0.5}, "unpricedKeys": []},
        failover={"bot_switches": 0, "exhausted": 0},
        dlq={"total": 0, "quarantined": 0},
        slo_line="bot-reply-delivery:OK",
        today="2026-09-28",
    )

    assert "- flaky-skill: 1 of 4 runs failed; 2 runs hit rate limits" in result
    assert "- daily-mail-brief: 1 of 3 runs failed" in result
    assert "- topic-migration: all 3 runs failed" in result
    assert "healthy-skill" not in result
    assert "Everything else ran normally." in result
    assert "Nothing needs your attention" not in result


def test_compose_daily_digest_rate_limit_clause_singular():
    """'1 run hit rate limits' — singular clause stays grammatical."""
    rollup = _clean_rollup()
    rollup["skills"] = {
        "solo-skill": {"runs": 2, "success": 1, "error": 1, "rate_limited": 1, "workers": {}},
    }
    bullets = daily_digest.problem_bullets(rollup)
    assert bullets == ["solo-skill: 1 of 2 runs failed; 1 run hit rate limits"]


def test_compose_daily_digest_slo_delivery_line():
    """SLO exhausted → the plain delivery line; all-OK → the section is absent."""
    result = daily_digest.compose_daily_digest(
        rollup=_clean_rollup(),
        costs={"totals": {"totalTokens": 1000, "estCostUsd": 0.5}, "unpricedKeys": []},
        failover={"bot_switches": 0, "exhausted": 0},
        dlq={"total": 0, "quarantined": 0},
        slo_line="bot-reply-delivery:EXHAUSTED | daily-mail-brief:OK",
        today="2026-09-28",
    )
    assert (
        "Message delivery was unreliable this month "
        "(the reliability budget for bot-reply-delivery is used up)."
    ) in result
    assert "Everything else ran normally." in result

    all_ok = daily_digest.compose_daily_digest(
        rollup=_clean_rollup(),
        costs={"totals": {"totalTokens": 1000, "estCostUsd": 0.5}, "unpricedKeys": []},
        failover={"bot_switches": 0, "exhausted": 0},
        dlq={"total": 0, "quarantined": 0},
        slo_line="bot-reply-delivery:OK | daily-mail-brief:OK",
        today="2026-09-28",
    )
    assert "unreliable" not in all_ok
    assert "Nothing needs your attention today." in all_ok


def test_compose_daily_digest_dlq_and_failover_sections():
    """Failover events and stuck messages render their exact sentences only
    when non-zero; empty DLQ → section absent."""
    result = daily_digest.compose_daily_digest(
        rollup=_clean_rollup(),
        costs={"totals": {"totalTokens": 1000, "estCostUsd": 0.5}, "unpricedKeys": []},
        failover={"bot_switches": 2, "exhausted": 0},
        dlq={"total": 3, "quarantined": 1},
        slo_line="bot-reply-delivery:OK",
        today="2026-09-28",
    )
    assert "The system switched to a backup AI model 2 times in the last 24h." in result
    assert "3 notifications could not be delivered and were parked for review." in result

    quiet = daily_digest.compose_daily_digest(
        rollup=_clean_rollup(),
        costs=None,
        failover={"bot_switches": 0, "exhausted": 5},
        dlq={"total": 0, "quarantined": 0},
        slo_line="bot-reply-delivery:OK",
        today="2026-09-28",
    )
    assert "backup AI model" not in quiet
    assert "could not be delivered" not in quiet
    # Zero failover events keep the all-clear closing even with failed costs.
    assert "AI spend: unavailable today." in quiet
    assert "Nothing needs your attention today." in quiet


def test_compose_daily_digest_list_cap():
    """More than 5 failing skills → 5 bullets + '… and N more'."""
    rollup = _clean_rollup()
    rollup["skills"] = {
        f"skill-{i}": {"runs": 2, "success": 1, "error": 1, "rate_limited": 0, "workers": {}}
        for i in range(7)
    }
    bullets = daily_digest.problem_bullets(rollup)
    assert len(bullets) == 6
    assert bullets[-1] == "… and 2 more"
    result = daily_digest.compose_daily_digest(
        rollup=rollup,
        costs={"totals": {"totalTokens": 1000, "estCostUsd": 0.5}, "unpricedKeys": []},
        failover={"bot_switches": 0, "exhausted": 0},
        dlq={"total": 0, "quarantined": 0},
        slo_line="bot-reply-delivery:OK",
        today="2026-09-28",
    )
    assert "- … and 2 more" in result


def test_compose_short_line_both_branches():
    """compose_short_line: healthy → all-clear + AI spend line; problems → the
    first bullet; both clamped to 160 chars. The all-clear wording must stay in
    sync with the digest's closing line (the short-line detection keys on it)."""
    healthy = (
        "# Daily Brief — Mon 28 Sep\n"
        "\n"
        "AI spend last 24h: $16.63 (58.9M tokens).\n"
        "\n"
        "Nothing needs your attention today."
    )
    assert daily_digest.compose_short_line(healthy, "fallback") == (
        "Nothing needs your attention today. AI spend last 24h: $16.63 (58.9M tokens)."
    )

    problems = (
        "# Daily Brief — Mon 28 Sep\n"
        "\n"
        "- topic-migration: all 3 runs failed\n"
        "\n"
        "AI spend last 24h: $1.00 (1.0K tokens).\n"
        "\n"
        "Everything else ran normally."
    )
    assert daily_digest.compose_short_line(problems, "fallback") == (
        "Needs attention: topic-migration: all 3 runs failed"
    )

    # Clamp to 160 chars
    long_bullet = "- " + "x" * 300
    long_digest = "# t\n\n" + long_bullet + "\n"
    assert len(daily_digest.compose_short_line(long_digest, "fallback")) == 160

    # An attention day whose sections carry bare sentences (no "- " bullets —
    # e.g. a failover-only day) still surfaces, not the bare title fallback.
    failover_only = (
        "# Daily Brief — Mon 28 Sep\n"
        "\n"
        "The system switched to a backup AI model 2 times in the last 24h.\n"
        "\n"
        "AI spend last 24h: $1.00 (1.0K tokens).\n"
        "\n"
        "Everything else ran normally."
    )
    assert daily_digest.compose_short_line(failover_only, "Daily brief · 2026-09-28") == (
        "Needs attention: The system switched to a backup AI model 2 times in the last 24h."
    )


def test_never_imports_telegram_notify():
    """Intent rule: stdout relay only — neither digest ever imports
    telegram_notify (the 2026-08-17 failure class).

    Session-composition safe: pytest imports every test module at collection,
    BEFORE any test runs, so a sibling test file doing a top-level
    `import telegram_notify` (e.g. test_telegram_notify.py) already puts it in
    sys.modules. The guard therefore evicts any pre-existing copies and
    fresh-imports weekly_digest: it fails iff weekly_digest's own import graph
    pulls telegram_notify in. Popped modules are restored afterwards so the
    rest of the session keeps its original module objects."""
    import importlib

    saved_notify = sys.modules.pop("telegram_notify", None)
    saved_weekly = sys.modules.pop("weekly_digest", None)
    try:
        importlib.import_module("weekly_digest")
        assert "telegram_notify" not in sys.modules, (
            "weekly_digest imported telegram_notify — digests are stdout "
            "relay only (2026-08-17 failure class)"
        )
    finally:
        if saved_notify is not None:
            sys.modules["telegram_notify"] = saved_notify
        if saved_weekly is not None:
            sys.modules["weekly_digest"] = saved_weekly


def test_main_hermetic_with_monkeypatched_readers():
    """main() runs hermetic with temp PA_HOME and monkeypatched subprocess readers.
    Asserts stdout is the bare digest — Brief title, all-clear line, NO
    "_Dedup" jargon trailer (nothing consumes that line runner-side, so it
    would be delivered to the operator as literal unintelligible text) — and
    no exception is raised."""
    import contextlib
    import io

    with tempfile.TemporaryDirectory() as temp_dir:
        old_pa_home = os.environ.get("PA_HOME")
        os.environ["PA_HOME"] = temp_dir

        real_cost_rollup = daily_digest.read_cost_rollup
        real_slo_summary = daily_digest.get_slo_summary
        real_deliver = daily_digest._deliver_inbox_card

        try:
            def fake_cost_rollup(runner=None):
                return {"totals": {"totalTokens": 0, "estCostUsd": 0}, "unpricedKeys": []}

            def fake_slo_summary(month=None, runner=None):
                return "bot-reply-delivery:OK"

            daily_digest.read_cost_rollup = fake_cost_rollup
            daily_digest.get_slo_summary = fake_slo_summary
            daily_digest._deliver_inbox_card = lambda digest, pa_home: None

            stdout, stderr = io.StringIO(), io.StringIO()
            try:
                with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                    daily_digest.main()
            except SystemExit as exc:
                raise AssertionError(
                    f"main() exited with {exc.code}; main() must print to stdout and never exit"
                )

            out = stdout.getvalue()
            err = stderr.getvalue()

            assert "# Daily Brief — " in out
            assert "_Dedup" not in out, (
                f"the _Dedup trailer is dead jargon delivered to the operator; "
                f"stdout:\n{out}"
            )
            assert "Nothing needs your attention today." in out
            assert "AI spend last 24h:" in out
            for token in FORBIDDEN_TOKENS:
                assert token not in out, f"forbidden token {token!r} in main() output"

        finally:
            daily_digest.read_cost_rollup = real_cost_rollup
            daily_digest.get_slo_summary = real_slo_summary
            daily_digest._deliver_inbox_card = real_deliver
            if old_pa_home:
                os.environ["PA_HOME"] = old_pa_home
            else:
                os.environ.pop("PA_HOME", None)


def _run_hermetic_main(pa_home, totals, ist_date, card_log):
    """Run daily_digest.main() once with hermetic readers in PA_HOME=pa_home.

    Monkeypatches the subprocess readers, ist_today and the inbox-card
    deliverer; restores them afterwards. Returns (stdout, stderr) text.
    card_log collects the digest passed to each card delivery.
    """
    import contextlib
    import io

    old_pa_home = os.environ.get("PA_HOME")
    os.environ["PA_HOME"] = pa_home
    real_cost = daily_digest.read_cost_rollup
    real_slo = daily_digest.get_slo_summary
    real_deliver = daily_digest._deliver_inbox_card
    real_today = daily_digest.ist_today

    try:
        daily_digest.read_cost_rollup = lambda runner=None: {
            "totals": dict(totals), "unpricedKeys": []
        }
        daily_digest.get_slo_summary = lambda month=None, runner=None: (
            "bot-reply-delivery:OK"
        )
        daily_digest.ist_today = lambda: ist_date
        daily_digest._deliver_inbox_card = lambda digest, ph: card_log.append(digest)

        stdout, stderr = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            daily_digest.main()
        return stdout.getvalue(), stderr.getvalue()
    finally:
        daily_digest.read_cost_rollup = real_cost
        daily_digest.get_slo_summary = real_slo
        daily_digest.ist_today = real_today
        daily_digest._deliver_inbox_card = real_deliver
        if old_pa_home:
            os.environ["PA_HOME"] = old_pa_home
        else:
            os.environ.pop("PA_HOME", None)


_ZERO_TOTALS = {"totalTokens": 1000, "estCostUsd": 0.5}


def test_main_dedupes_identical_retry_same_day():
    """The 2026-09-25/26 duplicate-delivery incidents: a failed-send retry
    re-runs the script and re-delivers an identical copy. A second same-day
    run with identical content must NOT re-deliver — stdout is the NO_OUTPUT
    sentinel (never empty: empty stdout on a telegram_output skill is itself
    recorded as a failure) and the inbox card is created only once."""
    import tempfile

    with tempfile.TemporaryDirectory() as temp_dir:
        card_log = []
        out1, _ = _run_hermetic_main(temp_dir, _ZERO_TOTALS, "2026-09-28", card_log)
        assert "# Daily Brief — " in out1
        assert len(card_log) == 1

        out2, err2 = _run_hermetic_main(temp_dir, _ZERO_TOTALS, "2026-09-28", card_log)

        assert out2.strip() == "NO_OUTPUT", (
            f"retry re-delivered the digest instead of deduping; stdout:\n{out2}"
        )
        assert "# Daily Brief" not in out2
        assert len(card_log) == 1, (
            f"retry re-created the inbox card {len(card_log) - 1} extra time(s)"
        )
        assert "already delivered" in err2


def test_main_delivers_changed_content_same_day():
    """Same day, but the content genuinely changed (spend updated) → the update
    is delivered, and the marker now points at the new content."""
    import tempfile

    with tempfile.TemporaryDirectory() as temp_dir:
        card_log = []
        _run_hermetic_main(temp_dir, {"totalTokens": 1000, "estCostUsd": 0.5},
                           "2026-09-28", card_log)
        out2, _ = _run_hermetic_main(
            temp_dir, {"totalTokens": 900_000, "estCostUsd": 2.25},
            "2026-09-28", card_log)

        assert "# Daily Brief — " in out2
        assert "$2.25" in out2
        assert len(card_log) == 2

        # The third identical retry is now deduped against the NEW content.
        out3, _ = _run_hermetic_main(
            temp_dir, {"totalTokens": 900_000, "estCostUsd": 2.25},
            "2026-09-28", card_log)
        assert out3.strip() == "NO_OUTPUT"
        assert len(card_log) == 2


def test_main_delivers_next_day_after_dedup():
    """After a deduped retry, the NEXT day's digest still delivers (the marker
    is per-date, never a permanent mute)."""
    import tempfile

    with tempfile.TemporaryDirectory() as temp_dir:
        card_log = []
        _run_hermetic_main(temp_dir, _ZERO_TOTALS, "2026-09-28", card_log)
        out2, _ = _run_hermetic_main(temp_dir, _ZERO_TOTALS, "2026-09-28", card_log)
        assert out2.strip() == "NO_OUTPUT"

        out3, _ = _run_hermetic_main(temp_dir, _ZERO_TOTALS, "2026-09-29", card_log)
        assert "# Daily Brief — " in out3
        assert len(card_log) == 2


def test_sent_state_survives_corrupt_file():
    """A corrupt/unreadable delivery marker fail-opens to 'deliver' — the worst
    case is one duplicate, never a silently missing digest."""
    import tempfile

    with tempfile.TemporaryDirectory() as temp_dir:
        state_path = os.path.join(temp_dir, "daily-digest-sent.json")
        with open(state_path, "w", encoding="utf-8") as f:
            f.write("{corrupt")
        assert daily_digest._load_sent_state(temp_dir) is None


if __name__ == "__main__":
    for name, fn in sorted(list(globals().items())):
        if name.startswith("test_") and callable(fn):
            fn()
            print(f"[OK] {name} passed")
    print("\nAll tests passed!")
