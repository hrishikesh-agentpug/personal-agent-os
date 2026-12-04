#!/usr/bin/env python3
"""Lane census over the voice-inbox ledger (AI-346 Piece B Wave 1, 2026-09-25).

Per-day counts of work by EXECUTION LANE, derived from the `worker_resource`
shape every task row carries once a worker picked it up:

  topic-<chatId>_<threadId>            main lane — the topic's own lane
  topic-<chatId>_<threadId>-th<n>      thread lane — an execution thread
  task-<id>                            topic-task lane (`pa topic-task add`)
  (NULL / other shape)                 unknown

This is the metric the 2026-09-20 regression was diagnosed with (plan §1.2:
09-20 onward = zero thread-lane rows for voice/text tasks while the main lane
took everything) and Wave 1's before/after check (gate d): after the flip,
new voice/text rows must be thread-lane.

Read-only; never writes. Days are UTC (created_at is ISO Z).

Usage:
  python lane_census.py [--days N] [--ledger PATH] [--all-sources] [--json]
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sqlite3
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

MAIN_RE = re.compile(r"^topic--?\d+_\d+$")
THREAD_RE = re.compile(r"^topic--?\d+_\d+-th\d+$")


def default_ledger() -> Path:
    home = os.environ.get("PA_HOME") or str(Path.home() / ".pa")
    return Path(home) / "voice-inbox" / "ledger.sqlite"


def classify(worker_resource: str | None) -> str:
    if not worker_resource:
        return "unknown"
    if THREAD_RE.match(worker_resource):
        return "thread"
    if MAIN_RE.match(worker_resource):
        return "main"
    if worker_resource.startswith("task-"):
        return "topic-task"
    return "other"


def census(db_path: Path, days: int, all_sources: bool) -> list[dict]:
    since = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    source_clause = "" if all_sources else " AND source IN ('voice','text')"
    rows = conn.execute(
        "SELECT created_at, worker_resource FROM tasks"
        f" WHERE created_at >= ?{source_clause} ORDER BY created_at ASC",
        (since,),
    ).fetchall()
    conn.close()

    by_day: dict[str, dict[str, int]] = {}
    for row in rows:
        day = (row["created_at"] or "")[:10]
        lane = classify(row["worker_resource"])
        bucket = by_day.setdefault(day, {"main": 0, "thread": 0, "topic-task": 0, "other": 0, "unknown": 0})
        bucket[lane] += 1
    out = []
    for day in sorted(by_day):
        bucket = by_day[day]
        total = sum(bucket.values())
        out.append({"day": day, **bucket, "total": total})
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--days", type=int, default=14, help="look-back window in days (default 14)")
    ap.add_argument("--ledger", default=None, help="ledger.sqlite path (default: $PA_HOME/voice-inbox/ledger.sqlite)")
    ap.add_argument("--all-sources", action="store_true", help="include source='skill' rows too (default: voice/text only)")
    ap.add_argument("--json", action="store_true", help="machine-readable output")
    args = ap.parse_args()

    db_path = Path(args.ledger) if args.ledger else default_ledger()
    if not db_path.exists():
        print(f"ledger not found: {db_path}", file=sys.stderr)
        return 2

    rows = census(db_path, args.days, args.all_sources)
    if args.json:
        print(json.dumps({"ledger": str(db_path), "days": args.days, "rows": rows}, indent=2))
        return 0

    scope = "all sources" if args.all_sources else "voice/text sources"
    print(f"Lane census — {db_path} (last {args.days} days, {scope}, UTC days)")
    print(f"{'day':<12} {'main':>6} {'thread':>7} {'topic-task':>11} {'other':>6} {'unknown':>8} {'total':>6}")
    for r in rows:
        print(f"{r['day']:<12} {r['main']:>6} {r['thread']:>7} {r['topic-task']:>11} {r['other']:>6} {r['unknown']:>8} {r['total']:>6}")
    if not rows:
        print("(no rows in the window)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
