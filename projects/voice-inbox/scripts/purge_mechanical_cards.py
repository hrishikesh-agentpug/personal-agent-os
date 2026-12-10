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
        fitness-*, reading-list-guide, profiles, doctor,
        operator-facing pa-delivery titles — is KEPT.

Deletion unit: the task row + ALL of its events rows, plus its
conversation_meta row ONLY when conversation_id == task_id (self-rooted
cards). An attached card (conversation_id != task_id) never deletes the
origin conversation's meta row — only its own task + events.

Since 2026-12-06 (operator directive, voice task vi-1e1c4f1dfce2 — "delete the
existing junk technical conversations") the FIRST selection test is the shared
machine-noise table in scripts/machine_noise.py — the same rules that stop new
cards at the card writer — plus the done, ask-less system-housekeeping cards the
app already hides on read (ledger.ts HOUSEKEEPING_CARD_SKILLS). A full backup of
every deleted row is written next to the manifest BEFORE the first delete; if
the backup cannot be written nothing is deleted (exit 2).

Conversation mode (--conversations FILE; 2026-12-06, voice task
vi-2a733a6ca98c — "delete the older threads"): deletes WHOLE conversations.
FILE is UTF-8, one conversation root id per line (vi- + 12 lower-case hex
digits; blank lines and #-comment lines ignored; duplicates collapse to one,
file order kept). Mutually exclusive with --before. A conversation is every
task row sharing its conversation_id plus every row hanging off those tasks,
across exactly these 12 tables, always in this order:
tasks, events, input_requests, attachment_download_tokens, followup_actions,
task_client_requests, followups, conversation_meta, conversation_notes,
conversation_notes_state, conversation_shares, conversation_asks.
The decision is ALL-OR-NOTHING for the list: EVERY listed conversation must
pass ALL guards, or nothing at all is written (exit 3 — no manifest, no
backup, no delete). Guards, with their exact refusal reasons:
  * no-tasks — no task row of the tenant has this conversation_id;
  * operator-thread — the root task (task_id == the conversation id) exists
    and its source is not 'skill' (the operator's own conversation is never
    removed; a missing root task is fine — that thread's machine card was
    already deleted);
  * live-task:<task_id>:<state> — one per task whose state is not one of
    done, failed, cancelled, transcribe_failed;
  * pending-input:<task_id> — one per pending input_requests row of one of
    the conversation's tasks;
  * live-followup:<task_id>:<state> — one per followups row whose state is in
    (new, deciding, decided, queued, redirect_waiting, redirecting,
    redirected, answering) — the twin of FOLLOWUP_TERMINAL_STATES in
    src/followups.ts: every state not terminal there still has a worker
    behind it;
  * pinned — the conversation's conversation_meta row has a non-NULL
    pinned_at;
  * ask-in-flight:<ask_id> — one per conversation_asks row of the
    conversation still in state answering;
  * notes-refresh-running — a conversation_notes_state row of the
    conversation has refresh_state = 'running'.
Dry run prints only. --apply takes ONE BEGIN IMMEDIATE write lock BEFORE
the guards run and the manifest (purge-threads-manifest-<UTC>.json) and the
full per-conversation backup (purge-threads-backup-<UTC>.jsonl) are written,
so the guards, the backup and the tenant-scoped deletes all see and capture
the same rows; it then verifies deleted-vs-backed-up rowcounts per table
plus a leftover count (any mismatch = exit 1). Every refused or failed apply
rolls back. More than 500 distinct ids are refused (exit 2) before the
ledger is even opened.

Usage:
    python purge_mechanical_cards.py                 # dry-run (default)
    python purge_mechanical_cards.py --apply         # delete, with manifest
    python purge_mechanical_cards.py --apply --before 2026-11-17T00:00:00Z
    python purge_mechanical_cards.py --conversations ids.txt [--apply]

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
import re
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from route_task import open_ledger, begin_immediate  # noqa: E402
from task_complete import resolve_tenant  # noqa: E402
import machine_noise  # noqa: E402  (2026-12-06: the ONE noise table — gate and purge share it)

# --- Allowlist (a): mechanical receipts --------------------------------------
MECHANICAL_SKILLS = (
    "commit", "push", "push-public", "investigate-flagged",
    "update-brain", "worker-capability-watch",
)
LANE_RECEIPT_SKILL = "lane-progress-watch"
LANE_RECEIPT_PREFIX = "pa run:"

FAMILY_MECHANICAL = "mechanical-receipt"
FAMILY_MACHINE_ALERT = "machine-alert"

MAX_PURGE_TASKS = 5000

# --- 2026-12-06: the shared machine-noise table ------------------------------
FAMILY_RECEIPT = "run-receipt"
FAMILY_MACHINE_SKILL = "machine-skill"
FAMILY_LEGACY = "legacy-skill"
FAMILY_HOUSEKEEPING = "housekeeping"

RULE_FAMILY = {
    "run-receipt": FAMILY_RECEIPT,
    "machine-skill": FAMILY_MACHINE_SKILL,
    "legacy-skill": FAMILY_LEGACY,
}

# Twin of ledger.ts HOUSEKEEPING_CARD_SKILLS + HOUSEKEEPING_KEEP_TEXT (the
# app's READ-side hide): a done, ask-less card of these skills is system
# housekeeping the operator never sees — the purge removes the stored rows.
HOUSEKEEPING_SKILLS = ("pa-delivery", "lane-progress-watch", "pa-lane-adoption")
HOUSEKEEPING_KEEP_TEXT = "Your background check finished"


def parse_args(argv: list[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Purge done mechanical-receipt and machine-internal alert "
                    "cards from the voice-inbox ledger (dry-run by default)")
    parser.add_argument("--apply", action="store_true",
                        help="actually delete (default is dry-run: print only)")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--before", type=before_ts, default=None, metavar="ISO",
                      help="only consider tasks created before this UTC ISO "
                           "timestamp (default: all matching rows)")
    mode.add_argument("--conversations", default=None, metavar="FILE",
                      help="conversation mode: a UTF-8 file with ONE conversation "
                           "root id per line; purges whole threads instead of "
                           "single cards (see the module docstring)")
    parser.add_argument("--manifest-dir", default=None, metavar="DIR",
                        help="where --apply writes the manifest (default: the "
                             "repo root's scratch/ directory)")
    parser.add_argument("--backup", default=None, metavar="FILE",
                        help="where --apply writes the full backup of every deleted "
                             "row (default: purge-backup-<UTC>.jsonl next to the manifest)")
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


def own_title(row) -> str:
    """The card's title AS MINTED (tasks.request_text — the string the writer
    gate classifies on). An attached card's stored conversation title belongs
    to the ORIGIN conversation, and the app may re-title a card later
    ("pa run: credit-card-autopay-watchdog" → a plain name), so the stored
    title is only the fallback for a row with no request_text."""
    return (row["request_text"] or row["title"] or "").strip()


def classify(row) -> str | None:
    """The deletion family for a candidate row, or None when KEPT. The first
    test is the shared machine-noise table (the rules that stop NEW cards at
    the writer); the rest is the 2026-11-17 allowlist plus the housekeeping rows."""
    skill = row["skill"] or ""
    title = own_title(row)
    # An actionable card (it carries an input request) or an armed watch
    # result (the app's keep text) is never junk — whatever family its skill
    # or title would otherwise name. This guard runs BEFORE every family.
    if row["has_input"] or any(HOUSEKEEPING_KEEP_TEXT in (t or "")
                               for t in (title, row["title"])):
        return None
    rule = machine_noise.classify_purge(skill, title)
    if rule is not None:
        # keep the pa-delivery alerts' own family label in the manifest
        if skill == machine_noise.DELIVERY_SKILL and rule == machine_noise.RULE_SKILL:
            return FAMILY_MACHINE_ALERT
        return RULE_FAMILY[rule]
    if skill in MECHANICAL_SKILLS:
        return FAMILY_MECHANICAL
    if skill == LANE_RECEIPT_SKILL and title.startswith(LANE_RECEIPT_PREFIX):
        return FAMILY_MECHANICAL
    if (skill in HOUSEKEEPING_SKILLS and row["state"] == "done"
            and not row["has_input"] and HOUSEKEEPING_KEEP_TEXT not in title):
        return FAMILY_HOUSEKEEPING
    return None


def fetch_candidates(conn, tenant_id: str, before: str | None):
    """Every source='skill' row of the tenant (optionally capped by --before),
    with its own minted title, its conversation's stored title and whether it
    carries an input request (an actionable card is never junk). State
    filtering happens in Python so nonterminal matches can be REPORTED, never
    silently dropped."""
    sql = (
        "SELECT t.task_id, t.skill, t.state, t.created_at, t.conversation_id,"
        " t.request_text, cm.title AS title,"
        " EXISTS(SELECT 1 FROM input_requests ir WHERE ir.task_id = t.task_id"
        "        AND ir.tenant_id = t.tenant_id) AS has_input,"
        " EXISTS(SELECT 1 FROM tasks s WHERE s.conversation_id = t.conversation_id"
        "        AND s.tenant_id = t.tenant_id AND s.task_id <> t.task_id) AS has_attached"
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


def build_selection(candidates) -> tuple[list[dict], int, list[dict]]:
    """Partition candidates into (purge entries sorted oldest-first, count of
    nonterminal identity matches, entries skipped because their thread grew
    other turns). A nonterminal match is reported as skipped-nonterminal and
    never deleted; a terminal-but-not-done row
    (failed/cancelled/transcribe_failed) is likewise never deleted."""
    selected: list[dict] = []
    skipped_nonterminal = 0
    skipped_attached: list[dict] = []
    for row in candidates:
        family = classify(row)
        if family is None:
            continue
        # A self-rooted card whose conversation grew other turns is that
        # thread's FIRST message: deleting it leaves the rest headless. The
        # card mode skips such a card and names it; whole threads go through
        # --conversations.
        if row["conversation_id"] == row["task_id"] and row["has_attached"]:
            skipped_attached.append({
                "task_id": row["task_id"],
                "skill": row["skill"],
                "title": own_title(row),
            })
            continue
        if row["state"] != "done":
            skipped_nonterminal += 1
            continue
        selected.append({
            "task_id": row["task_id"],
            "skill": row["skill"],
            "title": own_title(row),
            "created_at": row["created_at"],
            "conversation_id": row["conversation_id"],
            "family": family,
            "self_rooted": row["conversation_id"] == row["task_id"],
        })
    selected.sort(key=lambda e: (e["created_at"] or "", e["task_id"]))
    return selected, skipped_nonterminal, skipped_attached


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
                   skipped_nonterminal: int, skipped_attached_count: int) -> None:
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
            "skipped_has_attached": skipped_attached_count,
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
                 skipped_nonterminal: int, skipped_attached: list[dict],
                 dry_run: bool) -> None:
    mode = "DRY-RUN — nothing written" if dry_run else "APPLIED"
    print(f"purge_mechanical_cards ({mode})")
    for family in sorted({e["family"] for e in entries}):
        rows = [e for e in entries if e["family"] == family]
        print(f"family {family} ({len(rows)}):")
        for entry in rows:
            title = entry["title"] or "(no stored title)"
            meta_word = "delete" if entry["self_rooted"] else "keep-origin"
            print(f"  {entry['task_id']}  [{entry['skill']}]  {title}"
                  f"  (events={event_counts[entry['task_id']]}, meta={meta_word})")
    if skipped_attached:
        print(f"skipped-has-attached-turns ({len(skipped_attached)}):")
        for entry in skipped_attached:
            print(f"  {entry['task_id']}  [{entry['skill']}]  "
                  f"{entry['title'] or '(no stored title)'}")
    events_total = sum(event_counts[e["task_id"]] for e in entries)
    meta_total = sum(1 for e in entries if e["self_rooted"])
    print(f"totals: tasks={len(entries)} events={events_total} "
          f"conversation_meta={meta_total} "
          f"skipped-nonterminal={skipped_nonterminal} "
          f"skipped-has-attached-turns={len(skipped_attached)}")
    print(json.dumps({
        "dry_run": dry_run,
        "tasks": len(entries),
        "events": events_total,
        "conversation_meta": meta_total,
        "skipped_nonterminal": skipped_nonterminal,
        "skipped_has_attached": len(skipped_attached),
    }))


