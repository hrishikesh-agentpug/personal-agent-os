#!/usr/bin/env python3
"""One-off purge of junk operator cards from the live voice-inbox ledger.

Operator-directed (card-noise wave, 2026-11-17, plans/2026-11-17-operator-
card-noise-reduction.md directive 3): the ledger's `source='skill'` backlog
holds done mechanical receipts (git-workflow family runs, pa-notify notices,
lane-progress-watch 'pa run:' receipts) and machine-internal pa-delivery
alert cards an end user can never act on. This script removes exactly those,
prints a manifest, and defaults to DRY-RUN.

Selection — ALL of these must hold for a task to be deleted:

  * tasks.source = 'skill'
  * tasks.state = 'done'        (terminal successes ONLY — a failed card
                                 always pages and is never touched; running/
                                 routed/awaiting rows are never touched and
                                 are reported as skipped-nonterminal)
  * tenant = the operator tenant (resolved exactly like task_complete.py:
                                 PA_VOICE_INBOX_TENANT -> PA_OPERATOR_USER_ID
                                 -> single-tenant fallback; never a guess)
  * identity matches ONE explicit allowlist:

    (a) mechanical receipts — skill IN ('commit','push','push-public',
        'investigate-flagged','update-brain','worker-capability-watch',
        'pa-notify'), OR skill = 'lane-progress-watch' AND the conversation
        title starts with 'pa run:'. lane-progress-watch's operator-facing
        scheduled-check cards ("Scheduled check-in stopped: ...") are KEPT —
        they are condition_resume armed-check results, not receipts.

    (b) machine-internal pa-delivery alerts — skill = 'pa-delivery' AND the
        conversation title (conversation_meta of the card task itself, read
        through the card's own conversation_id) starts with one of a fixed
        prefix list (lane-silent, bg-orphan, catchup budget, worker exited,
        skill report unreliable / skipped / failed, maintenance failures,
        clobber-sentinel, quota drift/stale, kernel pool, ledger stale,
        reminders-liveness, bus-deliver). Everything else — daily-mail-brief,
        fitness-*, reading-list-guide, profiles, doctor, pa-async-escalation,
        operator-facing pa-delivery titles — is KEPT.

Deletion unit: the task row + ALL of its events rows, plus its
conversation_meta row ONLY when conversation_id == task_id (self-rooted
cards). An attached card (conversation_id != task_id) never deletes the
origin conversation's meta row — only its own task + events.

Usage:
    python purge_mechanical_cards.py                 # dry-run (default)
    python purge_mechanical_cards.py --apply         # delete, with manifest
    python purge_mechanical_cards.py --apply --before 2026-11-17T00:00:00Z

Guard rails:
  * --apply is opt-in; without it nothing is written.
  * a pending selection over 5000 tasks is refused in BOTH modes (typo guard).
  * the manifest (scratch/purge-manifest-<UTC>.json, repo root; override with
    --manifest-dir) is written BEFORE any delete and carries every task id,
    title, skill, created_at and the per-task event/meta counts.
  * --apply runs ONE BEGIN IMMEDIATE transaction and afterwards verifies the
    deleted tasks/events/meta deltas against the manifest totals (mismatch
    = exit 1).

The manifest path resolves to the REPO ROOT's scratch/ directory (gitignored)
by default; pass --manifest-dir when the script must not write there (tests).

This script deletes ledger rows directly (there is no transition_task path
for deletion — the shared writer moves state, it never removes rows). It is
a sanctioned one-off per the operator's wave directive; do not copy its raw
DELETE pattern into any routine writer.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from route_task import open_ledger, begin_immediate  # noqa: E402
from task_complete import resolve_tenant  # noqa: E402

# --- Allowlist (a): mechanical receipts --------------------------------------
MECHANICAL_SKILLS = (
    "commit", "push", "push-public", "investigate-flagged",
    "update-brain", "worker-capability-watch", "pa-notify",
)
LANE_RECEIPT_SKILL = "lane-progress-watch"
LANE_RECEIPT_PREFIX = "pa run:"

# --- Allowlist (b): machine-internal pa-delivery alert titles -----------------
DELIVERY_SKILL = "pa-delivery"
DELIVERY_ALERT_PREFIXES = (
    "Lane silent",
    "bg-orphan:",
    "Skill still running past its catchup budget",
    "Worker exited with code 1:",
    "Skill report unreliable",
    "Skill skipped (lock busy)",
    "Maintenance job failed:",
    "clobber-sentinel",
    "Quota source drift:",
    "Quota state stale",
    "Nonpaged kernel pool",
    "Maintenance ledger stale",
    "reminders-liveness",
    "bus-deliver:",
    "Skill failed:",
    "Skill skipped",
)

FAMILY_MECHANICAL = "mechanical-receipt"
FAMILY_MACHINE_ALERT = "machine-alert"

MAX_PURGE_TASKS = 5000


def parse_args(argv: list[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Purge done mechanical-receipt and machine-internal alert "
                    "cards from the voice-inbox ledger (dry-run by default)")
    parser.add_argument("--apply", action="store_true",
                        help="actually delete (default is dry-run: print only)")
    parser.add_argument("--before", type=before_ts, default=None, metavar="ISO",
                        help="only consider tasks created before this UTC ISO "
                             "timestamp (default: all matching rows)")
    parser.add_argument("--manifest-dir", default=None, metavar="DIR",
                        help="where --apply writes the manifest (default: the "
                             "repo root's scratch/ directory)")
    return parser.parse_args(argv)


def before_ts(value: str) -> str:
    try:
        datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        raise argparse.ArgumentTypeError(
            f"--before must be a parseable ISO-8601 timestamp, got {value!r}")
    return value


def title_for(row) -> str | None:
    """The card's shown title: conversation_meta.title of the card task's own
    conversation (self-rooted cards carry it on their own meta row; attached
    cards read the origin conversation's stored title)."""
    return row["title"]


def classify(row) -> str | None:
    """The deletion family for a candidate row, or None when KEPT."""
    skill = row["skill"] or ""
    title = title_for(row) or ""
    if skill in MECHANICAL_SKILLS:
        return FAMILY_MECHANICAL
    if skill == LANE_RECEIPT_SKILL and title.startswith(LANE_RECEIPT_PREFIX):
        return FAMILY_MECHANICAL
    if skill == DELIVERY_SKILL and title.startswith(DELIVERY_ALERT_PREFIXES):
        return FAMILY_MACHINE_ALERT
    return None


def fetch_candidates(conn, tenant_id: str, before: str | None):
    """Every source='skill' row of the tenant (optionally capped by --before),
    joined with its conversation's stored title. State filtering happens in
    Python so nonterminal matches can be REPORTED, never silently dropped."""
    sql = (
        "SELECT t.task_id, t.skill, t.state, t.created_at, t.conversation_id,"
        " cm.title AS title"
        " FROM tasks t"
        " LEFT JOIN conversation_meta cm"
        " ON cm.conversation_id = t.conversation_id AND cm.tenant_id = t.tenant_id"
        " WHERE t.tenant_id = ? AND t.source = 'skill'"
    )
    params: list[str] = [tenant_id]
    if before is not None:
        sql += " AND datetime(t.created_at) < datetime(?)"
        params.append(before)
    return conn.execute(sql, params).fetchall()


def build_selection(candidates) -> tuple[list[dict], int]:
    """Partition candidates into (purge entries sorted oldest-first, count of
    nonterminal identity matches). A nonterminal match is reported as
    skipped-nonterminal and never deleted; a terminal-but-not-done row
    (failed/cancelled/transcribe_failed) is likewise never deleted."""
    selected: list[dict] = []
    skipped_nonterminal = 0
    for row in candidates:
        family = classify(row)
        if family is None:
            continue
        if row["state"] != "done":
            skipped_nonterminal += 1
            continue
        selected.append({
            "task_id": row["task_id"],
            "skill": row["skill"],
            "title": title_for(row),
            "created_at": row["created_at"],
            "conversation_id": row["conversation_id"],
            "family": family,
            "self_rooted": row["conversation_id"] == row["task_id"],
        })
    selected.sort(key=lambda e: (e["created_at"] or "", e["task_id"]))
    return selected, skipped_nonterminal


def count_events(conn, task_ids: list[str]) -> dict[str, int]:
    counts: dict[str, int] = {}
    for task_id in task_ids:
        counts[task_id] = conn.execute(
            "SELECT COUNT(*) FROM events WHERE task_id = ?", (task_id,)
        ).fetchone()[0]
    return counts


def scratch_dir(override: str | None) -> Path:
    if override:
        return Path(override)
    # scripts/ -> voice-inbox/ -> projects/ -> repo root
    return Path(__file__).resolve().parents[3] / "scratch"


def write_manifest(path: Path, entries: list[dict], event_counts: dict[str, int],
                   tenant_id: str, before: str | None,
                   skipped_nonterminal: int) -> None:
    by_family: dict[str, int] = {}
    meta_deletes = 0
    events_total = 0
    for entry in entries:
        by_family[entry["family"]] = by_family.get(entry["family"], 0) + 1
        events_total += event_counts[entry["task_id"]]
        if entry["self_rooted"]:
            meta_deletes += 1
    payload = {
        "generated_at": datetime.now(timezone.utc)
            .isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        "tenant_id": tenant_id,
        "before": before,
        "counts": {
            "tasks": len(entries),
            "events": events_total,
            "conversation_meta": meta_deletes,
            "by_family": by_family,
            "skipped_nonterminal": skipped_nonterminal,
        },
        "tasks": [
            {**entry, "events": event_counts[entry["task_id"]]}
            for entry in entries
        ],
    }
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, indent=2, ensure_ascii=False),
                    encoding="utf-8")


