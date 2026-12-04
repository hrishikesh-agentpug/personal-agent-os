#!/usr/bin/env python3
"""Record a voice-inbox conversation's steer outcomes and landings (unified
routing brain phase B, phase-B spec §2.3 / B-D15). Called fire-and-forget by
pa core (pa/src/lib/conversation-events.ts recordConversationOps) from BOTH
route-queue drains and the voice-inbox lane executor — the bot never opens
the ledger read-write itself.

    python task_steer.py outcome --task vi-x --outcome queued [--redirected vi-y ...]
    python task_steer.py land --task vi-x [--task vi-y ...] [--claimed-at <iso>]
    python task_steer.py turn --task vi-x [--task vi-y ...] --turn-id <opaque>

outcome: one task.progress marker {"steer_outcome": <word>} on --task
(summary per STEER_OUTCOME_SUMMARIES); a repeat of the task's newest marker
writes nothing. 'redirected' also cancels every --redirected task of the
same conversation that is still live ({"redirected_by": --task}).
'redirected' and 'started' are landings: they supersede the
conversation's other awaiting_input tasks ({"superseded_by": --task}).

land: the tasks a drain or lane just released. Two or more live tasks get
{"landed": true, "batch_head", "batch"} + BATCH_LANDED_SUMMARY each; one live
task that was WAITING gets SINGLE_LANDED_SUMMARY; one live task that was not
waiting gets no marker; a task whose newest marker is already a landing is
skipped. The landing supersedes the conversation's
awaiting_input tasks outside the landed set — UNLESS every landed task is
chase-shaped (is_status_chase_text, WP-3): a status chase joins and forces a
progress report, it never cancels the parked sibling.

turn: record a turn-group marker for tasks answered together in one reply.
All --task ids must share one conversation (else fail). Live = state in
`routed|running` (NOT received, NOT awaiting_input). If fewer than two are
live, writes nothing and emits {"turn": false}. Otherwise, for each live
row whose newest turn marker does not already carry this turn_group: insert
a task.progress event with summary TURN_GROUP_SUMMARY and payload
{"turn_group": <turn-id>, "turn_tasks": [<live ids ordered by created_at,
task_id>]}. Never supersedes, never changes state.

fold-note: append the honest fold line to a steer the drain folded into a
not-yet-started sibling (WP-FOLD, 2026-11-10, vi-f0ed8aa4344c). The folded
row's last visible progress line must state the fold, not the stale
"Waiting for the current task — next up" marker. One task.progress event
with summary --summary and payload {"step": --summary, "steer_outcome":
"folded-before-start"} — the step renders in the work log, and the
steer_outcome key keeps it a system marker (never worker coverage, never
in the waiting set). Idempotent on the newest marker; --summary is a plain
operator-readable line, 1..300 chars.

No new events.kind (the CHECK has no slot): markers are task.progress rows
whose payload carries steer_outcome, landed, or turn_group — never a step,
never a state change, never an updated_at bump. Twin vocabulary: src/contracts.ts
(tests/test_task_steer.py pins byte equality).

Prints one JSON line: {"ok": true, ...} or {"ok": false, "error": "..."}.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from route_task import (  # noqa: E402
    begin_immediate, emit, fail, is_status_chase_text, make_ref_id, now_iso,
    open_ledger, transition_task,
    TERMINAL_TASK_STATES,
)

STEER_OUTCOMES = ("redirected", "queued", "queued-instead", "started")
STEER_OUTCOME_SUMMARIES = {
    "redirected": "Took over from your earlier message",
    "queued": "Waiting for the current task — next up",
    "queued-instead": "Couldn’t interrupt — queued instead",
    "started": "The earlier work had already finished — started right away",
}
REDIRECTED_CANCEL_SUMMARY = "Redirected by your next message"
SUPERSEDED_CANCEL_SUMMARY = "Superseded by a newer request in this conversation."
BATCH_LANDED_SUMMARY = "Picked up together with your other messages"
SINGLE_LANDED_SUMMARY = "Picked up — the earlier task finished"
TURN_GROUP_SUMMARY = "Answered together with your other messages in one reply"
# WP-FOLD (2026-11-10, vi-f0ed8aa4344c): the folded-before-start provenance
# word the drain already logs for a pre-start fold; here it rides the fold
# marker's payload so the line stays a system marker.
FOLD_OUTCOME_WORD = "folded-before-start"
FOLD_NOTE_MAX = 300
WAITING_OUTCOMES = ("queued", "queued-instead")
LIVE_STATES = ("received", "routed", "running", "awaiting_input")
TURN_LIVE_STATES = ("routed", "running")
TASK_ID_RE = re.compile(r"^vi-[0-9a-f]{12}$")
MAX_LAND = 50


def parse_iso_utc(value: str) -> datetime | None:
    """Parse an ISO-8601 UTC timestamp accepting 'Z', '+00:00' and microsecond
    precision. Returns a timezone-aware datetime on success, None on failure
    (caller falls back to legacy behavior with a stderr warning)."""
    try:
        text = str(value)
        if text.endswith("Z"):
            text = text[:-1] + "+00:00"
        dt = datetime.fromisoformat(text)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt
    except (ValueError, TypeError):
        return None


def newest_pending_ask_created_at(conn, task_id: str) -> str | None:
    """The created_at of a task's newest pending input_request, or None."""
    row = conn.execute(
        "SELECT created_at FROM input_requests"
        " WHERE task_id = ? AND status = 'pending'"
        " ORDER BY created_at DESC, request_id DESC LIMIT 1",
        (task_id,)).fetchone()
    return row["created_at"] if row is not None else None