def write_backup(path: Path, conn, entries: list[dict], tenant_id: str) -> int:
    """Full rows of everything about to be deleted — one JSON line per task:
    {"task": <tasks row>, "events": [<events rows…], "meta": <conversation_meta
    row or null>}. Written BEFORE the first delete so the purge can be undone
    by hand. Raises OSError when the file cannot be written (the caller then
    refuses to delete anything). Returns the number of lines written."""
    lines = 0
    with open(path, "w", encoding="utf-8", newline="\n") as fh:
        for entry in entries:
            task_id = entry["task_id"]
            task = conn.execute(
                "SELECT * FROM tasks WHERE task_id = ? AND tenant_id = ?",
                (task_id, tenant_id)).fetchone()
            events = conn.execute(
                "SELECT * FROM events WHERE task_id = ? AND tenant_id = ?"
                " ORDER BY event_id", (task_id, tenant_id)).fetchall()
            meta = None
            if entry["self_rooted"]:
                meta = conn.execute(
                    "SELECT * FROM conversation_meta"
                    " WHERE conversation_id = ? AND tenant_id = ?",
                    (task_id, tenant_id)).fetchone()
            fh.write(json.dumps({
                "task": dict(task) if task is not None else None,
                "events": [dict(e) for e in events],
                "meta": dict(meta) if meta is not None else None,
            }, ensure_ascii=False) + "\n")
            lines += 1
    return lines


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


