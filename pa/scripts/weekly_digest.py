"""
Weekly Brief — human-readable weekly rollup (2026-09-28 digest-simplify spec).

Sections, in order, each present ONLY when it has content:
1. Needs your decision   — operator-action alert families (dedup-key prefixes
                            collapsed, identical results deduped, cap 5) and
                            secrets due for rotation
2. Self-repair           — self-improver audit aggregated into plain prose
3. Repeated problems     — alert-census families with sent >= 10 (max 3)
4. Recurring system problems — deterministically detected systemic failures
                            (the 2026-09-28 systemic-failure spec), by nights
                            seen in the trailing 7 local days
5. Health                — unreliable delivery, paused background checks,
                            skills disabled after repeated failures
6. Rules                 — new/escalated violations + pending accepts
7. Feature line          — new features shipped this month

A quiet week renders the title, the all-clear line and the feature line and
nothing else. Every list is capped at 5 with "… and N more". A failed data
source omits its section silently (the reader is the human owner).

Sources (all deterministic, no LLM):
- ~/.pa/self-improver-audit.jsonl (last 7 days)
- ~/.pa/maintenance-state.json (skip/backoff entries)
- ~/.pa/scheduler/latest.json (parked skills)
- ~/.pa/alert-census.json (alert families)
- ~/.pa/systemic-findings.json (systemic-failure filing state; the self-improver
  process is the sole writer — this script only reads it)
- pa rules weekly --json, pa slo report --json (injected-runner subprocesses)
- plans/INDEX.md (new-feature count)

Stdout relay only — this script NEVER imports telegram_notify (2026-08-17
failure class). Output is consumed by pa's stdout→telegram_output relay.

A per-week delivery marker (<PA_HOME>/weekly-digest-sent.json) makes re-runs
idempotent, mirroring daily_digest.py's per-day marker: a failed-send retry
re-executes this script, and re-delivering an identical copy is how the
operator received the same digest four times in a day (2026-09-25/26
incidents). A retry whose content matches what was already delivered this
week prints the NO_OUTPUT sentinel instead of the digest.
(The old "_Dedup: weekly-digest-<iso-week>_" stdout trailer was removed
2026-10-02: no runner-side code ever parsed it, so it was delivered to the
operator as literal jargon at the bottom of every digest.)
"""

import hashlib
import json
import os
import re
import sys
import traceback
from contextlib import contextmanager
from datetime import datetime, timezone, timedelta

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))

# Budget start constant (operator-editable - the first month with no new features)
BUDGET_START = "2026-09-01"


def _pa_home() -> str:
    return os.environ.get("PA_HOME") or os.path.join(os.path.expanduser("~"), ".pa")


# --- Failure diagnostics (2026-10-04 'unknown error' incidents) ---
# Both scheduled runs that Sunday died at the runner's 300s timeout with empty
# stdout AND empty stderr, so the failure alert could only say "unknown error".
# Every failure path must now leave a cause behind: a crash names the failing
# step and the error text on stderr (+ exit 1), a soft-failing subprocess
# reader records the real error text, and every step writes a progress line to
# <PA_HOME>/weekly-digest-progress.txt — the only capture that survives a hard
# kill, since a killed process cannot run any handler.

_CURRENT_STEP: str | None = None
_TRACE_PATH: str | None = None


def _trace_note(message: str) -> None:
    """Append a timestamped diagnostic line to the run's progress file.
    No-op outside a run (no trace session) and on any write error — the
    progress file is diagnostics, it must never break the digest."""
    if not _TRACE_PATH:
        return
    try:
        with open(_TRACE_PATH, "a", encoding="utf-8") as f:
            f.write(f"{datetime.now(timezone.utc).isoformat()} {message}\n")
    except OSError:
        pass


def _begin_trace(pa_home: str) -> None:
    """Start a run's trace session: one file per run, truncated at start so it
    always describes the LATEST attempt."""
    global _TRACE_PATH
    _TRACE_PATH = os.path.join(pa_home, "weekly-digest-progress.txt")
    try:
        os.makedirs(pa_home, exist_ok=True)
    except OSError:
        pass
    _trace_note(f"run started (pid {os.getpid()})")


@contextmanager
def _step(name: str):
    """Mark the step being executed so a failure — caught or hard-killed —
    can be attributed to it."""
    global _CURRENT_STEP
    _CURRENT_STEP = name
    _trace_note(f"step: {name}")
    yield


def get_iso_week(dt: datetime) -> str:
    """Get ISO week string in YYYY-Www format."""
    iso = dt.isocalendar()
    return f"{iso.year}-W{iso.week:02d}"