def task_id_arg(value: str) -> str:
    if not TASK_ID_RE.match(value):
        raise argparse.ArgumentTypeError("must be a vi-<12 hex> task id")
    return value


def turn_id_arg(value: str) -> str:
    if not value or len(value) > 120:
        raise argparse.ArgumentTypeError("turn-id must be 1..120 characters")
    return value


def newest_marker(conn, task_id: str) -> dict | None:
    """The task's newest steer/landing marker payload, or None."""
    rows = conn.execute(
        "SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.progress'"
        " AND (payload_json LIKE '%\"steer_outcome\"%' OR payload_json LIKE '%\"landed\"%')"
        " ORDER BY event_id DESC", (task_id,)).fetchall()
    for row in rows:
        try:
            payload = json.loads(row[0])
        except ValueError:
            continue
        if isinstance(payload, dict) and (isinstance(payload.get("steer_outcome"), str)
                                        or payload.get("landed") is True):
            return payload
    return None


def newest_turn_marker(conn, task_id: str) -> dict | None:
    """The task's newest turn-group marker payload (has a string turn_group),
    or None."""
    for row in conn.execute(
            "SELECT payload_json FROM events WHERE task_id = ? AND kind = 'task.progress'"
            " AND payload_json LIKE '%\"turn_group\"%'"
            " ORDER BY event_id DESC", (task_id,)).fetchall():
        try:
            payload = json.loads(row[0])
        except ValueError:
            continue
        if isinstance(payload, dict) and isinstance(payload.get("turn_group"), str):
            return payload
    return None


def insert_marker(conn, tenant_id: str, task_id: str, summary: str, payload: dict) -> None:
    conn.execute(
        "INSERT INTO events (tenant_id, task_id, ref_id, kind, summary, payload_json, ts)"
        " VALUES (?, ?, ?, 'task.progress', ?, ?, ?)",
        (tenant_id, task_id, make_ref_id(), summary,
         json.dumps(payload, ensure_ascii=False), now_iso()))


def supersede_awaiting(conn, conversation_id: str, tenant_id: str, keep: set, by: str) -> list:
    out = []
    for row in conn.execute(
            "SELECT task_id FROM tasks WHERE conversation_id = ? AND tenant_id = ?"
            " AND state = 'awaiting_input' ORDER BY created_at ASC, task_id ASC",
            (conversation_id, tenant_id)).fetchall():
        if row["task_id"] in keep:
            continue
        transition_task(conn, row["task_id"], "cancelled", "task.cancelled",
                        {"superseded_by": by}, summary=SUPERSEDED_CANCEL_SUMMARY)
        out.append(row["task_id"])
    return out


def load_task(conn, task_id: str):
    row = conn.execute(
        "SELECT task_id, tenant_id, state, conversation_id, request_text, created_at"
        " FROM tasks WHERE task_id = ?",
        (task_id,)).fetchone()
    if row is None:
        fail(f"task not found: {task_id}")
    return row