# --- Conversation mode (2026-12-06): whole threads ----------------------------
#
# The 12 tables a conversation touches, in the ONE order used by the report,
# manifest, backup, delete and verify. Table and column names come ONLY from
# these constants, never from input.
THREAD_TABLES = (
    "tasks", "events", "input_requests", "attachment_download_tokens",
    "followup_actions", "task_client_requests", "followups",
    "conversation_meta", "conversation_notes", "conversation_notes_state",
    "conversation_shares", "conversation_asks",
)
# Delete key per table: the conversation id, the conversation's task ids, or
# either ("followups" and "conversation_asks" hang off both).
CONV_KEY_TABLES = frozenset((
    "tasks", "conversation_meta", "conversation_notes",
    "conversation_notes_state", "conversation_shares",
))
TASK_KEY_TABLES = frozenset((
    "events", "input_requests", "attachment_download_tokens",
    "followup_actions", "task_client_requests",
))
THREAD_TERMINAL_TASK_STATES = ("done", "failed", "cancelled", "transcribe_failed")
# Twin of FOLLOWUP_TERMINAL_STATES in src/followups.ts: every state NOT
# terminal there still has a worker behind it.
LIVE_FOLLOWUP_STATES = (
    "new", "deciding", "decided", "queued", "redirect_waiting",
    "redirecting", "redirected", "answering",
)
CONVERSATION_ID_RE = re.compile(r"^vi-[0-9a-f]{12}$")
MAX_CONVERSATIONS = 500
IN_CHUNK = 500  # max ids per IN (...) list


