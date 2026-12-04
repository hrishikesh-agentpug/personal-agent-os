#!/usr/bin/env python3
"""Backfill `origin: "system"` onto historical reminder-resume turns.

`create_conversation_task.py` (the reminder-resume writer, the ONLY machine
producer of `source='text'` turns) now stamps `origin: "system"` into the new
task's `task.received` payload so the app can hide the machine-authored
request bubble while keeping the answer. Turns written BEFORE that stamp
shipped carry no key; this one-time script marks them the same way. It edits
ONLY `task.received` event payloads — never a `tasks` row, never task state.

Selection is a UNION:

1. Signature — `task.received` rows whose task's `task.routed` event carries
   the resume reason `create_conversation_task.py` passes to `route_task.py`
   ("Resumed by a reminder into the conversation it was created from").
2. `--also <vi-task-id>` (repeatable) — that task's `task.received` rows,
   whatever its routed reason. This covers signature-MISSED turns: a resume
   whose own route_task.py call failed (route_error / routed_to null) sits
   'received' until the deterministic fallback routes it under ITS OWN
   reason, so the signature never sees it (P3's `vi-6c97c85c0e18`).

Harvest the --also ids from bot logs, which record the injection:

    grep -h "injected voice_inbox_resume turn" ~/.pa/archive/*telegram*.log \\
        ~/.pa/logs/telegram-bot.log | grep -o '"taskId":"[^"]*"' | sort -u

COVERAGE IS BEST-EFFORT: the pending-resume record is popped at drain, fired
reminders are deleted from reminders.json, and bot-log rotation is the only
archive — signature+--also is as complete as the surviving logs allow; it is
honestly not provably exhaustive.

Dedup is per event row (keyed on `event_id`): a task matching BOTH selectors
(the harvested ids mostly do) is processed and counted once.

Usage:
    python backfill_system_origin.py [--dry-run] [--also <vi-task-id> ...]
    python backfill_system_origin.py --apply [--also <vi-task-id> ...]

Modes
-----
--dry-run (default when neither flag is given): computes the same counts,
    writes nothing. `updated` reports rows that WOULD gain the flag.
--apply: writes `origin: "system"` into each selected unmarked payload,
    inside ONE BEGIN IMMEDIATE transaction (select + update together).

A `--also` id that fails `^vi-[0-9a-f]{12}$` is an argparse error (exit 2);
a well-formed id with no `task.received` row is counted under `missing` and
skipped, never an error. Idempotent: a second --apply reports `updated: 0`.

Prints exactly one JSON line:
    {"matched": N, "updated": U, "already": A, "unparseable": P, "missing": M,
     "dry_run": true|false}
`matched` counts the union of signature- and --also-selected event rows.

Never creates ledger schema (same contract as the other worker scripts);
the ledger must already exist (the API server owns it).
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from route_task import open_ledger, begin_immediate, make_ref_id  # noqa: E402
# make_ref_id is imported per spec (same sibling-import block the writer
# uses); the backfill writes no new events so it goes unused.

SIGNATURE_REASON = "Resumed by a reminder into the conversation it was created from"
ALSO_ID_RE = re.compile(r"^vi-[0-9a-f]{12}$")

SIGNATURE_SELECT = (
    "SELECT r.event_id, r.payload_json FROM events r"
    " JOIN events x ON x.task_id = r.task_id AND x.tenant_id = r.tenant_id"
    " AND x.kind = 'task.routed'"
    " AND json_valid(x.payload_json)"
    " AND json_extract(x.payload_json, '$.reason') = 'Resumed by a reminder into the conversation it was created from'"
    " WHERE r.kind = 'task.received'"
)


def also_id(value: str) -> str:
    if not ALSO_ID_RE.match(value):
        raise argparse.ArgumentTypeError(
            f"--also must be a task id matching ^vi-[0-9a-f]{{12}}$, got {value!r}")
    return value


def parse_args(argv: list[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Backfill origin:'system' onto historical reminder-resume "
                    "task.received payloads")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true",
                      help="compute counts, write nothing (default)")
    mode.add_argument("--apply", action="store_true",
                      help="write origin:'system' into the selected payloads")
    parser.add_argument("--also", action="append", type=also_id, default=[],
                        metavar="vi-xxxxxxxxxxxx",
                        help="additionally mark this task's task.received rows "
                             "(repeatable; for signature-missed resumes)")
    return parser.parse_args(argv)


def select_rows(conn, also_ids: list[str]) -> tuple[dict[int, str], int]:
    """Collect candidate event rows keyed on event_id (row-level dedup of the
    signature UNION --also) plus the count of --also ids with no rows."""
    rows: dict[int, str] = {}
    for row in conn.execute(SIGNATURE_SELECT).fetchall():
        rows[row["event_id"]] = row["payload_json"]
    missing = 0
    for task_id in also_ids:
        also = conn.execute(
            "SELECT event_id, payload_json FROM events"
            " WHERE task_id = ? AND kind = 'task.received'",
            (task_id,)).fetchall()
        if not also:
            missing += 1
        for row in also:
            rows[row["event_id"]] = row["payload_json"]
    return rows, missing


def count_and_mark(conn, rows: dict[int, str], write: bool) -> dict[str, int]:
    counts = {"matched": len(rows), "updated": 0, "already": 0, "unparseable": 0}
    for event_id, payload_json in rows.items():
        try:
            payload = json.loads(payload_json)
        except (json.JSONDecodeError, TypeError):
            counts["unparseable"] += 1
            continue
        if not isinstance(payload, dict):
            counts["unparseable"] += 1
            continue
        if payload.get("origin") == "system":
            counts["already"] += 1
            continue
        payload["origin"] = "system"
        counts["updated"] += 1  # under dry-run: rows that WOULD gain the flag
        if write:
            conn.execute(
                "UPDATE events SET payload_json = ? WHERE event_id = ?",
                (json.dumps(payload, ensure_ascii=False), event_id),
            )
    return counts


def main(argv: list[str] | None = None) -> None:
    args = parse_args(argv)
    conn = open_ledger()
    try:
        if args.apply:
            begin_immediate(conn)
        with conn:
            rows, missing = select_rows(conn, args.also)
            counts = count_and_mark(conn, rows, write=args.apply)
    finally:
        conn.close()
    print(json.dumps({
        "matched": counts["matched"],
        "updated": counts["updated"],
        "already": counts["already"],
        "unparseable": counts["unparseable"],
        "missing": missing,
        "dry_run": not args.apply,
    }))


if __name__ == "__main__":
    main()