def read_audit_trail(days: int = 7) -> list:
    """
    Read self-improver-audit.jsonl for the last N days.
    Returns list of JSON entries.
    """
    audit_path = os.path.join(_pa_home(), "self-improver-audit.jsonl")
    cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat().replace("+00:00", "Z")

    entries = []
    try:
        with open(audit_path, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    entry = json.loads(line)
                    ts = entry.get("ts", "")
                    if ts >= cutoff:
                        entries.append(entry)
                except (json.JSONDecodeError, KeyError):
                    continue
    except FileNotFoundError:
        pass

    return entries


def group_by_action(entries: list) -> dict:
    """Group audit entries by action and count them."""
    actions = {}
    for entry in entries:
        action = entry.get("action", "unknown")
        if action not in actions:
            actions[action] = []
        actions[action].append(entry)
    return actions


def read_maintenance_state(days: int = 7) -> dict:
    """
    Read maintenance-state.json for skip/shed entries in the last N days.
    Returns processed summary.
    """
    ledger_path = os.path.join(_pa_home(), "maintenance-state.json")
    cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat().replace("+00:00", "Z")

    summary = {
        "skipped": [],
        "shed": []
    }

    try:
        with open(ledger_path, "r", encoding="utf-8") as f:
            data = json.load(f)

        for job_name, job_data in data.get("jobs", {}).items():
            # Check for skips in the window
            last_skip = job_data.get("lastSkipAt", "")
            if last_skip and last_skip >= cutoff:
                skip_reason = job_data.get("lastSkipReason", "unknown")
                if skip_reason != "not-due":
                    summary["skipped"].append({
                        "job": job_name,
                        "reason": skip_reason,
                        "at": last_skip,
                        "consecutiveSkips": job_data.get("consecutiveSkips", 0),
                    })

            # Check for shed entries (skills parked due to consecutive failures)
            consecutive_failures = job_data.get("consecutiveFailures", 0)
            if consecutive_failures > 0:
                summary["shed"].append({
                    "job": job_name,
                    "consecutiveFailures": consecutive_failures
                })

    except FileNotFoundError:
        pass
    except (json.JSONDecodeError, KeyError):
        pass

    return summary


def read_parked_skills() -> list:
    """
    Read scheduler's latest.json for parked skills (consecutiveFailures > 0).
    """
    latest_path = os.path.join(_pa_home(), "scheduler", "latest.json")

    parked = []
    try:
        with open(latest_path, "r", encoding="utf-8") as f:
            data = json.load(f)

        for job_name, job_data in data.get("jobs", {}).items():
            consecutive_failures = job_data.get("consecutiveFailures", 0)
            if consecutive_failures > 0:
                parked.append({
                    "job": job_name,
                    "consecutiveFailures": consecutive_failures
                })

    except FileNotFoundError:
        pass
    except (json.JSONDecodeError, KeyError):
        pass

    return parked


def read_alert_census(max_age_days: int = 8) -> dict | None:
    """
    Read ~/.pa/alert-census.json (written daily by the alert-census maintenance
    job). Returns None when the file is absent, unparseable, or its generatedAt
    is older than max_age_days — the census section is then omitted silently.
    """
    census_path = os.path.join(_pa_home(), "alert-census.json")
    try:
        with open(census_path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except (FileNotFoundError, json.JSONDecodeError):
        return None

    generated_at = data.get("generatedAt")
    if not generated_at:
        return None

    try:
        generated_dt = datetime.fromisoformat(generated_at.replace("Z", "+00:00"))
    except ValueError:
        return None

    cutoff = datetime.now(timezone.utc) - timedelta(days=max_age_days)
    if generated_dt < cutoff:
        return None

    return data


def _ist_today() -> str:
    """Today's date in the configured local timezone as YYYY-MM-DD
    (PA_TZ_OFFSET_MINUTES env, default 0 = UTC — same convention as the
    systemic-failure state's `nights` entries, written via `toIST`/`istDateOf`
    on the TS side)."""
    try:
        offset_minutes = int(os.environ.get("PA_TZ_OFFSET_MINUTES", "0"))
    except ValueError:
        offset_minutes = 0
    now = datetime.now(timezone.utc) + timedelta(minutes=offset_minutes)
    return now.strftime("%Y-%m-%d")


def read_systemic_state() -> dict | None:
    """
    Read ~/.pa/systemic-findings.json — the systemic-failure detectors' filing
    state (the 2026-09-28 systemic-failure spec §3.5; cross-language contract
    with `pa/src/lib/systemic-state.ts`). The self-improver process is the
    sole writer; this script only reads it. Returns None when the file is
    missing, unparseable, not an object, or its `version` is not 1 — the
    "Recurring system problems" section is then omitted silently, exactly
    like every other digest source's failure mode.
    """
    state_path = os.path.join(_pa_home(), "systemic-findings.json")
    try:
        with open(state_path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except (FileNotFoundError, json.JSONDecodeError):
        return None

    if not isinstance(data, dict) or data.get("version") != 1:
        return None

    return data


# Router-decline causes → plain gloss (router-decline logging, 2026-10-16).
# MUST mirror ROUTER_DECLINE_CAUSES in voice-inbox route_task.py / pa's
# ROUTING_DECLINE_CAUSES (routing-provenance.ts); an unknown word renders as
# its own word rather than a guessed gloss.
_ROUTER_DECLINE_GLOSS = {
    "timeout": "the router was too slow",
    "schema-reject": "the router's answer was unusable",
    "below-confidence": "the router was not sure where they belong",
    "unavailable": "the router was unavailable",
}


def read_router_declines(days: int = 7) -> dict | None:
    """Tally `tasks.router_decline` (voice-inbox ledger schema v21) over the
    last `days` days — how often the automatic routing produced no judgment
    and the request went to its default place instead. READ-ONLY sqlite
    access (`mode=ro`; the ledger is another process's source of truth).
    Returns None — the bullet is then omitted silently, like every other
    digest source's failure mode — when the ledger is missing, unreadable,
    pre-v21 (no such column) or has no declines in the window."""
    ledger_path = os.path.join(_pa_home(), "voice-inbox", "ledger.sqlite")
    cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()
    try:
        import sqlite3

        conn = sqlite3.connect(f"file:{ledger_path}?mode=ro", uri=True)
        try:
            rows = conn.execute(
                "SELECT router_decline, COUNT(*) FROM tasks"
                " WHERE router_decline IS NOT NULL AND created_at >= ?"
                " GROUP BY router_decline",
                (cutoff,),
            ).fetchall()
        finally:
            conn.close()
    except Exception:
        return None
    tallies = {str(word): int(n) for word, n in rows if word}
    return tallies or None


def router_decline_bullets(tallies: dict | None) -> list[str]:
    """One Health bullet, only when declines happened this week (silence by
    default): the total plus a per-cause breakdown in plain language."""
    if not tallies:
        return []
    total = sum(tallies.values())
    parts = []
    for word in sorted(tallies, key=lambda w: -tallies[w]):
        gloss = _ROUTER_DECLINE_GLOSS.get(word, word)
        parts.append(f"{gloss} x{tallies[word]}" if len(tallies) > 1 else gloss)
    return [
        f"{total} request{'s' if total != 1 else ''} had to be placed without "
        f"automatic routing this week ({'; '.join(parts)})."
    ]


# Systemic family → plain, jargon-free sentence stem (2026-09-28 systemic-
# failure spec §5.10 point 2). Cross-language contract: MUST mirror the
# family keys in pa/src/lib/systemic-types.ts's SYSTEMIC_FAMILY exactly.
_SYSTEMIC_GLOSS = {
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


def systemic_bullets(state: dict | None, today_ist: str) -> list[str]:
    """Section — recurring system problems. Per family, `n` = the count of
    `nights` entries falling within the 7 local calendar days ending (and
    including) `today_ist`; families with n == 0 are dropped. Sorted by
    (-n, family). Known families render their glossed sentence, unknown
    families a generic one; a family filed within the last 7 days gets a
    short filed note appended. Capped at 5."""
    if not state:
        return []
    try:
        today_dt = datetime.strptime(today_ist, "%Y-%m-%d")
    except (TypeError, ValueError):
        return []
    window = {(today_dt - timedelta(days=i)).strftime("%Y-%m-%d") for i in range(7)}

    families = state.get("families")
    if not isinstance(families, dict):
        return []

    rows = []
    for family, fam in families.items():
        if not isinstance(fam, dict):
            continue
        nights = fam.get("nights")
        if not isinstance(nights, list):
            continue
        n = len([d for d in nights if d in window])
        if n < 1:
            continue
        rows.append((family, fam, n))

    rows.sort(key=lambda r: (-r[2], r[0]))

    bullets = []
    for family, fam, n in rows:
        gloss = _SYSTEMIC_GLOSS.get(family)
        if gloss:
            sentence = f"{gloss} on {n} of the last 7 days."
        else:
            sentence = f'"{family}" was detected on {n} of the last 7 days.'
        filed_at = fam.get("filedAt")
        if isinstance(filed_at, str) and filed_at and _days_since(filed_at) <= 7:
            sentence += " A backlog item was filed."
        bullets.append(sentence)
    return _cap(bullets)


def read_secrets_due(runner=None) -> list[str] | None:
    """
    Names of secrets due for rotation, from rotate_secrets.py --due (the same
    data source the pre-simplify weekly attention bullet used).

    `runner` is an injectable callable (cmd: list[str]) -> a result object with
    `.returncode` and `.stdout`, for tests; defaults to a real
    `subprocess.run(cmd, capture_output=True, text=True, timeout=30)`. Any
    failure — the runner raising, a non-zero exit code, or unparseable output —
    returns None and NEVER raises; the secrets bullet is then omitted silently.
    Returns [] when the check ran and nothing is due.
    """
    import subprocess

    def _default_runner(cmd):
        return subprocess.run(cmd, capture_output=True, text=True, timeout=30)

    cmd = [sys.executable, os.path.join(SCRIPT_DIR, "rotate_secrets.py"), "--due"]
    run = runner or _default_runner

    try:
        result = run(cmd)
    except Exception as e:
        _trace_note(f"secrets-due check failed: {type(e).__name__}: {e}")
        return None

    if result.returncode != 0:
        _trace_note(f"secrets-due check exited {result.returncode}: "
                    f"{(getattr(result, 'stderr', '') or '')[:200]}")
        return None

    due_output = (result.stdout or "").strip()
    if not due_output or due_output.startswith("No secrets"):
        return []
    names = [line.strip() for line in due_output.splitlines() if line.strip()]
    return names


def get_rules_summary(runner=None) -> dict | None:
    """
    Get standing rules summary from `pa rules weekly --json`.

    Calls `pa rules weekly --json` and returns the parsed dict or None on any
    failure (the pa CLI at <repo root>/pa/dist/bin/pa.js). Mirrors
    get_slo_summary()'s subprocess pattern with injectable runner for tests.

    `runner` is an injectable callable (cmd: list[str]) -> a result object with
    `.returncode` and `.stdout`, for tests; defaults to a real
    `subprocess.run(cmd, capture_output=True, text=True, timeout=30)`. Any
    failure — the runner raising, a non-zero exit code, or unparseable JSON —
    returns None and NEVER raises; the Rules section is then omitted silently.
    """
    import subprocess
    repo_root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    pa_js = os.path.join(repo_root, "pa", "dist", "bin", "pa.js")
    cmd = ["node", pa_js, "rules", "weekly", "--json"]

    def _default_runner(cmd):
        return subprocess.run(cmd, capture_output=True, text=True, timeout=30)

    run = runner or _default_runner

    try:
        result = run(cmd)
    except Exception as e:
        _trace_note(f"rules summary (pa rules weekly) failed: {type(e).__name__}: {e}")
        return None

    if result.returncode != 0:
        _trace_note(f"rules summary (pa rules weekly) exited {result.returncode}: "
                    f"{(getattr(result, 'stderr', '') or '')[:200]}")
        return None

    try:
        return json.loads(result.stdout)
    except (json.JSONDecodeError, TypeError):
        return None


def _days_since(iso_str: str) -> int:
    """Whole days between an ISO timestamp and now. 0 on any parse failure."""
    try:
        dt = datetime.fromisoformat((iso_str or "").replace("Z", "+00:00"))
    except ValueError:
        return 0
    return max(0, (datetime.now(timezone.utc) - dt).days)


def get_slo_summary(month: str | None = None, runner=None) -> str:
    """
    Get SLO error budget status summary for the given month (default: current UTC month).
    Calls `pa slo report --month <month> --json` and renders the generic D2 format:
    "<service>:<STATUS>" joined by " | ", where STATUS is uppercased.

    `runner` is an injectable callable (cmd: list[str]) -> a result object with
    `.returncode` and `.stdout`, for tests; defaults to a real
    `subprocess.run(cmd, capture_output=True, text=True, timeout=30)`. Any
    failure — the runner raising, a non-zero exit code, or unparseable JSON —
    returns a deterministic unavailable line and NEVER raises.
    """
    import subprocess
    repo_root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    pa_js = os.path.join(repo_root, "pa", "dist", "bin", "pa.js")

    # Default month: current UTC YYYY-MM
    if month is None:
        month = datetime.now(timezone.utc).strftime("%Y-%m")

    cmd = ["node", pa_js, "slo", "report", "--month", month, "--json"]

    def _default_runner(cmd):
        return subprocess.run(cmd, capture_output=True, text=True, timeout=30)

    run = runner or _default_runner

    try:
        result = run(cmd)
    except Exception as e:
        _trace_note(f"slo report (pa slo report) failed: {type(e).__name__}: {e}")
        return "unavailable (`pa slo report --json` failed)"

    if result.returncode != 0:
        _trace_note(f"slo report (pa slo report) exited {result.returncode}: "
                    f"{(getattr(result, 'stderr', '') or '')[:200]}")
        return "unavailable (`pa slo report --json` failed)"

    try:
        data = json.loads(result.stdout)
    except (json.JSONDecodeError, TypeError):
        return "unavailable (`pa slo report --json` failed)"

    services = data.get("services", [])
    if not services:
        return "No services configured"

    # Render per D2: "<service>:<STATUS>" joined by " | "
    statuses = [f"{s['service']}:{s['status'].upper()}" for s in services]
    return " | ".join(statuses)


def read_new_feature_count(since_iso: str) -> int | None:
    """
    Parse the repo's internal plans index and count SHIPPED feature rows since
    the given date. A feature row matches: | YYYY-MM-DD | <title> | <status> | ...
    where:
    - date >= since_iso
    - title does NOT match (case-insensitive): assessment, study, audit, scoping, postmortem, review
    - status starts with "BUILT" (case-insensitive) — the index holds plans,
      specs and verdicts too; only built rows mean "shipped"
    Returns the count, or None when the index file is absent (source unavailable —
    the feature line is then omitted, never rendered as 0).
    """
    repo_root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    index_path = os.path.join(repo_root, "plans", "INDEX.md")

    try:
        with open(index_path, "r", encoding="utf-8") as f:
            content = f.read()
    except FileNotFoundError:
        return None

    # Regex for table rows: | YYYY-MM-DD | <title> | <status> | ...
    row_pattern = r"^\|\s*(\d{4}-\d{2}-\d{2})\s*\|\s*([^|]+)\|([^|]+)\|"
    exclusion_keywords = {"assessment", "study", "audit", "scoping", "postmortem", "review"}

    count = 0
    for match in re.finditer(row_pattern, content, re.MULTILINE):
        date_str = match.group(1)
        title = match.group(2).strip()
        status = match.group(3).strip().lower()

        if date_str >= since_iso:
            # Check if title contains any exclusion keyword
            title_lower = title.lower()
            if not any(keyword in title_lower for keyword in exclusion_keywords):
                if status.startswith("built"):
                    count += 1

    return count


# --- Plain-language rendering (2026-09-28 digest-simplify spec) --------------

_HITL_FAMILY_PREFIX = "hitl-family-operator-action-"
# Content-hash suffixes on family names ("staleness:47546b68505b54e6") are noise.
_HEX_COLON_SUFFIX_RE = re.compile(r":[0-9a-fA-F]{8,}$")


def _clean_family_name(name: str) -> str:
    """Strip the hitl-family-operator-action- prefix, however many times it
    repeats (leading runs and mid-string repeats), from an alert family name,
    then drop a colon-suffixed 8+-hex-char token (keep the part before it)."""
    name = name or ""
    while name.startswith(_HITL_FAMILY_PREFIX):
        name = name[len(_HITL_FAMILY_PREFIX):]
    while _HITL_FAMILY_PREFIX in name:
        idx = name.index(_HITL_FAMILY_PREFIX)
        name = name[:idx] + name[idx + len(_HITL_FAMILY_PREFIX):]
    while _HEX_COLON_SUFFIX_RE.search(name):
        name = _HEX_COLON_SUFFIX_RE.sub("", name)
    return name


# SLO service → plain subject phrase. The sentence template appends the budget
# state, so the operator reads WHY delivery was unreliable, not a jargon status.
SLO_PLAIN = {
    "bot-reply-delivery": "Message delivery was unreliable",
    "catchup-heartbeat": "The message catch-up check was unreliable",
    "daily-mail-brief": "The morning email brief was unreliable",
    "reading-list-alerts": "Calendar reminders were unreliable",
}


def _slo_problems(slo_line: str) -> list:
    """Parse "<name>:<STATUS> | ..." into (name, STATUS) pairs that are problems.

    Only WARNING and EXHAUSTED count. UNKNOWN means a missing data source
    (pa/src/lib/slo.ts), never a service problem — it is silently dropped.
    """
    problems = []
    for pair in (slo_line or "").split("|"):
        pair = pair.strip()
        if ":" not in pair:
            continue
        name, status = pair.split(":", 1)
        name = name.strip()
        status = status.strip().upper()
        if not name or status not in ("WARNING", "EXHAUSTED"):
            continue
        problems.append((name, status))
    return problems


def slo_problems_plain(slo_line: str) -> list[str]:
    """One plain sentence per non-OK SLO service (shared by both digests).

    Known services render "<subject> this month (the reliability budget for
    <service> is used up)." — EXHAUSTED — or "...is running low)." — WARNING.
    Services missing from SLO_PLAIN render as '"<service>": degraded'.
    """
    sentences = []
    for name, status in _slo_problems(slo_line):
        subject = SLO_PLAIN.get(name)
        if subject is None:
            sentences.append(f'"{name}": degraded')
            continue
        if status == "EXHAUSTED":
            state = "is used up"
        else:
            state = "is running low"
        sentences.append(
            f"{subject} this month (the reliability budget for {name} {state})."
        )
    return sentences


# Operator-action family → plain problem phrase. Matched against the CLEANED
# family name: a leading "<key>-" is stripped into the subject, a bare
# occurrence leaves the whole name as subject. Unmatched names get the generic
# "needs your confirmation" — these are all human-gated (hitl) alerts, so that
# is what they are waiting for.
_FAMILY_PROBLEM_GLOSS = [
    ("skill-failed", "a skill failure needs your confirmation"),
    ("no-workers-dispatchable", "no AI worker was available to run scheduled work"),
    ("worker-account-exhausted", "an AI worker account used up its quota"),
    ("all-workers-rate-limited", "all AI workers hit their rate limits at once"),
    ("worker-edit-audit", "an automated edit is waiting for your review"),
    ("daily-mail-brief-auth", "the morning email brief hit an authentication problem"),
]
_GENERIC_FAMILY_PROBLEM = "needs your confirmation"


def _split_subject_problem(cleaned: str) -> tuple[str, str]:
    """Cleaned family name → (plain subject, plain problem)."""
    for key, problem in _FAMILY_PROBLEM_GLOSS:
        if cleaned == key:
            return key, problem
        if cleaned.startswith(key + "-"):
            return cleaned[len(key) + 1:], problem
        if key in cleaned:
            if cleaned.startswith(key + ":"):
                # "<key>:<account>" — the suffix names the specific thing
                # (e.g. which worker account), so it becomes the subject.
                return cleaned[len(key) + 1:], problem
            return cleaned.replace("_", "-"), problem
    return cleaned.replace("_", "-"), _GENERIC_FAMILY_PROBLEM


def decision_bullets(alert_census: dict | None) -> list[str]:
    """Section 1 — needing your decision.

    One bullet per human-gated alert family:
    "<plain subject>: <plain problem> (<age> days old)."
    Nested dedup-key prefixes are stripped (however deep), identical results
    are deduped (the oldest first-seen wins, so the age is the true one),
    families with no readable name are dropped, cap 5.
    """
    best: dict[tuple[str, str], tuple[str, int]] = {}
    order: list[tuple[str, str]] = []
    for fam in (alert_census or {}).get("families", []) or []:
        if fam.get("classification") != "human-gated":
            continue
        cleaned = _clean_family_name(fam.get("family", "")).replace("_", "-")
        subject, problem = _split_subject_problem(cleaned)
        if not subject:
            continue  # nothing readable — drop silently
        age = _days_since(fam.get("firstSeen", ""))
        age_str = "1 day" if age == 1 else f"{age} days"
        bullet = f"{subject}: {problem} ({age_str} old)."
        key = (subject.lower(), problem)
        if key not in best:
            best[key] = (bullet, age)
            order.append(key)
        elif age > best[key][1]:
            best[key] = (bullet, age)
    return _cap([best[k][0] for k in order])


def _cap(items: list[str], limit: int = 5) -> list[str]:
    """Global list cap: at most <limit> bullets, then "… and N more"."""
    if len(items) <= limit:
        return items
    return items[:limit] + [f"… and {len(items) - limit} more"]


# Self-repair audit actions, in render order. rejected-auto / rejected-stale /
# code-fix-skipped-* are machine bookkeeping — DROPPED entirely. Action strings
# are normalized ("_" → "-") BEFORE matching: the audit jsonl mixes
# "rollback-failed" and "rejected_stale" spellings.
_SELF_REPAIR_DROP = {"rejected-auto", "rejected-stale"}
_SELF_REPAIR_SKIP_PREFIX = "code-fix-skipped-"
# Targets (audit "draft" names) shown per bullet, top 3 unique.
_SELF_REPAIR_TARGET_CAP = 3


def _targets(names: list[str]) -> list[str]:
    """Top N unique non-empty target names, in first-seen order."""
    seen = set()
    out = []
    for name in names:
        if not name or name in seen:
            continue
        seen.add(name)
        out.append(name)
    return out


def _targets_clause(names: list[str]) -> str:
    shown = _targets(names)[:_SELF_REPAIR_TARGET_CAP]
    if not shown:
        return ""
    return f" (targets: {', '.join(shown)})"


def self_repair_bullets(audit_entries: list) -> list[str]:
    """Section 2 — self-repair summary: plain prose, only actions with count > 0.

    - applied-code-fix → "N automated fixes were applied (targets: ...)."
      ("applied-fix", the pre-2026-07-11 spelling, counts as applied-code-fix.)
    - validation-failed → "N fix attempts failed their own checks and were undone."
    - reverted-verification-failed → "N fixes were rolled back after re-checking."
    - rollback-failed → "N cleanup attempts after failed fixes could not complete
      (targets: ...) — these need a manual look."
    - rollback-accepted / rolled-back → "N attempted fixes were safely undone."
    - other reverted-* → "N fixes were undone by a safety check."
    - records carrying decided_via (operator decisions, approval-thread wave)
      → "N decisions were made by you." — never the quoted-action fallback and
      never "safely undone".
    - anything else → '"<action>": N times.'
    """
    counts: dict[str, int] = {}
    drafts: dict[str, list[str]] = {}
    # Approval-thread wave (2026-09-28): records carrying decided_via are
    # operator decisions, not autonomous self-repair. They count as "decided
    # by you", never reach the '"<action>": N times.' fallback, and are kept
    # out of the "safely undone" count (an operator KEEP is the opposite of an
    # undo, and an operator UNDO is still the operator's decision).
    decided_by_you = 0
    for entry in audit_entries or []:
        if entry.get("decided_via"):
            decided_by_you += 1
            continue
        raw = entry.get("action", "unknown") or "unknown"
        action = raw.replace("_", "-")
        if action == "applied-fix":
            action = "applied-code-fix"  # pre-2026-07-11 spelling of the same action
        counts[action] = counts.get(action, 0) + 1
        drafts.setdefault(action, []).append((entry.get("draft") or "").strip())

    bullets: list[str] = []

    def add_fix(n: int, names: list[str]) -> str:
        shown = _targets(names)[:_SELF_REPAIR_TARGET_CAP]
        if n == 1:
            if shown:
                return f"1 automated fix was applied (target: {', '.join(shown)})."
            return "1 automated fix was applied."
        if shown:
            return f"{n} automated fixes were applied (targets: {', '.join(shown)})."
        return f"{n} automated fixes were applied."

    n = counts.get("applied-code-fix", 0)
    if n:
        bullets.append(add_fix(n, drafts.get("applied-code-fix", [])))
    n = counts.get("validation-failed", 0)
    if n:
        bullets.append(f"{n} fix attempts failed their own checks and were undone.")
    n = counts.get("reverted-verification-failed", 0)
    if n:
        if n == 1:
            bullets.append("1 fix was rolled back after re-checking.")
        else:
            bullets.append(f"{n} fixes were rolled back after re-checking.")
    n = counts.get("rollback-failed", 0)
    if n:
        bullets.append(
            f"{n} cleanup attempts after failed fixes could not complete"
            f"{_targets_clause(drafts.get('rollback-failed', []))}"
            " — these need a manual look."
        )

    n = counts.get("rollback-accepted", 0) + counts.get("rolled-back", 0)
    if n == 1:
        bullets.append("1 attempted fix was safely undone.")
    elif n:
        bullets.append(f"{n} attempted fixes were safely undone.")

    if decided_by_you == 1:
        bullets.append("1 decision was made by you.")
    elif decided_by_you:
        bullets.append(f"{decided_by_you} decisions were made by you.")

    n = sum(c for a, c in counts.items()
            if a.startswith("reverted-") and a != "reverted-verification-failed")
    if n == 1:
        bullets.append("1 fix was undone by a safety check.")
    elif n:
        bullets.append(f"{n} fixes were undone by a safety check.")

    glossed = {
        "applied-code-fix", "validation-failed",
        "reverted-verification-failed", "rollback-failed",
        "rollback-accepted", "rolled-back",
    } | _SELF_REPAIR_DROP
    for action in sorted(counts):
        if (action in glossed or action.startswith(_SELF_REPAIR_SKIP_PREFIX)
                or action.startswith("reverted-")):
            continue
        n = counts[action]
        bullets.append(f'"{action}": {n} time{"s" if n != 1 else ""}.')

    return bullets


# Alert family → plain phrase for REPEATED problems (sent >= 10).
_REPEAT_GLOSS = {
    "catchup-loop-stalled": "the message catch-up loop stalled",
    "bot-self-restart": "the bot restarted itself",
    "bot-stale-code": "the bot ran outdated code",
}


def repeated_problem_bullets(alert_census: dict | None) -> list[str]:
    """Section 3 — repeated problems: census families with sent >= 10, max 3,
    busiest first. Known families render their glossed sentence; unknown
    families render '"<family>" alerts fired N times.'"""
    fams = [
        f for f in (alert_census or {}).get("families", []) or []
        if (f.get("sent") or 0) >= 10
    ]
    fams.sort(key=lambda f: (-(f.get("sent") or 0), f.get("family") or ""))
    bullets = []
    for fam in fams[:3]:
        name = fam.get("family", "")
        sent = fam.get("sent", 0)
        gloss = _REPEAT_GLOSS.get(name)
        if gloss:
            sentence = f"{gloss} {sent} times this week."
            bullets.append(sentence[0].upper() + sentence[1:])
        else:
            bullets.append(f'"{name}" alerts fired {sent} times.')
    return bullets


def health_bullets(slo_line: str, maintenance_summary: dict, parked_skills: list) -> list[str]:
    """Section 4 — health: unreliable delivery, background checks paused after
    repeated failures (one grouped line), skills disabled after repeated
    failures (one bullet each, only when any exist)."""
    bullets = slo_problems_plain(slo_line)

    # A job qualifies when consecutiveSkips >= 3 OR its last skip reason was a
    # failure backoff — i.e. it paused itself, it was not merely not due.
    skip_jobs: dict[str, dict] = {}
    for item in (maintenance_summary or {}).get("skipped", []) or []:
        skip_jobs.setdefault(item.get("job", "unknown"), item)
    flagged = [
        job for job, e in skip_jobs.items()
        if e.get("consecutiveSkips", 0) >= 3
        or (e.get("reason", "") or "").startswith("failure")
    ]
    if flagged:
        names = _cap(sorted(flagged))
        if len(flagged) == 1:
            bullets.append(
                "1 background check paused itself after "
                f"repeated failures: {', '.join(names)}."
            )
        else:
            bullets.append(
                f"{len(flagged)} background checks paused themselves after "
                f"repeated failures: {', '.join(names)}."
            )

    parked = [p.get("job", "unknown") for p in parked_skills or []]
    for name in parked[:5]:
        bullets.append(f"{name} has failed repeatedly and is disabled until fixed.")
    if len(parked) > 5:
        bullets.append(f"… and {len(parked) - 5} more")

    return bullets


def rules_lines(rules_summary: dict | None) -> list[str]:
    """Section 5 — standing rules. Omitted entirely when the source failed or
    everything is zero. Pending keeps show plain text. (The bot-era
    accept/reject keyboard was removed 2026-11-18 — resolve via `pa rules accept` /
    `pa rules supersede`.)"""
    data = rules_summary
    if data is None or not data.get("ok", False):
        return []

    new_violations = data.get("new_violations", 0)
    violations_7d = data.get("violations_7d", [])
    pending_rules = data.get("pending_rules", [])
    escalated = [v for v in violations_7d if v.get("count", 0) >= 2]

    if new_violations == 0 and not escalated and not pending_rules:
        return []

    lines = ["## Rules"]
    if new_violations > 0:
        lines.append(
            f"{new_violations} new rule violations this week."
            if new_violations != 1 else
            "1 new rule violation this week."
        )
    for v in escalated:
        count = v.get("count", 0)
        key = v.get("key", "unknown")
        lines.append(
            f"- `{key}` broke {count} times this week — consider replacing the rule."
        )
    for r in pending_rules:
        key = r.get("key", "unknown")
        text = (r.get("text", "") or "").replace("\n", " ")[:80]
        lines.append(f'- `{key}`: "{text}" — waiting for your approval.')
    return lines


def secrets_due_bullets(names: list[str]) -> list[str]:
    """Plain bullet for secrets awaiting rotation: "N secrets are due for
    rotation: <names>." — names capped at 5 with "… and N more"."""
    n = len(names)
    word = "secret" if n == 1 else "secrets"
    verb = "is" if n == 1 else "are"
    shown = _cap(list(names))
    return [f"{n} {word} {verb} due for rotation: {', '.join(shown)}."]


def compose_digest(
    audit_entries: list,
    maintenance_summary: dict,
    parked_skills: list,
    alert_census: dict | None = None,
    rules_summary: dict | None = None,
    slo_line: str | None = None,
    feature_count: int | None = None,
    secrets_due: list[str] | None = None,
    systemic_state: dict | None = None,
    router_declines: dict | None = None,
) -> str:
    """Compose the weekly brief — exceptions only, human-readable (spec
    2026-09-28). Sections exist only when they have content; a quiet week is
    the title, the all-clear line and the feature line. slo_line=None makes
    the health section fetch SLO data itself; a failed source omits silently.
    secrets_due=None (check failed) or [] (none due) omits the bullet.
    systemic_state=None (missing/corrupt read_systemic_state()) omits the
    "Recurring system problems" section silently."""
    if slo_line is None:
        slo_line = get_slo_summary()

    sections: list[list[str]] = []

    decision = decision_bullets(alert_census)
    if secrets_due:
        decision = decision + secrets_due_bullets(secrets_due)
    if decision:
        sections.append(["## Needs your decision"] + [f"- {b}" for b in decision])

    repair = self_repair_bullets(audit_entries)
    if repair:
        sections.append(["## Self-repair"] + [f"- {b}" for b in repair])

    repeats = repeated_problem_bullets(alert_census)
    if repeats:
        sections.append(["## Repeated problems"] + [f"- {b}" for b in repeats])

    systemic = systemic_bullets(systemic_state, _ist_today())
    if systemic:
        sections.append(["## Recurring system problems"] + [f"- {b}" for b in systemic])

    health = health_bullets(slo_line, maintenance_summary, parked_skills)
    # Router-decline tally (2026-10-16): one Health bullet, only when the
    # automatic routing actually failed to place requests this week.
    health = health + router_decline_bullets(router_declines)
    if health:
        sections.append(["## Health"] + [f"- {b}" for b in health])

    rules = rules_lines(rules_summary)
    if rules:
        sections.append(rules)

    lines = [f"# Weekly Brief — Week {get_iso_week(datetime.now(timezone.utc))}", ""]
    if sections:
        for section in sections:
            lines.extend(section)
            lines.append("")
    else:
        lines.append("Nothing needs your attention this week.")
        lines.append("")

    if feature_count is not None:
        lines.append(f"New features shipped this month: {feature_count} (goal: 0 after 1 Sep).")
    return "\n".join(lines).rstrip("\n")


def compose_short_line(digest_text: str, fallback: str) -> str:
    """One-line inbox-card short: quiet week → the first line plus the
    feature line; otherwise "Needs attention: <first bullet>". Clamped to
    160 chars."""
    if "Nothing needs your attention" in digest_text:
        tail = fallback
        for line in digest_text.splitlines():
            if line.startswith("New features shipped this month:"):
                tail = line
                break
        return f"Nothing needs your attention this week. {tail}"[:160]
    for line in digest_text.splitlines():
        if line.startswith("- "):
            return f"Needs attention: {line[2:]}"[:160]
        # Attention sections without bullets (e.g. a lone rules-count line)
        # must still surface, not fall back to the bare title.
        if line and not line.startswith(
                ("#", "New features shipped", "Nothing needs", "Everything else")):
            return f"Needs attention: {line}"[:160]
    return fallback[:160]


def _deliver_inbox_card(digest: str) -> None:
    """Write the digest body (defensively minus any legacy _Dedup lines and
    any legacy [PA_KEYBOARD] envelope line) to <PA_HOME>/weekly-digest-last.md
    and mint the born-done skill card. No --home-topic — thread 0 (general) is
    not a home lane. Fail-open: a card failure warns on stderr and never
    touches the stdout relay."""
    body_lines = [
        line for line in digest.splitlines()
        if not line.strip().startswith("_Dedup:")
        and not line.strip().startswith("[PA_KEYBOARD]:")
    ]
    out_path = os.path.join(_pa_home(), "weekly-digest-last.md")
    try:
        os.makedirs(_pa_home(), exist_ok=True)
        with open(out_path, "w", encoding="utf-8") as f:
            f.write("\n".join(body_lines))
    except OSError as e:
        print(f"[weekly-digest] inbox card skipped — could not write {out_path}: {e}",
              file=sys.stderr)
        return

    title = f"Weekly brief · {get_iso_week(datetime.now(timezone.utc))}"
    # PA_SKILL_OCCURRENCE (unified-routing-brain WP-0G, G3; scoped to
    # SCHEDULED runs only per operator decision 2026-09-28): a run is
    # "scheduled" exactly when catchup set PA_SKILL_OCCURRENCE (its own
    # missedAt for this dispatch), so a late catchup retry keys its dedup on
    # the ISO week the run was DUE for, not the week it happens to execute
    # in. An operator-triggered manual run (no PA_SKILL_OCCURRENCE, or an
    # unparseable value) is deliberate and must never be refused as a
    # same-slot duplicate — pass NO --occurrence-key at all, leaving the old
    # title+body 24h guard (task_complete's own dedup) in force.
    occurrence_env = os.environ.get("PA_SKILL_OCCURRENCE")
    occurrence_key = None
    if occurrence_env:
        try:
            occurrence_instant = datetime.fromisoformat(occurrence_env.replace("Z", "+00:00"))
            occurrence_key = f"weekly-ops-digest:{get_iso_week(occurrence_instant)}"
        except ValueError:
            occurrence_key = None
    import subprocess
    argv = [sys.executable,
            os.path.join(os.path.abspath(os.path.join(SCRIPT_DIR, "..", "..")),
                         "projects", "voice-inbox", "scripts", "task_complete.py"),
            "--create",
            "--skill", "weekly-ops-digest",
            "--title", title,
            "--short", compose_short_line(digest, title),
            "--long-file", out_path]
    if occurrence_key:
        argv += ["--occurrence-key", occurrence_key]
    argv.append("--quiet")
    try:
        # timeout is load-bearing (2026-10-04 incidents): this was unbounded,
        # a hang here ran the whole skill past the runner's 300s timeout, and
        # the hard kill discarded the still-buffered stdout — the operator's
        # failure alert then read "unknown error". 60s keeps the worst case
        # (3 x 30s subprocess readers + this) inside the runner's budget.
        result = subprocess.run(argv, capture_output=True, text=True,
                                encoding="utf-8", errors="replace", check=False,
                                timeout=60)
        if result.returncode != 0:
            print(f"[weekly-digest] inbox card delivery failed (rc={result.returncode}): "
                  f"{(result.stderr or result.stdout or '')[:300]}", file=sys.stderr)
    except Exception as e:
        print(f"[weekly-digest] inbox card delivery raised: {e}", file=sys.stderr)


def _sent_state_path(pa_home: str) -> str:
    """Path of the per-week delivery marker (daily_digest.py's per-day twin)."""
    return os.path.join(pa_home, "weekly-digest-sent.json")


def _sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _load_sent_state(pa_home: str) -> dict | None:
    """Return {"week": ..., "sha256": ...} from the delivery marker, or None.
    Fail-OPEN: a corrupt or unreadable marker only ever costs one duplicate,
    never a silently missing digest (same contract as daily_digest.py)."""
    try:
        with open(_sent_state_path(pa_home), encoding="utf-8") as f:
            state = json.loads(f.read())
        return state if isinstance(state, dict) else None
    except (OSError, json.JSONDecodeError, ValueError):
        return None


def _save_sent_state(pa_home: str, week: str, digest: str) -> None:
    """Record that <week>'s digest (this exact content) was delivered. Atomic
    replace so a crash mid-write never leaves a half-written marker."""
    path = _sent_state_path(pa_home)
    tmp_path = path + ".tmp"
    try:
        os.makedirs(pa_home, exist_ok=True)
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump({"week": week, "sha256": _sha256(digest)}, f)
        os.replace(tmp_path, path)
    except OSError as e:
        print(f"[weekly-digest] delivery marker not saved: {e}", file=sys.stderr)


def main():
    """Gather data and print the weekly brief to stdout.

    Failures never exit silently: a caught exception names the failing step
    and the error text on stderr, then exits 1 — so the runner's failure alert
    carries a cause instead of the opaque "unknown error" placeholder (the
    2026-10-04 incidents)."""
    try:
        _gather_and_deliver()
    except SystemExit:
        raise
    except Exception as e:
        step = _CURRENT_STEP or "unknown step"
        detail = f"{type(e).__name__}: {e}"
        print(f"[weekly-digest] FAILED at step '{step}': {detail}", file=sys.stderr)
        traceback.print_exc(file=sys.stderr)
        _trace_note(f"FAILED at step '{step}': {detail}")
        sys.exit(1)


def _gather_and_deliver():
    """The old main() body: gather every source, then deliver."""
    _begin_trace(_pa_home())
    with _step("read audit trail"):
        audit_entries = read_audit_trail(days=7)
    with _step("read maintenance state"):
        maintenance_summary = read_maintenance_state(days=7)
    with _step("read parked skills"):
        parked_skills = read_parked_skills()
    with _step("read alert census"):
        alert_census = read_alert_census()
    # Fetched ONCE here (not also inside compose_digest) so the prose and the
    # keyboard come from the same snapshot.
    with _step("fetch rules summary"):
        rules_summary = get_rules_summary()
    with _step("fetch slo summary"):
        slo_line = get_slo_summary()
    with _step("count new features"):
        feature_count = read_new_feature_count(BUDGET_START)
    with _step("read secrets due"):
        secrets_due = read_secrets_due()
    with _step("read systemic state"):
        systemic_state = read_systemic_state()
    with _step("read router decline tally"):
        router_declines = read_router_declines(days=7)

    with _step("compose digest"):
        digest = compose_digest(
            audit_entries, maintenance_summary, parked_skills,
            alert_census=alert_census,
            rules_summary=rules_summary,
            slo_line=slo_line,
            feature_count=feature_count,
            secrets_due=secrets_due,
            systemic_state=systemic_state,
            router_declines=router_declines,
        )

    # Duplicate-delivery guard (weekly twin of daily_digest.py's per-day
    # marker; 2026-09-25/26 duplicate-delivery incidents): a failed-send retry
    # re-executes this script; when this week's digest was already delivered
    # with identical content, print the NO_OUTPUT sentinel instead of
    # re-delivering. The sentinel — never empty stdout — keeps the run from
    # being recorded as a silent no-op failure, which would itself trigger
    # the retry ladder.
    iso_week = get_iso_week(datetime.now(timezone.utc))
    pa_home = _pa_home()
    state = _load_sent_state(pa_home)
    if (state
            and state.get("week") == iso_week
            and state.get("sha256") == _sha256(digest)):
        print("NO_OUTPUT")
        print(f"[weekly-digest] {iso_week} digest already delivered with identical "
              f"content — not re-sending.", file=sys.stderr)
        _trace_note("digest completed OK (already delivered)")
        return

    # Print to stdout — the pa runner relays this to pa-alerts via the skill's
    # telegram_output. Do NOT dispatch telegram_notify from here: cmd skills run
    # without TELEGRAM_BOT_TOKEN, so a direct send raises and exits 1, which
    # also blocks the runner's success-only stdout relay (2026-08-17 failures).
    print(digest)
    sys.stdout.flush()

    # Written at the delivery point (after the stdout relay text is emitted, so
    # a crash before this line can never mute a digest), BEFORE the inbox card
    # so a card failure or timeout cannot turn the retry into a re-delivery.
    _save_sent_state(pa_home, iso_week, digest)

    # Voice-inbox copy: the digest lands as a born-done skill card. Runs after
    # all stdout writes so the relay text is byte-identical; stderr
    # diagnostics only.
    _deliver_inbox_card(digest)
    _trace_note("digest completed OK")


if __name__ == "__main__":
    main()