def load_conversation_file(path: str) -> list[str]:
    """The conversation ids listed in FILE, file order, duplicates collapsed.
    Runs BEFORE the ledger is opened: any malformed line or an over-limit
    list refuses with exit 2."""
    try:
        text = Path(path).read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        print(f"refusing: {path}: cannot be read ({exc})", file=sys.stderr)
        raise SystemExit(2)
    ids: list[str] = []
    seen: set[str] = set()
    for n, raw in enumerate(text.splitlines(), start=1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if not CONVERSATION_ID_RE.match(line):
            print(f"refusing: {path}: line {n}: not a conversation id: {line}",
                  file=sys.stderr)
            raise SystemExit(2)
        if line not in seen:
            seen.add(line)
            ids.append(line)
    if len(ids) > MAX_CONVERSATIONS:
        print(f"refusing: {len(ids)} conversations listed "
              f"(guard limit {MAX_CONVERSATIONS})", file=sys.stderr)
        raise SystemExit(2)
    return ids


def _in_fragments(column: str, ids: list[str]) -> list[tuple[str, list[str]]]:
    """`column IN (?, …)` fragments over id chunks of at most 500. Column
    names come only from the constants above, never from input."""
    fragments: list[tuple[str, list[str]]] = []
    for start in range(0, len(ids), IN_CHUNK):
        chunk = ids[start:start + IN_CHUNK]
        fragments.append((f"{column} IN ({','.join('?' * len(chunk))})", chunk))
    return fragments


def _table_fragments(table: str, conv_ids: list[str],
                     task_ids: list[str]) -> list[tuple[str, list[str]]]:
    """The WHERE fragments selecting a conversation's rows in one table,
    per the 12-table key map. Every fragment still needs the tenant scope."""
    if table in CONV_KEY_TABLES or (table not in TASK_KEY_TABLES and not task_ids):
        return _in_fragments("conversation_id", conv_ids)
    if table in TASK_KEY_TABLES or not conv_ids:
        return _in_fragments("task_id", task_ids)
    fragments: list[tuple[str, list[str]]] = []
    for conv_sql, conv_params in _in_fragments("conversation_id", conv_ids):
        for task_sql, task_params in _in_fragments("task_id", task_ids):
            fragments.append((f"({conv_sql} OR {task_sql})",
                              conv_params + task_params))
    return fragments


def thread_rows(conn, tenant_id: str, table: str, conv_ids: list[str],
                task_ids: list[str], columns: str = "*") -> list:
    """Every row of TABLE belonging to any of the conversations, tenant-scoped."""
    rows: list = []
    for sql, params in _table_fragments(table, conv_ids, task_ids):
        rows += conn.execute(
            f"SELECT {columns} FROM {table} WHERE tenant_id = ? AND ({sql})",
            [tenant_id, *params]).fetchall()
    return rows


def count_thread_rows(conn, tenant_id: str, table: str, conv_ids: list[str],
                      task_ids: list[str]) -> int:
    total = 0
    for sql, params in _table_fragments(table, conv_ids, task_ids):
        total += conn.execute(
            f"SELECT COUNT(*) FROM {table} WHERE tenant_id = ? AND ({sql})",
            [tenant_id, *params]).fetchone()[0]
    return total


def inspect_conversation(conn, tenant_id: str, conversation_id: str) -> dict:
    """Everything the report line, manifest and backup need about ONE
    conversation. `task_ids` is internal (never written to the manifest)."""
    tasks = conn.execute(
        "SELECT * FROM tasks WHERE conversation_id = ? AND tenant_id = ?"
        " ORDER BY created_at, task_id",
        (conversation_id, tenant_id)).fetchall()
    task_ids = [t["task_id"] for t in tasks]
    tables = {table: count_thread_rows(conn, tenant_id, table,
                                       [conversation_id], task_ids)
              for table in THREAD_TABLES}
    operator_turns = 0
    for task in tasks:
        if task["source"] not in ("voice", "text"):
            continue
        machine_origin = conn.execute(
            "SELECT COUNT(*) FROM events WHERE task_id = ? AND tenant_id = ?"
            " AND kind = 'task.received' AND json_valid(payload_json)"
            " AND json_extract(payload_json, '$.origin')"
            " IN ('system', 'orchestration')",
            (task["task_id"], tenant_id)).fetchone()[0]
        if not machine_origin:
            operator_turns += 1
    created = [t["created_at"] or "" for t in tasks]
    meta = conn.execute(
        "SELECT title FROM conversation_meta"
        " WHERE conversation_id = ? AND tenant_id = ?",
        (conversation_id, tenant_id)).fetchone()
    if meta is not None and meta["title"]:
        title = meta["title"]
    else:
        root = next((t for t in tasks if t["task_id"] == conversation_id), None)
        if root is not None:
            title = root["request_text"] or ""
        elif tasks:
            title = tasks[0]["request_text"] or ""
        else:
            title = ""
    title = " ".join(title.split()) or "(no title)"
    return {
        "conversation_id": conversation_id,
        "task_ids": task_ids,
        "tasks": len(tasks),
        "operator_turns": operator_turns,
        "machine_turns": len(tasks) - operator_turns,
        "first_created_at": min(created) if created else None,
        "last_created_at": max(created) if created else None,
        "title": title,
        "tables": tables,
    }


def refusal_reasons(conn, tenant_id: str, entry: dict) -> list[str]:
    """The guard reasons for ONE conversation, in guard order; empty when it
    may be purged."""
    conversation_id = entry["conversation_id"]
    task_ids = entry["task_ids"]
    if not task_ids:
        return ["no-tasks"]
    reasons: list[str] = []
    tasks = conn.execute(
        "SELECT task_id, source, state FROM tasks"
        " WHERE conversation_id = ? AND tenant_id = ?"
        " ORDER BY created_at, task_id",
        (conversation_id, tenant_id)).fetchall()
    root = next((t for t in tasks if t["task_id"] == conversation_id), None)
    if root is not None and root["source"] != "skill":
        reasons.append("operator-thread")
    for task in tasks:
        if task["state"] not in THREAD_TERMINAL_TASK_STATES:
            reasons.append(f"live-task:{task['task_id']}:{task['state']}")
    for row in thread_rows(conn, tenant_id, "input_requests", [conversation_id],
                           task_ids, columns="task_id, status"):
        if row["status"] == "pending":
            reasons.append(f"pending-input:{row['task_id']}")
    for row in thread_rows(conn, tenant_id, "followups", [conversation_id],
                           task_ids, columns="task_id, state"):
        if row["state"] in LIVE_FOLLOWUP_STATES:
            reasons.append(f"live-followup:{row['task_id']}:{row['state']}")
    meta = conn.execute(
        "SELECT pinned_at FROM conversation_meta"
        " WHERE conversation_id = ? AND tenant_id = ?",
        (conversation_id, tenant_id)).fetchone()
    if meta is not None and meta["pinned_at"] is not None:
        reasons.append("pinned")
    for row in thread_rows(conn, tenant_id, "conversation_asks",
                           [conversation_id], task_ids,
                           columns="ask_id, state"):
        if row["state"] == "answering":
            reasons.append(f"ask-in-flight:{row['ask_id']}")
    for row in thread_rows(conn, tenant_id, "conversation_notes_state",
                           [conversation_id], [], columns="refresh_state"):
        if row["refresh_state"] == "running":
            reasons.append("notes-refresh-running")
    return reasons


def print_thread_report(entries: list[dict], refused: list[tuple[str, list[str]]],
                        dry_run: bool) -> None:
    mode = "DRY-RUN — nothing written" if dry_run else "APPLIED"
    print(f"purge_mechanical_cards ({mode}) — conversations mode")
    for entry in entries:
        tables = entry["tables"]
        print(f"{entry['conversation_id']}  tasks={entry['tasks']}  "
              f"operator_turns={entry['operator_turns']}  "
              f"machine_turns={entry['machine_turns']}  "
              f"{entry['first_created_at'][:10]}..{entry['last_created_at'][:10]}  "
              f"title={entry['title']}  "
              f"events={tables['events']} "
              f"input_requests={tables['input_requests']} "
              f"followups={tables['followups']} "
              f"notes={tables['conversation_notes']}")
    if refused:
        print(f"refused ({len(refused)}):")
        for conversation_id, reasons in refused:
            print(f"  {conversation_id}  {'; '.join(reasons)}")
    totals = {table: sum(e["tables"][table] for e in entries)
              for table in THREAD_TABLES}
    print("totals: conversations=%d %s refused=%d" % (
        len(entries),
        " ".join(f"{table}={totals[table]}" for table in THREAD_TABLES),
        len(refused)))
    print(json.dumps({
        "dry_run": dry_run,
        "mode": "conversations",
        "conversations": len(entries),
        "refused": len(refused),
        "counts": totals,
    }))


def write_thread_manifest(path: Path, entries: list[dict], tenant_id: str,
                          source_file: str) -> None:
    counts = {"conversations": len(entries)}
    for table in THREAD_TABLES:
        counts[table] = sum(e["tables"][table] for e in entries)
    payload = {
        "generated_at": datetime.now(timezone.utc)
            .isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        "tenant_id": tenant_id,
        "source_file": source_file,
        "counts": counts,
        "conversations": [
            {
                "conversation_id": e["conversation_id"],
                "tasks": e["tasks"],
                "operator_turns": e["operator_turns"],
                "machine_turns": e["machine_turns"],
                "first_created_at": e["first_created_at"],
                "last_created_at": e["last_created_at"],
                "title": e["title"],
                "tables": {table: e["tables"][table] for table in THREAD_TABLES},
            }
            for e in entries
        ],
    }
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, indent=2, ensure_ascii=False),
                    encoding="utf-8")


