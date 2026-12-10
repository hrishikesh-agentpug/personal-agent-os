#!/usr/bin/env python3
"""Rate-limit retrospective: investigate every new ledger miss and fix real gaps.

Reads the lines of `$PA_HOME/rate-limit-unparseable.jsonl` added since the last
run and, for each, asks the CURRENT compiled classifier what it would do with
that refusal today (pa/dist/src/lib/rate-limit-replay.js: the miss is replayed
at its own timestamp, with its session evidence, inside a throwaway PA_HOME).
The verdict is one of:

  handled - the classifier now reads it (it was fixed since, or the session
            evidence was only unreachable at the time): consumed silently.
  noise   - not a rate limit (a proxy banner, a plain exit): consumed silently.
  gap     - the classifier still misses it: grouped by signature under the
            cursor's `retrospective.pending` key and handed to an automatic
            fix, launched detached through rate_limit_parser_heal.py (a
            templated time-hint shape is healed in place; anything else goes
            to the code-fixer with a generated brief).

The next run replays every pending specimen again: a fixed one is dropped
silently, a still-broken one is retried. The only output is one plain line
after the SAME signature fails its automatic fix on two consecutive runs (or
after the replay itself fails twice in a row); every other run prints
NO_OUTPUT. Nothing here invokes an LLM directly.

Why a cursor and not a time window
----------------------------------
The original retrospective was an hourly gemini skill that could not read its
input and filtered "the last 65 minutes" by LLM arithmetic, so it
triple-reported one event. "Have I already processed this line?" is a cursor,
not a time window; an entry is consumed exactly once however often the job
runs or the clocks drift.

Cursor semantics
----------------
`<PA_HOME>/rate-limit-retrospective-cursor.json` stores `processedLines`. New
entries are `lines[processedLines:]` (at most 150 per run). If the file is
shorter than the cursor it was rotated or truncated, so the cursor resets to 0
and everything is replayed (silent loss is worse than a duplicate). On the very
first run (no cursor file) only entries inside `--first-run-window-hours` are
considered, so adopting this script does not replay months of history; the
cursor still advances past everything. A cursor file that exists but is corrupt
(bad JSON, wrong shape, non-int or negative `processedLines`) is treated as no
cursor at all - same window-guarded adoption, never a crash.

Usage:  python "<repo>/projects/pa-maintenance/scripts/rate_limit_digest.py"
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from collections import Counter
from datetime import datetime, timedelta, timezone
from pathlib import Path

import rate_limit_parser_heal as heal

# Windows pipes default to cp1252 and these raw snippets carry the middle-dot
# and smart quotes that z.ai/Anthropic error strings use (same bug class as the
# 2026-07-08 PII-guard encoding fix).
for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        _stream.reconfigure(encoding="utf-8", errors="replace")

DEFAULT_FIRST_RUN_WINDOW_HOURS = 24
REPO_ROOT = Path(__file__).resolve().parents[3]
PA_DIST = REPO_ROOT / "pa" / "dist"          # tests patch this to a scratch mirror
MAX_LINES_PER_RUN = 150
REPLAY_TIMEOUT_S = 240
FAILED_RUNS_BEFORE_NOTICE = 2
DISPATCH_STALE_S = 3 * 3600 + 600            # the fixer's 3 h exit timer + 10 min
MAX_PENDING_ENTRIES = 5
REPLAY_JS = ("require(process.argv[1]).runReplayCli(process.argv[2]).then("
             "()=>process.exit(0),e=>{console.error(String(e&&e.stack||e));process.exit(1)})")
FIX_NOTICE = ("Automatic fix failed twice in a row: pa still cannot read one kind of "
              "{worker} rate-limit message (ref {sig}). It will keep retrying daily.")
REPLAY_NOTICE = ("Automatic rate-limit check failed twice in a row; {n} new rate-limit "
                 "entries are waiting and it will keep retrying daily.")
_TS_RE = re.compile(r"\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?")
_HEXID_RE = re.compile(r"\b[0-9a-fA-F]{16,}\b")
_LONGNUM_RE = re.compile(r"\d{6,}")


class ReplayError(RuntimeError):
    """The replay step could not produce one verdict per entry."""


def pa_home() -> Path:
    return Path(os.environ.get("PA_HOME") or (Path.home() / ".pa"))


def normalize_raw(raw: str) -> str:
    s = _TS_RE.sub("<ts>", raw or "")
    s = _HEXID_RE.sub("<id>", s)
    s = _LONGNUM_RE.sub("<n>", s)
    return re.sub(r"\s+", " ", s).strip()[:120]


def signature_for(worker: str, reason: str, raw: str) -> str:
    return hashlib.sha256(f"{worker}\n{reason}\n{normalize_raw(raw)}".encode("utf-8")).hexdigest()[:12]


def replay_input(e: dict) -> dict:
    sid = e.get("session_id")
    return {"timestamp": str(e.get("timestamp") or ""), "worker": str(e.get("worker") or "unknown"),
            "raw": str(e.get("raw") or ""), "session_id": sid if isinstance(sid, str) and sid else None,
            "reason": str(e.get("reason") or "")}


def read_lines(path: Path) -> list[str]:
    """Non-empty raw lines, or [] when the file does not exist."""
    if not path.exists():
        return []
    text = path.read_text(encoding="utf-8", errors="replace")
    return [ln for ln in (l.strip() for l in text.splitlines()) if ln]


def select_new_lines(lines: list[str], processed: int) -> tuple[list[str], int, bool]:
    """(new_lines, effective_processed, rotated).

    A file shorter than the cursor means rotation/truncation: replay everything
    rather than silently skipping entries.
    """
    rotated = len(lines) < processed
    effective = 0 if rotated else processed
    return lines[effective:], effective, rotated


def parse_entries(lines: list[str]) -> tuple[list[dict], int]:
    """(parsed entries, count of lines that were not valid JSON objects)."""
    entries: list[dict] = []
    malformed = 0
    for line in lines:
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            malformed += 1
            continue
        if isinstance(obj, dict):
            entries.append(obj)
        else:
            malformed += 1
    return entries, malformed


def parse_ts(value) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    text = value[:-1] + "+00:00" if value.endswith("Z") else value
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def within_window(entries: list[dict], now: datetime, hours: int) -> list[dict]:
    """First-run guard. Entries with an unparseable timestamp count as historical."""
    cutoff = now - timedelta(hours=hours)
    kept = []
    for e in entries:
        ts = parse_ts(e.get("timestamp"))
        if ts is not None and ts >= cutoff:
            kept.append(e)
    return kept


def load_cursor(path: Path) -> dict | None:
    """The stored cursor, or None when there is no USABLE one.

    Fails safe toward first-run semantics (window-guarded and silent, then the
    cursor advances past everything). Unreadable JSON, a non-dict payload, or a
    `processedLines` that is not a non-negative int all return None — do NOT
    regress this into trusting the raw field: `int(cursor["processedLines"])`
    on a corrupt state file raised ValueError/TypeError and killed the hourly
    skill outright, and a negative value silently replayed the tail of the log
    as if it were new.
    """
    if not path.exists():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return None
    if not isinstance(data, dict):
        return None
    processed = data.get("processedLines")
    if isinstance(processed, bool) or not isinstance(processed, int) or processed < 0:
        return None
    return data


def replay_entries(entries: list) -> list:
    """One verdict per entry, from the compiled classifier. Raises ReplayError."""
    module = PA_DIST / "src" / "lib" / "rate-limit-replay.js"
    if not module.exists():
        raise ReplayError(f"replay module missing: {module}")
    with tempfile.TemporaryDirectory() as td:
        input_path = Path(td) / "replay-input.json"
        input_path.write_text(json.dumps({"entries": entries}), encoding="utf-8")
        try:
            proc = subprocess.run(
                [shutil.which("node") or "node", "-e", REPLAY_JS, str(module), str(input_path)],
                capture_output=True, text=True, encoding="utf-8", errors="replace",
                timeout=REPLAY_TIMEOUT_S, cwd=str(REPO_ROOT))
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise ReplayError(f"replay did not run: {exc}") from exc
    if proc.returncode != 0:
        raise ReplayError(f"replay exited {proc.returncode}: {(proc.stderr or '').strip()[-300:]}")
    out_lines = [ln for ln in (proc.stdout or "").splitlines() if ln.strip()]
    try:
        verdicts = json.loads(out_lines[-1])["verdicts"]
    except (IndexError, ValueError, KeyError, TypeError) as exc:
        raise ReplayError(f"replay output unreadable: {exc!r}") from exc
    if not isinstance(verdicts, list) or len(verdicts) != len(entries):
        raise ReplayError("replay returned the wrong number of verdicts")
    try:
        return sorted(verdicts, key=lambda v: v["index"])
    except (KeyError, TypeError) as exc:
        raise ReplayError(f"replay verdicts unreadable: {exc!r}") from exc


def load_retro(path: Path) -> dict:
    """The cursor's `retrospective` dict, normalized to a usable shape."""
    retro: dict = {}
    try:
        loaded = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(loaded, dict) and isinstance(loaded.get("retrospective"), dict):
            retro = dict(loaded["retrospective"])
    except (OSError, json.JSONDecodeError):
        pass
    pending = retro.get("pending")
    retro["pending"] = ({k: v for k, v in pending.items() if isinstance(v, dict)}
                        if isinstance(pending, dict) else {})
    failures = retro.get("replayFailures")
    retro["replayFailures"] = (failures if isinstance(failures, int)
                               and not isinstance(failures, bool) and failures >= 0 else 0)
    if not isinstance(retro.get("lastRun"), dict):
        retro["lastRun"] = {}
    return retro


