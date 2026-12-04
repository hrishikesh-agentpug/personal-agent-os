#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
Daily Brief — 24h exceptions-only rollup (2026-09-28 digest-simplify spec).

Sections, in order, each present ONLY when it has content:
1. Problems (last 24h) — one bullet per skill with failed runs
2. Delivery to you     — SLO services that were not OK this month
3. Failover            — backup-AI-model switches
4. Stuck messages      — undeliverable notifications parked for review
5. Spending            — ALWAYS exactly one line (or its unavailable variant)
6. Closing line        — all-clear, or "everything else ran normally"

A healthy day is the title, the spend line and the all-clear line and nothing
else. Every list is capped at 5 with "… and N more". A failed data source
omits its section silently (the reader is the human owner) — the spend line's
unavailable variant is the sole exception.

Sources (all deterministic, no LLM):
- ~/.pa/logs/*/*/*.meta files (RunMeta JSON from pa executions)
- pa costs --day --json (token & cost totals, rolling 24h)
- ~/.pa/app.log.jsonl (failover events)
- ~/.pa/telegram-dlq.jsonl (dead letter queue)
- pa slo report --json (via weekly_digest.get_slo_summary)

Stdout relay only — this script NEVER imports telegram_notify (2026-08-17 failure class).
Output is consumed by pa's stdout→telegram_output relay (redacts secrets at pa/src/telegram.ts:114).

A per-day delivery marker (<PA_HOME>/daily-digest-sent.json) makes re-runs
idempotent: a failed-send retry re-executes this script, and re-delivering an
identical copy is how the operator received the same digest four times
(2026-09-25/26 incidents). A retry whose content matches what was already
delivered that day prints the NO_OUTPUT sentinel instead of the digest.
(The old "_Dedup: daily-digest-<date>_" stdout trailer was removed
2026-10-02: no runner-side code ever parsed it, so it was delivered to the
operator as literal jargon at the bottom of every digest.)
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from typing import Any, Callable

# Import from same-directory weekly_digest (its module level is import-safe)
from weekly_digest import get_slo_summary, slo_problems_plain


def _pa_home() -> str:
    """Return ~/.pa path (PA_HOME env or default)."""
    pa_home = os.environ.get("PA_HOME")
    if pa_home:
        return pa_home
    home = os.environ.get("HOME") or os.environ.get("USERPROFILE")
    if not home:
        raise RuntimeError("Cannot determine home directory")
    return os.path.join(home, ".pa")


def _repo_root() -> str:
    """Return repo root (3×dirname of __file__, forward slashes)."""
    # pa/scripts/daily_digest.py → repo root
    return os.path.abspath(os.path.join(os.path.dirname(__file__), "../../"))


def _pa_js() -> str:
    """Return path to pa/dist/bin/pa.js."""
    return os.path.join(_repo_root(), "pa/dist/bin/pa.js")


def tz_offset_minutes() -> int:
    """Return the configured local offset in minutes east of UTC
    (PA_TZ_OFFSET_MINUTES env; default 0 = UTC, invalid input → 0)."""
    try:
        return int(os.environ.get("PA_TZ_OFFSET_MINUTES", "0"))
    except ValueError:
        return 0


def ist_today() -> str:
    """Return today's date in the configured local timezone as YYYY-MM-DD."""
    offset = timedelta(minutes=tz_offset_minutes())
    now = datetime.now(timezone.utc) + offset
    return now.strftime("%Y-%m-%d")


def human_date(date_str: str) -> str:
    """'2026-09-28' → 'Mon 28 Sep' (human date for the title). Unparseable
    input is returned unchanged."""
    try:
        dt = datetime.strptime(date_str, "%Y-%m-%d")
    except ValueError:
        return date_str
    return f"{dt.strftime('%a')} {dt.day} {dt.strftime('%b')}"