def write_thread_backup(path: Path, conn, entries: list[dict],
                        tenant_id: str) -> dict[str, int]:
    """Full rows of everything about to be deleted — ONE JSON line per
    conversation: {"conversation_id": <id>, "tables": {<table>: [row, …]}}.
    Every table of THREAD_TABLES is always present (an empty list when the
    conversation has none). Written BEFORE the first delete so the purge can
    be undone by hand. Raises OSError when the file cannot be written (the
    caller then refuses to delete anything). Returns the rows written per
    table."""
    per_table: dict[str, int] = {table: 0 for table in THREAD_TABLES}
    with open(path, "w", encoding="utf-8", newline="\n") as fh:
        for entry in entries:
            conversation_id = entry["conversation_id"]
            task_ids = entry["task_ids"]
            tables: dict[str, list] = {}
            for table in THREAD_TABLES:
                rows = thread_rows(conn, tenant_id, table, [conversation_id],
                                   task_ids)
                tables[table] = [dict(row) for row in rows]
                per_table[table] += len(rows)
            fh.write(json.dumps({
                "conversation_id": conversation_id,
                "tables": tables,
            }, ensure_ascii=False) + "\n")
    return per_table


def apply_thread_purge(conn, tenant_id: str,
                       entries: list[dict]) -> tuple[int, dict[str, int]]:
    """Delete every conversation's rows in every table of THREAD_TABLES
    (tenant-scoped) and commit the caller's open BEGIN IMMEDIATE transaction
    (the lock is taken by run_thread_purge BEFORE the guards and the backup).
    Returns (conversations deleted — those whose tasks DELETE actually
    removed rows, rows deleted per table)."""
    conversations_deleted = 0
    per_table: dict[str, int] = {table: 0 for table in THREAD_TABLES}
    for entry in entries:
        conversation_id = entry["conversation_id"]
        task_ids = entry["task_ids"]
        conv_deleted: dict[str, int] = {}
        for table in THREAD_TABLES:
            deleted = 0
            for sql, params in _table_fragments(table, [conversation_id],
                                                task_ids):
                deleted += conn.execute(
                    f"DELETE FROM {table} WHERE tenant_id = ? AND ({sql})",
                    [tenant_id, *params]).rowcount
            conv_deleted[table] = deleted
            per_table[table] += deleted
        if conv_deleted["tasks"] > 0:
            conversations_deleted += 1
    conn.commit()
    return conversations_deleted, per_table