def print_report(entries: list[dict], event_counts: dict[str, int],
                 skipped_nonterminal: int, dry_run: bool) -> None:
    mode = "DRY-RUN — nothing written" if dry_run else "APPLIED"
    print(f"purge_mechanical_cards ({mode})")
    for family in (FAMILY_MECHANICAL, FAMILY_MACHINE_ALERT):
        rows = [e for e in entries if e["family"] == family]
        print(f"family {family} ({len(rows)}):")
        for entry in rows:
            title = entry["title"] or "(no stored title)"
            meta_word = "delete" if entry["self_rooted"] else "keep-origin"
            print(f"  {entry['task_id']}  [{entry['skill']}]  {title}"
                  f"  (events={event_counts[entry['task_id']]}, meta={meta_word})")
    events_total = sum(event_counts[e["task_id"]] for e in entries)
    meta_total = sum(1 for e in entries if e["self_rooted"])
    print(f"totals: tasks={len(entries)} events={events_total} "
          f"conversation_meta={meta_total} "
          f"skipped-nonterminal={skipped_nonterminal}")
    print(json.dumps({
        "dry_run": dry_run,
        "tasks": len(entries),
        "events": events_total,
        "conversation_meta": meta_total,
        "skipped_nonterminal": skipped_nonterminal,
    }))