def _parse_meta_timestamp(filename: str) -> datetime | None:
    """Parse YYYYMMDD-HHMMSS from .meta filename; return None if invalid."""
    match = re.match(r"^(\d{8})-(\d{6})-[a-f0-9]+\.meta$", filename)
    if not match:
        return None
    date_str, time_str = match.groups()
    try:
        ts = datetime.strptime(f"{date_str}{time_str}", "%Y%m%d%H%M%S")
        return ts.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def collect_run_rollup(
    hours: int = 24,
    now: datetime | None = None,
    pa_home: str | None = None,
    max_meta: int = 20000,
) -> tuple[dict[str, Any], bool]:
    """
    Walk .meta files and aggregate run statistics per skill.

    R5 discipline: FILENAME timestamp filter BEFORE any read — out-of-window files
    are never opened, even if corrupt.

    Args:
        hours: Rolling window size in hours (default 24).
        now: Reference time (UTC); defaults to datetime.now(timezone.utc).
        pa_home: Path to ~/.pa; default from _pa_home().
        max_meta: Maximum .meta files to read (cap + truncated flag).

    Returns:
        (rollup_dict, truncated) where rollup_dict has keys:
        - runs: Total runs counted
        - success: Successful runs
        - error: Failed runs
        - rate_limited: Rate-limited runs
        - durationMs: Total duration in milliseconds
        - workers: Dict mapping worker name to count (global)
        - skills: Dict mapping skillDirName to {runs, success, error, rate_limited,
                   workers: {<worker>: count}}
        and truncated is True if the cap was hit.
    """
    if now is None:
        now = datetime.now(timezone.utc)
    if pa_home is None:
        pa_home = _pa_home()

    cutoff = now - timedelta(hours=hours)
    logs_dir = os.path.join(pa_home, "logs")

    rollup: dict[str, Any] = {
        "runs": 0,
        "success": 0,
        "error": 0,
        "rate_limited": 0,
        "durationMs": 0,
        "workers": {},
        "skills": {},
    }
    meta_count = 0
    truncated = False

    if not os.path.isdir(logs_dir):
        return rollup, False

    # Walk logs/<skill>/ directories
    for skill_dir in os.listdir(logs_dir):
        skill_path = os.path.join(logs_dir, skill_dir)
        if not os.path.isdir(skill_path):
            continue

        # Initialize per-skill aggregation
        skill_data: dict[str, Any] = {
            "runs": 0,
            "success": 0,
            "error": 0,
            "rate_limited": 0,
            "workers": {},
        }

        # Collect all .meta files, filter by filename timestamp first (R5)
        meta_files = []
        for entry in os.listdir(skill_path):
            if not entry.endswith(".meta"):
                continue
            ts = _parse_meta_timestamp(entry)
            if ts is None:
                continue
            if ts < cutoff:
                continue  # Out of window — never read this file
            meta_files.append((entry, ts))

        # Process newest-first (filename sort desc = newest first)
        meta_files.sort(key=lambda x: x[0], reverse=True)

        for entry, _ in meta_files:
            if meta_count >= max_meta:
                truncated = True
                break
            meta_path = os.path.join(skill_path, entry)

            try:
                with open(meta_path, encoding="utf-8") as f:
                    meta = json.loads(f.read())
            except (json.JSONDecodeError, IOError, OSError):
                # Skip corrupt/unreadable entries
                continue

            meta_count += 1
            rollup["runs"] += 1
            skill_data["runs"] += 1

            status = meta.get("status", "unknown")
            if status == "success":
                rollup["success"] += 1
                skill_data["success"] += 1
            elif status == "error":
                rollup["error"] += 1
                skill_data["error"] += 1
            elif status == "rate_limited":
                rollup["rate_limited"] += 1
                skill_data["rate_limited"] += 1

            duration = meta.get("durationMs", 0)
            rollup["durationMs"] += duration

            worker = meta.get("worker", "unknown")
            rollup["workers"][worker] = rollup["workers"].get(worker, 0) + 1
            skill_data["workers"][worker] = skill_data["workers"].get(worker, 0) + 1

        # Store skill data if we have any runs
        if skill_data["runs"] > 0:
            rollup["skills"][skill_dir] = skill_data

        if truncated:
            break

    return rollup, truncated


def read_cost_rollup(runner: Callable | None = None) -> dict[str, Any] | None:
    """
    Run `pa costs --day --json` and return parsed JSON.

    Args:
        runner: Injected subprocess runner (callable with .returncode, .stdout).
                Default: real subprocess.run with capture_output, timeout=30.

    Returns:
        Parsed JSON dict (D4 shape) or None on any failure — the spend line
        then renders its "AI spend: unavailable today." variant.
    """
    if runner is None:
        def runner(cmd: list[str]) -> subprocess.CompletedProcess:
            return subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=30,
            )

    cmd = ["node", _pa_js(), "costs", "--day", "--json"]
    try:
        result = runner(cmd)
        if result.returncode != 0:
            return None
        return json.loads(result.stdout)
    except (subprocess.TimeoutExpired, json.JSONDecodeError, Exception):
        return None