def run_thread_purge(conn, tenant_id: str, conversation_ids: list[str],
                     args) -> int:
    """The whole --conversations pipeline: inspect every listed conversation,
    guard it, then dry-run-print or all-or-nothing apply. In --apply the
    BEGIN IMMEDIATE write lock is taken BEFORE the guards and the backup, so
    the guards, the backup and the deletes all see and capture the same
    rows; every non-commit exit rolls back."""
    # A title may hold a character the console cannot print: a listing must
    # never crash a purge.
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(errors="replace")

    def inspect_all():
        entries: list[dict] = []
        refused: list[tuple[str, list[str]]] = []
        for conversation_id in conversation_ids:
            entry = inspect_conversation(conn, tenant_id, conversation_id)
            reasons = refusal_reasons(conn, tenant_id, entry)
            if reasons:
                refused.append((conversation_id, reasons))
            else:
                entries.append(entry)
        return entries, refused

    if not args.apply:
        entries, refused = inspect_all()
        print_thread_report(entries, refused, dry_run=True)
        return 0

    # One write lock held from the guards through the deletes: a row that
    # reached a listed conversation after the guards were read could
    # otherwise be deleted without a backup copy.
    begin_immediate(conn)
    try:
        entries, refused = inspect_all()
        print_thread_report(entries, refused, dry_run=False)
        if refused:
            print(f"refusing: {len(refused)} conversation(s) failed the guards — "
                  "nothing deleted (remove them from the file or fix the cause)",
                  file=sys.stderr)
            conn.rollback()
            return 3
        if not entries:
            print("nothing to purge")
            conn.rollback()
            return 0

        stamp = time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())
        manifest_path = scratch_dir(args.manifest_dir) / f"purge-threads-manifest-{stamp}.json"
        write_thread_manifest(manifest_path, entries, tenant_id, args.conversations)
        print(f"manifest: {manifest_path}")
        backup_path = (Path(args.backup) if args.backup else
                       manifest_path.with_name(
                           manifest_path.name.replace("purge-threads-manifest-",
                                                      "purge-threads-backup-"))
                       .with_suffix(".jsonl"))
        try:
            backed = write_thread_backup(backup_path, conn, entries, tenant_id)
        except OSError as exc:
            print(f"refusing: backup could not be written ({exc}) — nothing deleted",
                  file=sys.stderr)
            conn.rollback()
            return 2
        print(f"backup: {backup_path} ({len(entries)} conversations)")

        conversations_deleted, deleted = apply_thread_purge(conn, tenant_id, entries)
    except Exception:
        conn.rollback()
        raise

    all_conv_ids = [e["conversation_id"] for e in entries]
    all_task_ids: list[str] = []
    for entry in entries:
        all_task_ids += entry["task_ids"]
    leftover = sum(count_thread_rows(conn, tenant_id, table, all_conv_ids,
                                     all_task_ids)
                   for table in THREAD_TABLES)
    mismatch = (conversations_deleted != len(entries)
                or leftover != 0
                or any(deleted[t] != backed[t] for t in THREAD_TABLES))
    parts = [f"conversations={conversations_deleted}/{len(entries)}"]
    parts += [f"{table}={deleted[table]}/{backed[table]}" for table in THREAD_TABLES]
    parts.append(f"leftover={leftover}")
    verdict = "MISMATCH" if mismatch else "OK"
    print("verified: " + " ".join(parts) + f" {verdict}")
    return 1 if mismatch else 0


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    if args.conversations is not None:
        conversation_ids = load_conversation_file(args.conversations)
        conn = open_ledger()
        try:
            tenant_id = resolve_tenant(conn)
            return run_thread_purge(conn, tenant_id, conversation_ids, args)
        finally:
            conn.close()
    conn = open_ledger()
    try:
        tenant_id = resolve_tenant(conn)
        candidates = fetch_candidates(conn, tenant_id, args.before)
        entries, skipped_nonterminal, skipped_attached = build_selection(candidates)
        event_counts = count_events(conn, [e["task_id"] for e in entries])

        if len(entries) > MAX_PURGE_TASKS:
            print(f"refusing: pending selection is {len(entries)} tasks "
                  f"(guard limit {MAX_PURGE_TASKS}) — narrow with --before "
                  "before applying", file=sys.stderr)
            return 2

        if not args.apply:
            print_report(entries, event_counts, skipped_nonterminal,
                         skipped_attached, dry_run=True)
            return 0

        manifest_path = (scratch_dir(args.manifest_dir) /
                         f"purge-manifest-{time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())}.json")
        write_manifest(manifest_path, entries, event_counts, tenant_id,
                       args.before, skipped_nonterminal, len(skipped_attached))
        print(f"manifest: {manifest_path}")
        backup_path = (Path(args.backup) if args.backup else manifest_path.with_name(
            manifest_path.name.replace("purge-manifest-", "purge-backup-")).with_suffix(".jsonl"))
        try:
            backup_lines = write_backup(backup_path, conn, entries, tenant_id)
        except OSError as exc:
            print(f"refusing: backup could not be written ({exc}) — nothing deleted",
                  file=sys.stderr)
            return 2
        print(f"backup: {backup_path} ({backup_lines} tasks)")

        tasks_deleted, events_deleted, meta_deleted = apply_purge(
            conn, entries, event_counts, tenant_id)
        expected_tasks = len(entries)
        expected_events = sum(event_counts[e["task_id"]] for e in entries)
        expected_meta = sum(1 for e in entries if e["self_rooted"])
        verified = (tasks_deleted == expected_tasks
                    and events_deleted == expected_events
                    and meta_deleted == expected_meta)
        print_report(entries, event_counts, skipped_nonterminal,
                     skipped_attached, dry_run=False)
        print(f"verified: tasks={tasks_deleted}/{expected_tasks} "
              f"events={events_deleted}/{expected_events} "
              f"meta={meta_deleted}/{expected_meta} "
              f"{'OK' if verified else 'MISMATCH'}")
        return 0 if verified else 1
    finally:
        conn.close()


if __name__ == "__main__":
    sys.exit(main())