def save_cursor(path: Path, processed: int | None, now: datetime, retro: dict | None = None) -> None:
    """Write the cursor atomically, PRESERVING sibling keys written by other tools.

    `processed=None` drops `processedLines`, so the next run is still a first run
    (window-guarded adoption) - used when a first run's replay fails."""
    prior: dict = {}
    try:
        loaded = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(loaded, dict):
            prior = loaded
    except (OSError, json.JSONDecodeError):
        pass
    if processed is None:
        prior.pop("processedLines", None)
    else:
        prior["processedLines"] = processed
    prior["updatedAt"] = now.isoformat()
    if retro is not None:
        prior["retrospective"] = retro
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(prior), encoding="utf-8")
    os.replace(tmp, path)


def request_path_for(work_dir: Path, sig: str) -> Path:
    return work_dir / f"autofix-{sig}.json"


def dispatch_in_flight(sig: str, p: dict, work_dir: Path, now: datetime) -> bool:
    """A fix was dispatched, has not written its outcome, and is inside the fixer's own time limit."""
    last = parse_ts(p.get("lastDispatchAt"))
    if last is None:
        return False
    if heal.outcome_path_for(request_path_for(work_dir, sig)).exists():
        return False
    return (now - last).total_seconds() < DISPATCH_STALE_S