def count_failover(
    hours: int = 24,
    now: datetime | None = None,
    pa_home: str | None = None,
) -> dict[str, int]:
    """
    Count failover events from app.log.jsonl.

    Returns:
        {"bot_switches": int, "exhausted": int}
    """
    if now is None:
        now = datetime.now(timezone.utc)
    if pa_home is None:
        pa_home = _pa_home()

    cutoff = now - timedelta(hours=hours)
    log_path = os.path.join(pa_home, "app.log.jsonl")

    counts = {"bot_switches": 0, "exhausted": 0}

    if not os.path.isfile(log_path):
        return counts

    try:
        with open(log_path, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    entry = json.loads(line)
                except json.JSONDecodeError:
                    continue  # Skip malformed lines

                ts_str = entry.get("timestamp")
                if not ts_str:
                    continue
                try:
                    ts = datetime.fromisoformat(ts_str.replace("Z", "+00:00"))
                except ValueError:
                    continue

                if ts < cutoff:
                    continue

                kind = entry.get("kind")
                message = entry.get("message", "")

                if kind == "failover":
                    counts["bot_switches"] += 1
                elif message.startswith("Skill exhausted"):
                    counts["exhausted"] += 1
    except (IOError, OSError):
        pass

    return counts


def count_dlq(
    hours: int = 24,
    now: datetime | None = None,
    pa_home: str | None = None,
) -> dict[str, int]:
    """
    Count DLQ entries from telegram-dlq.jsonl.

    Returns:
        {"total": int, "quarantined": int}
    """
    if now is None:
        now = datetime.now(timezone.utc)
    if pa_home is None:
        pa_home = _pa_home()

    cutoff = now - timedelta(hours=hours)
    dlq_path = os.path.join(pa_home, "telegram-dlq.jsonl")

    counts = {"total": 0, "quarantined": 0}

    if not os.path.isfile(dlq_path):
        return counts

    try:
        with open(dlq_path, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    entry = json.loads(line)
                except json.JSONDecodeError:
                    continue

                ts_str = entry.get("timestamp")
                if not ts_str:
                    continue
                try:
                    ts = datetime.fromisoformat(ts_str.replace("Z", "+00:00"))
                except ValueError:
                    continue

                if ts < cutoff:
                    continue

                counts["total"] += 1
                if entry.get("quarantined"):
                    counts["quarantined"] += 1
    except (IOError, OSError):
        pass

    return counts


def _fmt_tokens(n: float) -> str:
    """Human token count: 61.5M / 12.3K / 482."""
    n = int(n or 0)
    if n >= 1_000_000:
        return f"{n / 1_000_000:.1f}M"
    if n >= 1_000:
        return f"{n / 1_000:.1f}K"
    return str(n)


def problem_bullets(rollup: dict[str, Any]) -> list[str]:
    """Section 1 — problems in the last 24h.

    One bullet per skill with err > 0 (worst first): "name: 1 of 3 runs failed"
    or "name: all 3 runs failed"; "; N runs hit rate limits" is appended only
    when that skill's RL count > 0. Skills with err == 0 never appear. Cap 5.
    """
    failed = [
        (name, data) for name, data in rollup.get("skills", {}).items()
        if data.get("error", 0) > 0
    ]
    failed.sort(key=lambda x: (-x[1]["error"], x[0]))
    bullets: list[str] = []
    for name, data in failed[:5]:
        runs = data.get("runs", 0)
        errs = data.get("error", 0)
        if errs >= runs:
            bullet = f"{name}: all {runs} runs failed"
        else:
            bullet = f"{name}: {errs} of {runs} runs failed"
        rl = data.get("rate_limited", 0)
        if rl > 0:
            bullet += f"; {rl} run{'s' if rl != 1 else ''} hit rate limits"
        bullets.append(bullet)
    if len(failed) > 5:
        bullets.append(f"… and {len(failed) - 5} more")
    return bullets


def spend_line(costs: dict[str, Any] | None) -> str:
    """Section 5 — ALWAYS exactly one line. "AI spend last 24h: $16.63
    (58.9M tokens).", or "AI spend: unavailable today." when the cost source
    failed (the sole allowed unavailable variant in either digest)."""
    if costs is None:
        return "AI spend: unavailable today."
    totals = costs.get("totals", {}) or {}
    est_cost = totals.get("estCostUsd", 0) or 0
    tokens = _fmt_tokens(totals.get("totalTokens", 0))
    return f"AI spend last 24h: ${est_cost:,.2f} ({tokens} tokens)."


def compose_daily_digest(
    rollup: dict[str, Any],
    costs: dict[str, Any] | None,
    failover: dict[str, int],
    dlq: dict[str, int],
    slo_line: str,
    today: str | None = None,
) -> str:
    """
    Compose the daily brief — exceptions only, human-readable (spec 2026-09-28).

    Sections exist only when they have content, in spec order; a quiet day is
    the title, the spend line and the all-clear line. slo_line carries the
    "<service>:<STATUS> | ..." rendering from weekly_digest.get_slo_summary.
    """
    ist_date = today or ist_today()

    sections: list[list[str]] = []

    problems = problem_bullets(rollup)
    if problems:
        sections.append([f"- {b}" for b in problems])

    delivery = slo_problems_plain(slo_line)
    if delivery:
        sections.append(delivery)

    switches = failover.get("bot_switches", 0)
    if switches > 0:
        plural = "time" if switches == 1 else "times"
        sections.append(
            [f"The system switched to a backup AI model {switches} {plural} in the last 24h."]
        )

    stuck = dlq.get("total", 0)
    if stuck > 0:
        plural_noun = "notification" if stuck == 1 else "notifications"
        plural_verb = "was" if stuck == 1 else "were"
        sections.append(
            [f"{stuck} {plural_noun} could not be delivered and {plural_verb} parked for review."]
        )

    attention = bool(sections)

    lines = [f"# Daily Brief — {human_date(ist_date)}", ""]
    for section in sections:
        lines.extend(section)
        lines.append("")
    lines.append(spend_line(costs))
    lines.append("")
    if attention:
        lines.append("Everything else ran normally.")
    else:
        lines.append("Nothing needs your attention today.")
    return "\n".join(lines)


def compose_short_line(digest_text: str, fallback: str) -> str:
    """One-line inbox-card short: healthy → the first line plus the AI spend
    line; otherwise "Needs attention: <first bullet>". Clamped to 160 chars."""
    if "Nothing needs your attention" in digest_text:
        tail = fallback
        for line in digest_text.splitlines():
            if line.startswith("AI spend"):
                tail = line
                break
        return f"Nothing needs your attention today. {tail}"[:160]
    for line in digest_text.splitlines():
        if line.startswith("- "):
            return f"Needs attention: {line[2:]}"[:160]
        # Attention sections without bullets (delivery / failover / stuck
        # sentences) must still surface, not fall back to the bare title.
        if line and not line.startswith(
                ("#", "AI spend", "Nothing needs", "Everything else")):
            return f"Needs attention: {line}"[:160]
    return fallback[:160]


def _inbox_home_topic() -> str | None:
    """The digest's home conversation key. Re-sourced by WP-06 (telegram
    elimination, bounded F3 ride-along after the WP-08 re-point): the dead
    TELEGRAM_BRIEFING_CHAT_ID / TELEGRAM_CHAT_ID env homing is replaced by the
    live ladder's top - channels.pwa.default_conversation from
    <PA_HOME>/config.yaml. None when unset or malformed (skip-not-guess: the
    card just carries no --home-topic, never an invented destination)."""
    path = os.path.join(_pa_home(), "config.yaml")
    try:
        with open(path, encoding="utf-8") as fh:
            lines = fh.readlines()
    except OSError:
        return None
    in_channels = False
    in_pwa = False
    for raw_line in lines:
        line = raw_line.rstrip("\r\n")
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        indent = len(line) - len(line.lstrip(" "))
        stripped = line.strip()
        if indent == 0:
            in_channels = stripped.rstrip(":") == "channels"
            in_pwa = False
            continue
        if not in_channels:
            continue
        if indent == 2 and stripped.startswith("pwa:"):
            in_pwa = True
            continue
        if indent == 2:
            in_pwa = False
            continue
        if in_pwa and indent >= 4 and stripped.startswith("default_conversation:"):
            value = stripped[len("default_conversation:"):].strip()
            value = value.strip(chr(34)).strip(chr(39))
            negative = value.startswith("-")
            core = value[1:] if negative else value
            chat, sep, thread = core.partition("_")
            if sep == "_" and core.count("_") == 1 and chat.isdigit() and thread.isdigit():
                return value
            return None
    return None


def _deliver_inbox_card(digest: str, pa_home: str) -> None:
    """Write the digest body to
    <PA_HOME>/daily-digest-last.md and mint the born-done skill card. Fail-open —
    a card failure warns on stderr and never touches the stdout relay."""
    out_path = os.path.join(pa_home, "daily-digest-last.md")
    try:
        os.makedirs(pa_home, exist_ok=True)
        with open(out_path, "w", encoding="utf-8") as f:
            f.write(digest)
    except OSError as e:
        print(f"[daily-digest] inbox card skipped — could not write {out_path}: {e}",
              file=sys.stderr)
        return

    title = f"Daily brief · {ist_today()}"
    argv = [sys.executable,
            os.path.join(_repo_root(), "projects", "voice-inbox", "scripts",
                         "task_complete.py"),
            "--create",
            "--skill", "daily-digest",
            "--title", title,
            "--short", compose_short_line(digest, title),
            "--long-file", out_path,
            "--quiet"]
    home = _inbox_home_topic()
    if home:
        argv += ["--home-topic", home]
    try:
        result = subprocess.run(argv, capture_output=True, text=True,
                                encoding="utf-8", errors="replace", check=False)
        if result.returncode != 0:
            print(f"[daily-digest] inbox card delivery failed (rc={result.returncode}): "
                  f"{(result.stderr or result.stdout or '')[:300]}", file=sys.stderr)
    except Exception as e:
        print(f"[daily-digest] inbox card delivery raised: {e}", file=sys.stderr)


def _sent_state_path(pa_home: str) -> str:
    """Path of the per-day delivery marker."""
    return os.path.join(pa_home, "daily-digest-sent.json")


def _sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _load_sent_state(pa_home: str) -> dict[str, str] | None:
    """Return {"date": ..., "sha256": ...} from the delivery marker, or None.
    Fail-OPEN: a corrupt or unreadable marker only ever costs one duplicate,
    never a silently missing digest."""
    try:
        with open(_sent_state_path(pa_home), encoding="utf-8") as f:
            state = json.loads(f.read())
        return state if isinstance(state, dict) else None
    except (OSError, json.JSONDecodeError, ValueError):
        return None


def _save_sent_state(pa_home: str, date: str, digest: str) -> None:
    """Record that <date>'s digest (this exact content) was delivered. Atomic
    replace so a crash mid-write never leaves a half-written marker."""
    path = _sent_state_path(pa_home)
    tmp_path = path + ".tmp"
    try:
        os.makedirs(pa_home, exist_ok=True)
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump({"date": date, "sha256": _sha256(digest)}, f)
        os.replace(tmp_path, path)
    except OSError as e:
        print(f"[daily-digest] delivery marker not saved: {e}", file=sys.stderr)


def main() -> None:
    """Gather data and print the daily brief to stdout."""
    pa_home = _pa_home()

    # Collect all data sources
    rollup, _truncated = collect_run_rollup(hours=24, pa_home=pa_home)
    costs = read_cost_rollup()
    failover = count_failover(hours=24, pa_home=pa_home)
    dlq = count_dlq(hours=24, pa_home=pa_home)
    slo_line = get_slo_summary(month=None, runner=None)

    digest = compose_daily_digest(
        rollup=rollup,
        costs=costs,
        failover=failover,
        dlq=dlq,
        slo_line=slo_line,
    )

    today = ist_today()

    # Duplicate-delivery guard (2026-09-25/26 incidents): a failed-send retry
    # re-executes this script; when today's digest was already delivered with
    # identical content, print the NO_OUTPUT sentinel instead of re-delivering.
    # The sentinel — never empty stdout — keeps the run from being recorded as
    # a silent no-op failure, which would itself trigger the retry ladder.
    state = _load_sent_state(pa_home)
    if (state
            and state.get("date") == today
            and state.get("sha256") == _sha256(digest)):
        print("NO_OUTPUT")
        print(f"[daily-digest] {today} digest already delivered with identical "
              f"content — not re-sending.", file=sys.stderr)
        return

    print(digest)

    # Written at the delivery point (after the stdout relay text is emitted, so
    # a crash before this line can never mute a digest), BEFORE the inbox card
    # so a card failure or timeout cannot turn the retry into a re-delivery.
    _save_sent_state(pa_home, today, digest)

    # Voice-inbox copy (2026-09-21 inbox-outputs wave): the digest body lands as
    # a born-done skill card homed to pa-alerts. Runs after the stdout writes so
    # the telegram_output relay text is byte-identical to before; diagnostics go
    # to stderr only.
    _deliver_inbox_card(digest, pa_home)


if __name__ == "__main__":
    main()