def cmd_outcome(args) -> dict:
    conn = open_ledger()
    try:
        with conn:
            begin_immediate(conn)
            task = load_task(conn, args.task)
            prior = newest_marker(conn, args.task)
            if prior is not None and prior.get("steer_outcome") == args.outcome:
                return {"task_id": args.task, "written": False, "reason": "duplicate"}
            insert_marker(conn, task["tenant_id"], args.task,
                          STEER_OUTCOME_SUMMARIES[args.outcome], {"steer_outcome": args.outcome})
            cancelled = []
            if args.outcome == "redirected":
                for rid in dict.fromkeys(args.redirected):
                    if rid == args.task:
                        continue
                    other = conn.execute(
                        "SELECT state, conversation_id FROM tasks WHERE task_id = ?",
                        (rid,)).fetchone()
                    if (other is None or other["conversation_id"] != task["conversation_id"]
                            or other["state"] not in LIVE_STATES):
                        continue
                    transition_task(conn, rid, "cancelled", "task.cancelled",
                                    {"redirected_by": args.task},
                                    summary=REDIRECTED_CANCEL_SUMMARY)
                    cancelled.append(rid)
            superseded = []
            # WP-3 delta (vi-visibility wave 2026-10-15, verifier F1): the
            # same rule as cmd_land — a chase-shaped steer task ("status",
            # "any update", …) supersedes NOTHING here either. The kill
            # sequence: a chase queues behind running work (steer=queue),
            # records `started`, and the sweep below cancelled the parked
            # awaiting_input run it was waiting ON. An explicit redirect with
            # non-chase text keeps the supersede (the deliberate bypass); the
            # named --redirected cancels above stay ungated — naming a task id
            # is an explicit operator designation, not a sweep.
            chase_shaped = is_status_chase_text(task["request_text"])
            if args.outcome in ("redirected", "started") and not chase_shaped:
                superseded = supersede_awaiting(conn, task["conversation_id"], task["tenant_id"],
                                                {args.task, *cancelled}, args.task)
            return {"task_id": args.task, "written": True, "cancelled": cancelled,
                    "superseded": superseded}
    finally:
        conn.close()


def cmd_land(args) -> dict:
    ids = list(dict.fromkeys(args.task))
    if len(ids) > MAX_LAND:
        fail(f"at most {MAX_LAND} tasks per landing")
    conn = open_ledger()
    try:
        with conn:
            begin_immediate(conn)
            rows = [load_task(conn, t) for t in ids]
            if len({r["conversation_id"] for r in rows}) != 1:
                fail("every landed task must belong to one conversation")
            live = [r for r in rows if r["state"] not in TERMINAL_TASK_STATES]
            batch_ids = [r["task_id"] for r in live]
            marked = []
            for row in live:
                tid = row["task_id"]
                prior = newest_marker(conn, tid)
                if prior is not None and prior.get("landed") is True:
                    continue
                if len(live) > 1:
                    insert_marker(conn, row["tenant_id"], tid, BATCH_LANDED_SUMMARY,
                                  {"landed": True, "batch_head": batch_ids[0], "batch": batch_ids})
                    marked.append(tid)
                elif prior is not None and prior.get("steer_outcome") in WAITING_OUTCOMES:
                    insert_marker(conn, row["tenant_id"], tid, SINGLE_LANDED_SUMMARY,
                                  {"landed": True, "batch_head": tid, "batch": [tid]})
                    marked.append(tid)
            superseded = []
            # WP-3 (vi-visibility wave 2026-10-15): a landing whose EVERY task
            # is chase-shaped ("status", "any update", …) supersedes NOTHING —
            # the chase joins the conversation and forces a progress report;
            # cancelling the parked awaiting_input sibling killed live runs
            # (the ACS incident). A mixed batch keeps the supersede: a real
            # work turn in the batch dominates.
            all_chase = all(is_status_chase_text(r["request_text"]) for r in rows)
            if not all_chase:
                keep = set(ids)
                # AI-475: with a claim stamp, a batch member parked at
                # awaiting_input whose newest pending ask PREDATES the claim
                # is dropped from the keep set — that ask is stale, the fresh
                # dispatch has not yet asked. An ask created at/after the
                # claim is the fresh dispatch's own question, so the member is
                # kept. Absent --claimed-at or on an unparseable value, the
                # keep set stays the whole landed set (legacy).
                if args.claimed_at is not None:
                    claimed_dt = parse_iso_utc(args.claimed_at)
                    if claimed_dt is None:
                        print(f"task_steer.py: warning: could not parse"
                              f" --claimed-at {args.claimed_at!r}"
                              f"; falling back to legacy landing behavior",
                              file=sys.stderr)
                    else:
                        for row in live:
                            if row["state"] != "awaiting_input":
                                continue
                            ask_created = newest_pending_ask_created_at(conn, row["task_id"])
                            if ask_created is None:
                                continue
                            ask_dt = parse_iso_utc(ask_created)
                            if ask_dt is not None and ask_dt < claimed_dt:
                                keep.discard(row["task_id"])
                superseded = supersede_awaiting(conn, rows[0]["conversation_id"],
                                                 rows[0]["tenant_id"], keep, ids[0])
            return {"landed": ids, "marked": marked, "superseded": superseded}
    finally:
        conn.close()