def write_request(work_dir: Path, sig: str, p: dict) -> Path:
    work_dir.mkdir(parents=True, exist_ok=True)
    path = request_path_for(work_dir, sig)
    heal.outcome_path_for(path).unlink(missing_ok=True)
    body = {"signature": sig, "worker": p["worker"], "missReason": p["missReason"],
            "specimen": p["specimen"], "entries": list(p.get("entries", []))[:MAX_PENDING_ENTRIES],
            "count": p["count"], "evidenceFound": bool(p.get("evidenceFound")),
            "excerpt": p.get("excerpt") or ""}
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(body), encoding="utf-8")
    os.replace(tmp, path)
    return path


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--file", help="Override the unparseable log path (tests).")
    parser.add_argument("--cursor", help="Override the cursor file path (tests).")
    parser.add_argument("--now", help="Override 'now' as an ISO timestamp (tests).")
    parser.add_argument("--no-advance", action="store_true",
                        help="Dry run: replay and count, write nothing, dispatch nothing.")
    parser.add_argument("--first-run-window-hours", type=int,
                        default=DEFAULT_FIRST_RUN_WINDOW_HOURS)
    args = parser.parse_args(argv)

    home = pa_home()
    log_path = Path(args.file) if args.file else home / "rate-limit-unparseable.jsonl"
    cursor_path = (Path(args.cursor) if args.cursor
                   else home / "rate-limit-retrospective-cursor.json")
    now = parse_ts(args.now) or datetime.now(timezone.utc)
    work_dir = cursor_path.parent / "logs" / "rate-limit-retrospective"

    lines = read_lines(log_path)
    cursor = load_cursor(cursor_path)
    first_run = cursor is None  # also covers an unusable/corrupt state file
    processed = cursor["processedLines"] if cursor else 0

    new_lines, effective, _rotated = select_new_lines(lines, processed)
    if first_run:
        parsed, _bad = parse_entries(new_lines)
        entries = within_window(parsed, now, args.first_run_window_hours)[-MAX_LINES_PER_RUN:]
        malformed = 0  # historical noise on adoption
        next_processed = len(lines)
    else:
        batch = new_lines[:MAX_LINES_PER_RUN]
        entries, malformed = parse_entries(batch)
        next_processed = effective + len(batch)

    retro = load_retro(cursor_path)
    pending = retro["pending"]
    pending_sigs = sorted(pending)
    replay_in = ([replay_input(e) for e in entries]
                 + [replay_input(pending[s].get("entry") or {}) for s in pending_sigs])

    if not replay_in:
        verdicts: list = []
    else:
        try:
            verdicts = replay_entries(replay_in)
        except ReplayError as exc:
            if args.no_advance:
                print(f"[rate-limit-digest] replay failed: {exc}", file=sys.stderr)
                print("NO_OUTPUT")
                return 0
            retro["replayFailures"] += 1
            try:
                # A failed FIRST run must stay a first run: writing processedLines=0 would
                # make the next run replay the whole ledger history (verify 2026-12-09).
                save_cursor(cursor_path, None if first_run else processed, now, retro)
            except OSError as e:
                print(f"[rate-limit-digest] cursor write failed: {e}", file=sys.stderr)
            print(REPLAY_NOTICE.format(n=len(entries))
                  if retro["replayFailures"] == FAILED_RUNS_BEFORE_NOTICE else "NO_OUTPUT")
            return 0

    retro["replayFailures"] = 0
    new_v = verdicts[:len(entries)]
    pend_v = verdicts[len(entries):]
    counts = Counter(v["verdict"] for v in new_v)

    if args.no_advance:
        print(f"[rate-limit-digest] dry run: handled={counts['handled']} noise={counts['noise']} "
              f"gap={counts['gap']} pending={len(pending)}", file=sys.stderr)
        print("NO_OUTPUT")
        return 0

    # Re-check pending specimens against the current classifier.
    to_dispatch: set = set()
    for sig, v in zip(pending_sigs, pend_v):
        p = pending[sig]
        if v["verdict"] != "gap":
            del pending[sig]  # fixed: silent
            continue
        if p.get("evidenceFound") and not v.get("evidenceFound"):
            del pending[sig]  # the session evidence aged out; the next real miss re-enters
            continue
        if v.get("excerpt"):
            p["excerpt"] = v["excerpt"]
        if p.get("dispatches", 0) > 0 and not dispatch_in_flight(sig, p, work_dir, now):
            p["consecutiveFailedRuns"] = p.get("consecutiveFailedRuns", 0) + 1
            to_dispatch.add(sig)

    # New gaps, grouped by signature.
    for e, v in zip(entries, new_v):
        if v["verdict"] != "gap":
            continue
        inp = replay_input(e)
        sig = signature_for(inp["worker"], v.get("missReason", ""), v.get("missRaw", ""))
        occ = {"timestamp": inp["timestamp"], "session_id": inp["session_id"]}
        p = pending.get(sig)
        if p is None:
            pending[sig] = {
                "worker": inp["worker"], "missReason": v.get("missReason", ""),
                "specimen": v.get("missRaw", ""), "entry": inp, "entries": [occ],
                "count": 1, "firstSeen": inp["timestamp"], "lastSeen": inp["timestamp"],
                "evidenceFound": bool(v.get("evidenceFound")), "excerpt": v.get("excerpt") or "",
                "dispatches": 0, "lastDispatchAt": None, "consecutiveFailedRuns": 0, "reported": False}
            to_dispatch.add(sig)
        else:
            p["count"] = p.get("count", 0) + 1
            p["lastSeen"] = inp["timestamp"]
            if len(p.get("entries", [])) < MAX_PENDING_ENTRIES:
                p.setdefault("entries", []).append(occ)
            if not p.get("evidenceFound") and v.get("evidenceFound"):
                p["entry"] = inp
                p["excerpt"] = v.get("excerpt") or ""
                p["evidenceFound"] = True

    # Dispatch.
    paths: list = []
    for sig in sorted(to_dispatch):
        p = pending.get(sig)
        if p is None or dispatch_in_flight(sig, p, work_dir, now):
            continue
        paths.append(write_request(work_dir, sig, p))
        p["dispatches"] = p.get("dispatches", 0) + 1
        p["lastDispatchAt"] = now.isoformat()
    if paths:
        try:
            heal.launch_fixer(paths)
        except Exception as exc:  # noqa: BLE001 - counted as a failed run next time
            print(f"[rate-limit-digest] fixer launch failed: {exc}", file=sys.stderr)

    # The only operator output: a fix that failed on consecutive runs.
    notices: list = []
    for sig in sorted(pending):
        p = pending[sig]
        if p.get("consecutiveFailedRuns", 0) >= FAILED_RUNS_BEFORE_NOTICE and not p.get("reported"):
            notices.append(FIX_NOTICE.format(worker=p["worker"], sig=sig))
            p["reported"] = True

    retro["lastRun"] = {"at": now.isoformat(), "consumed": len(entries), "handled": counts["handled"],
                        "noise": counts["noise"], "gap": counts["gap"], "malformed": malformed,
                        "dispatched": len(paths)}
    try:
        save_cursor(cursor_path, next_processed, now, retro)
    except OSError as e:
        print(f"[rate-limit-digest] cursor write failed: {e}", file=sys.stderr)
    print("\n".join(notices) if notices else "NO_OUTPUT")
    return 0


if __name__ == "__main__":
    sys.exit(main())