def apply_purge(conn, entries: list[dict], event_counts: dict[str, int],
                tenant_id: str) -> tuple[int, int, int]:
    """One BEGIN IMMEDIATE transaction; returns the actual deleted
    (tasks, events, conversation_meta) rowcounts for manifest verification.
    Every DELETE is tenant-scoped — no un-scoped accessor."""
    tasks_deleted = events_deleted = meta_deleted = 0
    begin_immediate(conn)
    for entry in entries:
        task_id = entry["task_id"]
        cur = conn.execute(
            "DELETE FROM tasks WHERE task_id = ? AND tenant_id = ?",
            (task_id, tenant_id))
        tasks_deleted += cur.rowcount
        cur = conn.execute(
            "DELETE FROM events WHERE task_id = ? AND tenant_id = ?",
            (task_id, tenant_id))
        events_deleted += cur.rowcount
        if entry["self_rooted"]:
            cur = conn.execute(
                "DELETE FROM conversation_meta"
                " WHERE conversation_id = ? AND tenant_id = ?",
                (task_id, tenant_id))
            meta_deleted += cur.rowcount
    conn.commit()
    return tasks_deleted, events_deleted, meta_deleted


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    conn = open_ledger()
    try:
        tenant_id = resolve_tenant(conn)
        candidates = fetch_candidates(conn, tenant_id, args.before)
        entries, skipped_nonterminal = build_selection(candidates)
        event_counts = count_events(conn, [e["task_id"] for e in entries])

        if len(entries) > MAX_PURGE_TASKS:
            print(f"refusing: pending selection is {len(entries)} tasks "
                  f"(guard limit {MAX_PURGE_TASKS}) — narrow with --before "
                  "before applying", file=sys.stderr)
            return 2

        if not args.apply:
            print_report(entries, event_counts, skipped_nonterminal,
                         dry_run=True)
            return 0

        manifest_path = (scratch_dir(args.manifest_dir) /
                         f"purge-manifest-{time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())}.json")
        write_manifest(manifest_path, entries, event_counts, tenant_id,
                       args.before, skipped_nonterminal)
        print(f"manifest: {manifest_path}")

        tasks_deleted, events_deleted, meta_deleted = apply_purge(
            conn, entries, event_counts, tenant_id)
        expected_tasks = len(entries)
        expected_events = sum(event_counts[e["task_id"]] for e in entries)
        expected_meta = sum(1 for e in entries if e["self_rooted"])
        verified = (tasks_deleted == expected_tasks
                    and events_deleted == expected_events
                    and meta_deleted == expected_meta)
        print_report(entries, event_counts, skipped_nonterminal, dry_run=False)
        print(f"verified: tasks={tasks_deleted}/{expected_tasks} "
              f"events={events_deleted}/{expected_events} "
              f"meta={meta_deleted}/{expected_meta} "
              f"{'OK' if verified else 'MISMATCH'}")
        return 0 if verified else 1
    finally:
        conn.close()


if __name__ == "__main__":
    sys.exit(main())