def cmd_turn(args) -> dict:
    ids = list(dict.fromkeys(args.task))
    conn = open_ledger()
    try:
        with conn:
            begin_immediate(conn)
            rows = [load_task(conn, t) for t in ids]
            if len({r["conversation_id"] for r in rows}) != 1:
                fail("every turned task must belong to one conversation")
            live = [r for r in rows if r["state"] in TURN_LIVE_STATES]
            if len(live) < 2:
                return {"turn": False}
            live_sorted = sorted(live, key=lambda r: (r["created_at"], r["task_id"]))
            turn_tasks = [r["task_id"] for r in live_sorted]
            marked = []
            for row in live_sorted:
                tid = row["task_id"]
                prior = newest_turn_marker(conn, tid)
                if prior is not None and prior.get("turn_group") == args.turn_id:
                    continue
                insert_marker(conn, row["tenant_id"], tid, TURN_GROUP_SUMMARY,
                              {"turn_group": args.turn_id, "turn_tasks": turn_tasks})
                marked.append(tid)
            return {"turn": True, "turn_id": args.turn_id, "marked": marked}
    finally:
        conn.close()


def fold_note_summary_arg(value: str) -> str:
    summary = value.strip()
    if not summary:
        raise argparse.ArgumentTypeError("summary must be a non-blank plain line")
    if len(summary) > FOLD_NOTE_MAX:
        raise argparse.ArgumentTypeError(f"summary must be at most {FOLD_NOTE_MAX} characters")
    return summary


def cmd_fold_note(args) -> dict:
    conn = open_ledger()
    try:
        with conn:
            begin_immediate(conn)
            task = load_task(conn, args.task)
            prior = newest_marker(conn, args.task)
            if prior is not None and prior.get("steer_outcome") == FOLD_OUTCOME_WORD:
                return {"task_id": args.task, "written": False, "reason": "duplicate"}
            insert_marker(conn, task["tenant_id"], args.task, args.summary,
                          {"step": args.summary, "steer_outcome": FOLD_OUTCOME_WORD})
            return {"task_id": args.task, "written": True}
    finally:
        conn.close()


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(
        description="Record a voice-inbox conversation's steer outcomes and landings.")
    sub = parser.add_subparsers(dest="command", required=True)
    p_out = sub.add_parser("outcome", help="record how a steer was realized")
    p_out.add_argument("--task", required=True, type=task_id_arg)
    p_out.add_argument("--outcome", required=True, choices=STEER_OUTCOMES)
    p_out.add_argument("--redirected", action="append", type=task_id_arg, default=[])
    p_land = sub.add_parser("land", help="record tasks a drain or lane just released")
    p_land.add_argument("--task", action="append", required=True, type=task_id_arg)
    p_land.add_argument("--claimed-at", dest="claimed_at", default=None,
                        help="ISO-8601 UTC stamp the worker recorded when it picked up "
                             "the batch; a batch member parked at awaiting_input whose "
                             "newest pending ask predates this is superseded")
    p_turn = sub.add_parser("turn", help="record a turn-group marker for tasks answered together")
    p_turn.add_argument("--task", action="append", required=True, type=task_id_arg)
    p_turn.add_argument("--turn-id", dest="turn_id", required=True, type=turn_id_arg,
                        help="opaque turn-group id (1..120 chars)")
    p_fold = sub.add_parser("fold-note", help="append the honest fold line to a steer folded into a not-yet-started sibling")
    p_fold.add_argument("--task", required=True, type=task_id_arg)
    p_fold.add_argument("--summary", required=True, type=fold_note_summary_arg,
                        help=f"operator-readable fold line (1..{FOLD_NOTE_MAX} chars)")
    args = parser.parse_args(argv)
    dispatch = {"outcome": cmd_outcome, "land": cmd_land, "turn": cmd_turn,
                "fold-note": cmd_fold_note}
    emit(dispatch[args.command](args))


if __name__ == "__main__":
    main()
